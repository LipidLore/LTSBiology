#!/usr/bin/env bash
# Merger side of the batch checker (batch-check.yml, tools/batch_check.sh). Called by tools/merger_loop.sh every 90 s at
# most; prints the batch verdicts not given yet as queue lines (id, head, attempt, url, updated, conclusion, title,
# mode "batch") and prepares batch/<id>/pr.txt and verdict.json for verdict(), which hands them to
# tools/verdict_one.sh exactly like a check-proof run's artifact (same diff re-check, trusted re-lint, comment, merge).
# Trusted: never runs pull request code. Artifacts are read only from runs of .github/workflows/batch-check.yml on
# main started by a schedule, a dispatch or a push: an artifact of the same name uploaded by a pull request's run
# (which runs whatever workflow the pull request brings) is never read.
# API: one call per pass, one per new artifact and one per new batch run. Full discovery runs every ten minutes.
# Needs: ROOT (the merger's directory), REPO, GH_TOKEN, FLOOR (unix time: older verdicts are not this merger's),
# START (unix time the merger started).
set -uo pipefail
D="$ROOT/batchv"; mkdir -p "$D/runs" "$D/art"
SHARDS=$(sed -n 's/^SHARDS = \([0-9][0-9]*\).*/\1/p' "$ROOT/base/tools/batch_check_yml.py" 2>/dev/null); SHARDS=${SHARDS:-8}
JQ='.artifacts[] | select(.name | test("^bv-[0-9]+$")) | select(.expired | not) | [.id, .name, .workflow_run.id] | @tsv'
gh api "repos/$REPO/actions/artifacts?per_page=100" --jq "$JQ" > "$D/list.tsv" 2>/dev/null || : > "$D/list.tsv"
# The newest 100 repository artifacts can span only a few minutes. Reconcile all shards as well.
now=$(date -u +%s)
if [ $(( now - $(cat "$D/last_full" 2>/dev/null || echo 0) )) -ge 600 ]; then
  echo "$now" > "$D/last_full"
  # Keep the full by-name reconciliation at startup and every half hour.
  # Between them a complete run inventory saves one API request per shard.
  if [ $(( now - $(cat "$D/last_by_name" 2>/dev/null || echo 0) )) -lt 1800 ] &&
      python3 -I "$ROOT/base/tools/batch_artifacts.py" "$REPO" "$SHARDS" > "$D/by_run.tsv"; then
    cat "$D/by_run.tsv" >> "$D/list.tsv"
  else
    complete=1
    for K in $(seq 0 $(( SHARDS - 1 ))); do
      gh api "repos/$REPO/actions/artifacts?name=bv-$K&per_page=3" --jq "$JQ" >> "$D/list.tsv" 2>/dev/null || complete=0
    done
    if [ "$complete" = 1 ]; then echo "$now" > "$D/last_by_name"; fi
  fi
fi
# the newest artifact of each name (ids grow); bv-<k> is overwritten by every round, so the newest holds the rest
sort -t$'\t' -k1,1nr "$D/list.tsv" | awk -F'\t' 'NF >= 3 && !seen[$2]++' > "$D/newest.tsv"
while IFS=$'\t' read -r AID NAME RID; do
  case "$AID$RID" in *[!0-9]*|'') continue ;; esac
  if [ ! -e "$D/runs/$RID" ]; then
    gh api "repos/$REPO/actions/runs/$RID" --jq 'select(.path == ".github/workflows/batch-check.yml" and .head_branch == "main" and (.event == "schedule" or .event == "workflow_dispatch" or .event == "push") and .repository.full_name == .head_repository.full_name) | .html_url' > "$D/runs/$RID.tmp" 2>/dev/null \
      && mv "$D/runs/$RID.tmp" "$D/runs/$RID"   # an empty file: not a trusted run (kept, so it is asked once)
  fi
  [ -s "$D/runs/$RID" ] || continue
  if [ ! -e "$D/art/$AID.jsonl" ]; then
    rm -f "$D/a.zip"
    gh api "repos/$REPO/actions/artifacts/$AID/zip" > "$D/a.zip" 2>/dev/null && unzip -p "$D/a.zip" verdicts.jsonl > "$D/art/$AID.tmp" 2>/dev/null \
      && mv "$D/art/$AID.tmp" "$D/art/$AID.jsonl" || continue
  fi
  printf '%s\t%s\n' "$AID" "$(cat "$D/runs/$RID")" > "$D/cur.$NAME"
done < "$D/newest.tsv"
if ! compgen -G "$D/cur.bv-*" >/dev/null && [[ ! -s "$ROOT/restored-queue.tsv" || ! -f "$ROOT/base/.github/merger-batch-recovery" ]]; then
  exit 0
fi
# open pull requests and their heads (git, no API): a verdict for a closed pull request or an older head is dropped
# Written whole or emptied, never seen half-written: tools/merger_order.sh (batch_row_dead) reads it too.
if git ls-remote "https://github.com/$REPO" 'refs/pull/*/head' 'refs/pull/*/merge' > "$D/refs.tmp" 2>/dev/null; then
  mv -f "$D/refs.tmp" "$D/refs.txt" || : > "$D/refs.txt"
else
  rm -f "$D/refs.tmp"; : > "$D/refs.txt"
fi
python3 -I - "$D" "$ROOT" "${FLOOR:-0}" "${START:-0}" <<'PY'
import datetime, glob, json, os, re, sys, tempfile
from pathlib import Path
d, root, floor, start = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
batch = Path(root) / "batch"

def publish(path, data):
    # Readers can copy a verdict while the next cumulative shard is being read.
    # Stage outside the per-PR directory so a copy never sees a temporary file.
    try:
        if path.read_bytes() == data:
            return
    except FileNotFoundError:
        pass
    staged = tempfile.NamedTemporaryFile(dir=batch, delete=False)
    try:
        with staged:
            staged.write(data)
        os.replace(staged.name, path)
    finally:
        Path(staged.name).unlink(missing_ok=True)

head, merge = {}, {}
for line in open(os.path.join(d, "refs.txt")):
    m = re.fullmatch(r"([0-9a-f]{40})\trefs/pull/(\d+)/(head|merge)", line.strip())
    if m:
        (head if m.group(3) == "head" else merge)[int(m.group(2))] = m.group(1)
check_refs = bool(head)
queued = set()

def sources():
    for cur in sorted(glob.glob(os.path.join(d, "cur.bv-*"))):
        aid, url = open(cur).read().strip().split("\t", 1)
        yield Path(d) / "art" / (aid + ".jsonl"), url, None
    # Historical results are restricted to the exact original row of a cold
    # checkpoint, an explicitly selected run and a positive current head listing.
    if check_refs and os.path.isfile(os.path.join(root, "base/.github/merger-batch-recovery")):
        import subprocess, zipfile
        sys.path.insert(0, os.path.join(root, "base/tools"))
        try:
            from batch_handover import historical_sources
            queued.update((Path(root) / "queue.tsv").read_text().splitlines())
            yield from historical_sources(Path(root), os.environ["REPO"], floor, head, merge)
        except (ImportError, OSError, ValueError, KeyError, TypeError, zipfile.BadZipFile, subprocess.SubprocessError) as error:
            print(f"batch: historical read deferred ({error})", file=sys.stderr)

for file, url, requested in sources():
    if not re.fullmatch(r"https://github\.com/[\w.-]+/[\w.-]+/actions/runs/\d+", url):
        continue
    for line in open(file, encoding="utf-8"):
        try:
            v = json.loads(line)
            pr, h, t, verdict = int(v["pr"]), str(v["head"]), int(v["t"]), v["verdict"]
        except Exception:
            continue
        if not re.fullmatch(r"[0-9a-f]{40}", h) or verdict not in ("accepted", "rejected", "fault") or (t < floor and requested is None):
            continue
        if check_refs and head.get(pr) != h:
            continue   # updated since: nothing to say about this head
        if check_refs and pr not in merge and t < start:
            continue   # given before this merger started and merged or closed since (or in conflict): not again
        vid = "b%d-%s" % (pr, h[:12])
        if v.get("rechecked") is True:
            # The old run receipt exists without a disposition for the revision.
            # Keep the new trusted result immutable and distinct from that artifact.
            vid += "-r%d" % t
        if os.path.exists(os.path.join(root, "done", vid + ".3")):
            continue
        try:
            when = datetime.datetime.fromtimestamp(t, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except (OverflowError, OSError, ValueError):
            continue
        row = "\t".join([vid, h, "3", f"{url}#pr-{pr}-{h[:12]}", when, "success" if verdict == "accepted" else "failure",
                         f"batch #{pr}", "batch"])
        if requested is not None and row not in requested:
            continue
        w = batch / vid
        w.mkdir(parents=True, exist_ok=True)
        verdict_data = {k: v.get(k) for k in ("verdict", "reason", "problem", "kind", "polarity")}
        payload = json.dumps(verdict_data).encode()
        if requested is not None and (w / "verdict.json").exists() and (w / "verdict.json").read_bytes() != payload:
            continue
        publish(w / "pr.txt", f"{pr}\n".encode())
        publish(w / "verdict.json", payload)
        if requested is not None and row in queued:
            continue  # the dispatcher already holds the restored row; it only needed the files
        # A restored queue row can still need these files. Suppress a new row
        # only after hydration and only for the same receipt verdict() checks.
        if os.path.isfile(os.path.join(root, "done", f"pr.{pr}.{h}")):
            continue
        print(row)
PY
