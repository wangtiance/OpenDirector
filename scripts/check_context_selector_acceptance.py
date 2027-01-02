#!/usr/bin/env python3
import argparse
from hashlib import sha256
import json
from pathlib import Path
import sys
from types import SimpleNamespace
from uuid import UUID

HERE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(HERE / 'packages/core/src'), str(HERE / 'apps/api/src')]

from opendirector.agent.context_selector import select_context
from opendirector.agent.tools import runtime_instructions

CONVERSATION_ID = UUID('00000000-0000-4000-8000-000000000581')
BUDGETS = (15000, 4000, 3500, 2800)
SYSTEM_BYTES = len(runtime_instructions('deepseek').encode('utf-8'))


def _digest(value) -> str:
    payload = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return 'sha256:' + sha256(payload).hexdigest()


def build_history():
    history = []
    for index in range(200):
        history.append({
            'id': f'user-{index:03d}',
            'role': 'user',
            'text': f'turn {index} remember task {index}',
            'status': 'complete',
        })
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
        history.append({
            'id': f'reply-{index:03d}',
            'role': 'assistant',
            'text': f'done {index}',
            'status': 'complete',
            'tools': tools,
        })
    history.append({
        'id': 'current',
        'role': 'user',
        'text': 'what did the last call return?',
        'status': 'complete',
    })
    return history


def _snapshot():
    return SimpleNamespace(jobs=(), generationSpecs=(), eventCursor=7)


def _context(history, budget):
    return select_context(
        history,
        snapshot=_snapshot(),
        assets={},
        directory=None,
        preferences={'agent': 'model-a'},
        runtime='deepseek',
        budget=budget + SYSTEM_BYTES,
        conversation_id=CONVERSATION_ID,
    )


def _message_rows(messages):
    rows = []
    for message in messages:
        content = message.get('content') or ''
        rows.append({
            'role': message.get('role'),
            'bytes': len(content.encode('utf-8')),
            'digest': _digest(content),
        })
    return rows


def build_receipt():
    history = build_history()
    historical = [message for message in history[:-1] if message['role'] == 'user']
    scenarios = {}
    for budget in BUDGETS:
        selection = _context(history, budget)
        stats = selection.stats
        retained = stats['recentTurns']
        retained_users = [message['id'] for message in historical[-retained:]] if retained else []
        scenarios[f'budget-{budget}'] = {
            'budget': budget,
            'messageBudget': budget,
            'strategy': stats['strategy'],
            'degradation': stats['degradation'],
            'bytes': stats['bytes'],
            'systemBytes': stats['systemBytes'],
            'totalBytes': stats['totalBytes'],
            'reserve': stats['reserve'],
            'limit': stats['limit'],
            'withinBudget': stats['totalBytes'] + stats['reserve'] <= stats['limit'],
            'tokensEstimate': stats['tokensEstimate'],
            'retainedTurns': retained,
            'summaryTurns': stats['summaryTurns'],
            'omittedTurns': stats['omittedTurns'],
            'retainedUserIds': retained_users,
            'summaryRef': selection.summary_ref,
            'summaryDigest': _digest(selection.summary) if selection.summary else None,
            'rebuild': selection.rebuild,
            'messages': _message_rows(selection.messages),
            'messagesDigest': _digest(selection.messages),
            'layers': stats['layers'],
            'layerOrder': stats['layerOrder'],
        }
    return {
        'schemaVersion': 1,
        'scenario': 'issue-581-context-selector-acceptance',
        'inputs': {
            'conversationId': str(CONVERSATION_ID),
            'historyTurns': len(historical),
            'historyDigest': _digest(history),
            'preferences': {'agent': 'model-a'},
            'runtime': 'deepseek',
            'snapshot': {'jobs': [], 'generationSpecs': [], 'eventCursor': 7},
            'assets': {},
            'runtimeInstructionsBytes': SYSTEM_BYTES,
            'budgets': list(BUDGETS),
        },
        'scenarios': scenarios,
    }


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--receipt', type=Path)
    args = parser.parse_args(argv)
    receipt = build_receipt()
    text = json.dumps(receipt, ensure_ascii=False, indent=2, sort_keys=True) + '\n'
    if args.receipt:
        args.receipt.write_text(text, encoding='utf-8')
    print(text, end='')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
