#!/usr/bin/env bash
# A slot whose request already has its result must not wait for the main lock to read it (tools/git_merge.sh
# wait_main_lock): another leader may hold the lock through a whole push gap.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
fixture=$(mktemp -d)
Q=/tmp/oma-merge-spool
holder=""
cleanup() { [[ -z $holder ]] || kill "$holder" 2>/dev/null || :; rm -rf "$fixture" "$Q"; }
trap cleanup EXIT
rm -rf "$Q"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
unset GITHUB_WORKSPACE OMA_WRITER_SPACING OMA_MERGE_ALONE || :
fail() { echo "FAIL: $*" >&2; exit 1; }

git init -q --bare -b main "$fixture/origin.git"
git init -q -b main "$fixture/seed"
mkdir -p "$fixture/seed/tools" "$fixture/seed/.github" "$fixture/seed/proofs"
cp "$here/tools/merger_spacing.sh" "$fixture/seed/tools/"
printf '0\n' > "$fixture/seed/.github/merger-push-gap"
echo base > "$fixture/seed/proofs/base.lean"
git -C "$fixture/seed" add -A && git -C "$fixture/seed" commit -qm base
git -C "$fixture/seed" push -q "file://$fixture/origin.git" main
git -C "$fixture/seed" checkout -q -b pr11 main
echo "theorem t11 : True := trivial" > "$fixture/seed/proofs/p11.lean"
git -C "$fixture/seed" add -A && git -C "$fixture/seed" commit -qm p11
git -C "$fixture/seed" push -q "file://$fixture/origin.git" "HEAD:refs/pull/11/head"
head11=$(git -C "$fixture/seed" rev-parse HEAD)
mkdir -p "$fixture/work_1"
git clone -q "file://$fixture/origin.git" "$fixture/work_1/base"

run_worker() {  # in the background; output in $fixture/out, exit code in $fixture/rc
  ( set +e; cd "$fixture/work_1" && REPO=o/r PR=11 HEAD_SHA=$head11 FPATH=proofs/p11.lean MODE=new TITLE=p11 \
      bash "$here/tools/git_merge.sh" > "$fixture/out" 2> "$fixture/err"; echo $? > "$fixture/rc" ) &
}
hold_main_lock() {  # $1 seconds
  ( exec 8> /tmp/oma-git-merge-main.lock; flock 8; command sleep "$1" ) &
  holder=$!
  command sleep 1
}

# 1. Another leader holds the main lock for 60 s; this slot's result is published meanwhile.
hold_main_lock 60
rm -f "$fixture/rc"; start=$(date +%s); run_worker
for _ in $(seq 1 100); do req=$(ls "$Q/req" 2>/dev/null | grep -v '^\.' | head -1 || true); [[ -n $req ]] && break; command sleep 0.1; done
[[ -n $req ]] || fail "no request published"
printf 'OK\t%s\n' 1111111111111111111111111111111111111111 > "$Q/res/.$req" && mv "$Q/res/.$req" "$Q/res/$req" && rm -f "$Q/req/$req"
for _ in $(seq 1 200); do [[ -e $fixture/rc ]] && break; command sleep 0.1; done
[[ -e $fixture/rc ]] || fail "the slot still waits for the lock with its result published"
elapsed=$(( $(date +%s) - start ))
(( elapsed < 20 )) || fail "took ${elapsed}s"
[[ $(cat "$fixture/rc") == 0 && $(cat "$fixture/out") == 1111111111111111111111111111111111111111 ]] || fail "rc $(cat "$fixture/rc"), out $(cat "$fixture/out")"
kill "$holder" 2>/dev/null || :; wait "$holder" 2>/dev/null || :; holder=""

# 2. A rule outcome published the same way exits 2 with its reason, still without the lock.
hold_main_lock 60
rm -f "$fixture/rc" "$fixture/out"; run_worker
for _ in $(seq 1 100); do req=$(ls "$Q/req" 2>/dev/null | grep -v '^\.' | head -1 || true); [[ -n $req ]] && break; command sleep 0.1; done
printf 'RULE\talready on main\n' > "$Q/res/.$req" && mv "$Q/res/.$req" "$Q/res/$req" && rm -f "$Q/req/$req"
for _ in $(seq 1 200); do [[ -e $fixture/rc ]] && break; command sleep 0.1; done
[[ $(cat "$fixture/rc" 2>/dev/null) == 2 ]] && grep -q 'already on main' "$fixture/err" || fail "rule outcome: rc $(cat "$fixture/rc" 2>/dev/null), err: $(tail -3 "$fixture/err" 2>/dev/null | tr '\n' ' ')"
kill "$holder" 2>/dev/null || :; wait "$holder" 2>/dev/null || :; holder=""

# 3. With the lock free, the slot leads as before: one merge commit with the head as second parent lands on main.
rm -f "$fixture/rc" "$fixture/out"; run_worker
for _ in $(seq 1 600); do [[ -e $fixture/rc ]] && break; command sleep 0.1; done
[[ $(cat "$fixture/rc" 2>/dev/null) == 0 ]] || fail "leading: rc $(cat "$fixture/rc" 2>/dev/null), $(tail -3 "$fixture/err")"
tip=$(git --git-dir="$fixture/origin.git" rev-parse main)
[[ $(git --git-dir="$fixture/origin.git" rev-parse "$tip^2") == "$head11" ]] || fail "main is not the merge of #11"
echo "git_merge result wait: all checks passed"
