OpenDirector #972 F5/F4 isolated verification
Target main: 602f399b47c1886ea98bf0b1d9641cc5c59e2aab
Public parent: fabda3b5f1532397065092d49204a7dbadb40ef9
Reviewed candidate: c97f4cb8e21371ba60e88338438b80ac38144edd
Candidate tree: d97e64d3354e8c2784603ea2c7488de29694a1a7
The thin Git bundle requires the public parent and exposes f5-reviewed-candidate.
Both recordings are Chromium + real OpenDirector storage + isolated model double. No live service.
F5: Capture fixture adds a test-only pre-admission before normal execute, rounds of replay use the exact original command. The receipt JSON records original IDs and actual fixture provider IDs; each original is called once and survives project reload with a succeeded status.
F4: Separate capture with one injected pre-launch failure, two original jobs cancelled via pending Cancel, one generation.submit and the same original IDs when reloaded.
Focused Python suites: minimax_video, kling_video, higgsfield_open, self_hosted_queue, creation_generation_service, generation_recovery, creation_workflow. 275 passed, 2 skipped. Independent evidence review, public inline playback and hosted candidate CI are distinct.

Independent candidate review: 90/100 (3/3/2/3/2); 12 Chromium browser cases passed. Use replay-settled.png to show both rendered results after reload. Hosted candidate CI and GitHub inline playback remain unverified.
