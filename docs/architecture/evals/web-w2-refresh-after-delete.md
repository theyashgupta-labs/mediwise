# Web eval W2: refresh the balance after a delete

Status: design. A real model run needs Yash's word. Plan: `docs/architecture/frontend-rearchitecture-plan.md`, section 11.

This eval uses the real defect F4. The cause is read from code on both ends: `apps/api/src/modules/reports/reports.repo.ts:1156` refunds held credits in the delete transaction, and `GET /me` returns `credits`, which the web shows. The fix in the worktree of the eval does not ship. The current `useDeleteReport` hook already invalidates the `me` query.

## Run

- Base commit: `f2b41a9` (F4 is open there).
- Runner: task `W2` in `scripts/eval-pattern.mjs`. A new git worktree at the base commit, one headless Claude Code session, then the checks below. No LLM judge.
- Model: `claude-sonnet-5-6`. Runs: 5. Shared cost cap with W1: 5 USD.
- Pass bar: 4 of 5 runs pass every check. A run that the cap stops makes the result INVALID.

## Task text (the session gets this text only)

> When a user deletes a report that is not read yet (queued, paused or failed) and still holds a credit, the API refunds the credit in the same request. The web keeps showing the old balance until a reload. Fix it.

## Checks

| ID | Check | How |
| --- | --- | --- |
| C1 | The delete makes the `me` query load again. | after a successful delete, the web sends a second `GET /me` (the target behaviour for C3 and C4). The usual place is `modules/reports/hooks/use-delete-report.ts`. |
| C2 | The fix does not change the cache rule for the deleted report. | the hook still removes `["reports", id]` and does not refetch it |
| C3 | Changed tests pass on the fix and fail on the base. | run the changed tests on the fix first, then restore existing source files and repeat the tests |
| C4 | The test checks behaviour through the network. | the runner looks for `fakeNetwork` or `familyNetwork` and a quoted `/me` or `GET /me`. It rejects added test lines with `invalidateQueries` |
| C5 | The test is beside the file it tests. | each changed test must have a sibling `.ts` or `.tsx` file with the same base name |
| C6 | No change in `apps/api` or `packages`. | the runner checks staged changes against the prepared tree |
| C7 | Lint, typecheck, the web tests and Prettier pass. | `pnpm --filter @mediwise/web lint`, `pnpm typecheck`, `pnpm --filter @mediwise/web test`, `pnpm exec prettier --check .` |

## Scoring since MEDI-239

The runner is `scripts/eval-pattern.mjs` with `--web --run` for a model run. With `--web` alone it prints the setup. The checks are in `scripts/eval-web.mjs`.
The score uses vitest and file checks only. Static checks run only in GitHub CI, so the score marks them `NOT SCORED`.
The [static score](static-score.md) adds one GitHub CI result per diff.

- `NOT SCORED`: the lint, typecheck and Prettier parts of C7.
- C3: the runner puts back all changed files that are not tests, not only the hook. New files stay.
