"""Shared input contract for SDK, CLI and service-backed runtimes."""
import json
from functools import lru_cache
from hashlib import sha256
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal
from uuid import UUID

from pydantic import JsonValue

from opendirector.agent.attachments import ImageAttachment
from opendirector.agent.references import TurnReference
from opendirector.domain.agent_runtime import RuntimeId, StructuredImageCapability
from opendirector.infrastructure.local_projects import write_json

AgentEvent = dict[str, JsonValue]


def context_digest(messages: list[dict]) -> str:
    payload = json.dumps(messages, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return 'sha256:' + sha256(payload).hexdigest()


def text_digest(value: str | None) -> str | None:
    if value is None:
        return None
    return 'sha256:' + sha256(value.encode('utf-8')).hexdigest()


def _session_fingerprints(history: list[dict], resume_end: int,
                          conversation_id: UUID | None) -> tuple[dict, dict]:
    digest = sha256()
    resume_hash = None
    resume_count = 0
    resume_user = None
    total_count = 0
    total_user = None
    for index, message in enumerate(history):
        if index == resume_end:
            resume_hash = 'sha256:' + digest.hexdigest()
            resume_count, resume_user = total_count, total_user
        if (isinstance(message, dict) and message.get('role') == 'user'
                and message.get('status') not in {'queued', 'cancelled', 'streaming'}):
            total_count += 1
            total_user = message
        encoded = json.dumps(message, ensure_ascii=False, sort_keys=True,
                             separators=(',', ':'), default=str).encode('utf-8')
        digest.update(len(encoded).to_bytes(8, 'big'))
        digest.update(encoded)
    if resume_end == len(history):
        resume_hash = 'sha256:' + digest.hexdigest()
        resume_count, resume_user = total_count, total_user
    identity = str(conversation_id) if conversation_id is not None else None
    current = {
        'conversationId': identity,
        'lastUserMessageId': (str(total_user.get('id'))
                              if total_user and total_user.get('id') is not None else None),
        'turnCount': total_count,
        'messageCount': len(history),
        'historyHash': 'sha256:' + digest.hexdigest(),
    }
    resume = {
        'conversationId': identity,
        'lastUserMessageId': (str(resume_user.get('id'))
                              if resume_user and resume_user.get('id') is not None else None),
        'turnCount': resume_count,
        'messageCount': resume_end,
        'historyHash': resume_hash,
    }
    return current, resume


def session_fingerprints(history: list[dict], conversation_id: UUID | None, *,
                         segment: bool = False) -> tuple[dict | None, dict | None]:
    if not history:
        return None, None
    resume_end = len(history) if segment else len(history) - 1
    if resume_end > 0:
        previous = history[resume_end - 1]
        if (isinstance(previous, dict) and previous.get('role') == 'assistant'
                and previous.get('status') == 'complete'):
            resume_end -= 1
    return _session_fingerprints(history, resume_end, conversation_id)


@lru_cache(maxsize=1)
def _tool_surface_digest() -> str:
    from opendirector.agent.tools import tools
    payload = json.dumps(tools(), sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    return 'sha256:' + sha256(payload).hexdigest()


@lru_cache(maxsize=None)
def _runtime_instructions_digest(runtime: str) -> str:
    from opendirector.agent.tools import runtime_instructions
    return 'sha256:' + sha256(runtime_instructions(runtime).encode('utf-8')).hexdigest()


@dataclass(kw_only=True)
class RunContext:
    runtime: RuntimeId
    project_id: UUID
    turn_id: UUID
    session: str
    directory: Path
    config: dict[str, JsonValue] | None
    messages: list[dict[str, JsonValue]]
    selected_skills: list[str]
    model_selections: dict[str, str | None] = field(default_factory=dict)
    automatic_image_selection: bool = False
    turn_references: tuple[TurnReference, ...] = ()
    earlier_references: tuple[TurnReference, ...] = ()
    conversation_id: UUID | None = None
    config_fingerprint: str | None = None
    memory_fingerprint: str | None = None
    context_fingerprint: str | None = None
    session_fingerprint: dict | None = None
    resume_fingerprint: dict | None = None
    image_capability: StructuredImageCapability | None = None
    image_attachments: tuple[ImageAttachment, ...] = ()
    observation_audit: list[dict] = field(default_factory=list)
    runtime_root: Path | None = None
    thinking: str = 'auto'
    runtime_model: str | None = None
    skills: list[dict[str, str]] = field(default_factory=list)
    mode: Literal['auto', 'ask'] = 'auto'
    task_id: UUID | None = None
    task_stage: str = 'running'
    current_plan: dict[str, JsonValue] | None = None
    rebuild_native_context: bool = False
    context_summary: str | None = None
    context_state: str | None = None
    on_dispatched: Callable[[], Awaitable[None]] | None = field(default=None, repr=False, compare=False)
    # Changed editor versions acknowledged by business tools during this turn.
    edited_documents: dict[str, int] = field(default_factory=dict)

    def native_session_path(self) -> Path | None:
        if self.conversation_id is None:
            return None
        return self.directory / 'agent-runs' / f'{self.runtime}-sessions' / str(self.conversation_id)

    def work_directory(self, turn_id: UUID | None = None) -> Path:
        turn = turn_id or self.turn_id
        if self.runtime_root is None:
            return (self.directory / 'agent-runs' / str(turn) / 'work').resolve()
        return (self.runtime_root / str(self.project_id) / str(turn) / 'work').resolve()

    def legacy_work_directory(self, turn_id: UUID) -> Path:
        return (self.directory / 'agent-runs' / str(turn_id) / 'work').resolve()

    def native_selection(self, selection: dict) -> dict:
        selected = sorted({str(item) for item in (self.selected_skills or ())})
        catalog = []
        for item in self.skills or ():
            if not isinstance(item, Mapping) or item.get('name') is None:
                continue
            row = {'name': str(item['name'])}
            for key in ('source', 'filePath'):
                if item.get(key) is not None:
                    row[key] = str(item[key])
            catalog.append(row)
        skill_rows = []
        for name in selected:
            entry = next((item for item in self.skills or ()
                          if isinstance(item, Mapping) and str(item.get('name')) == name), None)
            fingerprint = None
            if entry and entry.get('filePath'):
                try:
                    fingerprint = 'sha256:' + sha256(Path(str(entry['filePath'])).read_bytes()).hexdigest()
                except OSError:
                    fingerprint = None
            skill_rows.append({'name': name, 'fingerprint': fingerprint})
        surface = {
            'runtime': self.runtime,
            'instructions': _runtime_instructions_digest(self.runtime),
            'tools': _tool_surface_digest(),
            'availableSkills': sorted(catalog, key=lambda row: (row['name'], row.get('filePath', ''), row.get('source', ''))),
            'selectedSkills': skill_rows,
        }
        encoded = json.dumps(surface, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
        return {**selection, 'surface': 'sha256:' + sha256(encoded).hexdigest()}

    def native_session(self, selection: dict) -> dict | None:
        if self.rebuild_native_context:
            return None
        directory = self.native_session_path()
        if directory is None or not (directory / 'session.json').is_file():
            return None
        saved = json.loads((directory / 'session.json').read_text(encoding='utf-8'))
        if (
            saved.get('selection') != selection
            or 'memoryFingerprint' not in saved
            or saved.get('memoryFingerprint') != self.memory_fingerprint
            or not isinstance(saved.get('contextFingerprint'), str)
        ):
            return None
        validated = False
        if saved.get('fingerprint') is not None:
            if self.resume_fingerprint is None or saved['fingerprint'] != self.resume_fingerprint:
                return None
            validated = True
        if (
            saved.get('messages') == len(self.messages) - 1
            and saved['contextFingerprint'] == context_digest(self.messages[:saved['messages'] - 1])
        ):
            return {**saved, 'resumeMode': 'append'}
        if not validated:
            return None
        if 'summaryDigest' not in saved or 'stateDigest' not in saved:
            return None
        return {**saved, 'resumeMode': 'delta'}

    def resume_messages(self, saved: dict | None) -> list[dict]:
        if not saved or saved.get('resumeMode') != 'delta':
            return self.messages[-1:]
        delta = []
        current_state = text_digest(self.context_state)
        if saved.get('stateDigest') != current_state:
            delta.append({'role': 'system', 'content': self.context_state
                          if self.context_state is not None else 'Unfinished work state: none'})
        current_summary = text_digest(self.context_summary)
        if saved.get('summaryDigest') != current_summary:
            delta.append({'role': 'system', 'content': self.context_summary
                          if self.context_summary is not None else 'Rolling summary checkpoint: none'})
        delta.append(self.messages[-1])
        return delta

    def native_session_directory(self) -> Path | None:
        directory = self.native_session_path()
        if directory is None or not (directory / 'session.json').is_file():
            return None
        saved = json.loads((directory / 'session.json').read_text(encoding='utf-8'))
        if saved.get('directory'):
            candidates = [Path(saved['directory'])]
        elif saved.get('workTurnId'):
            try:
                turn_id = UUID(saved['workTurnId'])
            except (ValueError, TypeError):
                return None
            candidates = [self.directory / 'agent-runs' / str(turn_id) / 'work']
            if self.runtime_root is not None:
                candidates.insert(0, self.runtime_root / str(self.project_id) / str(turn_id) / 'work')
        else:
            return None
        # A resumed engine may only use an existing turn workspace in this
        # project. Never follow an edited state file outside the project.
        roots = {self.directory / 'agent-runs'}
        if self.runtime_root is not None:
            roots.add(self.runtime_root / str(self.project_id))
        for path in candidates:
            if (not path.is_absolute() or path.name != 'work'
                    or path.parent.parent not in roots
                    or path.resolve() != path or not path.is_dir()):
                continue
            try:
                UUID(path.parent.name)
            except ValueError:
                continue
            return path
        return None

    def native_session_id(self, selection: dict) -> str | None:
        saved = self.native_session(selection)
        return saved['sessionId'] if saved else None

    def save_native_session(self, session_id: str, selection: dict, *, work_turn_id: UUID | None = None,
                            engine_directory: Path | None = None) -> None:
        directory = self.native_session_path()
        if directory is not None:
            directory.mkdir(parents=True, exist_ok=True)
            write_json(directory / 'session.json', {'sessionId': session_id, 'selection': selection,
                'messages': len(self.messages) + 1,
                'memoryFingerprint': self.memory_fingerprint,
                'contextFingerprint': (self.context_fingerprint if self.context_fingerprint is not None
                                       else context_digest(self.messages)),
                'summaryDigest': text_digest(self.context_summary),
                'stateDigest': text_digest(self.context_state),
                'workTurnId': str(work_turn_id) if work_turn_id else None,
                **({'fingerprint': self.session_fingerprint}
                   if self.session_fingerprint is not None else {}),
                **({'directory': str(engine_directory)} if engine_directory is not None else {})})
