#!/usr/bin/env bash
# GitHub's "[remote rejected] main (fatal error in commit_refs)" (30 Nov, ~22:55 onwards) must not break a group into
# one-by-one merges, nor turn a merge into a single-parent commit: tools/git_merge.sh confirms main against the commit
# it sent and otherwise retries the same request on the live main.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
fixture=$(mktemp -d)
Q=/tmp/oma-merge-spool
cleanup() { rm -rf "$fixture" "$Q"; }
trap cleanup EXIT
[[ -z ${KEEP:-} ]] || trap - EXIT
rm -rf "$Q"
real_git=$(command -v git)
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
unset GITHUB_WORKSPACE OMA_WRITER_SPACING OMA_MERGE_ALONE || :
sleep() { :; }; export -f sleep

# A git that answers the first push to main like GitHub's failed ref transaction. FAIL_MODE=lost: nothing is updated;
# FAIL_MODE=landed: the update happens but the answer is the same error.
mkdir -p "$fixture/bin"
cat > "$fixture/bin/git" <<EOF
#!/usr/bin/env bash
for a in "\$@"; do
  if [[ \$a == push && ! -e "$fixture/failed-once" ]]; then
    touch "$fixture/failed-once"
    if [[ \${FAIL_MODE:-lost} == landed ]]; then "$real_git" "\$@" >/dev/null 2>&1 || exit 1; fi
    echo "To file://$fixture/origin.git" >&2
    echo " ! [remote rejected]     0000000 -> main (fatal error in commit_refs)" >&2
    echo "error: failed to push some refs to 'file://$fixture/origin.git'" >&2
    exit 1
  fi
done
exec "$real_git" "\$@"
EOF
chmod +x "$fixture/bin/git"

setup() {
  rm -rf "$fixture"/origin.git "$fixture"/seed "$fixture"/work_* "$fixture/failed-once" "$Q"
  git init -q --bare -b main "$fixture/origin.git"
  git init -q -b main "$fixture/seed"
  mkdir -p "$fixture/seed/tools" "$fixture/seed/.github" "$fixture/seed/proofs"
  cp "$here/tools/merger_spacing.sh" "$fixture/seed/tools/"
  printf '0\n' > "$fixture/seed/.github/merger-push-gap"
  echo base > "$fixture/seed/proofs/base.lean"
  git -C "$fixture/seed" add -A && git -C "$fixture/seed" commit -qm base
  git -C "$fixture/seed" push -q "file://$fixture/origin.git" main
  local pr
  for pr in 11 12; do
    git -C "$fixture/seed" checkout -q -b "pr$pr" main
    echo "theorem t$pr : True := trivial" > "$fixture/seed/proofs/p$pr.lean"
    git -C "$fixture/seed" add -A && git -C "$fixture/seed" commit -qm "p$pr"
    git -C "$fixture/seed" push -q "file://$fixture/origin.git" "HEAD:refs/pull/$pr/head"
    git -C "$fixture/seed" checkout -q main
  done
  for slot in 1 2; do
    mkdir -p "$fixture/work_$slot"
    git clone -q "file://$fixture/origin.git" "$fixture/work_$slot/base"
  done
}

merge() {  # slot pr [env...]
  local slot=$1 pr=$2; shift 2
  local head
  head=$(git -C "$fixture/seed" rev-parse "pr$pr")
  ( cd "$fixture/work_$slot" && env PATH="$fixture/bin:$PATH" REPO=o/r PR=$pr HEAD_SHA=$head FPATH=proofs/p$pr.lean \
      MODE=new TITLE="p$pr" "$@" bash "$here/tools/git_merge.sh" 2> "$fixture/work_$slot/gm.log" )
}

main_has() { git --git-dir="$fixture/origin.git" cat-file -e "main:$1" 2>/dev/null; }
two_parents() { [[ $(git --git-dir="$fixture/origin.git" rev-list --parents -n1 "$1" | wc -w) == 3 ]]; }

# 1. A group whose first push is refused by the failed ref update is retried as a group, not handed back.
setup
exec 8> /tmp/oma-git-merge-main.lock
flock 8
merge 1 11 & a=$!
merge 2 12 & b=$!
for _ in $(seq 100); do [[ $(ls "$Q/req" 2>/dev/null | grep -vc '^\.') == 2 ]] && break; command sleep 0.1; done
flock -u 8
wait "$a"; wait "$b"
main_has proofs/p11.lean && main_has proofs/p12.lean
cat "$fixture"/work_*/gm.log | grep -q 'group commit: 2 merges in one push'
cat "$fixture"/work_*/gm.log | grep -q 'GitHub ref update failed (try 1)'
! cat "$fixture"/work_*/gm.log | grep -q 'group push refused'
two_parents main && two_parents main~1

# 2. The update landed although the answer was the error: confirmed, not pushed again, not handed back.
setup
FAIL_MODE=landed
export FAIL_MODE
flock 8
merge 1 11 & a=$!
merge 2 12 & b=$!
for _ in $(seq 100); do [[ $(ls "$Q/req" 2>/dev/null | grep -vc '^\.') == 2 ]] && break; command sleep 0.1; done
flock -u 8
wait "$a"; wait "$b"
main_has proofs/p11.lean && main_has proofs/p12.lean
cat "$fixture"/work_*/gm.log | grep -q 'group commit: 2 merges in one push.*refs-confirmed'
! cat "$fixture"/work_*/gm.log | grep -q 'retrying'
[[ $(git --git-dir="$fixture/origin.git" rev-list --first-parent --count main) == 3 ]]
unset FAIL_MODE

# 3. One-by-one merge: retried as a two-parent merge, never the single-parent fallback that closes the pull request.
setup
merge 1 11 OMA_MERGE_ALONE=1
main_has proofs/p11.lean
two_parents main
grep -q 'GitHub ref update failed, retrying' "$fixture/work_1/gm.log"
! grep -q 'two-parent push refused' "$fixture/work_1/gm.log"
echo "test_git_merge_commit_refs: ok"
