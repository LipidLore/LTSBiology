# Sourced by tools/verdict_one.sh, tools/merger_loop.sh and tools/backlog_pass.sh (trusted code; never PR content).
# flagged_hold <id> <main checkout>...: succeeds, printing "held: statement <id> is flagged", when <id> is a key of the
# "flagged" map of content/open_review.json (or content/community_review.json) on main and main has no proofs/<id>.lean
# yet. Such a proof gets no verdict, comment, close or merge from the merger (like tools/merger_hold.txt) until the flag
# is resolved (the id leaves "flagged") or a person merges a proof by hand. Statements, reductions and replacements of a
# proof already on main are never held. Everything is read from the commit HEAD of the first checkout given that is a
# readable git repository (main as the merger last pulled it, not the worktree, which can hold the checked file), or
# from its files when it has no git; a pull request's own copy of these files is never read. No API call.
flagged_hold() {
  local id=$1 dir src json
  shift
  [[ $id =~ ^[A-Za-z0-9_.\'-]+$ ]] || return 1
  for dir in "$@"; do
    [[ -n $dir && -d $dir ]] || continue
    if git -C "$dir" rev-parse -q --verify HEAD^{commit} >/dev/null 2>&1; then
      # an unreadable review file (a gc or reset running in that checkout) means: ask the next checkout
      git -C "$dir" cat-file -e HEAD:content/open_review.json 2>/dev/null || continue
      git -C "$dir" cat-file -e "HEAD:proofs/$id.lean" 2>/dev/null && return 1   # proved on main: nothing to hold
      for src in content/open_review.json content/community_review.json; do
        json=$(git -C "$dir" show "HEAD:$src" 2>/dev/null) || continue
        if jq -e --arg id "$id" '(.flagged // {}) | type == "object" and has($id)' <<< "$json" >/dev/null 2>&1; then
          echo "held: statement $id is flagged ($src on main)"; return 0
        fi
      done
      return 1
    fi
    if [[ -e $dir/content/open_review.json ]]; then
      [[ -e $dir/proofs/$id.lean ]] && return 1
      for src in content/open_review.json content/community_review.json; do
        [[ -r $dir/$src ]] || continue
        if jq -e --arg id "$id" '(.flagged // {}) | type == "object" and has($id)' "$dir/$src" >/dev/null 2>&1; then
          echo "held: statement $id is flagged ($src on main)"; return 0
        fi
      done
      return 1
    fi
  done
  return 1
}
