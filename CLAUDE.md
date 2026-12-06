@AGENTS.md

## Claude Code only

- `.claude/settings.json` runs hooks before every Bash command. `guard.sh` blocks deploys, reading `.env` files with real values, pushes to `main` or `dev`, workflow runs, and merges into `main` or while CI is not green. `behind-main.sh` warns before a push or `gh pr create` when the branch is behind `upstream/dev` (finlynq/finlynq; `origin` is the fork). Their tests are in `tests/agent-hooks/` and run with `npm run check`.
- Merge with `gh pr merge <number> -R ValentinK-tech/finlynq --merge --delete-branch`, so the guard can check the pull request first. The `-R` names the fork; the guard blocks a gh write that does not.
- Before pushing a branch to the fork, run the `review-changes` skill. Do this again before opening a pull request. It dispatches the read-only reviewer agents in `.claude/agents/` (code, simplicity, security) and the `reality-checker`, which verifies their blockers and majors.
- For work on a GitHub issue, use the `issue-flow` skill.
- Code intelligence: a Gortex daemon tracks this repo machine-wide. Prefer its `search`, `explore`, `read`, `change` and `analyze` tools over grep and file reads for code questions. Run `change(operation:"impact")` before editing a symbol.
