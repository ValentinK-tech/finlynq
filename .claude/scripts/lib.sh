# shellcheck shell=bash disable=SC2034
# Sourced by the Bash hooks in this folder. The hooks guard against agent mistakes; they are not a
# security control. They read the command as text, so variables, aliases and eval are not followed.

# read_input: sets $cmd and $cwd from the hook's JSON on stdin.
read_input() {
  local input
  input=$(cat)
  cmd=$(jq -r '.tool_input.command // ""' <<<"$input")
  cwd=$(jq -r '.cwd // ""' <<<"$input")
  [ -n "$cwd" ] || cwd=$PWD
}

# split_parts: sets the array $parts to the simple commands in $cmd, in order. Line continuations
# are joined, quotes are dropped, and the shell's separators and redirections become breaks.
# File descriptor numbers of redirections (2>&1, 2>/dev/null) are dropped, so they never read as words.
split_parts() {
  local flat line
  flat=$(printf '%s\n' "$cmd" | awk '{ if (sub(/\\$/, " ")) printf "%s", $0; else print }' |
    sed -E 's/[0-9]*>&[0-9-]*/ /g; s/(^|[[:space:]])[0-9]+([<>])/\1\2/g' |
    tr -d "\"'" | tr ';&|()`{}<>' '\n\n\n\n\n\n\n\n\n\n')
  parts=()
  while IFS= read -r line; do
    [[ $line =~ [^[:space:]] ]] && parts+=("$line")
  done <<<"$flat"
}

# resolve_dir <base> <target>: prints <target> as an absolute path, resolved from <base>.
# Fails when the target holds a variable or does not exist.
resolve_dir() {
  local base=$1 t=${2/#\~/$HOME}
  case "$t" in *'$'*) return 1 ;; esac
  (cd "$base" 2>/dev/null && cd "$t" 2>/dev/null && pwd -P)
}

# next_dir <part> <dir>: prints the folder the next part runs in. A literal `cd <dir>` moves it;
# a `cd` it cannot resolve prints nothing, which callers treat as unknown.
next_dir() {
  local re='^[[:space:]]*cd[[:space:]]+([^[:space:]]+)[[:space:]]*$'
  if [[ $1 =~ $re ]]; then
    [ -n "$2" ] && resolve_dir "$2" "${BASH_REMATCH[1]}"
    return 0
  fi
  printf '%s' "$2"
}

# git_args <part> <dir> <subcommand>: when <part> runs `git ... <subcommand>`, sets $git_dir to the
# folder git runs in (after any -C) and the array $sub_args to the words after the subcommand.
git_args() {
  local w words skip='' seen_git='' gdir=$2
  read -ra words <<<"$1"
  for w in ${words[@]+"${words[@]}"}; do
    if [ -z "$seen_git" ]; then
      [ "${w##*/}" = git ] && seen_git=1
      continue
    fi
    if [ -n "$skip" ]; then
      [ "$skip" = C ] && { [ -n "$gdir" ] && gdir=$(resolve_dir "$gdir" "$w") || gdir=; }
      skip=
      continue
    fi
    case $w in
      -C) skip=C ;;
      -c | --git-dir | --work-tree | --namespace) skip=x ;;
      -*) ;;
      "$3")
        git_dir=$gdir
        sub_args=()
        local rest=${1#*[[:space:]]"$3"}
        [ "$rest" != "$1" ] && read -ra sub_args <<<"$rest"
        return 0
        ;;
      *) return 1 ;;
    esac
  done
  return 1
}
