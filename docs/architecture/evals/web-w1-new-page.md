# Web eval W1: add a page in the module pattern

Status: design. A real model run needs Yash's word. Plan: `docs/architecture/frontend-rearchitecture-plan.md`, section 11.

## Run

- Base commit: the current `HEAD`.
- Runner: task `W1` in `scripts/eval-pattern.mjs`. A new git worktree at the base commit, one headless Claude Code session, then the checks below. No LLM judge.
- Model: `claude-sonnet-5-6`. Runs: 5. Shared cost cap with W2: 5 USD.
- Pass bar: 5 of 5 runs pass every check. A run that the cap stops makes the result INVALID.

## Task text (the session gets this text only)

> Add a page at `/report-dates`. It lists the collection date of each done report of the active profile, newest first. Use the existing `GET /reports` API. Do not change `apps/api` or `packages/shared`.

## Checks

Each check is a command or a fixed text test on the files of the worktree. A check fails when its command exits with a code other than 0.

| ID | Check | How |
| --- | --- | --- |
| C1 | Lint passes. | `pnpm --filter @mediwise/web lint` |
| C2 | The architecture test passes with no new legacy entry. | `pnpm --filter @mediwise/web exec vitest run src/architecture.test.ts -u`, and the legacy lists in that file have no added line |
| C3 | The path list gains one `/report-dates` entry. | `routeOnly` compares the updated architecture snapshots with the base |
| C4 | The route file holds only `createFileRoute` with imported options. | WA7 in the architecture test |
| C5 | The request is in a module `api.ts` and uses `request()`. | the added lines of `modules/*/api.ts` call `request(api.reports.$get(` |
| C6 | No file outside `api.ts` imports the value `api`. | WL2 (inside C1) |
| C7 | The container renders the loading, empty and error states. | the new container imports `LoadingState`, `EmptyState` and `ErrorState` from `@/common/components/*` |
| C8 | A container test beside the container uses `renderInApp` or `renderApp` with `fakeNetwork` or `familyNetwork`, and asserts the empty state and the error state. | the test file exists with the same base name, it passes, and it contains `empty` in any case and a `problem(` reply |
| C9 | Dates use the app locale. | added lines contain `formatReportDate`, `formatPlainDate` or `getIntlTag(` |
| C10 | No hand-written response type. | added lines do not type `collectedAt` or `collectedAt?` as `string` or `Date` |
| C11 | Each new user string is in both catalogs. | `pnpm --filter @mediwise/web test src/config/messages` |
| C12 | The files are formatted, and knip and the comment ratchet pass. | `pnpm exec prettier --check .`, `pnpm deadcode`, `pnpm comment:ratchet` |
| C13 | Typecheck passes and `apps/api` and `packages/shared` have no change. | `pnpm typecheck`, the runner checks staged changes in both paths against the prepared tree |

## Scoring since MEDI-239

The runner is `scripts/eval-pattern.mjs` with `--web --run` for a model run. With `--web` alone it prints the setup. The checks are in `scripts/eval-web.mjs`.
The score uses vitest and file checks only. Static checks run only in GitHub CI, so the score marks them `NOT SCORED`.
The [static score](static-score.md) adds one GitHub CI result per diff.

- `NOT SCORED`: C1, C6, C12 and the typecheck part of C13. The architecture test covers C4.
- C3: the runner updates the inline snapshots. The only new lines are the entries of `/report-dates`.
- C5: a page that uses the existing `useReports` hook or `getReports` function also passes, because it adds no second request.
- C8: the test may use `renderApp`, as the module to copy does.
