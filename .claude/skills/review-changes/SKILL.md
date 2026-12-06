---
name: review-changes
description: Finlynq's review flow. Use before calling a code change done, before pushing a branch to the fork, and before opening a pull request. Runs read-only reviewer agents in parallel over the branch diff, has the reality checker verify their blockers and majors, fixes those in at most 2 rounds, runs npm run check and marks the diff as reviewed.
---

# Review changes

Pull requests are always opened on the local fork (`ValentinK-tech/finlynq`, base `main`), never against `finlynq/finlynq`. Run this from the **main session**. Subagents cannot launch subagents, so the reviewers, verifiers and fixers are all dispatched from here. When builder subagents wrote the code, review their combined diff after they return; a builder never reviews its own work.

Reviewers and verifiers run no checks. Fixers run narrow checks only (`npx vitest run <file>`, `npx eslint <file>`). `npm run check` runs after the merge in step 1 and again in step 7, after the review is clean.

`<root>` is the absolute path of the checkout under review. Every command a subagent gets starts with `cd <root> &&` or uses `git -C <root>`, because a subagent's shell may start elsewhere.

## 1. Scope

- Base: `upstream/dev` (finlynq/finlynq). Fetch and merge it first (`git fetch upstream && git merge --no-edit upstream/dev`) so the review sees the merged tree, then run `npm run check` on the result. Never rebase a pushed branch. Ask before making that merge commit if the checkout has uncommitted work of the user's.
- Merge base: `git merge-base upstream/dev HEAD`.
- The diff under review is `git diff <merge-base>` (committed plus uncommitted tracked changes) and any untracked files from `git status --porcelain`.
- Record the changed paths, total changed lines and file count. Reviewers run the diff commands themselves; never paste the diff into a prompt.

## 2. Briefing

Write a briefing of at most 15 lines to the session's scratchpad (never inside the repo). Every reviewer and verifier gets it verbatim:

- **Intent:** what the change is for, from the GitHub issue (the `#n` in the branch name or the pull request), the agreed plan or the conversation. Include the issue's acceptance criteria.
- **Repo rules:** the `AGENTS.md` invariants and conventions that apply to the touched paths.
- **Access model**, only when the diff touches sessions, auth, MFA, MCP scopes or a user's data: who can do what, and where that is enforced. Read the code to write this; do not guess.

## 3. Reviewers

Dispatch every matching lane in **one message** so they run in parallel. The agents live in `.claude/agents/`.

| Lane (`subagent_type`) | When |
| --- | --- |
| `code-reviewer` | always |
| `simplicity-reviewer` | always |
| `security-reviewer` | `src/app/api/`, `src/app/.well-known/`, `src/lib/` auth, MCP or crypto code, `mcp-server/`, `.github/`, `.claude/`, `Dockerfile`, `docker-compose.yml`, `deploy.sh`, `deploy/`, `nginx/`, `.env*.example`, `AGENTS.md`, `CLAUDE.md`, `drizzle-pg/`, `scripts/migrations/` |

Every reviewer prompt contains:

1. The diff command scoped to that lane's paths, written as `git -C <root> diff ...`. `simplicity-reviewer` gets the full diff and may read any file to compare with existing patterns.
2. The briefing, verbatim.
3. The severity scale and output contract below.
4. `You are one of N parallel reviewers. Report only findings within your lane. Do not repeat general feedback other lanes cover.`
5. `Report every instance now. When a finding belongs to a class, such as every caller of a changed function, list the whole class. Later rounds only check fixes.`

Security findings about authorisation must name the concrete capability an attacker gains beyond the access the role already has. Without that they are not blockers.

### Severity

- `blocker`: wrong behaviour, security hole, data loss, a broken `AGENTS.md` invariant, a broken acceptance criterion.
- `major`: an objectively correct fix with no judgment call, such as dead code, an unused export, a missing `await`, a null hole, a typo in user-facing text, or a violated `AGENTS.md` rule. Test: two competent engineers would agree on the fix without discussion.
- `minor`: an improvement that involves taste. A reasonable reviewer might say "leave it".
- `nit`: pure style preference.

A coverage gap on production code that is already correct is `minor`, unless the regression it would catch is catastrophic.

### Output contract

```
## <Lane>
- [severity] path/to/file.ts:L<line>: <one-line finding>
  rationale: <at most 2 sentences>
  suggestion: <optional one-line fix>
```

Or the literal line `NO_FINDINGS`.

## 4. Consolidate

Dedupe on path + line + the first 8 words of the finding, keeping an "also flagged by" list. Sort by severity, then path.

## 5. Verify

Dispatch in parallel one `reality-checker` for blockers and one for majors. Skip empty groups. Minors and nits are not verified. Each verifier gets the briefing, the severity scale above, the diff commands, and its findings as JSON `{id, severity, lane, path, line, finding, rationale}`. It returns one JSON line per finding (`keep`, `drop` with a reason, or `downgrade` to minor or nit). A malformed or missing verdict keeps the finding at its original severity.

## 6. Fix loop (at most 2 rounds)

For every remaining blocker and major inside the diff, dispatch one fix subagent (`general-purpose`). Never hand a finding back to the builder that wrote the code. Minors and nits are never fixed in this loop. Run fixes in parallel only when they touch different files. Each fixer gets the finding, the briefing and these rules:

- Fix the class, not the line: sweep the whole diff for the same pattern and fix every occurrence.
- A reviewer's suggested fix is a hint, not the fix: check what it does on every other path through the code before applying it.
- When the finding is about behaviour, add a vitest test that fails before the fix.
- Run the narrow checks for the touched files, from `<root>`. Stay inside the finding's scope.
- Never commit. Run `git add -N` on every file you create.

Findings outside the diff go into a follow-ups list for the pull request body and, as `AGENTS.md` says, into GitHub issues.

After the fixers return, re-run only the lanes whose paths the fixes touched, on the fix delta, verify their new findings, and fix again.

- **Clean:** 0 blockers and 0 majors. Stop.
- **Cap:** 2 rounds. Stop, list the open blockers and majors, and ask the user with `AskUserQuestion` whether to run another round, fix them without another review, or stop.

A stopped loop means the work is not done. Never open a pull request or call the work finished with known blockers or majors.

## 7. Check, report and mark

When the loop is clean, run `npm run check` and `npm run build`. On failure, fix the cause with a fixer and re-run the lanes the fix touched.

Tell the user: which lanes ran and which were skipped, kept, dropped and downgraded counts per severity, what was fixed, the check result, and every remaining minor and nit (not fixed, listed for the user to decide). Keep it short.

When the result is clean and the checks are green, commit the reviewed changes (ask first if the checkout is the user's main working copy), then mark the reviewed tree:

```
git rev-parse 'HEAD^{tree}' > "$(git rev-parse --git-dir)/review-clean"
```

The mark records which tree was reviewed. Any later commit changes the tree and needs another review before the pull request.

Adapted from Fidant's review-changes skill.
