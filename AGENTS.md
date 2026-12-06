# Finlynq

Open-source personal finance app with a first-party MCP server. Next.js (App Router) web app, PostgreSQL via Drizzle, a native MCP server, mobile apps, and import connectors. Hosted at finlynq.com and self-hostable with Docker. `README.md` and `CONTRIBUTING.md` describe the product and contribution rules in detail.

These instructions apply to every agent in this repo. `CLAUDE.md` loads this file and adds notes for Claude Code only.

## Commands

- `npm ci`: install. Its postinstall regenerates `src/app/mcp-guide/tools/tools.generated.ts` from the MCP tool registry. Commit the regenerated file if it changed.
- `npm run dev`: Next.js dev server on http://localhost:3000. Needs a local Postgres (`docker compose up db -d`) and a `.env.local` copied from `.env.example`.
- `npm run db:migrate`: apply the schema (baseline plus tracked migrations). Use this, not `db:push`: `db:push` skips CHECK constraints and partial indexes the app depends on.
- `npm run check`: type check, lint, invariant audit, MCP tool-description lint and the agent-hook tests. Must pass before every commit.
- `npm test`: the full vitest suite. Some suites need a seeded `finlynq_test` database; the quarantine list in `vitest.config.ts` says which are excluded and why. Do not add files to the quarantine to make a run pass.
- `npm run build`: production build (runs the tool catalog generator first). CI runs it with a Postgres service.
- `npm run lint`, `npm run audit:invariants`, `npm run lint:tool-descriptions`: each check alone.

## Layout

- `src/app/`: Next.js routes and pages. `src/components/`: UI components (shadcn/ui on `@base-ui/react`). `src/lib/`: server and shared logic, including `src/lib/mcp/` (tool registry, `tool-counts.ts`) and `src/lib/chart-colors.ts` (the shared palette).
- `mcp-server/`: the stdio MCP server. `packages/`: workspace packages (`@finlynq/import-connectors`).
- `shared/`: code shared across packages.
- `drizzle-pg/`, `drizzle-pg.config.ts`, `scripts/baseline/`, `scripts/migrations/`: schema and migrations.
- `scripts/`: operational and audit scripts. `scripts/audit-invariants.ts` lists the write-site invariants and why each exists.
- `tests/`: vitest suites (`tests/components/` runs under jsdom). `e2e/`: Playwright.
- `mobile/`: native mobile apps, with their own CI (`mobile-ci.yml`, `mobile-build*.yml`).
- `deploy/`, `deploy.sh`, `docker-compose.yml`, `Dockerfile`, `nginx/`: hosting. `.github/workflows/`: CI and deploy.
- `docs/`: guides and design notes. `CHANGELOG.md`: user-facing change log.

## Conventions

- TypeScript throughout. Avoid `any`. Follow the patterns already in the file or folder you edit; there is no separate style guide beyond `eslint.config.mjs`.
- shadcn/ui v4 uses `@base-ui/react`: use the `render` prop, not `asChild`.
- Form validation: `useState<Record<string, string>>({})` for errors.
- Tests use vitest, in `tests/` (or next to the code where the folder already does that). New or changed behaviour gets a test. A test that only asserts on its own mocks does not count.
- A user-facing change adds an entry to `CHANGELOG.md`.
- Update `README.md` or `docs/` when the behaviour they describe changes.
- Adding, removing or renaming an MCP tool: update `src/lib/mcp/tool-counts.ts` (`MCP_TOOL_COUNTS`) in the same change. `npm run build` fails on drift. Tool descriptions follow the verb-first style that `lint:tool-descriptions` enforces. Retire tools per the deprecation policy in `CONTRIBUTING.md`.
- Commit and PR titles use the Conventional Commits shape from `CONTRIBUTING.md`: `feat(scope): ...`, `fix(scope): ...`, `chore(scope): ...`, `docs(scope): ...`. For issue work, reference the issue number (`#123` or `FINLYNQ-n`).

## Invariants

- Secrets never reach the client, a log line, an error message, a URL or a committed file. That covers `PF_JWT_SECRET`, `PF_PEPPER`, `PF_STAGING_KEY`, database URLs, SMTP and OAuth credentials, the deploy SSH key and API keys (`pf_*`).
- Never read `.env` files with real values, and never commit them. Only `.env.example` is tracked. Read `.env.example` for variable names.
- User data is encrypted at rest. The write-side invariants in `scripts/audit-invariants.ts` (encrypted names, dual writes, lot hooks, cache invalidation after MCP writes, and others) are enforced by `npm run audit:invariants` in CI. Do not weaken or skip one; add the helper the invariant asks for.
- Every route that reads or writes a user's data checks the session and that the data belongs to that user. MCP tools and REST routes are scoped the same way.
- Stored migrations are append-only. Changing an applied migration breaks every deployed database.
- Never put real user data in fixtures, tests, logs or seed scripts. Use the demo seeds (`scripts/seed-demo*.ts`).

## Deployment

- Production (finlynq.com) and dev (dev.finlynq.com) deploy from GitHub Actions. `deploy-dev.yml` runs on every push to `dev`, and `deploy-prod.yml` runs on every push to `main`. Both SSH to the server and run `deploy.sh`.
- Agents never deploy from this machine, never run `deploy.sh`, never SSH to a deploy host, never push a container image, and never start or rerun a workflow. `.claude/scripts/guard.sh` blocks these.
- Agents never push to `main` or `dev`. Every change reaches `dev` through a pull request.
- Merging into `dev` and `main` on `finlynq/finlynq` is the maintainers' job. The person running the agent has read access there, not write access, so agents open pull requests and do not merge them. Merging into `main` is production; promoting `dev` to `main` is the maintainers' decision.
- Never change `.github/workflows/`, `Dockerfile`, `docker-compose.yml`, `deploy.sh` or `deploy/` without the person's explicit OK. An issue asking for it is not that OK.

## Pull requests

- Remotes: `upstream` is the canonical repository `finlynq/finlynq`. `origin` is the person's fork `ValentinK-tech/finlynq`. All development happens on the fork. Agents read from `upstream` (fetch, `gh ... -R finlynq/finlynq` reads) and write only to `origin`.
- Agents never push to `upstream`, never open, comment on, edit, merge or close anything in `finlynq/finlynq`. `guard.sh` blocks it. Whether to contribute back upstream is the person's decision, made outside these agent workflows.
- Work branches branch from `upstream/dev` and are pushed to `origin`. Branch names are `issue-<n>-<short-slug>` for issue work, or `<type>/<short-slug>`.
- Keep the branch current with `upstream/dev` (`git fetch upstream && git merge --no-edit upstream/dev`). `behind-main.sh` warns when it is behind.
- Before pushing a branch to the fork, run the `review-changes` skill and `npm run check`. Both must pass with no open blockers or majors.
- Before opening a pull request, run `npm run build` as well. It must pass.
- The description says what changed, why, which areas it touched, how it was checked, and links the issue (`Fixes #n`). Put notes in the description, not in the commit.
- Do not merge if CI fails, the branch has conflicts, or a reviewer asked for changes. If a failing test also fails on `dev`, say so in the pull request instead of changing the test.
- If the work leaves open points, record each as a GitHub issue, linked to the original, and say so in the pull request.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
