# Issue #581 deterministic context-selector acceptance evidence

This document records deterministic, locally reproducible acceptance evidence for the
[#581](https://github.com/ThinkFlowLab/OpenDirector/issues/581) context selector and the
[#579](https://github.com/ThinkFlowLab/OpenDirector/issues/579) P1-2 queued/cancelled context
behavior. It is not a real-provider model-quality evaluation.

- Machine-readable receipt: [issue-581-acceptance.json](issue-581-acceptance.json)
- Receipt verifier: `test_issue_581_context_selector_acceptance_receipt` in
  [test_context_selector.py](../../tests/python/agent/test_context_selector.py)
- Receipt producer: [check_context_selector_acceptance.py](../../scripts/check_context_selector_acceptance.py)
- Reproduce:
  `PYTHONPATH=packages/core/src:apps/api/src python scripts/check_context_selector_acceptance.py --receipt /tmp/issue-581-acceptance.json`

The verifier recomputes every scenario from fixed inputs through `select_context` and requires
equality with the committed JSON. No network, model or wall-clock identifier is used.

## Deterministic fixture

- Fixed conversation ID `00000000-0000-4000-8000-000000000581`.
- 200 completed user turns plus one complete assistant reply each, followed by the current
  user request `what did the last call return?`.
- Fixed tool receipts on turns 197, 198 and 199 with 2,000-character results; turns 197 and 198
  are failed calls, turn 199 is complete.
- Empty project state with `eventCursor=7`, empty assets, `runtime=deepseek`, preferences
  `agent=model-a`.
- Runtime system instructions are 5,413 UTF-8 bytes and are admitted against every scenario
  budget: `budget` is the message budget, `limit = budget + runtimeInstructionsBytes`, and each
  scenario asserts `totalBytes = bytes + systemBytes <= limit` with zero memory reserve.
- Budgets 15,000, 4,000, 3,500 and 2,800 bytes.

## Receipt results

| Budget | Strategy | Degradation | Message bytes / total / limit | Retained turns | Summary / omitted turns | Retained user IDs |
| ---: | --- | --- | ---: | ---: | ---: | --- |
| 15,000 | `summary` | none | 5,488 / 10,901 / 20,413 | 4 | 196 / 196 | `user-196`..`user-199` |
| 4,000 | `folded_tools` | `folded_tools` | 3,540 / 8,953 / 9,413 | 4 | 196 / 196 | `user-196`..`user-199` |
| 3,500 | `shrunk_recent` | `folded_tools`, `shrunk_recent` | 3,429 / 8,842 / 8,913 | 3 | 197 / 197 | `user-197`..`user-199` |
| 2,800 | `compressed_summary` | `folded_tools`, `shrunk_recent`, `compressed_summary` | 1,953 / 7,366 / 8,213 | 0 | 200 / 200 | none |

Every scenario records `runtimeInstructionsBytes = systemBytes = 5,413`,
`totalBytes = bytes + systemBytes`, and remains within its admitted limit
(`totalBytes + reserve <= limit`), preserves the current request, keeps the summary reference on
the covered turn boundary, and produces stable message digests. The fixed history digest is
`sha256:f377616dc175a139be775bc8ae72e7d9e140747f9716d88ac14ed25b13c4a42c`.

The selector tests also cover `queued`, `cancelled` and `streaming` messages staying out of the
window, `interrupted`/`stopped` status rendering, frozen asset references and tombstones, typed
Reference Ledger identity for same-name assets and decision Q/A folding, summary `version: 2`
and `basis` invalidation after covered turn, decision or tool-receipt changes, task-input
tombstones, and system-instruction budget admission including budget-centric guidance when
runtime instructions and reserve already reach the budget. API-level queued/cancelled request
assertions live in [test_assistant_queued_context.py](../../tests/test_assistant_queued_context.py);
runtime input regressions cover delta resume past four turns, persisted-summary revision after
reload, native-session history-fingerprint validation including continuation/execution segment
resume and an A-saved/B-interrupted-unsaved/C full context rebuild that retains B's failure marker,
tool receipt and asset reference (user turn in
[test_assistant_conversations.py](../../tests/python/agent/test_assistant_conversations.py);
continuation/execution segments in
[test_agent_decisions_api.py](../../tests/python/agent/test_agent_decisions_api.py)), and real
NativeRuntime command dispatch of a resumed continuation segment in
[test_native_runtime.py](../../tests/python/agent/test_native_runtime.py).
Storage regressions cover append-only summary checkpoints, transactional projection
save/replace/remove/reopen, missing-projection lazy load (including a large archive) followed by
transactional publish on save, rejected-save path leaving no projection behind, locked publication
query across live and archived streams, uninitialized-store safety, empty-filter semantics, and
concurrent usage beside chat writes in
[test_conversation_storage_v3.py](../../tests/python/agent/test_conversation_storage_v3.py).

## Browser evidence

The library deletion flow is user-visible for assets referenced by a chat conversation: the
conversation reference is reported in delete-preview usage but does not block permanent deletion,
and the chat reference becomes a tombstone on the next turn.

Recorded flow (isolated `creation_server.py --assistant-fixture` and Vite, en-US):

1. Open a project in the agent workspace and create `chat-only-reference.md`.
2. Attach that asset as a conversation reference and send a message.
3. Switch to the canvas workspace, open **Asset list**, select the asset, choose **Delete
   selected (1)**, confirm permanent deletion, close the list, and reload.
4. The asset is absent after reload, while the persisted chat message still carries its frozen
   reference; selector tests cover next-turn tombstone rendering.

Video: [asset-reference-delete.webm](issue-581-evidence/asset-reference-delete.webm)

Input states: [01-chat-reference.png](issue-581-evidence/01-chat-reference.png) and
[03-delete-confirm.png](issue-581-evidence/03-delete-confirm.png).

The browser script asserts the isolated fixture health, the chat reference, absence of a
blocking dependency list, successful permanent deletion, asset absence after reload, and the
persisted frozen chat reference after reload.

## Validation commands and results

```bash
PYTHONPATH=packages/core/src:apps/api/src /home/ubuntu/projects/OpenDirector/.venv/bin/python -m pytest \
  tests/python/agent/test_context_selector.py \
  tests/test_assistant_queued_context.py \
  tests/python/agent/test_assistant_conversations.py \
  tests/python/agent/test_conversation_storage_v3.py \
  tests/python/agent/test_memory_safety_gates.py \
  tests/python/agent/test_native_runtime.py -m cpu -q
npm test
npm run check:i18n
npm run build
```

Results are recorded in the PR validation section after the final head run.

Material gap: deterministic selector scenarios do not call a real model provider and do not
measure real-model answer quality or tokenizer usage. Real-provider calibration remains in
Phase 4/#579 D3 scope and is not claimed here.
