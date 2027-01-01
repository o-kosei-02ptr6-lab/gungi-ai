Self-play training run after paired opponent/side scheduling fix and syntax correction (2026-12-14). Defaults: 80 games, 108 plies, checkpoint every game, five-second-efficient search.
Validation retry trigger: bounded 5 matched pairs (10 games), baseline-only, no historical-opponent extension. Updated 2026-12-15.
New training request (2026-12-19): run 80 self-play games, max 108 plies, checkpoint every game, five-second-efficient search. Train first; do not run validation before this training batch.

New training request (2026-12-20): continue 80 self-play games, max 108 plies, checkpoint every game, five-second-efficient search (8 deployment candidates). Keep validation changes limited to matching this deployment-candidate setting; do not start validation before training.


New training request (2026-12-22): run 80 self-play games with max 108 plies, checkpoint every game, five-second-efficient profile. Candidate and opponent search budgets are now aligned to the paired-validation profile. Do not start validation before this training batch.

New training request (2026-12-23): resume self-play training in a bounded 10-game batch, max 108 plies, checkpoint every game, five-second-efficient profile; keep candidate/opponent search budgets matched. Training only; no validation before learning.

Start 40-game self-play training batch with completed depth-1 search iteration (minimumDepth=1), max 108 plies, checkpoint every game, five-second-efficient matched search budgets. Training only; no validation before learning.
Request 40-game training after preserving legal-move diagnostics; 2026-12-24T23:35:00+09:00
Start 40-game self-play batch using cached legal-move reuse in quiescence; max 108 plies, checkpoint every game, five-second-efficient profile. Learning first; no validation until training completes. 2026-12-25T07:54+09:00

Add end-to-end capture-move cache hit/miss telemetry and aggregate reuse rate; run 40 self-play games after regression checks. 2026-12-28

Start 40-game self-play training with contextual two-move continuation policy keys. Preserve checkpoints, 108-ply cap, five-second-efficient matched search; no MCTS and no champion promotion without independent validation. 2026-12-29

Start next 40-game self-play batch after contextual policy regression passes. Resume checkpoint, max 108 plies, checkpoint every game, five-second-efficient profile (5.2s, 8 deployment candidates), matched opponent budget. Training only; no MCTS, no auto-promotion. 2026-12-30

Start 40-game self-play after memoizing immutable recent-move context used by action ordering; preserve 5.2s budget, 8 deployment candidates, 108-ply cap, per-game checkpoints, and matched candidate/opponent settings. Training only; no MCTS and no automatic champion promotion. 2026-12-31

Start 40-game self-play batch after correcting recent-move context to use the two most recent actual moves in chronological order (CTX2). Resume checkpoint; 108-ply cap, checkpoint every game, five-second-efficient profile (5.2s, 8 deployment candidates), matched candidate/opponent budgets. Training only; no MCTS and no automatic champion promotion. 2027-01-01
