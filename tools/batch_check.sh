#!/usr/bin/env bash
# Batch checker: one runner restores the Lean tree once and checks many pull requests, each in its own sandbox.
# Runs in .github/workflows/batch-check.yml (on main, read-only token, no secrets). Trusted harness: this script, and
# the checker it runs (tools/check.sh, tools/lint.py, tools/prooflen.py), come from main; a pull request contributes
# its one Lean file and nothing else. Verdicts are those of check-proof.yml, step for step (same diff rule, same
# duplicate rule, same lint, same compile and axiom audit); the merger reads them from this job's artifact bv-<shard>
# (tools/batch_verdicts.sh) and gives them exactly as it gives a check-proof run's (tools/verdict_one.sh).
#
#   batch_check.sh worker     long-running (started in the background by the workflow): finds every open pull
#                             request of this shard whose head has no verdict yet (normally via Git alone)
#                             and checks them, newest and oldest interleaved, LANES at a time (a Lean check
#                             uses about one core of the runner's four); see pick() for the order
#   batch_check.sh publish    one round: waits (bounded) for new verdicts and writes $BC/pub (the next step uploads it)
#   batch_check.sh stop       end of the job: no new check, running ones may finish, last publish
#   batch_check.sh once <pr>  check one pull request now and print the verdict (by hand; nothing is recorded)
#
# Each pull request is checked by tools/check.sh inside bubblewrap: no network, empty environment (no token), its own
# pid/ipc/uts/user namespaces, the toolchain, Mathlib and the repository read-only, a fresh writable copy of
# formal-conjectures (its sources and prebuilt libraries) that is thrown away afterwards, a private /tmp, and one output
# directory that only this harness reads. Nothing a check writes survives into another one. A check that fails to
# compile or runs out of time while others ran beside it is checked again alone before that verdict is given, so
# sharing the runner never turns a proof that passes alone into a rejection.
#
# Env: SHARD SHARDS (this job takes the files whose crc32 % SHARDS == SHARD), BC (work dir), WS (checkout of main:
# tools data reductions statements), OMA_FC, ELAN_HOME, BATCH_DEADLINE (unix time: no new check after it), LANES.
# State in $BC: done.tsv (pull request, head, time: verdict given, all shards), rej.tsv (heads check-proof rejected),
# verdicts.jsonl; the census job of the workflow gathers them from the previous run's artifacts.
set -uo pipefail
CMD="${1:-}"
BC="${BC:?}"; WS="${WS:?}"; SHARD="${SHARD:-0}"; SHARDS="${SHARDS:-1}"; LANES="${LANES:-2}"
mkdir -p "$BC/pub"
touch "$BC/done.tsv" "$BC/verdicts.jsonl" "$BC/rej.tsv"
log() { echo "$(date -u +%T) $*"; }

# ---- one check, in two parts -----------------------------------------------------------------------------------------
# prepare: everything that reads git (the diff rule, the duplicate rule, the tree the check will see). Runs in the
# worker itself, one at a time, never while main is being refreshed. Returns 0 with $W/verdict.json when that is the
# verdict already, 1 when the sandbox must decide ($W/file names the file).
stage_submission() {
  local W="$1" F="$2"
  mkdir -p "$W/root/$(dirname "$F")" &&
    rm -f "$W/root/$F" &&
    ln "$W/submission.lean" "$W/root/$F"
}

stage_lint_inputs() {
  local W="$1" F="$2" paths path
  paths=$(python3 -I "$W/root/tools/proof_checkout.py" --prerequisites "$F") || return 1
  mkdir -p "$W/root/reductions" "$W/root/statements" || return 1
  while IFS= read -r path; do
    [[ -n "$path" ]] || continue
    [[ -e "$WS/$path" || -L "$WS/$path" ]] || continue
    cp -al -- "$WS/$path" "$W/root/$path" || return 1
  done <<< "$paths"
  stage_submission "$W" "$F"
}

lint_in_sandbox() {
  local W="$1" F="$2" rc=0
  (ulimit -v 524288 && timeout -k 5 30 bwrap --unshare-all --die-with-parent --new-session --clearenv \
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/sbin /sbin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
    --ro-bind /etc /etc --proc /proc --dev /dev --tmpfs /tmp \
    --ro-bind "$W/root" /work/root --bind "$W/out" /work/out --chdir /work/root \
    --setenv PATH /usr/bin:/bin --setenv HOME /tmp --setenv LANG C.UTF-8 \
    bash tools/check.sh "$F" /work/out/lint.json --batch-lint-only) > "$W/lint.log" 2>&1 || rc=$?
  case "$rc" in
    0) jq -e --arg file "$F" '.ok == true and .file == $file and (.imports | type == "string")' "$W/out/lint.json" >/dev/null 2>&1 ;;
    1) jq -e --arg file "$F" '.ok == false and .file == $file and .verdict == "rejected" and (.reason | startswith("lint: "))' "$W/out/lint.json" >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}

prepare() {  # $1 work dir, $2 PR, $3 merge commit
  local W="$1" PR="$2" M="$3" ST F module
  rm -rf "$W"; mkdir -p "$W/root" "$W/out"
  # Exactly one new file under proofs/, reductions/ or statements/ (check-proof.yml, same texts).
  git -C "$WS" diff --name-status "$M^1" "$M" > "$W/diff.txt" 2>/dev/null || { echo '{"verdict":"fault","reason":"could not read the pull request diff"}' > "$W/verdict.json"; return 0; }
  if [ "$(wc -l < "$W/diff.txt")" != "1" ]; then
    echo '{"verdict":"rejected","reason":"a pull request must add exactly one file under proofs/, reductions/ or statements/ and change nothing else"}' > "$W/verdict.json"; return 0
  fi
  read -r ST F < "$W/diff.txt"
  if ! printf '%s' "$F" | grep -Eq "^(proofs|reductions|statements)/[A-Za-z0-9_.'-]+\.lean$" || { [ "$ST" != "A" ] && ! { [ "$ST" = "M" ] && printf '%s' "$F" | grep -q '^proofs/'; }; }; then
    echo '{"verdict":"rejected","reason":"the one change must be a new file proofs/<id>.lean, reductions/<id>.R<n>.lean or statements/<id>.lean (letters, digits, _ . - only), or a shorter version of a proofs/<id>.lean already on main"}' > "$W/verdict.json"; return 0
  fi
  git -C "$WS" show "$M:$F" > "$W/submission.lean" 2>/dev/null || { echo '{"verdict":"fault","reason":"could not read the submitted file"}' > "$W/verdict.json"; return 0; }
  # Already on main? (shortest-proof rule for a proof; anything else is turned away)
  if git -C "$WS" cat-file -e "HEAD:$F" 2>/dev/null; then
    if printf '%s' "$F" | grep -q '^proofs/'; then
      git -C "$WS" show "HEAD:$F" > "$W/old.lean"
      local RES NEW OLD; read -r RES NEW OLD < <(python3 -I "$WS/tools/prooflen.py" "$W/old.lean" "$W/submission.lean")
      if [ "$RES" != shorter ]; then
        FILE="$F" NEW="$NEW" OLD="$OLD" OUTF="$W/verdict.json" python3 -I -c 'import json,os; json.dump({"verdict":"rejected","reason":"already proved: "+os.environ["FILE"]+" is on main. A new proof replaces it only if it is at least 5% and 20 characters shorter, comments and spaces not counted (yours: "+os.environ["NEW"]+", current: "+os.environ["OLD"]+"); otherwise take another problem"},open(os.environ["OUTF"],"w"))'
        return 0
      fi
    else
      FILE="$F" OUTF="$W/verdict.json" python3 -I -c 'import json,os; json.dump({"verdict":"rejected","reason":"already on main: "+os.environ["FILE"]+" (someone else'"'"'s was merged first); take another problem"},open(os.environ["OUTF"],"w"))'
      return 0
    fi
  fi
  printf '%s' "$F" > "$W/file"
  if cp -al "$WS/tools" "$WS/data" "$W/root/"; then
    # prepare runs synchronously. Main cannot refresh between the minimal lint
    # view and an expansion. The sandbox sees only private hard-linked paths.
    if [[ -n ${OMA_FC:-} ]] && grep -Fq -- --batch-lint-only "$W/root/tools/check.sh" 2>/dev/null &&
       stage_lint_inputs "$W" "$F" && lint_in_sandbox "$W" "$F"; then
      if jq -e '.ok == false' "$W/out/lint.json" >/dev/null && mv "$W/out/lint.json" "$W/verdict.json"; then
        return 0
      fi
      if module=$(jq -er 'select(.ok == true).imports' "$W/out/lint.json") &&
         mv "$W/out/lint.json" "$W/lint.json"; then
        if [[ $module == Mathlib || $module == FormalConjectures.* ]]; then return 1; fi
      else
        rm -f "$W/lint.json"
      fi
    fi
    # Merged modules retain the complete fallback tree, from the same main.
    # The same path also handles lint setup failures and older checker scripts.
    if rm -rf "$W/root/reductions" "$W/root/statements" &&
       cp -al "$WS/reductions" "$WS/statements" "$W/root/" &&
       stage_submission "$W" "$F"; then return 1; fi
  fi
  rm -f "$W/file"
  echo '{"verdict":"fault","reason":"could not prepare the trusted checker tree"}' > "$W/verdict.json"; return 0
}

# Sandbox lint, compilation and axiom audit. The checker copies the read-only
# formal-conjectures template into its private project only after lint passes.
# Mathlib and the toolchain are always read-only.
sandbox() {  # $1 work dir
  local W="$1" F FW RC; F=$(cat "$W/file"); FW="$W/up"; mkdir -p "$FW/.lake/packages"
  local TEMPLATE_ARGS=() LINT_ARGS=() CHECK_ARGS=() source name
  if [[ -f "$W/lint.json" ]]; then
    LINT_ARGS=(--ro-bind "$W/lint.json" /work/lint.json)
    CHECK_ARGS=(--batch-lint-result)
  fi
  # A running worker refreshes its checker from main. Keep the old setup
  # available if a refresh installs a checker that predates deferred copying.
  if grep -Fq OMA_FC_TEMPLATE "$W/root/tools/check.sh"; then
    TEMPLATE_ARGS=(--ro-bind "$OMA_FC" /work/fc-template --setenv OMA_FC_TEMPLATE /work/fc-template)
    if grep -Fq OMA_FC_SHARED_SOURCES "$W/root/tools/check.sh"; then
      TEMPLATE_ARGS+=(--setenv OMA_FC_SHARED_SOURCES 1)
      for source in "$OMA_FC"/* "$OMA_FC"/.[!.]* "$OMA_FC"/..?*; do
        [[ -d "$source" && ! -L "$source" ]] || continue
        name="${source##*/}"
        case "$name" in .lake|OMAReductions|OMAStatements) continue ;; esac
        TEMPLATE_ARGS+=(--ro-bind "$source" "$OMA_FC/$name")
      done
    fi
  elif ! { (cd "$OMA_FC" && tar --exclude=./.lake -cf - .) | tar -xf - -C "$FW" &&
           cp -a "$OMA_FC/.lake/build" "$FW/.lake/build"; }; then
    echo '{"verdict":"fault","reason":"could not prepare the formal-conjectures project"}' > "$W/verdict.json"
    rm -rf "$FW"
    return 0
  fi
  # Memory cap per check (a cgroup through systemd-run, where sudo allows it): one heavy proof is killed alone instead
  # of the whole runner (shards died with "The runner has received a shutdown signal", exit 143). Exit 137 = the cap.
  local CAP=()
  if [ -n "${CHECK_MEM:-}" ] && sudo -n true 2>/dev/null && command -v systemd-run > /dev/null; then
    CAP=(sudo -n systemd-run --quiet --scope -p "MemoryMax=$CHECK_MEM" -p MemorySwapMax=0 --uid="$(id -u)" --gid="$(id -g)" --)
    # probed once per job: if the runner cannot make the scope, checks run uncapped as before (never all faults)
    if [ ! -e "$BC/cap.ok" ] && [ ! -e "$BC/cap.no" ]; then
      if "${CAP[@]}" bwrap --unshare-all --die-with-parent --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib \
          --symlink usr/lib64 /lib64 --proc /proc --dev /dev --tmpfs /tmp /usr/bin/true > /dev/null 2>&1; then touch "$BC/cap.ok"; log "memory cap $CHECK_MEM per check: on"
      else touch "$BC/cap.no"; log "memory cap: systemd-run scope unavailable, checks run uncapped"; fi
    fi
    [ -e "$BC/cap.ok" ] || CAP=()
  fi
  # The optional small lane may run only inside its own enforced scope.
  if [[ ${2:-} == require-cap && ( ${#CAP[@]} == 0 || -e "$BC/cap.no" ) ]]; then return 1; fi
  if (( ${EXTRA_UNTIL:-0} > 0 && ${#CAP[@]} > 0 )); then touch "$W/memory-capped"; fi
  "${CAP[@]}" timeout -k 30 3400 bwrap --unshare-all --die-with-parent --new-session --clearenv \
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/sbin /sbin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
    --ro-bind /etc /etc --proc /proc --dev /dev --tmpfs /tmp \
    --ro-bind "$ELAN_HOME" "$ELAN_HOME" \
    --bind "$FW" "$OMA_FC" --ro-bind "$OMA_FC/.lake/packages" "$OMA_FC/.lake/packages" \
    "${TEMPLATE_ARGS[@]}" "${LINT_ARGS[@]}" \
    --ro-bind "$W/root" /work/root --bind "$W/out" /work/out --chdir /work/root \
    --setenv PATH "$ELAN_HOME/bin:/usr/bin:/bin" --setenv HOME /tmp --setenv LANG C.UTF-8 \
    --setenv ELAN_HOME "$ELAN_HOME" --setenv OMA_FC "$OMA_FC" \
    bash tools/check.sh "$F" /work/out/verdict.json "${CHECK_ARGS[@]}" > "$W/sandbox.log" 2>&1
  RC=$?
  if [ -s "$W/out/verdict.json" ]; then cp "$W/out/verdict.json" "$W/verdict.json"
  elif [ "$RC" = 137 ] && [ "${#CAP[@]}" -gt 0 ]; then printf '{"verdict":"fault","reason":"checker produced no verdict: out of memory (over %s)"}' "$CHECK_MEM" > "$W/verdict.json"
  else printf '{"verdict":"fault","reason":"checker produced no verdict (exit %s)"}' "$RC" > "$W/verdict.json"; fi
  rm -rf "$FW"
}

# ---- record a verdict ------------------------------------------------------------------------------------------------
# Only the fields the merger reads, with their types checked; the pull request and commits come from here, never from
# the file a check wrote. A fault is retried (up to 3 checks) before it is published.
record() {  # $1 work dir, $2 PR, $3 merge, $4 head; sets RECORDED=1 once the verdict is kept for publishing
  local W="$1" PR="$2" M="$3" H="$4" OUT V; RECORDED=0
  OUT=$(BC="$BC" PR="$PR" M="$M" H="$H" python3 -I - "$W/verdict.json" <<'PY'
import json, os, sys, time
try:
    d = json.load(open(sys.argv[1]))
    assert isinstance(d, dict)
except Exception:
    d = {"verdict": "fault", "reason": "unreadable verdict"}
v = d.get("verdict")
if v not in ("accepted", "rejected", "fault"):
    v, d["reason"] = "fault", "unknown verdict"
s = lambda k: d.get(k) if isinstance(d.get(k), str) else None
retry = os.path.join(os.environ["BC"], "recheck.tsv")
rechecked = False
if os.path.isfile(retry):
    with open(retry) as rows:
        rechecked = any(row.split()[:2] == [os.environ["PR"], os.environ["H"]] for row in rows)
print(json.dumps({"pr": int(os.environ["PR"]), "head": os.environ["H"], "merge": os.environ["M"], "verdict": v,
                  "reason": (s("reason") or "")[:2000], "problem": s("problem"), "kind": s("kind"),
                  "polarity": s("polarity"), **({"rechecked": True} if rechecked else {}), "t": int(time.time())}, ensure_ascii=False))
PY
)
  [ -n "$OUT" ] || return 0
  V=$(printf '%s' "$OUT" | python3 -I -c 'import json,sys;print(json.load(sys.stdin)["verdict"])')
  # A worker may have copied main just before a prerequisite landed. Its presence
  # in the merge's first parent is a reason to refresh main. Only a complete
  # new check can decide the submission. A prerequisite missing from the merge's first parent too is a proof filed
  # before its statement or reduction (owner's rule, 30 Nov, #146024): that rejection is published, even when main
  # has the prerequisite by now, and the merger closes the pull request for good (verdict_one.sh, filed-early).
  if [[ $V == rejected && -s "$W/file" ]] && grep -q '"missingPrerequisite"' "$W/verdict.json"; then
    local dependency entry proof problem first="$M^1"
    # No merge ref (the head stands in for it, read_open_refs): the merge GitHub would make has main now as first parent.
    if [[ $M == "$H" ]]; then first=HEAD; fi
    dependency=$(jq -er '.missingPrerequisite | strings' "$W/verdict.json") || dependency=""
    proof=$(<"$W/file")
    problem=${proof#proofs/}
    local pattern="^proofs/[A-Za-z0-9_.'-]+\.lean$"
    if [[ $proof =~ $pattern ]] &&
       { [[ $dependency == "statements/$problem" ]] ||
         [[ $problem =~ ^(.+\.R[0-9]{1,2})\.H[1-4]\.lean$ && $dependency == "reductions/${BASH_REMATCH[1]}.lean" ]]; } &&
       [[ ! -e "$W/root/$dependency" ]]; then
      if [[ ! -f "$WS/$dependency" ]]; then
        if [[ $first == HEAD ]]; then
          refresh_worker_main || V=fault
        elif entry=$(git -C "$WS" ls-tree "$M^1" -- "$dependency" 2>/dev/null); then
          case "$entry" in
            "100644 blob "*|"100755 blob "*) refresh_worker_main || V=fault ;;
          esac
        else
          V=fault
        fi
      fi
      if [[ $V == fault ]]; then
        OUT=$(jq -c '.verdict = "fault" | .reason = "could not verify the prerequisite against main"' <<< "$OUT") || return 0
      elif [[ -f "$WS/$dependency" ]] && [[ $(git -C "$WS" ls-tree "$first" -- "$dependency" 2>/dev/null) == 100[67][45][45]" blob "* ]]; then
        log "#$PR: main now has the prerequisite; keeping this head eligible for a full check"
        return 0
      fi
    fi
  fi
  if [ "$V" = fault ]; then
    local T; T=$(( $(cat "$BC/tries.$PR.$H" 2>/dev/null || echo 0) + 1 )); echo "$T" > "$BC/tries.$PR.$H"
    if [ "$T" -lt 3 ]; then log "#$PR ${H:0:10}: fault (attempt $T), retried later: $(printf '%s' "$OUT" | head -c 300)"; return 0; fi
  fi
  local finished; finished=$(date -u +%s)
  printf '%s\n' "$OUT" >> "$BC/verdicts.jsonl"
  printf '%s\t%s\t%s\n' "$PR" "$H" "$finished" >> "$BC/done.tsv"; RECORDED=1
  if [[ $V == accepted && -s "$W/file" ]]; then
    local file; file=$(<"$W/file")
    if [[ $file == proofs/* ]]; then
      printf '%s\t%s\t%s\t%s\n' "$PR" "$H" "$finished" "$file" >> "$BC/recent-accepts.tsv"
    fi
  fi
  log "#$PR ${H:0:10}: $V $(printf '%s' "$OUT" | python3 -I -c 'import json,sys;print(json.load(sys.stdin)["reason"][:120])')"
}

# Retry explicit resource failures alone, or ambiguous failures when another
# check could have competed for the runner.
needs_solo_retry() {  # $1 work dir, $2 whether another check overlapped
  python3 -I -c 'import json,sys
try: d = json.load(open(sys.argv[1]))
except Exception: sys.exit(1)
r = d.get("reason") or ""
resource = r.startswith(("timeout:", "checker produced no verdict: out of memory"))
ambiguous = r.startswith(("does not compile", "compiler reported errors", "checker produced no verdict", "could not build"))
sys.exit(0 if d.get("verdict") in ("rejected", "fault") and (resource or (sys.argv[2] == "1" and ambiguous)) else 1)' "$1/verdict.json" "$2"
}

# ---- what to check next ----------------------------------------------------------------------------------------------
# Every open pull request whose current head has no verdict yet: none from this checker (done.tsv, all shards) and no
# rejection by check-proof.yml (rej.tsv, from the census job). Pull requests are grouped by the one file they add or
# change; a group belongs to shard crc32(file) % SHARDS, and inside a group the oldest pull request is checked first and
# alone, so a later copy of the same proof is never answered (and merged) before an earlier one: the first solve stays
# with whoever filed first. One pick in three takes the group with the freshest head (new submissions are answered in
# minutes), one the freshest group among heads older than the census (those check-proof never answered), the third
# the group with the oldest pull request (the backlog drains in filing order).

# All 64 shards: until 30 Nov shards 32-63 still fetched every open pull request's merge ref by name (about 35,000,
# 100 per fetch) before their first pick. That took 66-85 minutes of their 90 (shard 35 at 12:22: 79 minutes, one PR
# checked) and from 16:10 more than 90, so half the fleet timed out with no verdict at all. Their own routes are in
# their artifacts like everyone else's (batch_routes.py publish runs on every shard).
uses_pinned_refs() {
  (( (SHARDS >= 8 && SHARD < 8) || SHARDS == 64 ))
}

# No new fetch after the worker's deadline (or a stop): describe() could otherwise keep a shard fetching refs past its
# job's limit, so it published nothing and its Stop step could not finish either. What was fetched is still described.
past_deadline() {
  (( ${BATCH_DEADLINE:-0} > 0 && $(date -u +%s) >= BATCH_DEADLINE )) || [[ -e "$BC/stop" ]]
}

# Pull requests with no merge ref. Since 30 Nov ~18:20 UTC GitHub has not computed the test merge of most new
# pull requests: no refs/pull/<n>/merge, so check-proof cannot start (startup_failure) and read_open_refs never listed
# them. While .github/batch-head-routes is on main, the census describes such a pull request once from its head
# (tools/batch_heads.py: one parent that main contains, exactly one added file, not on main: the diff GitHub's merge
# would show) and its owner checks it with the head in place of the merge commit. Every pull request that has a merge
# ref keeps its route exactly as before; delete the file to go back.
head_routes_on() { [[ -n $(git --no-lazy-fetch -C "$WS" ls-tree --name-only HEAD -- .github/batch-head-routes 2>/dev/null) ]]; }

# main's commits only (no trees), HEAD_GRAPH_DEPTH deep: tools/batch_heads.py finds a head's parent among them.
head_graph() {  # $1 a main commit the graph must hold
  local graph="$BC/graph.git"
  if [[ ! -d $graph ]]; then
    git init -q --bare "$graph" && git -C "$graph" remote add origin "$(git -C "$WS" remote get-url origin)" &&
      git -C "$graph" config remote.origin.promisor true && git -C "$graph" config remote.origin.partialclonefilter tree:0 || return 1
  fi
  git -C "$graph" cat-file -e "$1^{commit}" 2>/dev/null ||
    timeout 120 git -C "$graph" fetch -q --no-tags --filter=tree:0 --depth "${HEAD_GRAPH_DEPTH:-20000}" origin "$1"
}

# Heads by SHA from one trusted listing, 400 at a time, as fetch_batch_refs does for merge commits ($2: extra options).
fetch_heads() {  # $1 rows "pr head"
  local offset; local -a refs=() chunk=() named=()
  mapfile -t refs < <(awk '{print "+" $2 ":refs/oma/h/" $1}' "$1")
  for (( offset=0; offset<${#refs[@]}; offset+=400 )); do
    if past_deadline || (( ${HEAD_DEADLINE:-0} > 0 && $(date -u +%s) >= HEAD_DEADLINE )); then
      log "heads: deadline reached, $(( ${#refs[@]} - offset )) heads left unfetched"; return 0
    fi
    chunk=("${refs[@]:offset:400}")
    # depth 2: the head and its parent, nothing older, whatever history a head brings
    timeout 300 git -C "$WS" fetch -q --no-tags --depth 2 "${@:2}" origin "${chunk[@]}" 2>/dev/null && continue
    named=(); for spec in "${chunk[@]}"; do named+=("+refs/pull/${spec##*/}/head:${spec#*:}"); done
    printf '%s\n' "${named[@]}" | xargs -r -n 100 timeout 120 git -C "$WS" fetch -q --no-tags --depth 2 "${@:2}" origin 2>/dev/null || true
  done
}

# The workflow may already have loaded these routes. Read the same trusted
# census once for any additional shards enabled in this worker version.
load_worker_routes() {
  local census="${BATCH_CENSUS:-/mnt/oma/census}" routes
  routes="$census/routes.tsv"
  if uses_pinned_refs && [[ ! -e "$BC/other_routes.tsv" && -s "$routes" ]]; then
    python3 -I "$WS/tools/batch_routes.py" load "$routes" "$BC/other_routes.tsv" "$SHARD" "$SHARDS" || rm -f "$BC/other_routes.tsv"
  fi
  if uses_pinned_refs && [[ -s "$census/discovery.tsv" ]]; then
    python3 -I "$WS/tools/batch_routes.py" load-exact "$census/discovery.tsv" "$BC/other_exact.tsv" "$SHARD" "$SHARDS" ||
      rm -f "$BC/other_exact.tsv"
  fi
  if [[ -s "$census/head-routes.tsv" ]] && head_routes_on; then
    python3 -I "$WS/tools/batch_routes.py" load-heads "$census/head-routes.tsv" "$BC/head_routes.tsv" "$SHARD" "$SHARDS" ||
      rm -f "$BC/head_routes.tsv"
  fi
}

# Fetch the immutable merge commits from one trusted ls-remote listing. If a
# commit is no longer advertised, use the ordinary named-ref reads for that
# chunk. describe() always checks what arrived against the original listing.
fetch_batch_refs() {
  local offset spec
  local -a refs=() chunk=() named=() filter=()
  # The census derives routes from trees, with rename detection disabled.
  # Leave fetching the submitted blobs to the worker that checks them.
  if [[ $CMD == discover ]]; then filter=(--filter=blob:none); fi
  mapfile -t refs < <(awk '$1 ~ /^[0-9]+$/ && length($3) == 40 && $3 ~ /^[0-9a-f]+$/ {
    print "+" $3 ":refs/oma/m/" $1
  }' "$BC/missing.txt")
  for (( offset=0; offset<${#refs[@]}; offset+=400 )); do
    if past_deadline; then log "batch: deadline reached, $(( ${#refs[@]} - offset )) merge refs left unfetched"; return 0; fi
    chunk=("${refs[@]:offset:400}")
    if git -C "$WS" fetch -q --no-tags --depth 2 "${filter[@]}" origin "${chunk[@]}" 2>/dev/null; then continue; fi
    named=()
    for spec in "${chunk[@]}"; do
      named+=("+refs/pull/${spec##*/}/merge:${spec#*:}")
    done
    printf '%s\n' "${named[@]}" | xargs -r -n 100 git -C "$WS" fetch -q --no-tags --depth 2 "${filter[@]}" origin 2>/dev/null || true
  done
}

# A failed diff-tree can emit part of a merge's file list. Retry in at most
# eight local groups so one unreadable tree need not hold all the others.
retry_batch_diffs() {
  local count size
  local -a parents=()
  : > "$BC/new_diffs.txt" || return 1
  count=$(wc -l < "$BC/new_parents.txt") || return 1
  size=$(( (count + 7) / 8 ))
  (( size > 0 )) || return 0
  while mapfile -t -n "$size" parents && (( ${#parents[@]} )); do
    if printf '%s\n' "${parents[@]}" | awk 'NF == 3 {print $1, $2}' |
        git --no-lazy-fetch -C "$WS" diff-tree --stdin -r --name-status --no-renames > "$BC/diff_group.tmp" 2>/dev/null; then
      cat "$BC/diff_group.tmp" >> "$BC/new_diffs.txt" || return 1
    fi
  done < "$BC/new_parents.txt"
}

# describe(): for each open pull request's merge commit not described yet, one line of meta.tsv:
# merge, head, head commit time, number of changed paths, the path (when there is one), touches proofs/reductions/statements
describe() {
  # pick() already skips these exact PR + head pairs. Exclude them before
  # every shard fetches their merge commits. Keep open.txt intact for
  # publication, and leave historical batch receipts to the recovery rules.
  local reviewed="$BC/reviewed.tsv" other="$BC/other_routes.tsv" exact="$BC/other_exact.tsv" heads="$BC/head_routes.tsv" report=""
  # A route is usable only for the same merge and submitted head. Its owner
  # still fetches the ref and derives the full diff locally before selection.
  if [[ ( -s "$other" || -s "$exact" ) && ! -e "$BC/routes.logged" ]]; then report=1; fi
  [[ -r "$reviewed" ]] || reviewed=/dev/null
  [[ -r "$other" ]] || other=/dev/null
  [[ -r "$exact" ]] || exact=/dev/null
  [[ -r "$heads" ]] || heads=/dev/null
  # A pull request listed with its head for merge commit (no merge ref) is this shard's only when the census route
  # says so (column 4); the owner proves it again from the head (describe_heads) before anything is picked.
  awk -v report="$report" 'FILENAME == ARGV[1] || FILENAME == ARGV[2] {if (NF >= 2) answered[$1, $2] = 1; next}
       FILENAME == ARGV[3] {seen[$1] = 1; next}
       FILENAME == ARGV[4] {elsewhere[$1, $2] = 1; next}
       FILENAME == ARGV[5] {routed[$1, $2, $3] = 1; next}
       FILENAME == ARGV[6] {if ($4 != "own") headed[$1, $2] = 1; next}
       !(($1, $2) in answered) && !($3 in seen) {
         if (($3, $2) in elsewhere || ($1, $2, $3) in routed || ($2 == $3 && ($1, $2) in headed)) skipped++; else print
       }
       END {if (report) print "batch: left " skipped+0 " verified merge refs to their owning shards" > "/dev/stderr"}' \
    "$reviewed" "$BC/rej.tsv" "$BC/meta.tsv" "$other" "$exact" "$heads" "$BC/open.txt" > "$BC/new.txt"
  if [[ -n "$report" ]]; then touch "$BC/routes.logged"; fi
  describe_pending
}

describe_pending() {
  [ -s "$BC/new.txt" ] || return 0
  # rows whose merge commit is their head (no merge ref): described from the head, never fetched as a merge
  if awk '$2 == $3 {found = 1} END {exit !found}' "$BC/new.txt"; then
    awk '$2 == $3 {print $1, $2}' "$BC/new.txt" > "$BC/new_heads.txt"
    awk '$2 != $3' "$BC/new.txt" > "$BC/new_merges.txt" && mv "$BC/new_merges.txt" "$BC/new.txt"
    describe_heads "$BC/new_heads.txt"
    [ -s "$BC/new.txt" ] || return 0
  fi
  # merge commits not held yet (refs are compared, not objects: asking a partial clone for a missing object fetches it)
  git -C "$WS" for-each-ref --format='%(refname:lstrip=3) %(objectname)' refs/oma/m/ > "$BC/fetched.txt"
  awk 'FILENAME == ARGV[1] {f[$1] = $2; next} f[$1] != $3' "$BC/fetched.txt" "$BC/new.txt" > "$BC/missing.txt"
  if [[ $CMD == discover ]] || uses_pinned_refs; then
    fetch_batch_refs
  else
    local -a named=()
    mapfile -t named < <(awk '{print "+refs/pull/" $1 "/merge:refs/oma/m/" $1}' "$BC/missing.txt")
    local offset
    for (( offset=0; offset<${#named[@]}; offset+=100 )); do
      if past_deadline; then log "batch: deadline reached, $(( ${#named[@]} - offset )) merge refs left unfetched"; break; fi
      git -C "$WS" fetch -q --no-tags --depth 2 origin "${named[@]:offset:100}" 2>/dev/null || true
    done
  fi
  git -C "$WS" for-each-ref --format='%(refname:lstrip=3) %(objectname)' refs/oma/m/ > "$BC/fetched.txt"
  awk 'FILENAME == ARGV[1] {f[$1] = $2; next} f[$1] == $3 {print $3}' "$BC/fetched.txt" "$BC/new.txt" > "$BC/new_m.txt"
  [ -s "$BC/new_m.txt" ] || return 0
  git -C "$WS" log --no-walk=unsorted --stdin --format='%H %P' < "$BC/new_m.txt" > "$BC/new_parents.txt" 2>/dev/null
  awk 'NF == 3 {print $3}' "$BC/new_parents.txt" | git -C "$WS" log --no-walk=unsorted --stdin --format='%H %ct' > "$BC/new_times.txt" 2>/dev/null
  awk 'NF == 3 {print $1, $2}' "$BC/new_parents.txt" | git -C "$WS" diff-tree --stdin -r --name-status --no-renames > "$BC/new_diffs.txt" 2>/dev/null || {
    retry_batch_diffs || return 0
  }
  python3 -I - "$BC" <<'PY' >> "$BC/meta.tsv"
import os, re, sys
bc = sys.argv[1]
parents = {}
for line in open(os.path.join(bc, "new_parents.txt")):
    p = line.split()
    if len(p) == 3:
        parents[p[0]] = p[2]
times = dict(l.split() for l in open(os.path.join(bc, "new_times.txt")) if len(l.split()) == 2)
paths, cur = {}, None
for line in open(os.path.join(bc, "new_diffs.txt")):
    line = line.rstrip("\n")
    if re.fullmatch(r"[0-9a-f]{40}( [0-9a-f]{40})*", line):
        cur = line.split()[0]; paths.setdefault(cur, [])
    elif cur and "\t" in line:
        paths[cur].append(line.split("\t")[-1])
for m, h in parents.items():
    if m not in paths or h not in times:
        continue
    ps = paths[m]
    touch = any(re.match(r"(proofs|reductions|statements)/", x) for x in ps)
    print("\t".join([m, h, times[h], str(len(ps)), ps[0] if len(ps) == 1 else "", "1" if touch else "0"]))
PY
}

read_open_refs() {
  git -C "$WS" ls-remote origin 'refs/pull/*/head' 'refs/pull/*/merge' > "$BC/refs.txt" 2>/dev/null || return 1
  # Census head routes (load_worker_routes): an open pull request with no merge ref at the routed head is listed with
  # its head in place of the merge commit. One with a merge ref, or whose head moved, is listed as before or not at all.
  local heads="$BC/head_routes.tsv"
  [[ -s $heads ]] && head_routes_on || heads=/dev/null
  awk 'FILENAME == ARGV[1] {r[$1] = $2; next}
       {split($2, a, "/"); if (a[4] == "head") h[a[3]] = $1; else m[a[3]] = $1}
       END {for (p in m) if (p in h) print p, h[p], m[p]
            for (p in r) if (!(p in m) && h[p] == r[p]) print p, r[p], r[p]}' \
    "$heads" "$BC/refs.txt" | sort -n > "$BC/open.txt"
}

# The owner's own pull requests with no merge ref: the head with its parent (depth 2), proved again here
# (tools/batch_heads.py) before pick() can see it. meta.tsv then holds the head in the merge column, so prepare()
# diffs the head against its parent (main's commit) and reads the file from the head, as it does from a merge commit.
# Not proved (or not fetched in time): no submission for this job; it waits for the next census or its merge ref.
describe_heads() {  # $1 rows "pr head"
  local main pr head path reason t
  fetch_heads "$1"
  main=$(git -C "$WS" rev-parse HEAD) && head_graph "$main" || { log "heads: main's commit graph unavailable"; return 0; }
  python3 -I "$WS/tools/batch_heads.py" describe "$WS" "$BC/graph.git" "$main" < "$1" > "$BC/heads_described.txt" || return 0
  while IFS=$'\t' read -r pr head path reason _; do
    t=$(git --no-lazy-fetch -C "$WS" log -1 --format=%ct "$head" 2>/dev/null) || t=0
    if [[ $path == - ]]; then
      printf '%s\t%s\t%s\t0\t\t0\n' "$head" "$head" "$t"
      log "#$pr ${head:0:10}: no merge ref and not described from its head ($reason)" >&2
    else
      printf '%s\t%s\t%s\t1\t%s\t1\n' "$head" "$head" "$t" "$path"
    fi
  done < "$BC/heads_described.txt" >> "$BC/meta.tsv"
}

# Census: the open pull requests GitHub gave no merge ref, described from their heads (batch_heads.py open, then
# describe), newest first, each head once: the answers travel to the next census in its artifact (heads.tsv).
discover_heads() {  # $1 answered heads, $2 previous head cache, $3 head cache out, $4 routes out (pr, head, file)
  local done="$1" previous="$2" cache="$3" routes="$4" main
  local -a rows=()
  python3 -I "$WS/tools/batch_heads.py" open "$BC/refs.txt" "${REPO:-${GITHUB_REPOSITORY:-}}" > "$BC/heads_open.txt" || return 1
  # oldest first: when the time budget runs out, the earliest filings have been described (filing order, as the
  # merge-ref path keeps it); the listing itself is newest first so it can stop at the old PRs that have merge refs
  awk 'FILENAME == ARGV[1] {answered[$1, $2] = 1; next} !(($1, $2) in answered)' "$done" "$BC/heads_open.txt" | sort -n -k1,1 > "$BC/heads_todo.txt"
  # main after the listing: whatever merge GitHub computes for these heads has main at least this new as first parent
  git -C "$WS" fetch -q --no-tags --depth 1 --filter=blob:none origin +refs/heads/main:refs/oma/main 2>/dev/null &&
    main=$(git -C "$WS" rev-parse refs/oma/main) && head_graph "$main" || return 1
  log "heads: $(wc -l < "$BC/heads_open.txt") open pull requests without a merge ref, $(wc -l < "$BC/heads_todo.txt") unanswered"
  # cached heads need no objects; the others in chunks (no blobs: only the owner reads the file)
  while mapfile -t -n 400 rows && (( ${#rows[@]} )); do
    printf '%s\n' "${rows[@]}" > "$BC/heads_chunk.txt"
    awk 'FILENAME == ARGV[1] {c[$1] = 1; next} !($2 in c)' "$previous" "$BC/heads_chunk.txt" > "$BC/heads_fetch.txt"
    fetch_heads "$BC/heads_fetch.txt" --filter=blob:none
    python3 -I "$WS/tools/batch_heads.py" describe "$WS" "$BC/graph.git" "$main" "$previous" < "$BC/heads_chunk.txt" > "$BC/heads_out.txt" || continue
    awk -F'\t' '$3 != "-" {print $1 "\t" $2 "\t" $3}' "$BC/heads_out.txt" >> "$routes"
    awk -F'\t' '$5 != "" {print $2 "\t" $5 "\t" $3}' "$BC/heads_out.txt" >> "$cache"
  done < "$BC/heads_todo.txt"
  log "heads: $(wc -l < "$routes") described from their head"
}

# Make the expensive first pass once while the census reads individual runs.
# Workers still use their own current ref listing and verify each local pick;
# missing or stale routes leave the existing discovery path available.
discover() {  # $1 historical routes, $2 answered heads, $3 previous discovery, $4 output
  local historical="$1" done="$2" previous="$3" output="$4"
  read_open_refs || return 1
  if [[ -n ${HEAD_ROUTES_OUT:-} ]] && head_routes_on; then
    HEAD_DEADLINE=$(( $(date -u +%s) + ${HEAD_BUDGET:-300} )) discover_heads "$done" "${HEAD_CACHE:-/dev/null}" \
      "${HEAD_CACHE_OUT:-/dev/null}" "$HEAD_ROUTES_OUT" || log "heads: not described this time"
  fi
  python3 -I "$WS/tools/batch_routes.py" known "$historical" "$BC/known.tsv" || return 1
  python3 -I "$WS/tools/batch_routes.py" filter-exact "$previous" "$BC/previous.tsv" "$BC/open.txt" || return 1
  cat "$BC/previous.tsv" >> "$output" || return 1
  awk 'FILENAME == ARGV[1] {known[$1, $2] = 1; next}
       FILENAME == ARGV[2] {routed[$1, $2, $3] = 1; next}
       FILENAME == ARGV[3] {answered[$1, $2] = 1; next}
       !(($3, $2) in known) && !(($1, $2, $3) in routed) && !(($1, $2) in answered)' \
    "$BC/known.tsv" "$BC/previous.tsv" "$done" "$BC/open.txt" > "$BC/pending.txt" || return 1
  log "discovery: $(wc -l < "$BC/pending.txt") unknown revisions, $(wc -l < "$BC/previous.tsv") exact routes reused"
  local -a refs
  while ! past_deadline && mapfile -t -n 400 refs && (( ${#refs[@]} )); do
    printf '%s\n' "${refs[@]}" > "$BC/new.txt"
    : > "$BC/meta.tsv"
    describe_pending
    python3 -I "$WS/tools/batch_routes.py" publish-exact "$BC/new.txt" "$BC/meta.tsv" >> "$output"
  done < "$BC/pending.txt"
  log "discovery: $(wc -l < "$output") exact routes ready"
}

# pick(): the next pull request for this shard, or nothing
pick() {  # $1 pick counter
  printf '%s\n' "${LANE_ITEM[@]}" | awk 'NF {print $1}' > "$BC/running.txt"
  python3 -I - "$BC" "$SHARD" "$SHARDS" "$1" <<'PY'
import calendar, os, sys, time, zlib
bc, shard, shards, n = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
def rows(name, k):
    path = os.path.join(bc, name)
    if not os.path.exists(path):
        return []
    return [l.rstrip("\n").split("\t") if "\t" in l else l.split() for l in open(path) if len(l.split()) >= k]
meta = {r[0]: r for r in rows("meta.tsv", 4)}
recheck = {tuple(r[:3]) for r in rows("recheck.tsv", 3)}
recheck_heads = {tuple(r[:2]) for r in recheck}
done = {(r[0], r[1]) for r in rows("done.tsv", 2) if tuple(r[:3]) not in recheck}
reviewed = {(r[0], r[1]) for r in rows("reviewed.tsv", 2)}
done.update(reviewed)
done.update((r[0], r[1]) for r in rows("rej.tsv", 2))
running = {r[0] for r in rows("running.txt", 1)}
deferred = {tuple(r[:2]) for r in rows("deferred.tsv", 2)}
now = int(time.time())
recent = {(p, h, path) for p, h, ts, path, *_ in rows("recent-accepts.tsv", 4)
          if len(ts) == 10 and ts.isascii() and ts.isdecimal() and 0 <= now - int(ts) < 600}
groups = {}
waiting = {}
for p, h, m in rows("open.txt", 3):
    d = meta.get(m)
    if not d or d[1] != h or d[5] != "1":
        continue   # not described yet, merge ref older than the head, or no submission
    key = d[4] if d[3] == "1" else "#" + p
    if (p, h) in done:
        if (p, h, key) in recent and (p, h) not in reviewed:
            pr = int(p)
            waiting[key] = min(pr, waiting.get(key, pr))
        continue
    if zlib.crc32(key.encode()) % shards != shard:
        continue
    groups.setdefault(key, []).append((int(p), h, m, int(d[2])))
cands = []
sibling_wait = set()
for key, items in groups.items():
    if any(str(i[0]) in running for i in items):
        continue   # one check per file at a time
    items.sort()
    p, h, m, _ = items[0]
    if (str(p), h) in deferred:
        continue   # an uncertain first filing still holds its place
    cands.append((max(i[3] for i in items), p, h, m))
    if key in waiting and waiting[key] < p:
        sibling_wait.add(p)
def settled(pool):
    # Heads committed 15 minutes before the census: check-proof has had time to answer them, and the census lists
    # its answers (rej.tsv), so what is left among them has no verdict at all. A newer head is usually one that
    # check-proof is answering right now (30 Nov: every fresh pick of a shard was a fork PR checked by check-proof
    # within minutes, while 4,000 PRs whose check-proof run never started waited 13 hours).
    try:
        with open(os.path.join(os.environ.get("BATCH_CENSUS", "/mnt/oma/census"), "cursor")) as source:
            limit = calendar.timegm(time.strptime(source.read().strip(), "%Y-%m-%dT%H:%M:%SZ")) - 900
    except (OSError, ValueError, OverflowError):
        return pool
    return [c for c in pool if c[0] <= limit] or pool
if cands:
    # One pick in three: the group with the freshest head (a new submission answered in minutes); one in three: the
    # freshest among heads the census could already see; one in three: the oldest pull request (filing order).
    c = min(cands, key=lambda c: c[1]) if n % 3 == 2 else max(settled(cands) if n % 3 == 1 else cands, key=lambda c: (c[0], -c[1]))
    # Prefer fresh work on another file while a result waits for the merger.
    # Preserve the oldest turn, explicit recovery, and the fallback when every
    # remaining file is waiting. Hints never change verdicts or filing order.
    if n % 3 != 2:
        try:
            with open(os.path.join(os.environ.get("BATCH_CENSUS", "/mnt/oma/census"), "green-queue.tsv")) as source:
                age = now - int(source.readline())
                green = {tuple(line.split()) for line in source} if 0 <= age < 7200 else set()
        except (OSError, ValueError):
            green = set()
        def awaiting_merge(item):
            _, pr, head, _ = item
            revision = str(pr), head
            return revision not in recheck_heads and (revision in green or pr in sibling_wait)
        if awaiting_merge(c):
            preferred = max((item for item in cands if not awaiting_merge(item)),
                            key=lambda item: (item[0], -item[1]), default=c)
            if preferred != c:
                print(f"batch: chose PR #{preferred[1]} while #{c[1]} or an older proof for its file waits for the merger", file=sys.stderr)
            c = preferred
    print(c[1], c[2], c[3])
PY
}

# ---- the worker loop -------------------------------------------------------------------------------------------------
# A trusted instruction names exactly one Actions run and shard. Extra admissions
# require a recent successful main refresh, the ordinary two capped lanes and room
# on this runner. Expiry and rollback drain existing checks in place.
read_extra_lane() {
  EXTRA_UNTIL=0
  [[ $LANES == 2 && ${CHECK_MEM:-} == 6G && ${GITHUB_RUN_ATTEMPT:-} == 1 && ${GITHUB_RUN_ID:-} =~ ^[1-9][0-9]*$ ]] || return 0
  local run shard until rest
  if read -r run shard until rest < <(git -C "$WS" show HEAD:.github/batch-extra-lane 2>/dev/null) &&
      [[ $run == "$GITHUB_RUN_ID" && $shard == "$SHARD" && -z $rest && $until =~ ^[1-9][0-9]{9}$ ]]; then
    EXTRA_UNTIL=$until
  fi
}

# A batch can spend 45 minutes checking after the census. Fetch a later
# merger checkpoint in a separate Git directory so this read cannot move
# the worker's main checkout or contend for its shallow-clone lock.
refresh_reviewed_heads() {
  local cache="$BC/receipt-refresh.git" url source="$BC/new-reviewed.tsv"
  url=$(git -C "$WS" remote get-url origin) &&
    git init -q --bare "$cache" &&
    GIT_TERMINAL_PROMPT=0 timeout 20 git -C "$cache" fetch -q --depth=1 --no-tags "$url" refs/heads/merger-state || return 1
  git -C "$cache" cat-file blob FETCH_HEAD:done.list |
    LC_ALL=C sed -nE 's/^pr\.([1-9][0-9]*)\.([0-9a-f]{40})$/\1\t\2/p' > "$source" || return 1
  [[ -s "$source" ]] || return 1
  local previous="$BC/reviewed.tsv"
  [[ -f "$previous" ]] || previous=/dev/null
  LC_ALL=C sort -u "$previous" "$source" > "$BC/reviewed.tmp" &&
    mv "$BC/reviewed.tmp" "$BC/reviewed.tsv" || return 1
  log "batch: refreshed exact merger receipts from $(git -C "$cache" rev-parse FETCH_HEAD)"
}

refresh_worker_main() {
  EXTRA_UNTIL=0
  git -C "$WS" fetch -q --depth 1 origin main 2>/dev/null && git -C "$WS" checkout -q -f FETCH_HEAD 2>/dev/null || return 1
  LAST_MAIN=$(date -u +%s)
  read_extra_lane
}

extra_lane_ready() {
  local now=$1 lane
  (( now < EXTRA_UNTIL && now >= LAST_MAIN && now - LAST_MAIN < 150 )) || return 1
  for lane in "${!LANE_PID[@]}"; do
    [[ -f "$BC/w$lane/memory-capped" ]] || return 1
  done
  [[ -f "$BC/cap.ok" && ! -e "$BC/cap.no" ]] &&
    awk '/^MemTotal:/ {total=$2} /^MemAvailable:/ {avail=$2}
         END {exit !(total >= 15*1024*1024 && avail >= 4*1024*1024)}' /proc/meminfo &&
    df -Pk "$BC" | awk 'NR==2 {free=$4} END {exit !(free >= 2*1024*1024)}'
}

gap_head_eligible() {  # PR number, exact head
  # During a history gap, use a complete exact-head read. A single page is
  # enough for ordinary heads. Defer errors, oversized results and active
  # individual checks. A different PR with the same SHA is a different filing.
  local response
  [[ "$1" =~ ^[1-9][0-9]*$ && "$2" =~ ^[0-9a-f]{40}$ ]] || return 1
  response=$(timeout 15 gh api "repos/$GITHUB_REPOSITORY/actions/workflows/check-proof.yml/runs?head_sha=$2&per_page=100") || return 1
  jq -e --arg title "check-proof #$1" --arg head "$2" '
    (.workflow_runs | type == "array") and (.total_count == (.workflow_runs | length)) and
    all(.workflow_runs[];
      .head_sha == $head and (.display_title | test("^check-proof #[1-9][0-9]*$")) and
      (.display_title != $title or
        (.status == "completed" and (.conclusion | IN("action_required", "cancelled", "skipped", "neutral", "stale", "timed_out")))))
  ' <<< "$response" > /dev/null
}

early_inputs() {  # Accepted standalone proofs only. Merged library inputs can change while the census runs.
  local W="$1" project trusted lint
  jq -e '.ok and .type == "proof" and (.imports == "Mathlib" or (.imports | startswith("FormalConjectures.")))' \
    "$W/lint.json" >/dev/null 2>&1 || return 1
  project=$(git -C "$OMA_FC" rev-parse HEAD) || return 1
  trusted=$(git -C "$WS" rev-parse HEAD:tools HEAD:data) || return 1
  lint=$(git -C "$WS" hash-object "$W/lint.json") || return 1
  printf '%s\n' "$project" "$trusted" "$lint" | git -C "$WS" hash-object --stdin
}

early_check() {  # seed directory, provisional output directory
  local seed="$1" output="$2" W="$BC/provisional" P H M F key
  [[ $SHARD == 0 ]] || return 1
  mkdir -p "$output" || return 1
  touch "$BC/meta.tsv" || return 1
  read_open_refs || return 1
  python3 -I "$WS/tools/batch_routes.py" early "$seed" "$BC/open.txt" "$WS/data/catalog.json" "$SHARDS" \
    > "$BC/early.txt" || return 1
  cut -d' ' -f1-3 "$BC/early.txt" > "$BC/new.txt" || return 1
  describe_pending
  log "early shard 0: checking up to $(wc -l < "$BC/early.txt") candidates"
  while read -r P H M F; do
    if past_deadline; then break; fi
    # A previous route only suggests a candidate. The fetched merge and its
    # complete local diff must agree before any check is started.
    awk -F '\t' -v m="$M" -v h="$H" -v f="$F" \
      '$1 == m && $2 == h && $4 == 1 && $5 == f && $6 == 1 {found=1} END {exit !found}' "$BC/meta.tsv" || continue
    if prepare "$W" "$P" "$M"; then continue; fi
    key=$(early_inputs "$W") || continue
    log "early shard 0: starting #$P ${H:0:10}"
    sandbox "$W"
    if jq -e --arg head "$H" --arg merge "$M" --arg inputs "$key" --arg file "$F" \
         'select(.verdict == "accepted" and .ok and .file == $file) | {head: $head, merge: $merge, inputs: $inputs, result: .}' \
         "$W/verdict.json" > "$W/provisional.json" && mv "$W/provisional.json" "$output/$P.json"; then
      log "early shard 0: saved provisional acceptance for #$P ${H:0:10}"
    fi
  done < "$BC/early.txt"
}

reuse_early_check() {  # work dir, PR, head, merge, whether census history is partial
  local W="$1" P="$2" H="$3" M="$4" key
  local receipt="${BATCH_EARLY_RESULTS:-/mnt/oma/early-results}/$P.json"
  [[ $SHARD == 0 && -f "$receipt" ]] || return 1
  key=$(early_inputs "$W") || return 1
  jq -e --arg head "$H" --arg merge "$M" --arg inputs "$key" --arg file "$(<"$W/file")" \
    'select(.head == $head and .merge == $merge and .inputs == $inputs and
            .result.verdict == "accepted" and .result.ok == true and .result.file == $file) | .result' \
    "$receipt" > "$W/early.json" 2>/dev/null || return 1
  if (( $5 )) && ! gap_head_eligible "$P" "$H"; then return 1; fi
  mv "$W/early.json" "$W/verdict.json" || return 1
  log "early shard 0: reused acceptance for #$P ${H:0:10}"
}

worker() {
  declare -A LANE_ITEM=() LANE_PID=() LANE_T0=()
  local LAST_MAIN=0 LAST_MAIN_ATTEMPT=0 LAST_REFS=0 EXTRA_UNTIL=0 L PICKS=0 active occupied
  local receipt_refresh_at=0 degraded=0 probes_left=0
  if [[ -e "${BATCH_CENSUS:-/mnt/oma/census}/rejection-gaps.tsv" ]]; then
    degraded=1
    # Four lookups per shard per wave bound the extra load on GitHub. After them the shard goes on checking without a
    # lookup (30 Nov: stopping there held each shard to 4 checks per wave while 502s left a gap in nearly every
    # census); at worst it checks again a head check-proof already rejected, and the merger gives one verdict per head.
    if [[ -n "${GH_TOKEN:-}" && -n "${GITHUB_REPOSITORY:-}" ]]; then probes_left=4; fi
    : > "$BC/deferred.tsv"
    log "batch: incomplete individual history; exact-head lookups for the first $probes_left picks on this shard"
  fi
  if (( SHARDS == 64 && SHARD >= 40 && SHARD < 48 )); then
    receipt_refresh_at=$(( $(date -u +%s) + 900 ))
  fi
  local -a SOLO=()
  local -A LANE_OVERLAP=() SHARED_EXTRA=()
  touch "$BC/meta.tsv" "$BC/rej.tsv"
  load_worker_routes
  log "worker: shard $SHARD of $SHARDS, $LANES lanes; $(wc -l < "$BC/done.tsv") heads answered by this checker and $(wc -l < "$BC/rej.tsv") rejected by check-proof are not checked again"
  busy() { local n=0 l; for l in "${!LANE_PID[@]}"; do n=$((n + 1)); done; echo "$n"; }
  finish() {  # $1 lane: its check ended
    local L="$1" P H M W="$BC/w$1"; read -r P H M <<< "${LANE_ITEM[$1]}"
    if { [[ -n ${SHARED_EXTRA[$L]:-} ]] && ! jq -e '.verdict == "accepted"' "$W/verdict.json" >/dev/null 2>&1; } ||
        { (( LANES > 1 )) && needs_solo_retry "$W" "${LANE_OVERLAP[$L]:-0}"; }; then
      SOLO+=("$P $H $M")
      log "#$P ${H:0:10}: checking again alone at the ordinary memory limit"
    else
      record "$W" "$P" "$M" "$H"
      log "#$P checked in $(( $(date -u +%s) - ${LANE_T0[$1]:-0} )) s"
    fi
    unset "LANE_ITEM[$1]" "LANE_PID[$1]" "LANE_T0[$1]" "LANE_OVERLAP[$1]" "SHARED_EXTRA[$1]"
  }
  while :; do
    # collect the lanes whose check ended
    for L in "${!LANE_PID[@]}"; do kill -0 "${LANE_PID[$L]}" 2>/dev/null || { wait "${LANE_PID[$L]}" 2>/dev/null; finish "$L"; }; done
    if [ "$(date -u +%s)" -ge "$BATCH_DEADLINE" ] || [ -e "$BC/stop" ]; then
      [ "$(busy)" = 0 ] && break; sleep 2; continue
    fi
    if (( receipt_refresh_at && EPOCHSECONDS >= receipt_refresh_at )); then
      receipt_refresh_at=0
      (refresh_reviewed_heads || log "batch: keeping the census receipts") &
    fi
    # a check to repeat alone: wait until the runner is free, then run it in the foreground
    if (( ${#SOLO[@]} )); then
      [ "$(busy)" = 0 ] || { sleep 2; continue; }
      local P H M; read -r P H M <<< "${SOLO[0]}"; SOLO=("${SOLO[@]:1}")
      local T0; T0=$(date -u +%s)
      LANE_ITEM[0]="$P $H $M"
      prepare "$BC/w0" "$P" "$M" || sandbox "$BC/w0"
      record "$BC/w0" "$P" "$M" "$H"; unset "LANE_ITEM[0]"
      log "#$P checked alone in $(( $(date -u +%s) - T0 )) s"; continue
    fi
    local NOW limit=$LANES
    NOW=$(date -u +%s)
    occupied=$(busy)
    if (( occupied >= LANES )); then
      if (( occupied == LANES )) && extra_lane_ready "$NOW"; then limit=3
      else sleep 2; continue; fi
    fi
    # Space periodic attempts even when Git fails. LAST_MAIN tracks successful refreshes for extra lanes.
    if (( NOW - LAST_MAIN >= 120 && NOW - LAST_MAIN_ATTEMPT >= 120 )); then
      LAST_MAIN_ATTEMPT=$NOW
      refresh_worker_main || true
    fi
    # open pull requests (GitHub keeps refs/pull/<n>/merge only while a pull request is open and mergeable), at most
    # every 10 minutes: each listing is ~220k refs (~14 MB) per shard. 1 Dec: 15 s made ~70 full listings a minute,
    # 60 s still ~64 with every shard running, while GitHub was failing and ~20 pull requests an hour were opened.
    if [ $(( NOW - LAST_REFS )) -ge 600 ]; then
      LAST_REFS=$NOW
      if read_open_refs; then describe; fi
    fi
    local PICK P H M
    PICK=$(pick "$PICKS")
    if [ -z "$PICK" ]; then
      if (( degraded )) && [ "$(busy)" = 0 ]; then break; fi
      sleep 5; continue
    fi
    PICKS=$(( PICKS + 1 ))
    read -r P H M <<< "$PICK"
    if (( degraded && probes_left == 0 )); then
      if (( degraded == 1 )); then degraded=2; log "batch: exact-head lookups used up; checking without them"; fi
    elif (( degraded )); then
      probes_left=$(( probes_left - 1 ))
      if ! gap_head_eligible "$P" "$H"; then
        printf '%s\t%s\n' "$P" "$H" >> "$BC/deferred.tsv"
        log "#$P ${H:0:10}: eligibility unconfirmed during the census gap"
        continue
      fi
      if past_deadline || [[ -e "$BC/stop" ]]; then continue; fi
    fi
    # a free lane
    for L in $(seq 1 "$limit"); do [ -z "${LANE_PID[$L]:-}" ] && break; done
    LANE_T0[$L]=$(date -u +%s); LANE_ITEM[$L]="$P $H $M"
    if prepare "$BC/w$L" "$P" "$M"; then
      record "$BC/w$L" "$P" "$M" "$H"
      log "#$P decided before compiling"; unset "LANE_ITEM[$L]" "LANE_T0[$L]"; continue
    fi
    # Selection used the current census, complete local diffs and the normal
    # filing order. The provisional artifact cannot add new picks or receipts.
    if reuse_early_check "$BC/w$L" "$P" "$H" "$M" "$degraded"; then
      record "$BC/w$L" "$P" "$M" "$H"
      unset "LANE_ITEM[$L]" "LANE_T0[$L]"
      continue
    fi
    if (( limit > LANES )) && ! extra_lane_ready "$(date -u +%s)"; then
      unset "LANE_ITEM[$L]" "LANE_T0[$L]"; continue
    fi
    for active in "${!LANE_PID[@]}"; do
      if kill -0 "${LANE_PID[$active]}" 2>/dev/null; then
        LANE_OVERLAP[$active]=1
        LANE_OVERLAP[$L]=1
      fi
    done
    if (( L == 3 && LANES == 2 )); then
      for active in "${!LANE_PID[@]}" "$L"; do SHARED_EXTRA[$active]=1; done
      log "#$P starting extra lane at 2G"
      CHECK_MEM=2G sandbox "$BC/w$L" require-cap &
    elif [[ $LANES == 2 && -n ${LANE_PID[3]:-} ]]; then
      SHARED_EXTRA[$L]=1
      sandbox "$BC/w$L" require-cap &
    else
      sandbox "$BC/w$L" &
    fi
    LANE_PID[$L]=$!
  done
  log "worker: stopped"
  touch "$BC/worker.done"
}

# ---- publishing ------------------------------------------------------------------------------------------------------
# pub/verdicts.jsonl: every verdict of the last 3 hours (this job's and the ones it inherited), so a merger that was
# slow to read one round still finds them in the next; pub/done.tsv: what the next job of this shard must not redo.
publish_now() {
  python3 -I - "$BC" <<'PY'
import json, os, sys, time
bc = sys.argv[1]; now = time.time(); keep = []; n = 0
for line in open(os.path.join(bc, "verdicts.jsonl"), encoding="utf-8"):
    if not line.endswith("\n"):
        break   # being written: the next round takes it
    n += 1
    try:
        d = json.loads(line)
    except Exception:
        continue
    if now - d.get("t", 0) <= 10800:
        keep.append(line)
open(os.path.join(bc, "pub", "verdicts.jsonl"), "w", encoding="utf-8").writelines(keep)
# heads answered, kept while their pull request is open (a rejected one can stay open for days)
openp = None
if os.path.exists(os.path.join(bc, "open.txt")):
    openp = {l.split()[0] for l in open(os.path.join(bc, "open.txt")) if l.split()}
rows = {}
for line in open(os.path.join(bc, "done.tsv")):
    p = line.rstrip("\n").split("\t")
    if len(p) >= 3 and p[2].isdigit() and (openp is None or not openp or p[0] in openp):
        rows[(p[0], p[1])] = p[2]
with open(os.path.join(bc, "pub", "done.tsv"), "w") as f:
    for (a, b), t in rows.items():
        f.write(f"{a}\t{b}\t{t}\n")
open(os.path.join(bc, "published.count"), "w").write("%d\n" % n)
PY
  # Each producer shares only its part of the verified file map. The next
  # census already downloads this artifact for the verdicts and receipts.
  if [[ -f "$BC/meta.tsv" && -f "$WS/tools/batch_routes.py" ]]; then
    python3 -I "$WS/tools/batch_routes.py" publish "$BC/meta.tsv" "$BC/pub/routes.tsv" "$SHARD" "$SHARDS" || rm -f "$BC/pub/routes.tsv"
  fi
  [ -n "${GITHUB_ENV:-}" ] && echo "BV_CHANGED=1" >> "$GITHUB_ENV"
  log "published $(wc -l < "$BC/pub/verdicts.jsonl") verdicts"
}
publish() {  # one round: new verdicts go out at most once a minute; a round waits at most PUBLISH_WAIT seconds
  [ -n "${GITHUB_ENV:-}" ] && echo "BV_CHANGED=0" >> "$GITHUB_ENV"
  local START; START=$(date -u +%s)
  while :; do
    local N P NOW LASTP; N=$(wc -l < "$BC/verdicts.jsonl"); P=$(cat "$BC/published.count" 2>/dev/null || echo 0)
    NOW=$(date -u +%s); LASTP=$(stat -c %Y "$BC/published.count" 2>/dev/null || echo 0)
    if [ "$N" -gt "$P" ] && { [ $(( NOW - LASTP )) -ge "${PUBLISH_EVERY:-60}" ] || [ -e "$BC/worker.done" ] || [ $(( NOW - START )) -ge "${PUBLISH_WAIT:-120}" ]; }; then
      publish_now; break
    fi
    if [ -e "$BC/worker.done" ] || [ $(( NOW - START )) -ge "${PUBLISH_WAIT:-120}" ]; then break; fi
    sleep 5
  done
  tail -n 3 "$BC/worker.log" 2>/dev/null || true
  # what killed shards before: memory and disk, visible in every round's log
  echo "mem: $(free -m | awk '/^Mem:/ {print $3 " MB used, " $7 " MB available"}') · disk: $(df -h /mnt 2>/dev/null | awk 'NR==2 {print $4 " free on /mnt"}'), $(df -h / | awk 'NR==2 {print $4 " free on /"}')"
}
stop() {
  touch "$BC/stop"
  local I; for I in $(seq 1 "${STOP_WAIT:-600}"); do [ -e "$BC/worker.done" ] && break; sleep 1; done
  publish_now
  echo "--- worker log (last 40 lines)"; tail -n 40 "$BC/worker.log" 2>/dev/null || true
}

once() {  # $1 PR
  local P="$1" M H
  git -C "$WS" fetch -q --no-tags --depth 2 origin "+refs/pull/$P/merge:refs/oma/m/$P" || { echo "no merge ref for #$P" >&2; return 1; }
  M=$(git -C "$WS" rev-parse "refs/oma/m/$P"); H=$(git -C "$WS" rev-parse "$M^2")
  prepare "$BC/w0" "$P" "$M" || sandbox "$BC/w0"
  python3 -I -c 'import json,sys;d=json.load(open(sys.argv[1]));d.pop("log",None);print(json.dumps(d))' "$BC/w0/verdict.json"
}

# One commit's single added file through the same check (tools/batch_pr.sh: each file of a [batch] pull request, as a
# commit of main plus that file). $2 work dir, $3 PR, $4 commit. Prints the verdict without its log.
commit_check() {
  local W="$1" P="$2" C="$3"
  prepare "$W" "$P" "$C" || sandbox "$W"
  python3 -I -c 'import json,sys;d=json.load(open(sys.argv[1]));d.pop("log",None);print(json.dumps(d))' "$W/verdict.json"
}

case "$CMD" in
  worker) worker ;;
  commit) commit_check "${2:?work dir}" "${3:?pull request number}" "${4:?commit}" ;;
  early) early_check "$2" "$3" ;;
  discover) discover "$2" "$3" "$4" "$5" ;;
  once) once "${2:?pull request number}" ;;
  publish) publish ;;
  stop) stop ;;
  *) echo "usage: batch_check.sh worker|early <seed> <output>|publish|stop|once <pr>|commit <dir> <pr> <commit>" >&2; exit 2 ;;
esac
