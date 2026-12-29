<div align="center">

<img src="docs/assets/banner.png" width="720" alt="MediWise">

[![CI](https://github.com/theyashgupta/mediwise/actions/workflows/deploy-web.yml/badge.svg)](https://github.com/theyashgupta/mediwise/actions/workflows/deploy-web.yml)
[![License: AGPL-3.0](https://img.shields.io/static/v1?label=license&message=AGPL-3.0&color=blue)](LICENSE)
[![Node](https://img.shields.io/badge/node-24-brightgreen)](https://nodejs.org)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)

![MediWise: your lab report, explained marker by marker. Every marker in plain words, scored for your age, sex and ancestry, tracked across every report](docs/assets/ad-hook.gif)

## Know what your next lab report says.

Upload a report from any lab as a PDF, photos or a patient portal screenshot. MediWise explains the markers it recognizes and tracks them across visits. It shows printed and calibrated ranges when available.

**[Open the app](https://app.mediwise.theyashgupta.me)** · **[See it in videos](#see-it)**

</div>

https://github.com/user-attachments/assets/b5e0675f-19c0-44bc-af22-c5d7d6c990ff

<p align="center"><sub>The launch video: 43 seconds to upload a report, understand each marker and track it over time. Screens show sample data.</sub></p>

### Know where you stand and what to do first

A report with lab results gets a score from 0 to 100 and a tier. Fixed rules make the score, so the same profile and extracted values always give the same score. The report puts the markers to work on first in order. It also lists follow-ups and the important markers that the lab did not measure. Take the report to your doctor as a print-ready page or as a link. Your doctor can open the link without an account.

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screens/report-dark.webp">
  <img src="docs/screens/report-light.webp" width="260" alt="A MediWise report: 67 of 81 markers sit in the calibrated ranges, and urine albumin is the one to move first. Score 89, Platinum.">
</picture>
</p>

### Understand the markers MediWise recognizes

Each marker in the library has its own page. The page tells you what the marker is, why it matters and what moves it. MediWise compares your value with a range for your age, sex and ancestry. Every range names its source. Rules also join two or more markers into one signal, such as B12 with homocysteine.

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screens/marker-dark.webp">
  <img src="docs/screens/marker-light.webp" width="260" alt="The Vitamin B12 page: what the marker is, the value, and where it sits in the range.">
</picture>
</p>

### Follow each marker over time, for all your family

Compare two reports to see changes in markers with comparable values. The year in review needs two visit dates within 13 months of the latest visit. It shows the markers that moved and the markers still at risk. One account keeps a profile for each person in your family: you, your parents, your partner and your children.

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screens/trends-dark.webp">
  <img src="docs/screens/trends-light.webp" width="260" alt="The trends page: each marker with its change since the last report.">
</picture>
</p>

### Keep scans and repeat tests in one history

MediWise copies the words from your ultrasound, X-ray and ECG reports. When a line names a mass, a nodule, a stone or a similar finding, MediWise shows that line first. It tells you to ask your doctor. MediWise links two reports when both have the same study within 90 days. MediWise checks linked studies of the same type in scan date order. To move an alert to Settled, one later study must cover each affected site and side. ECGs need no region or side. The report must say that each earlier finding is gone or that the study or affected organ is normal. For example, “Lungs are clear” can settle an alert about lung consolidation. It cannot settle an alert about fluid around the lungs. MediWise must recognise each sentence in the impression and result as a clear statement. A scan cannot settle an alert if the findings section describes a limitation. Another finding in that section can also keep an alert open or reopen a settled alert. A confirmation takes priority that day. MediWise cannot confirm a finding from an earlier sentence that also says “normal” or “unremarkable”. Conflicting results can reopen a settled alert. MediWise also finds reports that may belong together. Put them in one episode to see them in date order.

### Read your report in your language

MediWise shows in English and Hindi today. Choose Hindi in Settings or on the sign-in page. The app, the marker explanations and the report summary show in Hindi. Recognized markers use their English catalog names. Printed lines keep the lab’s wording.

Every screen is from the app. The people and the reports are made up.

## See it

- **The app:** [app.mediwise.theyashgupta.me](https://app.mediwise.theyashgupta.me). It runs in the browser on a phone or a desktop.
- **The landing page:** [mediwise.theyashgupta.me](https://mediwise.theyashgupta.me), in English and Hindi.
- **The 30-second ad:** download the [16:9 cut](https://github.com/theyashgupta/mediwise/releases/download/demos-2026-10/mediwise-ad-16x9.mp4) for a desktop or the [9:16 cut](https://github.com/theyashgupta/mediwise/releases/download/demos-2026-10/mediwise-ad-9x16.mp4) for a phone.
- **The film for doctors:** [doctor-pitch-1080p.mp4](https://github.com/theyashgupta/mediwise/releases/download/demos-2026-10/doctor-pitch-1080p.mp4) (3:40) shows the features that matter in a clinic.
- **Forty walkthroughs:** [docs/demos](docs/demos/README.md) has one short video for each feature of the app.

All the videos are attached to the release [demos-2026-10](https://github.com/theyashgupta/mediwise/releases/tag/demos-2026-10).

**MediWise is for information. It does not give a diagnosis and it does not replace a doctor. MediWise is not a medical device.**

## For developers

The web app, API and analysis engine are open source under the AGPL-3.0. The sections below tell how the app reads a report, what it is built with, and how to run it.

### How a report becomes a score

The LLM reads values. It never scores and it never recommends. The same profile and extracted values always give the same score.

A report holds up to 20 PDFs or photos. The API sends a PDF page as an image when it has fewer than 100 non-whitespace characters. For a text first page, it can also send an image of the letterhead.

```
PDF or photos
  -> pdftotext -layout (poppler)            text layer, no LLM
  -> classify     Claude                    page type for each page in a file
  -> 1. extract   claude-haiku-5-5          values, units, ranges, lab, date
  -> alias match  packages/engine           most printed names map with no LLM
  -> 2. map       claude-sonnet-5-5         only the names no alias matches
  -> engine       packages/engine           status, score, tier, ranking, patterns, follow-ups
  -> 3. narrative claude-haiku-5-5          plain-English summary, checked by a validator
```

**The engine** in `packages/engine` is pure TypeScript with no I/O and no clock. It holds the marker library: names, aliases, units, conversions, calibrated ranges with sources, and the copy for each marker. Fixtures pin its output, so a changed range fails a test.

**Three steps for lab results:**

| Pass      | Model               | Job                                                                                                                                                    |
| - | - | - |
| Extract   | `claude-haiku-5-5`  | Copies each value, unit and printed range off the page through a tool schema.                                                                          |
| Map       | `claude-sonnet-5-5` | Maps the printed names that no alias matches to a marker key. Most reports send only a few names.                                                      |
| Narrative | `claude-haiku-5-5`  | Writes the summary. A validator rejects a sentence over 20 words, a semicolon or a marker that is not in the report. One retry, then engine text only. |

Claude reads study pages together for each file. It can also write finding text and retry rejected drafts.

**Cost.** The three passes on the 3-page sample report cost 0.48 US cents. The design target is at most 6 cents for a long report. A monthly spend cap (`CLAUDE_MONTHLY_CAP_CENTS`, default 20 USD) pauses the worker when the spend reaches the cap. The reasons for each model choice are in [docs/DECISIONS.md](docs/DECISIONS.md).

### Stack

| Part                            | Tools                                                                 |
| - | - |
| Web app (`apps/web`)            | Vite, React 19, TanStack Router and Query, Tailwind CSS v4, shadcn/ui |
| API and job worker (`apps/api`) | Hono on Node 24, zod, Drizzle ORM, Anthropic SDK, poppler             |
| Engine (`packages/engine`)      | Pure TypeScript, Vitest fixtures                                      |
| Data and auth                   | Supabase Postgres, Supabase Auth (email and Google), Supabase Storage |
| Monorepo                        | pnpm 11 workspaces, Turborepo                                         |

### Quick start

You need Node 24, pnpm 11, poppler (`brew install poppler` or `apt-get install poppler-utils`), a free [Supabase](https://supabase.com) project and an [Anthropic API key](https://console.anthropic.com).

1. Clone the repository and install the packages.

   ```sh
   git clone https://github.com/theyashgupta/mediwise.git
   cd mediwise
   pnpm install
   ```

2. Copy the env examples. Each variable has a one-line comment.

   ```sh
   cp apps/api/.env.example apps/api/.env
   cp apps/web/.env.example apps/web/.env
   ```

3. Fill `apps/api/.env`: `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `ANTHROPIC_API_KEY`. Set `DATA_KEY_V1` to the output of `openssl rand -base64 32`. The API does not start without it. Set `RUN_WORKER=true` to read reports in the same process. Fill `apps/web/.env`: `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`. The Supabase dashboard shows each value under Connect and Project Settings.

4. Create the tables and the private `reports` storage bucket.

   ```sh
   pnpm --filter @mediwise/api db:migrate
   pnpm --filter @mediwise/api db:seed
   ```

5. Start the API on port 3001 and the web app on port 5173.

   ```sh
   pnpm turbo run dev --filter @mediwise/api --filter @mediwise/web
   ```

6. In Supabase, Authentication, URL Configuration, set the Site URL to `http://localhost:5173`. Open http://localhost:5173 and create an account. Give the account report credits, then upload `apps/api/fixtures/golden/sample-2024.pdf`.

   ```sh
   pnpm --filter @mediwise/api credits:grant you@example.com 5 "local dev"
   ```

GitHub CI runs the typecheck, the lint and the other static checks in the `lint-and-test` job of each pull request. Do not run them on your machine. To run the tests of one package, use for example `pnpm --filter @mediwise/api test`. On a machine with 8 GB of RAM, do not run the tests and `pnpm dev` at the same time.

The extraction eval runs the real pipeline on samples in `apps/api/fixtures/golden` and `~/Work/mediwise-samples/golden`. It compares the results with their golden files. It calls Claude. Before each sample, it stops if spending plus the highest sample cost so far exceeds 1 USD.

```sh
pnpm eval:extraction
```

### Self-hosting

You can run your own MediWise. You host three parts of this repository:

- the web app (`apps/web`), a static Vite build
- the API and the report worker (`apps/api`), one Docker image
- the analysis engine (`packages/engine`), which the API image includes

The marketing website and CMS live in the private repository `theyashgupta/mediwise-site`.

**Cost.** The software is free. You pay for an Anthropic API key, a Supabase project and the hosting. Each report read calls Claude, so the Anthropic bill grows with each upload (see Cost above). Free plans have limits. The Render free plan sleeps after 15 minutes with no request. The Supabase free plan pauses a project after about one week with no request. It also has no automatic backup.

**Accounts**

| Account                    | Required | Use                                                                                                                    |
| -------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------- |
| Anthropic                  | Yes      | API key for the report worker. Without it, every report read fails.                                                    |
| Supabase                   | Yes      | Postgres, Auth and Storage.                                                                                            |
| Docker host for the API    | Yes      | Runs `apps/api/Dockerfile`. Production uses Render.                                                                    |
| Static host for the web    | Yes      | Serves `apps/web/dist`. Production uses Cloudflare Pages.                                                              |
| Google Cloud OAuth client  | No       | "Continue with Google". Without it, the button says that Google sign-in is not available. The email form still works. |
| SMTP provider              | No       | Sends the auth emails with the templates in `supabase/templates`. Production uses Resend.                              |
| Cashfree Payment Gateway   | No       | Users buy report credits. Without it, you give credits with `credits:grant`.                                           |

**API variables.** Set them on the Docker host. Each variable has a comment in `apps/api/.env.example`.

| Variable                                                                                              | Required    | Value                                                                                                             |
| ----------------------------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                                                        | Yes         | Supabase pooler URI (Supabase dashboard, Connect).                                                                |
| `SUPABASE_URL`                                                                                        | Yes         | `https://<ref>.supabase.co`                                                                                       |
| `SUPABASE_SERVICE_ROLE_KEY`                                                                           | Yes         | Service role key. Server only.                                                                                    |
| `ANTHROPIC_API_KEY`                                                                                   | Yes         | The API starts without it, but no report can be read.                                                             |
| `DATA_KEY_V1`                                                                                         | Yes         | Output of `openssl rand -base64 32`. The API does not start without it. Keep a copy. Without it, nobody can read the encrypted data. |
| `CORS_ORIGINS`                                                                                        | Yes         | Your web origin, for example `https://app.example.com`. Default `http://localhost:5173`.                         |
| `RUN_WORKER`                                                                                          | Yes         | `true`. The Dockerfile sets it. Without it, no report is read.                                                    |
| `ANTHROPIC_USER_SALT`                                                                                 | Recommended | Random string of 32 or more characters, for example `openssl rand -hex 32`. Do not change it later.               |
| `ADMIN_USER_ID`                                                                                       | No          | Supabase user id that can open `/admin`.                                                                          |
| `CLAUDE_MONTHLY_CAP_CENTS`                                                                            | No          | Default `2000` (20 USD). The worker pauses every read at the cap.                                                 |
| `PAYMENTS_ENABLED`, `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY`, `CASHFREE_ENV`, `PAYMENTS_WEBHOOK_URL` | No          | Payments. Default off.                                                                                            |

The other API variables are optional, with defaults. Do not set `CLAUDE_STUB`, `CASHFREE_STUB` or `DEV_USER_ID`. They are for tests only.

**Web variables.** Vite writes them into the build, so set them before `pnpm build`. Each variable has a comment in `apps/web/.env.example`.

| Variable                                      | Required | Value                                                                                                     |
| --------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------- |
| `VITE_API_URL`                                | Yes      | URL of your API, with no trailing slash. Default `http://localhost:3001`.                                 |
| `VITE_SUPABASE_URL`                           | Yes      | Same value as `SUPABASE_URL`.                                                                             |
| `VITE_SUPABASE_ANON_KEY`                      | Yes      | Supabase anon (publishable) key.                                                                          |
| `VITE_APP_ORIGIN`                             | Yes      | Your web origin. The build writes it into the OG tags, `site.webmanifest`, `robots.txt` and `sitemap.xml`. |
| `VITE_LANDING_URL`                            | No       | Target of the "About MediWise" footer link. Default `http://localhost:3000`.                              |
| `VITE_PAYMENTS_ENABLED`, `VITE_CASHFREE_MODE` | No       | Set them together with the API payment variables, never alone.                                            |

The build step `apps/web/scripts/pull-content.ts` reads `CMS_URL` from the shell, not from `.env`. Leave it unset. The build then uses the legal pages in `apps/web/content/legal.en.json`.

**Steps.** Run the commands from a clone with the packages installed (Quick start, step 1).

1. Create a Supabase project. Put the production API values in `apps/api/.env`.
2. Create the tables and the private `reports` storage bucket.

   ```sh
   pnpm --filter @mediwise/api db:migrate
   pnpm --filter @mediwise/api db:seed
   ```

3. Build the API image from the repository root. Run it with the API variables. `GET /health` must answer `{"status":"ok",...}`.

   ```sh
   docker build -f apps/api/Dockerfile -t mediwise-api .
   ```

   The Render Blueprint in `render.yaml` declares the production API `mediwise-api` and the dev API `mediwise-api-dev`. Replace the production origins with your own before you deploy.

4. Edit `apps/web/public/_headers`. Replace the production API and Supabase origins in the CSP with your own origins. Otherwise the browser blocks every API call.
5. Replace the operator details. The legal pages in `apps/web/content/legal.en.json` and the `contact` object in `packages/shared/src/index.ts` name the MediWise maintainer.
6. Build the web with the web variables. Upload `apps/web/dist` to the static host.

   ```sh
   pnpm turbo run build --filter @mediwise/web
   ```

   The host must serve `index.html` for every app path. `apps/web/public/_redirects` does this on Cloudflare Pages.

7. In Supabase, Authentication, URL Configuration, set the Site URL to your web origin. Add `<web origin>/**` to the Redirect URLs.
8. Give report credits. A new account has 0 credits, and each read uses one credit.

   ```sh
   pnpm --filter @mediwise/api credits:grant you@example.com 5 "first credits"
   ```

9. Run the [smoke test](docs/DEPLOY.md#smoke-test). Then upload a report with lab results and make sure that it shows a score.

Use the [production runbook](docs/RUNBOOK.md) for incidents. [Deploy](docs/DEPLOY.md) covers [Google sign-in](docs/DEPLOY.md#google-sign-in), [auth email](docs/DEPLOY.md#auth-email), [payments](docs/DEPLOY.md#payments-cashfree), [migrations](docs/DEPLOY.md#database-migrations), [backups](docs/DEPLOY.md#backups) and the rollback steps.

### Project structure

```
apps/
  api/        Hono API and the report worker
  web/        React app
  mobile/     Capacitor app for iOS and Android
  e2e/        Playwright tests
packages/
  engine/         marker library and scoring engine
  shared/         zod schemas shared by web and api
  config/         tsconfig, ESLint and Prettier presets
  design-tokens/  colour, type and motion tokens
docs/
  PRODUCT.md     what v1 includes
  DECISIONS.md   why the stack looks like this
  DESIGN.md      tokens, components and screenshots
  DEPLOY.md      deploy, settings and rollback
  RUNBOOK.md     production incidents
```

The folder rules for each app are in [.claude/rules/structure.md](.claude/rules/structure.md). ESLint enforces the import rules.

### Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request. It covers the setup, the CI checks, conventional commits and signed commits. File bugs and feature ideas through the [issue forms](https://github.com/theyashgupta/mediwise/issues/new/choose). Report a security problem in private, see [SECURITY.md](SECURITY.md). Everyone who participates agrees to the [Code of Conduct](CODE_OF_CONDUCT.md).

### License

[GNU Affero General Public License v3.0](LICENSE). If you run a changed MediWise as a network service, you must offer its source code to its users.
