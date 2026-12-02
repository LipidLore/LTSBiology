#!/usr/bin/env bash
# Exercise the production worker loop, including simultaneous unsuccessful checks.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export WS="$scratch/main" BC="$scratch/batch" CHECK_MEM=6G SHARD=7 LANES=2
export GITHUB_RUN_ID=123 GITHUB_RUN_ATTEMPT=1
mkdir -p "$WS/.github"
source <(sed '/^case "\$CMD" in/,$d' "$repo/tools/batch_check.sh")
git -C "$WS" init -q
printf '123 7 4102444800\n' > "$WS/.github/batch-extra-lane"
git -C "$WS" add .
git -C "$WS" -c user.name=test -c user.email=test@localhost commit -qm trial
read_extra_lane; [[ $EXTRA_UNTIL == 4102444800 ]]
for mismatch in 'GITHUB_RUN_ID=124' 'SHARD=8' 'GITHUB_RUN_ATTEMPT=2' 'LANES=3' 'CHECK_MEM=8G'; do
  ( export "$mismatch"; read_extra_lane; [[ $EXTRA_UNTIL == 0 ]] )
done
# Bound the resource probes without relying on the machine running this test.
awk() {
  if [[ ${2:-} == /proc/meminfo ]]; then command awk "$1" "$BC/memory"; else command awk "$@"; fi
}
df() { printf 'Filesystem 1024-blocks Used Available Capacity Mounted\nroot 9999999 100 %s 1%% /\n' "$disk_kib"; }
now=$(date +%s); LAST_MAIN=$now; disk_kib=5000000
printf 'MemTotal: 16000000 kB\nMemAvailable: 5000000 kB\n' > "$BC/memory"
declare -A LANE_PID=()
touch "$BC/cap.ok"
extra_lane_ready "$now"
blocked() { if extra_lane_ready "$1"; then echo "unexpected extra lane grant" >&2; return 1; fi; }
blocked "$(( now + 151 ))"
blocked "$EXTRA_UNTIL"
touch "$BC/cap.no"; blocked "$now"; rm "$BC/cap.no"
LANE_PID[1]=1; blocked "$now"; unset 'LANE_PID[1]'
disk_kib=1000; blocked "$now"; disk_kib=5000000
printf 'MemTotal: 16000000 kB\nMemAvailable: 1000 kB\n' > "$BC/memory"
blocked "$now"
printf 'MemTotal: 16000000 kB\nMemAvailable: 5000000 kB\n' > "$BC/memory"

# An idle worker loses main, recovers at the next scheduled refresh, then loses it again.
(
  clock=1000; BATCH_DEADLINE=1245
  git init -q --bare "$scratch/upstream.git"
  git -C "$WS" push -q "$scratch/upstream.git" HEAD:refs/heads/main
  date() { echo "$clock"; }
  sleep() { clock=$((clock + $1)); }
  git() {
    case "$3" in
      fetch)
        echo "$((clock - 1000))" >> "$scratch/main-attempts"
        local remote="$scratch/offline.git"
        if (( clock >= 1120 && clock < 1240 )); then remote="$scratch/upstream.git"; fi
        command git -c "remote.origin.url=file://$remote" "$@" ;;
      ls-remote) return 1 ;;
      *) command git "$@" ;;
    esac
  }
  pick() {
    case "$clock" in
      1000|1120|1240) echo "$clock $LAST_MAIN $EXTRA_UNTIL" >> "$scratch/main-freshness" ;;
    esac
  }
  worker
  diff -u <(printf '%s\n' 0 120 240) "$scratch/main-attempts"
  diff -u <(printf '%s\n' '1000 0 0' '1120 1120 4102444800' '1240 1120 0') "$scratch/main-freshness"
)

git() { case "$3" in show) command git "$@" ;; fetch|checkout|ls-remote) return 0 ;; *) return 1 ;; esac; }
describe() { :; }
sleep() { command sleep 0.03; }
pick() { if (( $1 < 3 )); then printf '%d head%d merge%d\n' "$((1+$1))" "$1" "$1"; fi; }
prepare() { mkdir -p "$1"; echo "$2" > "$1/pr"; return 1; }
sandbox() {
  local pr; pr=$(cat "$1/pr")
  if [[ $1 == "$BC/w0" ]]; then
    [[ $CHECK_MEM == 6G && -z ${2:-} && $(busy) == 0 ]] || return 1
    printf '{"verdict":"accepted"}\n' > "$1/verdict.json"
    echo "$pr" >> "$BC/solo"
  else
    if [[ $1 == "$BC/w3" ]]; then
      [[ $CHECK_MEM == 2G && ${2:-} == require-cap ]] || return 1
    else
      [[ $CHECK_MEM == 6G ]] || return 1
    fi
    touch "$1/memory-capped" "$BC/started-$pr"
    for _ in {1..100}; do [[ -e "$BC/started-3" ]] && break; command sleep 0.03; done
    # The reason is outside the ordinary list of contention errors.
    printf '{"verdict":"rejected","reason":"simulated result"}\n' > "$1/verdict.json"
  fi
}
record() {
  jq -e '.verdict == "accepted"' "$1/verdict.json" >/dev/null || return 1
  echo "$2" >> "$BC/recorded"
  if [[ $(wc -l < "$BC/recorded") -eq 3 ]]; then touch "$BC/stop"; fi
}
BATCH_DEADLINE=$(( now + 15 ))
worker
printf '1\n2\n3\n' > "$BC/expected"
for result in solo recorded; do sort "$BC/$result" | cmp - "$BC/expected"; done
echo "All three simultaneous results were retried alone and recorded exactly once."

(
  BC="$scratch/overlap"
  GITHUB_RUN_ID=124
  mkdir -p "$BC"
  touch "$BC/done.tsv" "$BC/recorded"
  pick() {
    case $1 in
      0) echo '1 head1 merge1' ;;
      1) if grep -Fxq '1 rejected' "$BC/recorded"; then echo '2 head2 merge2'; fi ;;
      2) echo '3 head3 merge3' ;;
      3) if [[ $(wc -l < "$BC/recorded") -eq 3 ]]; then echo '4 head4 merge4'; fi ;;
    esac
  }
  sandbox() {
    local pr reason='does not compile'; pr=$(cat "$1/pr")
    if [[ $1 == "$BC/w0" ]]; then
      [[ $(busy) == 0 ]] || return 1
      printf '{"verdict":"accepted"}\n' > "$1/verdict.json"
      echo "$pr" >> "$BC/solo"
      return
    fi
    case $pr in
      2) for _ in {1..100}; do [[ -e "$BC/started-3" ]] && break; command sleep 0.03; done ;;
      3) touch "$BC/started-3" ;;
      4) reason='timeout: over 30 minutes' ;;
    esac
    printf '{"verdict":"rejected","reason":"%s"}\n' "$reason" > "$1/verdict.json"
  }
  record() {
    printf '%s %s\n' "$2" "$(jq -r .verdict "$1/verdict.json")" >> "$BC/recorded"
    if [[ $(wc -l < "$BC/recorded") -eq 4 ]]; then touch "$BC/stop"; fi
  }
  BATCH_DEADLINE=$(( $(date +%s) + 10 ))
  worker
  sort "$BC/solo" | cmp - <(printf '2\n3\n4\n')
  sort "$BC/recorded" | cmp - <(printf '1 rejected\n2 accepted\n3 accepted\n4 accepted\n')
)
echo "Only the overlapping failures and explicit timeout were retried."
