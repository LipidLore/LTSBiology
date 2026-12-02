#!/usr/bin/env bash
# batch_check.sh prepare(): the duplicate and shortest-proof rules answer before anything compiles.
# A proof already on main is turned away unless tools/prooflen.py finds it at least 5% and 20 characters shorter;
# a new id goes on to the sandbox. Run: bash tests/test_batch_prepare.sh
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export BC="$T/bc" WS="$T/ws"
source <(sed '/^case "\$CMD" in/,$d' "$repo/tools/batch_check.sh")
g() { git -C "$WS" -c user.name=t -c user.email=t@t "$@"; }
git init -q "$WS"; mkdir -p "$WS/tools" "$WS/data" "$WS/reductions" "$WS/statements" "$WS/proofs"
cp "$repo/tools/prooflen.py" "$WS/tools/"; touch "$WS/data/.keep" "$WS/reductions/.keep" "$WS/statements/.keep"
long="theorem OMA.solution : P := by
  $(printf 'have h%d : True := trivial\n  ' $(seq 1 12))exact proof_of_p"
printf '%s\n' "$long" > "$WS/proofs/Old.p.lean"
g add -A; g commit -qm main; MAIN=$(g rev-parse HEAD)
# Merge commit of a pull request that writes $2 into $1 (first parent: main).
pr() { g checkout -q --detach "$MAIN"; printf '%s\n' "$2" > "$WS/$1"; g add -A; g commit -qm pr
       local H; H=$(g rev-parse HEAD); g checkout -q --detach "$MAIN"
       g merge -q --no-ff --no-edit "$H" >/dev/null; g rev-parse HEAD
       g checkout -q --detach "$MAIN"; }   # the worker's checkout stays at main
fail=0
expect() {  # name, merge, "verdict:<substring>" or "sandbox"
  local W="$T/w-$1" rc=0 staged; prepare "$W" 1 "$2" || rc=$?
  if [[ $3 == sandbox ]]; then
    if [[ $rc == 1 && -f "$W/file" ]]; then
      staged=$(cat "$W/file")
      if [[ $staged == proofs/* ]] && cmp -s "$W/root/$staged" <(g show "$2:$staged"); then echo "PASS $1"; return; fi
    fi
    echo "FAIL $1 (rc $rc): $(cat "$W/verdict.json" 2>/dev/null)"; fail=1
  elif [[ $rc == 0 && ! -e "$W/root/tools" ]] && grep -qF -- "${3#verdict:}" "$W/verdict.json"; then echo "PASS $1"
  else echo "FAIL $1 (rc $rc): $(cat "$W/verdict.json" 2>/dev/null)"; fail=1; fi
}
# not shorter (a renamed hypothesis): rejected with the lengths, nothing compiled
expect not-shorter "$(pr proofs/Old.p.lean "${long//h1/hh}")" 'verdict:"verdict": "rejected", "reason": "already proved: proofs/Old.p.lean is on main. A new proof replaces it only if it is at least 5% and 20 characters shorter'
expect not-shorter-lengths "$(pr proofs/Old.p.lean "${long//h1/hh}")" 'verdict:(yours: '
# clearly shorter: goes on to lint and compile
expect shorter "$(pr proofs/Old.p.lean "theorem OMA.solution : P := by
  exact proof_of_p")" sandbox
# a new id is not affected by the rule
expect new-id "$(pr proofs/New.q.lean "theorem OMA.solution : Q := by
  exact proof_of_q")" sandbox
# A different filing may have landed after the PR's merge revision was generated.
reduction=$(pr reductions/Old.p.R1.lean 'submitted reduction')
printf '%s\n' 'merged reduction' > "$WS/reductions/Old.p.R1.lean"
g add reductions; g commit -qm 'merge reduction'
expect duplicate-reduction "$reduction" 'verdict:already on main: reductions/Old.p.R1.lean'
(
  cp "$repo/tools/"{check.sh,lint.py,proof_checkout.py} "$WS/tools/"
  cat > "$WS/data/catalog.json" <<'JSON'
{"meta": {}, "problems":[{"id":"Test.problem","decl":"Test.problem","kind":"known","module":"FormalConjectures.Test"}]}
JSON
  printf '%s\n' '{"problems":[{"id":"fixture"}]}' > "$WS/data/extra.json"
  echo 'theorem main : True := by sorry' > "$WS/statements/fixture.lean"
  echo 'def H1 : Prop := True' > "$WS/reductions/fixture.R1.lean"
  echo 'def H1 : Prop := True' > "$WS/reductions/fixture.R1.H1.R1.lean"
  touch "$WS/statements/unrelated.lean"
  g add -A; g commit -qm 'lint fixtures'; MAIN=$(g rev-parse HEAD)
  export OMA_FC="$T/fc"
  if [[ ${BATCH_TEST_BWRAP:-0} != 1 ]]; then
    lint_in_sandbox() {
      local W="$1" F="$2" rc=0
      (cd "$W/root" && bash tools/check.sh "$F" "$W/out/lint.json" --batch-lint-only) || rc=$?
      [[ $rc == 0 || $rc == 1 ]] && [[ -s "$W/out/lint.json" ]]
    }
  fi
  proof='import FormalConjectures.Test
theorem OMA.solution : type_of% @Test.problem := by
  exact proof_of_p'
  compare_lint() {
    local file="$1" source="$2" W="$T/fast-lint" rc=0 reference=0 merge
    merge=$(pr "$file" "$source")
    prepare "$W" 24 "$merge" || rc=$?
    OMA_FC= prepare "$T/full-lint" 24 "$merge" || reference=$?
    [[ $reference == 1 ]]
    (cd "$T/full-lint/root" && bash tools/check.sh "$file" "$T/reference.json" --batch-lint-only) || true
    if [[ $rc == 0 ]]; then
      cmp "$W/verdict.json" "$T/reference.json"
    else
      cmp "$W/lint.json" "$T/reference.json"
    fi
  }
  compare_lint proofs/Test.problem.lean "${proof/exact proof_of_p/sorry}"
  [[ ! -e "$T/fast-lint/root/statements/unrelated.lean" ]]
  jq -e '.verdict == "rejected"' "$T/fast-lint/verdict.json" >/dev/null
  compare_lint proofs/Test.problem.lean "$proof"
  [[ ! -e "$T/fast-lint/root/statements/unrelated.lean" ]]
  compare_lint proofs/fixture.R1.H1.R1.H1.lean 'import OMAReductions.R_fixture_R1_H1_R1
theorem OMA.solution : OMA.R_fixture_R1_H1_R1.H1 := by
  trivial'
  [[ -f "$T/fast-lint/root/statements/unrelated.lean" && -f "$T/fast-lint/root/reductions/fixture.R1.lean" ]]
  compare_lint proofs/fixture.R2.H1.lean 'missing prerequisite'
  jq -e '.missingPrerequisite == "reductions/fixture.R2.lean"' "$T/fast-lint/verdict.json" >/dev/null
  [[ ! -e "$T/fast-lint/root/statements/unrelated.lean" ]]
  echo 'PASS lint parity, nested staging and missing prerequisite'
)
exit $fail
