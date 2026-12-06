#!/usr/bin/env bash
# PreToolUse hook for Bash. Before git push or gh pr create, tells the agent when the branch is
# behind upstream/dev (the base of every pull request, AGENTS.md), so it merges dev and reruns the
# checks first. upstream is finlynq/finlynq, the canonical repository; origin is a fork.
# Never blocks.
set -uo pipefail

command -v jq >/dev/null || exit 0
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
remote=upstream
base=dev

read_input
split_parts
dir=$(resolve_dir "$cwd" .) || dir=
target=
for part in ${parts[@]+"${parts[@]}"}; do
  if git_args "$part" "$dir" push; then
    target=$git_dir
    break
  fi
  if [[ $part =~ (^|[[:space:]/])gh[[:space:]]+(.*[[:space:]])?pr[[:space:]]+create([[:space:]]|$) ]]; then
    target=$dir
    break
  fi
  dir=$(next_dir "$part" "$dir")
done
[ -n "$target" ] || exit 0

# git fetch runs the repository's config, so go on only in a checkout of this project's repository.
[ -n "${CLAUDE_PROJECT_DIR:-}" ] || exit 0
ours=$(git -C "$CLAUDE_PROJECT_DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || exit 0
theirs=$(git -C "$target" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || exit 0
[ "$ours" = "$theirs" ] || exit 0

git -C "$target" fetch -q "$remote" "$base" 2>/dev/null
git -C "$target" rev-parse -q --verify "$remote/$base" >/dev/null || exit 0
git -C "$target" merge-base --is-ancestor "$remote/$base" HEAD 2>/dev/null && exit 0

jq -nc --arg r "$remote" --arg b "$base" '{hookSpecificOutput: {hookEventName: "PreToolUse", additionalContext: ("This branch is behind " + $r + "/" + $b + ". Run git merge --no-edit " + $r + "/" + $b + " and rerun npm run check before pushing. Do not rebase a branch that is already pushed.")}}'
