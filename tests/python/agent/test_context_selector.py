import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

from opendirector.agent.budget import ContextBudgetError
from opendirector.agent.tools import runtime_instructions
from opendirector.agent.context_selector import (
    LAYER_ORDER,
    SUMMARY_SECTIONS,
    _summary_basis,
    _summary_text,
    _unique_append,
    select_context,
)

SYSTEM_BYTES = len(runtime_instructions('deepseek').encode('utf-8'))


class Metadata:
    def model_dump(self, **kwargs):
        return {'mimeType': 'image/png', 'size': 12}


class Asset:
    def __init__(self, asset_id=None, *, revision=1, fingerprint='sha256:' + 'a' * 64,
                 kind='image', name='portrait.png', path=None, asset_id_value=None):
        self.id = asset_id or asset_id_value or uuid4()
        self.revision = revision
        self.fingerprint = fingerprint
        self.kind = kind
        self.name = name
        self.path = path or f'assets/{self.id}'
        self.metadata = Metadata()


def message(role, text, *, status='complete', message_id=None, **extra):
    return {
        'id': message_id or str(uuid4()),
        'role': role,
        'text': text,
        'status': status,
        **extra,
    }


def empty_snapshot(cursor=7):
    return SimpleNamespace(jobs=(), generationSpecs=(), eventCursor=cursor)


def frozen(asset):
    return {
        'assetId': str(asset.id),
        'revision': asset.revision,
        'fingerprint': asset.fingerprint,
        'kind': asset.kind,
    }


def attachment(asset, **extra):
    return {
        'id': str(asset.id),
        'name': asset.name,
        'type': 'image/png',
        'size': 12,
        'fingerprint': asset.fingerprint,
        'revision': asset.revision,
        'kind': asset.kind,
        'assetRef': frozen(asset),
        **extra,
    }


def test_a_200_turn_session_summarizes_old_turns_and_folds_execution_receipts(tmp_path):
    history = []
    for index in range(200):
        history.append(message('user', f'turn {index} remember task {index}',
                               message_id=f'user-{index}'))
        tools = []
        if index == 197:
            tools = [{
                'id': 'old-call',
                'name': 'opendirector generation submit',
                'status': 'failed',
                'errorCode': 'provider_rejected',
                'arguments': {'jobId': 'job-old'},
                'result': 'OLD:' + 'S' * 2000 + 'END-OLD',
            }]
        elif index == 198:
            tools = [{
                'id': 'recent-call',
                'name': 'opendirector asset preview',
                'status': 'failed',
                'errorCode': 'rate_limited',
                'arguments': {'assetId': 'asset-recent'},
                'result': 'RECENT:' + 'R' * 2000 + 'END-RECENT',
            }]
        elif index == 199:
            tools = [{
                'id': 'latest-call',
                'name': 'opendirector asset inspect',
                'status': 'complete',
                'errorCode': 'context_kept',
                'arguments': {'assetId': 'asset-latest'},
                'result': 'LATEST:' + 'L' * 2000 + 'END-LATEST',
            }]
        history.append(message('assistant', f'done {index}', tools=tools,
                               message_id=f'reply-{index}'))
    history.append(message('user', 'what did the last call return?', message_id='current'))

    unbounded = select_context(
        history,
        snapshot=empty_snapshot(),
        assets={},
        directory=tmp_path,
        preferences={'agent': 'model-a'},
        runtime='deepseek',
        budget=1_000_000,
        recent_turns=200,
    )
    assert unbounded.stats['bytes'] > 15_000
    selection = select_context(
        history,
        snapshot=empty_snapshot(),
        assets={},
        directory=tmp_path,
        preferences={'agent': 'model-a'},
        runtime='deepseek',
        budget=15_000 + SYSTEM_BYTES,
    )

    stats = selection.stats
    assert stats['strategy'] == 'summary'
    assert stats['bytes'] + stats['systemBytes'] + stats['reserve'] <= stats['limit']
    assert stats['recentTurns'] == 4
    assert stats['summaryTurns'] == 196
    assert stats['omittedTurns'] == 196
    assert stats['layerOrder'] == list(LAYER_ORDER)
    assert list(stats['layers']) == list(LAYER_ORDER)
    assert abs(sum(layer['share'] for layer in stats['layers'].values()) - 1) < 0.001
    assert all(layer['ratio'] == layer['share'] for layer in stats['layers'].values())
    assert stats['layers']['summary']['tokens'] > 0
    assert stats['layers']['recent']['tokens'] > 0
    assert stats['layers']['current']['tokens'] > 0
    assert stats['layers']['system']['tokens'] > 0

    assert selection.summary is not None
    assert set(selection.summary['sections']) == set(SUMMARY_SECTIONS)
    assert 'Progress(Done·In Progress·Blocked)' in SUMMARY_SECTIONS
    assert selection.summary_ref == {
        'id': selection.summary['id'],
        'throughTurnId': 'user-195',
        'turnCount': 196,
    }
    assert selection.summary_changed is True
    assert selection.rebuild is False

    messages = selection.messages
    assert messages[-1]['role'] == 'user'
    assert 'Rolling summary checkpoint:' in messages[0]['content']
    assert 'turn 0 remember task 0' in messages[0]['content']
    assert sum('User model preferences' in item['content'] for item in messages) == 1
    assert 'User model preferences' in messages[-1]['content']

    rendered = '\n'.join(item['content'] for item in messages)
    assert 'END-LATEST' in rendered
    assert 'Tool receipts:' in rendered
    assert 'END-RECENT' not in rendered
    assert 'END-OLD' not in rendered
    assert 'Execution summary:' in rendered
    assert 'opendirector asset preview: status=failed; code=rate_limited; objectId=asset-recent' in rendered
    assert 'opendirector generation submit: status=failed; code=provider_rejected; objectId=job-old' in rendered


def test_status_filtering_marks_interrupted_replies_and_attaches_preferences_to_user_messages(tmp_path):
    history = [
        message('user', 'older request'),
        message('assistant', 'older reply'),
        message('user', 'queued instruction', status='queued'),
        message('user', 'cancelled instruction', status='cancelled'),
        message('assistant', '', status='stopped'),
        message('assistant', 'halfway', status='interrupted'),
        message('assistant', '', status='complete'),
        message('assistant', 'still streaming', status='streaming'),
        message('user', 'current request', message_id='current'),
    ]
    selection = select_context(
        history,
        snapshot=empty_snapshot(),
        assets={},
        directory=tmp_path,
        preferences={'image': 'model-b'},
        runtime='deepseek',
        budget=100_000,
    )
    contents = [item['content'] for item in selection.messages]
    rendered = '\n'.join(contents)
    assert 'queued instruction' not in rendered
    assert 'cancelled instruction' not in rendered
    assert 'still streaming' not in rendered
    assert '[interrupted]\n[status: stopped]' in contents
    assert 'halfway\n[status: interrupted]' in contents
    assert '[empty reply]' in contents
    assert selection.messages[-1] == {
        'role': 'user',
        'content': contents[-1],
    }
    assert 'current request' in contents[-1]
    assert 'User model preferences' in contents[-1]
    assert sum('User model preferences' in content for content in contents) == 1
    assert all('User model preferences' not in item['content']
               for item in selection.messages if item['role'] == 'assistant')


def test_frozen_references_validate_and_render_tombstones_for_deleted_or_changed_assets(tmp_path):
    valid = Asset(name='portrait.png')
    renamed = Asset(asset_id=valid.id, revision=2, fingerprint=valid.fingerprint,
                    name='portrait-renamed.png')
    mismatch = Asset(name='mismatch.png')
    legacy = Asset(name='legacy.png')
    missing_id = str(uuid4())
    first_ref = {'id': str(uuid4()), 'name': 'missing source',
                 'asset': {'assetId': missing_id, 'revision': 1,
                           'fingerprint': 'sha256:' + 'b' * 64, 'kind': 'image'}}
    history = [
        message('user', 'use valid', assets=[attachment(valid)]),
        message('assistant', 'ok'),
        message('user', 'use changed', assets=[
            attachment(mismatch, assetRef={
                **frozen(mismatch), 'fingerprint': 'sha256:' + 'c' * 64,
            }),
        ], turnReferences=[first_ref]),
        message('assistant', 'ok'),
        message('user', 'use legacy', assets=[{'id': str(legacy.id), 'name': legacy.name}]),
        message('assistant', 'ok'),
        message('user', 'use deleted', assets=[{
            'id': missing_id,
            'name': 'deleted.png',
            'revision': 1,
            'kind': 'image',
            'assetRef': {
                'assetId': missing_id,
                'revision': 1,
                'fingerprint': 'sha256:' + 'd' * 64,
                'kind': 'image',
            },
        }], message_id='current'),
    ]
    assets = {
        str(renamed.id): renamed,
        str(mismatch.id): mismatch,
        str(legacy.id): legacy,
    }
    selection = select_context(
        history,
        snapshot=empty_snapshot(),
        assets=assets,
        directory=tmp_path,
        preferences=None,
        runtime='deepseek',
        budget=100_000,
    )
    rendered = '\n'.join(item['content'] for item in selection.messages)
    assert str(valid.id) in rendered
    assert str(tmp_path / renamed.path) in rendered
    assert 'tombstone' in rendered
    assert 'fingerprint_mismatch' in rendered
    assert 'asset_missing' in rendered
    assert missing_id in rendered
    assert str(legacy.id) in rendered
    assert selection.stats['tombstones'] == 3
    valid_block = next(item['content'] for item in selection.messages if 'use valid' in item['content'])
    references = json.loads(valid_block.split('Referenced project assets: ', 1)[1].split('\n', 1)[0])
    assert references == [{
        'id': str(valid.id),
        'name': valid.name,
        'kind': 'image',
        'path': str((tmp_path / renamed.path).resolve()),
        'metadata': {'mimeType': 'image/png', 'size': 12},
    }]


def test_unfinished_work_state_is_rendered_with_jobs_specs_and_change_cursor(tmp_path):
    job_id, spec_id = uuid4(), uuid4()
    unfinished = SimpleNamespace(
        id=job_id,
        status='running',
        phase='poll',
        execution=SimpleNamespace(kind='video'),
        inputSnapshot=SimpleNamespace(spec=SimpleNamespace(id=spec_id)),
        originItemId=None,
        externalTaskId='task-123',
    )
    finished = SimpleNamespace(id=uuid4(), status='succeeded')
    spec = SimpleNamespace(
        id=spec_id,
        kind='video',
        purpose='generation',
        modelConfigId=uuid4(),
        prompt='make a clip',
        currentResultId=None,
    )
    snapshot = SimpleNamespace(jobs=[unfinished, finished], generationSpecs=[spec], eventCursor=42)
    selection = select_context(
        [message('user', 'continue')],
        snapshot=snapshot,
        assets={},
        directory=tmp_path,
        preferences=None,
        runtime='deepseek',
        budget=100_000,
    )
    state = selection.messages[0]
    assert state['role'] == 'system'
    assert state['content'].startswith('Unfinished work state: ')
    payload = json.loads(state['content'].removeprefix('Unfinished work state: '))
    assert payload['unfinishedJobs'] == [{
        'id': str(job_id),
        'kind': 'video',
        'status': 'running',
        'phase': 'poll',
        'specId': str(spec_id),
        'originItemId': None,
        'externalTaskId': 'task-123',
    }]
    assert payload['specs'] == [{
        'id': str(spec_id),
        'kind': 'video',
        'purpose': 'generation',
        'modelConfigId': str(spec.modelConfigId),
        'prompt': 'make a clip',
        'currentResultId': None,
    }]
    assert payload['eventCursor'] == payload['changeCursor'] == 42
    assert selection.stats['layers']['state']['bytes'] > 0


def test_budget_degrades_tool_receipts_then_shrinks_recent_turns(tmp_path):
    history = []
    for index in range(8):
        history.append(message('user', f'request {index} ' + 'u' * 300))
        tools = [{
            'id': f'tool-{index}',
            'name': 'generate',
            'status': 'complete',
            'result': 'R' * 3000 if index == 7 else 'ok',
        }]
        history.append(message('assistant', f'reply {index} ' + 'a' * 300, tools=tools))
    history.append(message('user', 'current question ' + 'q' * 50))

    full = select_context(history, snapshot=empty_snapshot(), assets={}, directory=tmp_path,
                          preferences=None, runtime='deepseek', budget=1_000_000)
    folded = select_context(history, snapshot=empty_snapshot(), assets={}, directory=tmp_path,
                            preferences=None, runtime='deepseek',
                            budget=full.stats['totalBytes'] - 1000)
    assert folded.stats['strategy'] == 'folded_tools'
    assert folded.stats['degradation'] == ['folded_tools']
    assert 'Tool receipts:' not in '\n'.join(item['content'] for item in folded.messages)
    assert 'Execution summary:' in '\n'.join(item['content'] for item in folded.messages)

    shrunk = select_context(history, snapshot=empty_snapshot(), assets={}, directory=tmp_path,
                            preferences=None, runtime='deepseek',
                            budget=folded.stats['totalBytes'] - 500)
    assert shrunk.stats['strategy'] == 'shrunk_recent'
    assert shrunk.stats['recentTurns'] == 2
    assert shrunk.stats['summaryTurns'] == 6
    assert shrunk.stats['degradation'][:2] == ['folded_tools', 'shrunk_recent']
    assert shrunk.summary_ref['turnCount'] == 6
    assert shrunk.summary_changed is True


def test_a_prior_summary_from_a_removed_turn_is_not_reused(tmp_path):
    prior = {
        'id': 'stale',
        'version': 1,
        'throughTurnId': 'missing-turn',
        'turnCount': 9,
        'sections': {'Goal': ['STALE GOAL']},
    }
    selection = select_context(
        [message('user', 'fresh start', message_id='current')],
        snapshot=empty_snapshot(),
        assets={},
        directory=tmp_path,
        preferences=None,
        runtime='deepseek',
        budget=100_000,
        prior_summaries=[prior],
    )
    assert selection.summary is None
    assert selection.summary_ref is None
    assert selection.stats['strategy'] == 'full'
    assert 'STALE GOAL' not in '\n'.join(item['content'] for item in selection.messages)


def test_budget_compresses_the_rolling_summary_before_failing(tmp_path):
    prior = {
        'id': 'prior',
        'version': 1,
        'throughTurnId': None,
        'turnCount': 10,
        'sections': {'Goal': ['G' * 10_000]},
    }
    history = [message('user', 'current', message_id='current')]
    selection = select_context(
        history,
        snapshot=empty_snapshot(),
        assets={},
        directory=tmp_path,
        preferences=None,
        runtime='deepseek',
        budget=1200 + SYSTEM_BYTES,
        prior_summaries=[prior],
    )
    assert selection.stats['strategy'] == 'compressed_summary'
    assert selection.stats['degradation'] == ['compressed_summary']
    assert selection.messages[0]['role'] == 'system'
    assert selection.messages[0]['content'].startswith('Rolling summary checkpoint:')
    assert selection.messages[0]['content'].endswith('…')
    assert selection.stats['totalBytes'] + selection.stats['reserve'] <= selection.stats['limit']

    too_small = select_context(
        history,
        snapshot=empty_snapshot(),
        assets={},
        directory=tmp_path,
        preferences=None,
        runtime='deepseek',
        budget=5000 + SYSTEM_BYTES,
        prior_summaries=[prior],
    )
    with pytest.raises(ContextBudgetError) as caught:
        select_context(
            history,
            snapshot=empty_snapshot(),
            assets={},
            directory=tmp_path,
            preferences=None,
            runtime='deepseek',
            budget=10,
            prior_summaries=[prior],
        )
    failure = caught.value
    assert failure.code == 'context_budget_overhead_exceeded'
    assert '提高请求预算' in str(failure)
    assert '精简当前消息' not in str(failure)
    assert failure.stats['strategy'] == 'budget_exceeded'
    assert failure.stats['layers']['current']['tokens'] > 0
    assert failure.stats['layerOrder'] == list(LAYER_ORDER)
    assert too_small.stats['strategy'] == 'compressed_summary'


def test_degraded_prior_summary_inside_recent_window_does_not_duplicate_turns(tmp_path):
    history = []
    for index in range(8):
        history.append(message('user', f'older request {index} ' + 'u' * 300,
                               message_id=f'older-{index}'))
        history.append(message('assistant', f'older reply {index} ' + 'a' * 300))
    history.append(message('user', 'first current ' + 'c' * 100, message_id='first-current'))
    full = select_context(history, snapshot=empty_snapshot(), assets={}, directory=tmp_path,
                          preferences=None, runtime='deepseek', budget=1_000_000)
    degraded = None
    for budget in range(full.stats['totalBytes'], 1000, -100):
        candidate = select_context(history, snapshot=empty_snapshot(), assets={}, directory=tmp_path,
                                   preferences=None, runtime='deepseek', budget=budget)
        if candidate.stats['strategy'] == 'shrunk_recent' and candidate.stats['recentTurns'] == 2:
            degraded = candidate
            break
    assert degraded is not None
    assert degraded.summary_ref['throughTurnId'] == 'older-5'
    assert degraded.summary_ref['turnCount'] == 6
    prior_summaries = [degraded.summary]
    history.extend([
        message('assistant', 'reply to first current'),
        message('user', 'second current', message_id='second-current'),
    ])

    selection = select_context(
        history,
        snapshot=empty_snapshot(),
        assets={},
        directory=tmp_path,
        preferences=None,
        runtime='deepseek',
        budget=100_000,
        prior_summaries=prior_summaries,
    )
    assert selection.stats['strategy'] == 'summary'
    assert selection.stats['summaryTurns'] == 6
    assert selection.stats['omittedTurns'] == 6
    assert selection.stats['recentTurns'] == 3
    assert selection.summary_ref == {
        'id': degraded.summary['id'],
        'throughTurnId': 'older-5',
        'turnCount': 6,
    }
    summary_text = selection.messages[0]['content']
    recent_text = '\n'.join(item['content'] for item in selection.messages[1:])
    assert 'older request 5' in summary_text
    assert 'older request 5' not in recent_text
    assert recent_text.count('older request 6') == 1
    assert recent_text.count('older request 7') == 1


@pytest.mark.parametrize('limit, expected_length', [(0, 0), (1, 1), (2, 2), (3, 3), (4, 4)])
def test_unique_append_respects_small_section_limits(limit, expected_length):
    merged = _unique_append(['a', 'b'], ['c', 'd', 'e', 'f'], limit)
    assert len(merged) == expected_length
    assert len(set(merged)) == len(merged)
    if expected_length >= 2:
        assert merged[-1] == 'f'
    if limit in {1, 2, 3}:
        assert any('earlier entries omitted' in line for line in merged)

def test_decisions_are_rendered_with_questions_and_completed_answers(tmp_path):
    decision = {
        'requestId': 'req-1',
        'status': 'completed',
        'questions': [{'id': 'duration', 'question': 'How long?'}],
        'answers': [{'questionId': 'duration', 'source': 'custom', 'customText': '12 seconds'}],
    }
    history = [
        message('user', 'Make a video', message_id='user-1'),
        message('assistant', 'How long should it be?', message_id='reply-1'),
        message('user', 'Use 12 seconds', message_id='current'),
    ]
    selection = select_context(
        history,
        snapshot=empty_snapshot(),
        assets={},
        directory=tmp_path,
        preferences=None,
        runtime='deepseek',
        budget=100_000,
        decisions_by_message={'reply-1': decision},
    )
    contents = [item['content'] for item in selection.messages]
    rendered = '\n'.join(contents)
    assert 'Asked user decision (req-1): [{"id": "duration", "question": "How long?"}]' in rendered
    assert 'Previous answers to decision (req-1):' in rendered
    assert '"customText": "12 seconds"' in rendered
    assistant_index = next(index for index, content in enumerate(contents)
                           if 'Asked user decision (req-1)' in content)
    assert contents[assistant_index + 1].startswith('Previous answers to decision (req-1):')


def test_continuation_segment_block_keeps_original_request_and_preferences_on_current(tmp_path):
    task = {
        'taskId': 'task-1',
        'latestTurnId': 'task-1',
        'mode': 'ask',
        'planRevision': 1,
        'plan': {'summary': 'Draft', 'steps': []},
        'acceptedReceipts': [],
    }
    decision = {
        'requestId': 'req-1',
        'continuationId': 'continuation-1',
        'questions': [],
        'answers': [],
    }
    history = [
        message('user', 'Original plan request', message_id='task-1'),
        message('assistant', 'Waiting for your answer', message_id='reply-1'),
    ]
    selection = select_context(
        history,
        snapshot=empty_snapshot(),
        assets={},
        directory=tmp_path,
        preferences={'video': 'model-v'},
        runtime='deepseek',
        budget=100_000,
        current_segment={'kind': 'continuation', 'task': task, 'decision': decision},
        reference_message={},
    )
    assert selection.messages[-1]['role'] == 'user'
    current = selection.messages[-1]['content']
    assert 'ask_user_answer_continuation' in current
    assert 'Original request for this task:\nOriginal plan request' in current
    assert 'User model preferences for this turn:' in current
    assert sum('User model preferences' in item['content'] for item in selection.messages) == 1
    assert selection.stats['recentTurns'] == 1


def test_prior_summary_revalidates_frozen_references_into_tombstones(tmp_path):
    asset = Asset(name='summarized.png')
    history = [
        message('user', 'use summarized asset', message_id='turn-0', assets=[attachment(asset)]),
        message('assistant', 'done 0', message_id='reply-0'),
        message('user', 'turn 1', message_id='turn-1'),
        message('assistant', 'done 1', message_id='reply-1'),
        message('user', 'turn 2', message_id='turn-2'),
        message('assistant', 'done 2', message_id='reply-2'),
        message('user', 'turn 3', message_id='turn-3'),
        message('assistant', 'done 3', message_id='reply-3'),
        message('user', 'turn 4', message_id='turn-4'),
        message('assistant', 'done 4', message_id='reply-4'),
        message('user', 'current', message_id='current'),
    ]
    first = select_context(
        history, snapshot=empty_snapshot(), assets={str(asset.id): asset},
        directory=tmp_path, preferences=None, runtime='deepseek', budget=100_000)
    assert first.summary is not None
    assert first.summary_ref['throughTurnId'] == 'turn-0'
    assert first.stats['tombstones'] == 0
    assert 'tombstone' not in first.messages[0]['content']

    extended = history[:-1] + [
        message('assistant', 'reply to current'),
        message('user', 'after delete', message_id='after-delete'),
    ]
    second = select_context(
        extended, snapshot=empty_snapshot(), assets={}, directory=tmp_path,
        preferences=None, runtime='deepseek', budget=100_000,
        prior_summaries=[first.summary])
    summary_text = second.messages[0]['content']
    assert 'tombstone' in summary_text
    assert 'asset_missing' in summary_text
    assert asset.name in summary_text
    assert second.stats['tombstones'] >= 1
    assert second.summary_changed is True



def test_summary_reference_ledger_keeps_same_name_identity_and_decision_answers(tmp_path):
    first = Asset(name='shot.png')
    second = Asset(name='shot.png', fingerprint='sha256:' + 'b' * 64)
    decision = {
        'requestId': 'req-1',
        'status': 'completed',
        'questions': [{'id': 'duration', 'question': 'How long?'}],
        'answers': [{'questionId': 'duration', 'source': 'custom', 'customText': '12 seconds'}],
    }
    decisions = {'reply-0': decision}

    def turn(index, assets=None):
        return [
            message('user', f'turn {index}', message_id=f'user-{index}', assets=assets or []),
            message('assistant', f'done {index}', message_id=f'reply-{index}'),
        ]

    history = []
    for index in range(5):
        history.extend(turn(index, [attachment(first), attachment(second)] if index == 0 else None))
    history.append(message('user', 'current', message_id='current'))
    first_selection = select_context(
        history, snapshot=empty_snapshot(), assets={str(first.id): first, str(second.id): second},
        directory=tmp_path, preferences=None, runtime='deepseek', budget=100_000,
        decisions_by_message=decisions)
    assert first_selection.summary is not None
    summary_text = _summary_text(first_selection.summary)
    assert 'decision req-1:' in summary_text
    assert '12 seconds' in summary_text
    ledger = [json.loads(line) for line in
              first_selection.summary['sections']['Reference Ledger'].splitlines()]
    assert {entry['assetId'] for entry in ledger} == {str(first.id), str(second.id)}
    assert {entry['status'] for entry in ledger} == {'live'}
    assert all(entry['name'] == 'shot.png' and entry['path'] for entry in ledger)

    extended = history + [
        message('assistant', 'reply current'),
        message('user', 'reuse first', message_id='reuse', assets=[attachment(first)]),
    ]
    second_selection = select_context(
        extended, snapshot=empty_snapshot(), assets={str(first.id): first, str(second.id): second},
        directory=tmp_path, preferences=None, runtime='deepseek', budget=100_000,
        prior_summaries=[first_selection.summary], decisions_by_message=decisions)
    ledger = [json.loads(line) for line in
              second_selection.summary['sections']['Reference Ledger'].splitlines()]
    assert {entry['assetId'] for entry in ledger} == {str(first.id), str(second.id)}
    assert {entry['status'] for entry in ledger} == {'live'}
    assert '12 seconds' in _summary_text(second_selection.summary)

    after_delete = extended + [
        message('assistant', 'reply reuse'),
        message('user', 'after delete', message_id='after-delete'),
    ]
    third_selection = select_context(
        after_delete, snapshot=empty_snapshot(), assets={str(first.id): first}, directory=tmp_path,
        preferences=None, runtime='deepseek', budget=100_000,
        prior_summaries=[second_selection.summary], decisions_by_message=decisions)
    ledger = {entry['assetId']: entry for entry in (json.loads(line) for line in
              third_selection.summary['sections']['Reference Ledger'].splitlines())}
    assert ledger[str(first.id)]['status'] == 'live'
    assert ledger[str(second.id)]['status'] == 'tombstone'
    assert ledger[str(second.id)]['reason'] == 'asset_missing'
    text = third_selection.messages[0]['content']
    assert f'tombstone shot.png [{second.id}]: asset_missing' in text
    assert f'tombstone shot.png [{first.id}]' not in text

    changed_first = Asset(asset_id=first.id, revision=2, fingerprint='sha256:' + 'c' * 64, name='shot.png')
    after_change = after_delete + [
        message('assistant', 'reply delete'),
        message('user', 'after change', message_id='after-change'),
    ]
    fourth_selection = select_context(
        after_change, snapshot=empty_snapshot(), assets={str(changed_first.id): changed_first},
        directory=tmp_path, preferences=None, runtime='deepseek', budget=100_000,
        prior_summaries=[third_selection.summary], decisions_by_message=decisions)
    ledger = {entry['assetId']: entry for entry in (json.loads(line) for line in
              fourth_selection.summary['sections']['Reference Ledger'].splitlines())}
    assert ledger[str(first.id)]['status'] == 'tombstone'
    assert ledger[str(first.id)]['reason'] == 'fingerprint_mismatch'
    assert ledger[str(second.id)]['status'] == 'tombstone'
    assert ledger[str(second.id)]['reason'] == 'asset_missing'
    text = fourth_selection.messages[0]['content']
    assert f'tombstone shot.png [{first.id}]: fingerprint_mismatch' in text
    assert f'tombstone shot.png [{second.id}]: asset_missing' in text


@pytest.mark.parametrize('change', ['revision', 'decision', 'receipt'])
def test_covered_turn_change_invalidates_persisted_summary_basis(tmp_path, change):
    asset = Asset(name='basis.png')
    decision = {
        'requestId': 'req-basis',
        'status': 'completed',
        'questions': [{'id': 'q', 'question': 'Which?'}],
        'answers': [{'questionId': 'q', 'source': 'custom', 'customText': 'OLD-ANSWER'}],
    }
    old = 'OLD-REQUEST'
    new = 'NEW-REQUEST'

    def history(request_text, decision_text, receipt_text):
        first_reply = message('assistant', 'done 0', message_id='reply-0', tools=[{
            'id': 'call-0', 'name': 'opendirector generation submit', 'status': 'complete',
            'result': receipt_text,
        }])
        items = [
            message('user', request_text, message_id='user-0', assets=[attachment(asset)]),
            first_reply,
        ]
        for index in range(1, 5):
            items.extend([
                message('user', f'turn {index}', message_id=f'user-{index}'),
                message('assistant', f'done {index}', message_id=f'reply-{index}'),
            ])
        items.append(message('user', 'current', message_id='current'))
        return items

    base = history(old, 'OLD-ANSWER', 'OLD-RECEIPT')
    base_decisions = {'reply-0': decision}
    first = select_context(
        base, snapshot=empty_snapshot(), assets={str(asset.id): asset}, directory=tmp_path,
        preferences=None, runtime='deepseek', budget=100_000, decisions_by_message=base_decisions)
    assert first.summary is not None
    assert old in _summary_text(first.summary)

    request_text, receipt_text = old, 'OLD-RECEIPT'
    decisions = base_decisions
    if change == 'revision':
        request_text = new
    elif change == 'decision':
        decisions = {'reply-0': {**decision, 'answers': [
            {'questionId': 'q', 'source': 'custom', 'customText': 'NEW-ANSWER'}]}}
    else:
        receipt_text = 'NEW-RECEIPT'
    changed = history(request_text, 'unused', receipt_text)
    second = select_context(
        changed, snapshot=empty_snapshot(), assets={str(asset.id): asset}, directory=tmp_path,
        preferences=None, runtime='deepseek', budget=100_000, prior_summaries=[first.summary],
        decisions_by_message=decisions)
    assert second.rebuild is True
    assert second.summary_changed is True
    rendered = _summary_text(second.summary)
    if change == 'revision':
        assert new in rendered and old not in rendered
    elif change == 'decision':
        assert 'NEW-ANSWER' in rendered and 'OLD-ANSWER' not in rendered
    else:
        assert 'NEW-RECEIPT' in rendered and 'OLD-RECEIPT' not in rendered


def test_system_instruction_bytes_are_admitted_against_the_context_budget(tmp_path):
    history = [message('user', 'small')]
    probe = select_context(
        history, snapshot=empty_snapshot(), assets={}, directory=tmp_path, preferences=None,
        runtime='deepseek', budget=100_000)
    assert probe.stats['systemBytes'] == SYSTEM_BYTES
    assert probe.stats['totalBytes'] == probe.stats['bytes'] + SYSTEM_BYTES
    budget = probe.stats['bytes'] + SYSTEM_BYTES
    with pytest.raises(ContextBudgetError) as failure:
        select_context(
            history, snapshot=empty_snapshot(), assets={}, directory=tmp_path, preferences=None,
            runtime='deepseek', budget=budget - 1)
    assert failure.value.stats['systemBytes'] == SYSTEM_BYTES
    assert failure.value.stats['totalBytes'] == budget
    fits = select_context(
        history, snapshot=empty_snapshot(), assets={}, directory=tmp_path, preferences=None,
        runtime='deepseek', budget=budget)
    assert fits.stats['totalBytes'] == budget
    assert fits.stats['limit'] == budget

def test_segment_task_inputs_report_reference_layer_and_tombstones(tmp_path):
    asset = Asset(name='missing.png')
    task = {
        'taskId': 'task-1',
        'latestTurnId': 'task-1',
        'mode': 'ask',
        'planRevision': 1,
        'plan': {'summary': 'Draft', 'steps': []},
        'acceptedReceipts': [],
    }
    decision = {
        'requestId': 'req-1',
        'continuationId': 'continuation-1',
        'questions': [],
        'answers': [],
    }
    reference = {
        'id': 'reference-1',
        'role': 'user',
        'text': 'use it',
        'turnReferences': [{'id': str(uuid4()), 'name': asset.name, 'asset': frozen(asset)}],
    }
    selection = select_context(
        [
            message('user', 'Original plan request', message_id='task-1'),
            message('assistant', 'Waiting for your answer', message_id='reply-1'),
        ],
        snapshot=empty_snapshot(), assets={}, directory=tmp_path,
        preferences=None, runtime='deepseek', budget=100_000,
        current_segment={'kind': 'continuation', 'task': task, 'decision': decision},
        reference_message=reference,
    )
    current = selection.messages[-1]['content']
    assert 'Current task inputs:' in current
    assert 'asset_missing' in current
    assert selection.stats['tombstones'] == 1
    assert selection.stats['layers']['references']['bytes'] > 0
    assert selection.stats['layers']['current']['bytes'] < len(current.encode('utf-8'))


def test_dropped_summary_with_state_keeps_omitted_notice_and_never_reports_summary(tmp_path):
    spec = SimpleNamespace(
        id=uuid4(), kind='video', purpose='generation',
        modelConfigId=uuid4(), prompt='make a clip', currentResultId=None)
    snapshot = SimpleNamespace(jobs=[], generationSpecs=[spec], eventCursor=42)
    history = [
        message('user', 'old request', message_id='old-0'),
        message('assistant', 'old reply'),
        message('user', 'current', message_id='current'),
    ]
    prior = {
        'id': 'prior',
        'version': 2,
        'basis': _summary_basis([history[:2]]),
        'throughTurnId': 'old-0',
        'turnCount': 1,
        'sections': {'Goal': ['G' * 10_000]},
    }
    degraded = None
    for budget in range(1500 + SYSTEM_BYTES, 100, -25):
        try:
            candidate = select_context(
                history, snapshot=snapshot, assets={}, directory=tmp_path,
                preferences=None, runtime='deepseek', budget=budget,
                prior_summaries=[prior])
        except ContextBudgetError:
            continue
        if 'dropped_summary' in candidate.stats['degradation']:
            degraded = candidate
            break
    assert degraded is not None
    assert degraded.summary is None
    assert degraded.stats['strategy'] != 'summary'
    assert degraded.stats['degradation'][-1] == 'dropped_summary' or 'dropped_summary' in degraded.stats['degradation']
    assert degraded.messages[-1]['role'] == 'user'
    if len(degraded.messages) > 1:
        assert degraded.messages[0]['role'] == 'system'
        assert degraded.messages[0]['content'].startswith('Unfinished work state: ')
    assert 'Earlier 1 turn omitted' in degraded.messages[-1]['content']


def test_context_fingerprint_ignores_per_turn_preferences_suffix(tmp_path):
    history = [
        message('user', 'first'),
        message('assistant', 'reply'),
        message('user', 'current request', message_id='current'),
    ]
    common = dict(snapshot=empty_snapshot(), assets={}, directory=tmp_path,
                  runtime='deepseek', budget=100_000)
    base = select_context(history, preferences=None, **common)
    with_preferences = select_context(history, preferences={'image': 'model-b'}, **common)
    assert with_preferences.messages[-1]['content'] != base.messages[-1]['content']
    assert 'User model preferences' in with_preferences.messages[-1]['content']
    assert with_preferences.context_fingerprint == base.context_fingerprint
    changed = select_context(
        [*history[:-1], message('user', 'changed request', message_id='current')],
        preferences={'image': 'model-b'}, **common)
    assert changed.context_fingerprint != with_preferences.context_fingerprint


def test_context_fingerprint_changes_when_prior_tool_receipts_fold(tmp_path):
    tools = [{'id': 'tool-1', 'name': 'generate', 'status': 'complete', 'result': 'done'}]
    first_reply = [
        message('user', 'first'),
        message('assistant', 'reply', tools=tools),
    ]
    second_reply = [
        *first_reply,
        message('user', 'second'),
        message('assistant', 'reply again', tools=tools),
    ]
    common = dict(snapshot=empty_snapshot(), assets={}, directory=tmp_path,
                  runtime='deepseek', budget=100_000, preferences=None)
    first = select_context([*first_reply, message('user', 'second')], **common)
    second = select_context([*second_reply, message('user', 'third')], **common)
    first_text = '\n'.join(item['content'] for item in first.messages)
    second_text = '\n'.join(item['content'] for item in second.messages)
    assert 'Tool receipts:' in first_text
    assert 'Execution summary:' not in first_text
    assert 'Execution summary:' in second_text
    assert first.context_fingerprint != second.context_fingerprint


def test_summary_text_limit_is_measured_in_utf8_bytes():
    text = _summary_text({'sections': {'Goal': ['汉' * 400]}}, limit=600)
    assert len(text.encode('utf-8')) <= 600
    assert text.endswith('…')
    assert '汉' * 170 in text


def test_issue_581_context_selector_acceptance_receipt():
    root = Path(__file__).resolve().parents[3]
    path = root / 'scripts' / 'check_context_selector_acceptance.py'
    spec = importlib.util.spec_from_file_location('check_context_selector_acceptance', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    receipt = module.build_receipt()
    stored = json.loads(
        (root / 'docs' / 'development' / 'issue-581-acceptance.json').read_text(encoding='utf-8')
    )
    assert stored == receipt
    assert list(receipt['scenarios']) == [
        'budget-15000',
        'budget-4000',
        'budget-3500',
        'budget-2800',
    ]
    assert all(item['withinBudget'] for item in receipt['scenarios'].values())
    assert receipt['scenarios']['budget-15000']['strategy'] == 'summary'
    assert receipt['scenarios']['budget-4000']['strategy'] == 'folded_tools'
    assert receipt['scenarios']['budget-3500']['strategy'] == 'shrunk_recent'
    assert receipt['scenarios']['budget-2800']['strategy'] == 'compressed_summary'
    assert receipt['scenarios']['budget-15000']['retainedTurns'] == 4
    assert receipt['scenarios']['budget-3500']['retainedTurns'] == 3
    assert receipt['scenarios']['budget-2800']['retainedTurns'] == 0
    assert receipt['scenarios']['budget-3500']['degradation'] == [
        'folded_tools',
        'shrunk_recent',
    ]
    assert receipt['scenarios']['budget-2800']['degradation'] == [
        'folded_tools',
        'shrunk_recent',
        'compressed_summary',
    ]
    summary_ids = {
        (item['summaryRef']['throughTurnId'], item['summaryRef']['id'])
        for item in receipt['scenarios'].values()
    }
    assert len(summary_ids) == len({turn for turn, _ in summary_ids}) == 3
