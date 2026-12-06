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
# Matched on the lowercased command. Flags also match with an attached value (-XPOST, --method=POST, -fbody=x).
gh_write_re='(^|[[:space:]])(create|merge|edit|comment|close|reopen|review|ready|delete|transfer|pin|unpin|lock|unlock|rename|sync|fork|update-branch|develop|revert|set|upload|add|archive|alias|-[a-z]*x[^[:space:]]*|--method[^[:space:]]*|-[a-z]*f[^[:space:]]*|--field[^[:space:]]*|--raw-field[^[:space:]]*|--input[^[:space:]]*)([[:space:]]|$)'
graphql_mutation_re='api[[:space:]].*graphql.*mutation'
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

# gh writes (create, merge, edit, comment, a write through the API, ...) must name the fork. Without
# -R, gh picks the remote it prefers, which can be upstream (finlynq/finlynq), so an unnamed write
# is blocked. Only a part whose command word is gh is checked (a printf or a commit message that
# mentions gh is not). Backslashes are dropped first: \gh runs gh. Reads are not checked here.
lower_of() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

check_gh_write() {
  local raw lower n j k w pos repo='' write=''
  local -a words
  raw=${1//\\/}
  read -ra words <<<"$raw"
  # Find the first gh word anywhere in the part (after env, bash -c, a loop, xargs, ...), compared
  # case-insensitively. A part with no gh word is not checked.
  n=0
  while [ "$n" -lt "${#words[@]}" ]; do
    w=$(lower_of "${words[$n]}")
    [ "${w##*/}" = gh ] && break
    n=$((n + 1))
  done
  [ "$n" -lt "${#words[@]}" ] || return 0

  lower=$(lower_of "$raw")
  [[ " $lower " =~ $gh_write_re ]] && write=1
  [ -n "$write" ] || return 0
  [[ $lower =~ $graphql_mutation_re ]] &&
    block "agents do not change data through GraphQL mutations with gh. Use gh pr, gh issue or gh api repos/ValentinK-tech/finlynq/... (AGENTS.md, Pull requests)."
  [[ $lower == *finlynq/finlynq* ]] &&
    block "agents do not write to the canonical repository (finlynq/finlynq) with gh. Pull requests, issues and comments stay on the fork (AGENTS.md, Remotes). Reads (gh pr view, gh issue view) are fine."

  if [ "$(lower_of "${words[$((n + 1))]:-}")" = api ]; then
    # gh api takes no -R: the first path argument must be the fork's repository.
    j=$((n + 2))
    while [ "$j" -lt "${#words[@]}" ]; do
      w=${words[$j]}
      case $w in
        -*)
          case $w in
            -X | --method | -H | --header | -f | -F | --raw-field | --field | --input | -q | --jq | -t | --template | --hostname | -p | --preview) j=$((j + 1)) ;;
          esac ;;
        *) break ;;
      esac
      j=$((j + 1))
    done
    pos=$(lower_of "${words[$j]:-}")
    # Dot segments, double slashes and percent-encoding could reach another repository once normalised.
    case $pos in
      *..* | */./* | *//* | *%*) block "the API path has a dot segment, a double slash or an encoded character. Name the fork plainly: repos/ValentinK-tech/finlynq/... (AGENTS.md, Pull requests)." ;;
    esac
    [ "$pos" = graphql ] &&
      block "GraphQL calls that write are blocked for agents. Use gh pr, gh issue or gh api repos/ValentinK-tech/finlynq/... (AGENTS.md, Pull requests)."
    case $pos in
      repos/valentink-tech/finlynq | repos/valentink-tech/finlynq/* | /repos/valentink-tech/finlynq | /repos/valentink-tech/finlynq/*) return 0 ;;
    esac
    block "a gh api write must name the fork in its path: repos/ValentinK-tech/finlynq/... Without it gh can reach the canonical repository (finlynq/finlynq)."
  fi

  # Every other gh command: the last -R or --repo wins, as it does in gh.
  for ((k = n + 1; k < ${#words[@]}; k++)); do
    w=${words[$k]}
    case $w in
      -R | --repo) repo=${words[$((k + 1))]:-}; k=$((k + 1)) ;;
      --repo=*) repo=${w#--repo=} ;;
    esac
  done
  [ "$(lower_of "$repo")" = valentink-tech/finlynq ] && return 0
  block "a gh write must name the fork: add -R ValentinK-tech/finlynq. Without it gh can pick the canonical repository (finlynq/finlynq)."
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
  check_gh_write "$part"
  [[ $part =~ $api_merge_re ]] && block "merge with gh pr merge <number>, so this hook can check CI first."
  check_env_files "$part"
  if git_args "$part" "$dir" push; then
    check_push "$git_dir"
  fi
  check_merge "$part" "$dir"
  dir=$(next_dir "$part" "$dir")
done
exit 0
