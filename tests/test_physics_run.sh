#!/bin/bash
# Tests of tools/physics_run.sh in its local sandbox (unshare -rn: no network). Skipped where unprivileged user
# namespaces are not allowed (e.g. GitHub's Ubuntu 24.04 runners); the Docker mode is the one CI uses and needs a daemon.
# Every program here is an EXAMPLE for the test, not a physics computation.
# Run: bash tests/test_physics_run.sh
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
run="$here/tools/physics_run.sh"
if ! unshare -rn true 2>/dev/null; then echo "skip: unshare -rn is not allowed here"; exit 0; fi
fail=0
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
case_dir() { mkdir -p "$t/$1"; printf '%s\n' "$2" > "$t/$1/run.py"; printf '%s\n' "$3" > "$t/$1/claim.json"; echo "$t/$1"; }
check() {  # name, expected exit status, text the output must contain, folder
  local out status
  out=$(PHYSICS_SANDBOX=unshare PHYSICS_TIMEOUT=${TO:-60} bash "$run" "$4" 2>&1); status=$?
  if [ "$status" -eq "$2" ] && grep -qF -- "$3" <<<"$out"; then echo "ok   $1"; else echo "FAIL $1 (exit $status): $out" | head -5; fail=$((fail + 1)); fi
}
d=$(case_dir ok 'print("progress"); print("{\"interval\": [\"1/3\", \"1/2\"]}")' '{"interval": ["0", "1"]}')
check "certified claim that holds" 0 "certified" "$d"
d=$(case_dir out 'print("{\"interval\": [\"1/3\", \"2\"]}")' '{"interval": ["0", "1"]}')
check "interval outside the claim" 1 "not" "$d"
d=$(case_dir crash 'raise SystemExit("EXAMPLE failure")' '{"interval": ["0", "1"]}')
check "a failing program is not reproduced" 1 "the program failed" "$d"
d=$(case_dir net 'import socket
socket.create_connection(("1.1.1.1", 53), timeout=3)
print("{\"interval\": [\"0\", \"1\"]}")' '{"interval": ["0", "1"]}')
check "no network in the sandbox" 1 "the program failed" "$d"
d=$(case_dir slow 'import time; time.sleep(30)' '{"interval": ["0", "1"]}')
TO=2 check "time limit" 1 "did not finish" "$d"
d=$(case_dir big 'import sys
for _ in range(3000): sys.stdout.write("x" * 1000 + "\n")
print("{\"interval\": [\"0\", \"1\"]}")' '{"interval": ["0", "1"]}')
check "more than 1 MB of output is refused" 1 "MB of output" "$d"
d=$(case_dir noisy 'import sys
for _ in range(3000): sys.stderr.write("y" * 1000 + "\n")
print("{\"interval\": [\"1/3\", \"1/2\"]}")' '{"interval": ["0", "1"]}')
check "error output is capped and does not matter" 0 "certified" "$d"
mkdir -p "$t/link"; ln -s /etc/hostname "$t/link/run.py"; echo '{"interval": ["0", "1"]}' > "$t/link/claim.json"
check "symbolic links are refused" 1 "symbolic links" "$t/link"
check "a folder without run.py is refused" 1 "needs run.py" "$t"
# without PHYSICS_SANDBOX and without a working Docker, nothing runs (never a silent fallback to the weaker unshare mode)
mkdir -p "$t/nodocker-bin"; printf '#!/bin/sh\nexit 1\n' > "$t/nodocker-bin/docker"; chmod +x "$t/nodocker-bin/docker"
d=$(case_dir nodocker 'print("{\"interval\": [\"0\", \"1\"]}")' '{"interval": ["0", "1"]}')
out=$(PATH="$t/nodocker-bin:$PATH" PHYSICS_SANDBOX= bash "$run" "$d" 2>&1); status=$?
if [ "$status" -eq 2 ] && grep -qF "Docker is not available" <<<"$out" && ! grep -qF "run: exit" <<<"$out"; then echo "ok   no silent unshare fallback"
else echo "FAIL no silent unshare fallback (exit $status): $out" | head -5; fail=$((fail + 1)); fi
echo; [ "$fail" -eq 0 ] && echo "all passed" || echo "FAILED ($fail)"
exit $((fail > 0))
