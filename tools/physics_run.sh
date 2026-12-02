#!/bin/bash
# Re-run a physics contribution's program in a sandbox and compare its output with its claim.
#   tools/physics_run.sh evidence/physics/<id>/<login>-<n>
# The program (run.py) runs with no network, one CPU, 2 GB of memory, a read-only copy of its folder and a 10-minute limit,
# in a Python 3.12 container with only the packages of tools/physics_requirements.txt (built once, with network, before
# the program runs). PHYSICS_SANDBOX=unshare uses a user namespace without network (unshare -rn) instead, which is much
# weaker (the program keeps access to your files): only for a program you wrote; it is never chosen automatically. Prints the comparison (tools/physics_claim.py) and exits with its status.
# Env: PHYSICS_TIMEOUT (seconds, default 600), PHYSICS_SANDBOX=docker|unshare (default: docker; refused without it).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
dir=${1:?usage: tools/physics_run.sh evidence/physics/<id>/<login>-<n>}
limit=${PHYSICS_TIMEOUT:-600}
[ -f "$dir/run.py" ] && [ -f "$dir/claim.json" ] || { echo "refused: $dir needs run.py and claim.json"; exit 1; }
[ -L "$dir/run.py" ] || [ -L "$dir/claim.json" ] && { echo "refused: symbolic links"; exit 1; }
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cp "$dir/run.py" "$work/run.py"; chmod -R a+rX "$work"
out="$work/output.txt"
# what is kept of the program's output (the claim is read from at most 1 MB) and of its error output: a program that
# prints without end fills neither the runner's disk nor the log
max_out=1000000 max_err=100000
capped() {  # run a command, keeping at most max_out bytes of its output in $out and max_err of its errors (the rest is
  # read and dropped, so a noisy program is not stopped by a closed pipe); returns the command's exit status
  mkfifo "$work/err"
  { head -c "$max_err" > "$work/stderr.txt"; cat > /dev/null; } < "$work/err" & local reader=$!
  "$@" 2> "$work/err" | { head -c "$max_out" > "$out"; cat > /dev/null; }
  local s=${PIPESTATUS[0]}
  wait "$reader"
  return "$s"
}
mode=${PHYSICS_SANDBOX:-}
# Docker unless asked otherwise: the unshare mode only cuts the network (the program can still read and change every
# file of the user who runs it), so it is never chosen silently; set PHYSICS_SANDBOX=unshare for a program you wrote.
if [ -z "$mode" ]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then mode=docker; else
    echo "refused: Docker is not available. PHYSICS_SANDBOX=unshare runs the program without network but with access to all your files: use it only for a program you wrote or have read."
    exit 2
  fi
fi
start=$(date +%s)
case "$mode" in
  docker)
    image=oma-physics-run:$(sha256sum "$here/physics_requirements.txt" | cut -c1-12)
    if ! docker image inspect "$image" >/dev/null 2>&1; then
      printf 'FROM python:3.12-slim\nCOPY physics_requirements.txt /r.txt\nRUN pip install --no-cache-dir -r /r.txt && useradd -m runner\nUSER runner\n' |
        docker build -q -t "$image" -f - "$here" >/dev/null || { echo "error: could not build the sandbox image"; exit 2; }
    fi
    capped timeout --kill-after=10 "$((limit + 30))" docker run --rm --network none --cpus 1 --memory 2g --memory-swap 2g --pids-limit 128 \
      --read-only --tmpfs /tmp:size=256m --cap-drop ALL --security-opt no-new-privileges \
      -v "$work/run.py:/work/run.py:ro" -w /work "$image" timeout "$limit" python -I run.py
    status=$?;;
  unshare)
    (cd "$work" && capped timeout "$limit" unshare -rn python3 -I run.py)
    status=$?;;
  *) echo "error: unknown PHYSICS_SANDBOX=$mode"; exit 2;;
esac
echo "run: exit $status after $(( $(date +%s) - start )) s ($mode sandbox)"
if [ "$(wc -c < "$out")" -ge "$max_out" ]; then echo "not reproduced: more than $((max_out / 1000000)) MB of output (print the result on the last line, and progress to stderr)"; exit 1; fi
if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then echo "not reproduced: the program did not finish within $limit s"; exit 1; fi
if [ "$status" -ne 0 ]; then echo "not reproduced: the program failed"; tail -n 20 "$work/stderr.txt" | cut -c1-300; exit 1; fi
python3 -I "$here/physics_claim.py" "$dir/claim.json" "$out"
