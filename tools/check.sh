#!/usr/bin/env bash
# Compile one submitted proof against the pinned formal-conjectures and audit its axioms.
# Usage: tools/check.sh proofs/<id>.lean [verdict.json]
# Needs OMA_FC = a formal-conjectures checkout at the commit in data/catalog.json, with the Mathlib cache.
set -uo pipefail
FILE="$1"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# The verdict path is made absolute now: the script later moves into the formal-conjectures checkout, and a relative
# path would land the verdict there instead of where the caller looks for it.
if [ -n "${2:-}" ]; then OUT="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"; else OUT=/dev/stdout; fi
FC="${OMA_FC:-$ROOT/.oma/formal-conjectures}"
if [[ ${3:-} == --batch-lint-result ]]; then
  # The batch harness mounts its lint result and the same inputs read-only.
  LINT=$(cat /work/lint.json) || exit 2
  LINT_OK=0
else
  LINT="$(python3 -I "$ROOT/tools/lint.py" "$FILE" "$ROOT/data/catalog.json")"; LINT_OK=$?
fi
# Only the end of the log is kept, and it is cut here: one argument may not exceed 128 KB, and a long compiler log used
# to make python fail to start, leaving an empty verdict ("checker produced no verdict") for a proof that just failed.
emit() { local L="${3:-}"; [ "${#L}" -le 6000 ] || L="${L: -6000}"
  python3 -I -c 'import json,sys; d=json.loads(sys.argv[1]); d.update(verdict=sys.argv[2], reason=sys.argv[3], log=sys.argv[4][-6000:]); print(json.dumps(d, ensure_ascii=False))' "$LINT" "$1" "$2" "$L" > "$OUT"; }
if [ $LINT_OK -ne 0 ]; then emit rejected "lint: $(python3 -I -c 'import json,sys;print("; ".join(json.loads(sys.argv[1])["errors"]))' "$LINT")"; exit 1; fi
if [[ ${3:-} == --batch-lint-only ]]; then
  printf '%s\n' "$LINT" > "$OUT"
  exit $?
fi
# Batch checks start with an empty private project and read-only mounts for
# the trusted template and its dependencies. Lint needs neither project copy.
if [ -n "${OMA_FC_TEMPLATE:-}" ]; then
  if [ "${OMA_FC_SHARED_SOURCES:-}" = 1 ]; then
    # Source directories and Git metadata are mounted read-only. Copy only
    # the root files, including the lakefile this check can edit.
    find "$OMA_FC_TEMPLATE" -mindepth 1 -maxdepth 1 ! -type d -exec cp -a -t "$FC" -- {} +
  else
    (cd "$OMA_FC_TEMPLATE" && tar --exclude=./.lake -cf - .) | tar -xf - -C "$FC"
  fi
  if [ "$?" -ne 0 ] || ! cp -a "$OMA_FC_TEMPLATE/.lake/build" "$FC/.lake/build"; then
    emit fault "could not prepare the formal-conjectures project"
    exit 2
  fi
fi
field() { python3 -I -c 'import json,sys;print(json.loads(sys.argv[1])[sys.argv[2]])' "$LINT" "$1"; }
MODULE="$(field imports)"; THM="$(field theorem)"
WANT="$(python3 -I -c 'import json;print(json.load(open("'"$ROOT"'/data/catalog.json"))["meta"]["upstreamCommit"])')"
HAVE="$(git -C "$FC" rev-parse HEAD 2>/dev/null || echo none)"
[ "$HAVE" = "$WANT" ] || { emit fault "formal-conjectures checkout is at $HAVE, expected $WANT (run tools/oma.sh setup)"; exit 2; }
cd "$FC"
configure_library() {
  local source="$ROOT/$1" library=$2
  [[ -d "$source" || ${OMA_CHECK_GIT_SOURCE:-} == 1 ]] || return 0
  mkdir -p "$library" || return 1
  # Merged files were accepted when submissions compiled with Lean's defaults (autoImplicit on, until 30 Nov), and
  # some rely on it (an unbound `n`, an undeclared universe `u`): under the package's autoImplicit = false their library
  # build failed and every proof of their steps got a fault (#44017, #126030). The libraries keep the options those
  # files were checked with; new reductions and statements are compiled strictly below, so none relies on them again.
  # (A checkout prepared by an older check.sh has the library without the options: they are added under its globs.)
  python3 -I -c '
import sys
lib = sys.argv[1]
opts = "leanOptions = { autoImplicit = true, relaxedAutoImplicit = true }"
globs = "globs = [\"%s.+\"]" % lib
text = open("lakefile.toml", encoding="utf-8").read()
if "name = \"%s\"" % lib not in text:
    text += "\n[[lean_lib]]\nname = \"%s\"\n%s\n%s\n" % (lib, globs, opts)
elif globs + "\n" + opts not in text:
    text = text.replace(globs + "\n", globs + "\n" + opts + "\n", 1)
else:
    sys.exit(0)
open("lakefile.toml", "w", encoding="utf-8").write(text)
' "$library" || return 1
}
# Keep Bash's glob order: two historical filenames can map to the same Lean
# module. Feed the paths on stdin so large catalogues never hit the argv limit.
copy_library() {
  local source="$ROOT/$1" library=$2 prefix=$3
  [ -d "$source" ] || return 0
  printf '%s\0' "$source"/*.lean | python3 -I -c '
import os, re, shutil, sys
library, prefix = sys.argv[1:]
for raw in sys.stdin.buffer.read().split(b"\0"):
    if raw and os.path.exists(raw):
        name = os.fsdecode(os.path.basename(raw))[:-5]
        module = prefix + re.sub(r"[^A-Za-z0-9]", "_", name) + ".lean"
        shutil.copyfile(raw, os.path.join(library, module))
' "$library" "$prefix"
}
# Lint limits the submission to its required import and optional Mathlib imports.
# Mathlib and the pinned FormalConjectures cannot depend on our merged libraries.
if ! configure_library reductions OMAReductions || ! configure_library statements OMAStatements; then
  emit fault "could not prepare merged Lean modules"
  exit 2
fi
if [[ $MODULE != Mathlib && $MODULE != FormalConjectures.* ]]; then
  # Keep the full copy as a fallback for unusual historical sources and filename collisions.
  STAGING_ARGS=()
  if [[ ${OMA_CHECK_GIT_SOURCE:-} == 1 ]]; then STAGING_ARGS=(--git); fi
  STAGING_LOG="$(timeout 60 lean --run "$ROOT/tools/oma_stage.lean" "$ROOT" "$MODULE" ${STAGING_ARGS[@]+"${STAGING_ARGS[@]}"} 2>&1)" || {
    printf 'Selective library staging fell back to the full copy: %s\n' "${STAGING_LOG: -1000}" >&2
    if { [[ ${OMA_CHECK_GIT_SOURCE:-} == 1 ]] &&
         ! python3 -I "$ROOT/tools/proof_checkout.py" --full "$FILE"; } ||
       ! copy_library reductions OMAReductions R_ || ! copy_library statements OMAStatements S_; then
      emit fault "could not prepare merged Lean modules" "$STAGING_LOG"
      exit 2
    fi
  }
fi
TYPE="$(field type)"
if [ "$MODULE" != "Mathlib" ]; then
  # Builds only what the submission imports: one problem file, or a chain of merged reductions (seconds to a few
  # minutes when formal-conjectures' libraries come prebuilt, as in CI). 20 minutes, so that with the 30 for the
  # submission itself a check ends with a verdict inside its job's 60-minute limit.
  LOG="$(timeout 1200 lake build "$MODULE" 2>&1)" || { emit fault "could not build imported module $MODULE" "$LOG"; exit 2; }
fi
SUB="OMASubmission_$$.lean"
# A problem that asks for a value: audit with the placeholder's value skipped (tools/oma_audit.lean).
SKIP="$(python3 -I -c 'import json,sys;print(" ".join(json.loads(sys.argv[1]).get("skipAxiomsOf") or []))' "$LINT")"
# Statement guard. `theorem OMA.solution : type_of% @X` elaborates with namespace OMA open, so a file that also
# declared its own OMA.X (or, in a reduction, a lemma named X inside its namespace) would prove that instead of the
# catalogue's statement and still pass the axiom audit. This line, appended after the file, re-states the expected
# type with every name taken from the root namespace and checks the submitted theorem against it: if the file proved
# anything else, the file does not compile. (Reported privately by Ryan of Sentria, 28 Nov 2026.)
GUARD="$(python3 -I -c '
import json, sys
d = json.loads(sys.argv[1]); t = d.get("target") or ""; th = d.get("theorem") or ""; ty = d.get("type")
if not t or not th or ty == "statement":
    sys.exit()
root = ("type_of% @_root_." + t[len("type_of% @"):]) if t.startswith("type_of% @") else ("_root_." + t)
if ty == "reduction":
    ns = th[: -len(".main")]
    chain = "".join("_root_.%s.H%d → " % (ns, i) for i in range(1, len(d.get("hypotheses") or []) + 1))
    print("example : %s%s := _root_.%s" % (chain, root, th))
elif d.get("skipAxiomsOf"):
    print("example : _root_.%s = _root_.OMA.answer → %s := _root_.%s" % (d["skipAxiomsOf"][0], root, th))
elif th.endswith(".disproof"):
    print("example : ¬ (%s) := _root_.%s" % (root, th))
else:
    print("example : %s := _root_.%s" % (root, th))
' "$LINT")"
# A secret marker printed right before the axiom report: only output after it is trusted, so nothing the submission
# prints (#eval, IO.println, a custom command) can pose as the report (1 Dec: a forged line passed the audit).
NONCE="OMA_AUDIT_$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
if [ -n "$SKIP" ]; then
  { cat "$ROOT/$FILE" 2>/dev/null || cat "$FILE"; printf '\n%s\n' "$GUARD"; cat "$ROOT/tools/oma_audit.lean"; printf '\n#print "%s"\n#oma_axioms %s skipping %s\n' "$NONCE" "$THM" "$SKIP"; } > "$SUB"
else
  { cat "$ROOT/$FILE" 2>/dev/null || cat "$FILE"; printf '\n%s\n#print "%s"\n#print axioms %s\n' "$GUARD" "$NONCE" "$THM"; } > "$SUB"
fi
# `lake build` compiles with the package's leanOptions (formal-conjectures: autoImplicit = false), `lake env lean` does
# not. Reductions and statements are later built as libraries for the files that import them: one that compiled here
# only thanks to an auto-bound variable was accepted, then failed to build and blocked every step below it (#126030).
OPTS=(); case "$TYPE" in reduction|statement) OPTS=(-DautoImplicit=false -DrelaxedAutoImplicit=false) ;; esac
LOG="$(timeout 1800 lake env lean ${OPTS[@]+"${OPTS[@]}"} "$SUB" 2>&1)"; RC=$?
rm -f "$SUB"
[ $RC -eq 124 ] && { emit rejected "timeout: over 30 minutes" "$LOG"; exit 1; }
[ $RC -ne 0 ] && { emit rejected "does not compile" "$LOG"; exit 1; }
# Read the whole pipe. With grep -q an early match can close it while printf is
# still writing, making pipefail hide the match behind a SIGPIPE.
SCAN_RC=0
printf '%s\n' "$LOG" | grep -aE '(^|:)[0-9]+:[0-9]+: error' >/dev/null || SCAN_RC=$?
case "$SCAN_RC" in
  0) emit rejected "compiler reported errors" "$LOG"; exit 1 ;;
  1) ;;
  *) emit fault "compiler diagnostic scan failed" "$LOG"; exit 2 ;;
esac
if [ "$TYPE" = "statement" ]; then
  # A statement keeps exactly one sorry (the body of main); the only question a machine can answer is
  # whether it elaborates. Whether it says what the problem says is decided by a person.
  emit accepted "the statement compiles; it now needs a human review of the translation" "$LOG"; exit 0
fi
# Stream the full log to avoid the per-argument size limit. Decode it the same
# way Python decoded argv.
if ! AX="$(printf '%s' "$LOG" | python3 -I -c '
import os, re, sys
log, thm, nonce = os.fsdecode(sys.stdin.buffer.read()), sys.argv[1], sys.argv[2]
cut = log.rfind(nonce)
if cut < 0:
    print("NOAX"); sys.exit()
log = log[cut + len(nonce):]
quoted_thm = re.escape("\x27" + thm + "\x27")
if re.search(quoted_thm + r" does not depend on any axioms", log):
    print("OK"); sys.exit()
m = re.search(quoted_thm + r" depends on axioms: \[(.*?)\]", log, re.S)
if not m:
    print("NOAX"); sys.exit()
ax = {a.strip() for a in m.group(1).replace("\n", " ").split(",") if a.strip()}
bad = ax - {"propext", "Classical.choice", "Quot.sound"}
print("OK" if not bad else "BAD " + ", ".join(sorted(bad)))
' "$THM" "$NONCE")"; then
  emit fault "axiom audit failed" "$LOG"
  exit 2
fi
case "$AX" in
  OK) emit accepted "kernel accepted; axioms within propext, Classical.choice, Quot.sound" "$LOG"; exit 0 ;;
  NOAX) emit rejected "no axiom report for $THM" "$LOG"; exit 1 ;;
  'BAD '?*) emit rejected "uses forbidden axioms: ${AX#BAD }" "$LOG"; exit 1 ;;
  *) emit fault "axiom audit returned an unexpected result" "$LOG"; exit 2 ;;
esac
