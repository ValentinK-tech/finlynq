#!/usr/bin/env bash
# PreToolUse hook for Bash. Blocks what AGENTS.md (Deployment, Pull requests) forbids agents to do:
# - run a deploy from this machine: deploy.sh, docker push, or any SSH deploy path,
# - start, rerun or dispatch any GitHub workflow (deploys run from CI on push),
# - read .env files with real values,
# - push to main or dev, or merge into main, or merge a pull request whose CI is not green,
#   that has conflicts, or that a reviewer asked changes on, or merge it any other way than gh pr merge.
# Exit 2 blocks the command and shows the message to the agent.
set -uo pipefail

if ! command -v jq >/dev/null; then
  # Without jq the command cannot be parsed. Block only what might be guarded, coarsely.
  IFS= read -rd '' raw || true
  [[ $raw =~ (deploy|push|merge|workflow|rerun|dispatch|\.env) ]] || exit 0
  echo "Blocked by .claude/scripts/guard.sh: it needs jq to read this command. Install jq and retry." >&2
  exit 2
fi
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

block() {
  echo "Blocked by .claude/scripts/guard.sh: $1 The hook reads the command as text: if it only mentions this in a message, pass the message from a file (git commit -F, gh pr create --body-file)." >&2
  exit 2
}

# Branches agents never push to. Both deploy on push (deploy-prod.yml, deploy-dev.yml).
protected_re='^(main|dev)$'
deploy_script_re='(^|[[:space:]/])deploy\.sh([[:space:]]|$)'
docker_push_re='(^|[[:space:]/])docker[[:space:]]+(image[[:space:]]+)?push([[:space:]]|$)'
workflow_re='(^|[[:space:]/])gh[[:space:]]+(.*[[:space:]])?(workflow[[:space:]]+(run|enable|disable)|run[[:space:]]+(rerun|cancel))([[:space:]]|$)'
dispatch_re='/actions/(workflows/[^[:space:]]+/dispatches|(runs|jobs)/[^[:space:]]+/rerun)'
# gh subcommands and flags that change something; reads (view, list, checks, status) are not in it.
gh_write_re='(^|[[:space:]])(create|merge|edit|comment|close|reopen|review|ready|delete|transfer|pin|unpin|lock|unlock|rename|sync|fork|-X|--method|-f|-F|--field|--raw-field)([[:space:]]|$)'
api_merge_re='(^|[[:space:]/])gh[[:space:]]+(.*[[:space:]])?api[[:space:]].*pulls/[0-9]+/merge'
# GraphQL merges, checked on the whole command, since the query's braces split it into parts.
graphql_merge_re='gh[[:space:]].*api[[:space:]].*(mergePullRequest|enablePullRequestAutoMerge)'
# SSH to a deploy host: the production and dev servers only receive code from the workflows.
ssh_deploy_re='(^|[[:space:]/])ssh([[:space:]]|$).*(deploy|projects/pf)'

check_env_files() {
  local w base words
  read -ra words <<<"$1"
  for w in ${words[@]+"${words[@]}"}; do
    base=${w##*/}
    base=${base##*=}
    case $base in
      *.example) ;;
      .env | .env.* | .env\*)
        block "$w may hold secrets, and agents do not read .env files (AGENTS.md, Invariants). Read .env.example for the variable names." ;;
    esac
  done
}

# Pushes that would update main or dev: an explicit refspec, --all or --mirror, or a plain push
# from a checkout that is on one of them.
check_push() {
  local dir=$1 w skip='' refs=() positionals=() r dst first=1
  for w in ${sub_args[@]+"${sub_args[@]}"}; do
    if [ -n "$skip" ]; then
      [ "$skip" = repo ] && first=0
      skip=
      continue
    fi
    case $w in
      --all | --mirror) block "git push $w can update main or dev. Push your branch by name." ;;
      --repo) skip=repo ;;
      --repo=*) first=0 ;;
      -o | --push-option | --receive-pack | --exec) skip=x ;;
      -*) ;;
      *) positionals+=("$w") ;;
    esac
  done
  # Without --repo, the first word is the remote and the rest are refspecs.
  if [ ${#positionals[@]} -le "$first" ]; then
    refs=(HEAD)
  else
    refs=("${positionals[@]:$first}")
  fi
  # The canonical repository (upstream, finlynq/finlynq) is read-only for this work: pushes stay on the fork.
  for w in ${sub_args[@]+"${sub_args[@]}"}; do
    case $w in
      upstream | *finlynq/finlynq*) block "agents never push to the canonical repository (upstream, finlynq/finlynq). Push to origin, the fork." ;;
    esac
  done
  # A push with no remote named goes to the branch's tracking remote.
  if [ ${#positionals[@]} -eq 0 ] && [ -n "$dir" ]; then
    local tracked
    tracked=$(git -C "$dir" config --get "branch.$(git -C "$dir" symbolic-ref --short -q HEAD 2>/dev/null).remote" 2>/dev/null)
    [ "$tracked" = upstream ] && block "the current branch tracks upstream (finlynq/finlynq). Agents never push there. Use git push origin <branch>."
  fi
  for r in "${refs[@]}"; do
    dst=${r#+}
    dst=${dst##*:}
    dst=${dst#refs/heads/}
    if [ "$dst" = HEAD ] || [ "$dst" = @ ]; then
      [ -n "$dir" ] || block "cannot tell which branch this push is from. cd into the checkout by literal path, or name the branch: git push origin <branch>."
      dst=$(git -C "$dir" symbolic-ref --short -q HEAD 2>/dev/null)
    fi
    [[ $dst =~ $protected_re ]] && block "agents never push to main or dev. Push a branch and open a pull request into dev (AGENTS.md, Deployment)."
  done
  return 0
}

# Merges into dev are allowed once CI is green, there are no conflicts and no reviewer asked for
# changes. Merges into main are never allowed: a push to main deploys production.
check_merge() {
  local part=$1 dir=$2 w words skip='' seen_gh='' seen_pr='' seen_merge='' repo='' sel='' state reason
  read -ra words <<<"$part"
  for w in ${words[@]+"${words[@]}"}; do
    if [ -z "$seen_gh" ]; then if [ "${w##*/}" = gh ]; then seen_gh=1; fi; continue; fi
    if [ -n "$skip" ]; then
      if [ "$skip" = R ]; then repo=$w; fi
      skip=
      continue
    fi
    case $w in
      -R | --repo) skip=R; continue ;;
      --repo=*) repo=${w#--repo=}; continue ;;
      --admin) block "gh pr merge --admin skips the checks this hook enforces (AGENTS.md, Pull requests)." ;;
    esac
    if [ -z "$seen_pr" ]; then if [ "$w" = pr ]; then seen_pr=1; else return 0; fi; continue; fi
    if [ -z "$seen_merge" ]; then if [ "$w" = merge ]; then seen_merge=1; else return 0; fi; continue; fi
    case $w in
      -t | --subject | -b | --body | -F | --body-file | -A | --author-email | --match-head-commit) skip=x ;;
      -*) ;;
      *) if [ -z "$sel" ]; then sel=$w; fi ;;
    esac
  done
  [ -n "$seen_merge" ] || return 0
  [ -n "$dir" ] || block "cannot tell which folder gh pr merge runs in. cd into the checkout by literal path first."
  state=$(cd "$dir" && gh pr view ${sel:+"$sel"} ${repo:+-R "$repo"} --json baseRefName,mergeable,reviewDecision,statusCheckRollup 2>/dev/null) ||
    block "could not read the pull request's checks with gh pr view. Pass the PR number to gh pr merge, and pass any message with --body-file."
  if [ "$(jq -r '.baseRefName // ""' <<<"$state")" = main ]; then
    block "agents never merge into main. Merging into main deploys production (deploy-prod.yml), and the person promotes dev to main (AGENTS.md, Deployment)."
  fi
  reason=$(jq -r '
    def s: if (.conclusion // "") != "" then .conclusion
      elif (.state // "") != "" then .state
      else (.status // "PENDING") end;
    if .mergeable == "CONFLICTING" then "the pull request has merge conflicts. Merge dev into the branch and push."
    elif .mergeable != "MERGEABLE" then "GitHub is still checking the pull request for conflicts. Retry in a moment."
    elif .reviewDecision == "CHANGES_REQUESTED" then "a reviewer asked for changes. Address them first."
    elif (.statusCheckRollup | length) == 0 then "the pull request has no CI checks yet. Wait for CI to start, then retry."
    else
      [.statusCheckRollup[] | select(s as $x | ["SUCCESS", "NEUTRAL", "SKIPPED"] | index($x) | not)]
      | if length > 0 then "CI is not green yet: " + (map((.name // .context) + " " + s) | join(", ")) + ". Wait for it, or fix the failure."
        else "" end
    end' <<<"$state")
  if [ -n "$reason" ]; then block "not merging: $reason"; fi
  return 0
}

read_input
[[ $cmd =~ $graphql_merge_re ]] && block "merge with gh pr merge <number>, so this hook can check CI first."
split_parts
dir=$(resolve_dir "$cwd" .) || dir=

for part in ${parts[@]+"${parts[@]}"}; do
  if [[ $part =~ $deploy_script_re ]]; then
    block "agents never run deploy.sh. Production and dev deploy from CI when a branch is pushed (AGENTS.md, Deployment)."
  fi
  [[ $part =~ $docker_push_re ]] && block "agents do not push container images. Images are built and published by CI (AGENTS.md, Deployment)."
  [[ $part =~ $ssh_deploy_re ]] && block "agents do not SSH to the deploy hosts (AGENTS.md, Deployment)."
  if [[ $part =~ $workflow_re ]]; then
    block "agents do not start, rerun or change GitHub workflows. Deploys run from CI on push; fix a failing check and push instead (AGENTS.md, Deployment)."
  fi
  [[ $part =~ $dispatch_re ]] && block "agents do not dispatch or rerun workflows through the API (AGENTS.md, Deployment)."
  if [[ $part =~ (^|[[:space:]/])gh[[:space:]] && $part == *finlynq/finlynq* && $part =~ $gh_write_re ]]; then
    block "agents do not write to the canonical repository (finlynq/finlynq) with gh. Pull requests, issues and comments stay on the fork (AGENTS.md, Remotes). Reads (gh pr view, gh issue view) are fine."
  fi
  [[ $part =~ $api_merge_re ]] && block "merge with gh pr merge <number>, so this hook can check CI first."
  check_env_files "$part"
  if git_args "$part" "$dir" push; then
    check_push "$git_dir"
  fi
  check_merge "$part" "$dir"
  dir=$(next_dir "$part" "$dir")
done
exit 0
