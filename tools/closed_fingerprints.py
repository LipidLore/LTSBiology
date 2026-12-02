#!/usr/bin/env python3
"""Fingerprints of submissions closed by the queue reset, so a closed pull request's file cannot be filed again as
someone else's work.

Each closed pull request is recorded as one row: problem id, author, file path, normalized-content hash, git blob sha,
created_at, pr. The normalized content is tools/prooflen.py's strip() (comments -- and /- -/, nested, and all
whitespace removed; comment markers inside string literals are not comments), so changing comments, indentation or
line breaks gives the same hash.

Store: content/closed_fingerprints/<hh>.json, 256 shards keyed by the first two hex digits of the normalized hash.
Size for 60,000 rows (measured, median path proofs/<id>.lean of 28 characters on main): one JSON file with field
names and full hashes is about 16 MB, rewritten whole on every closing push; sharded, without field names, with the
problem id derived from the path, it is about 10 MB in all (about 165 bytes a row, about 40 KB a shard), a closing
push rewrites only the shards it touches, and a check reads one shard. A shard:
  {"version":1,"entries":{
  "<norm>":[[pr,"author","path","blob","created_at"],...],
  ...
  }}
one hash per line, sorted, so a closing push is a small line diff. <norm> is the first 32 hex digits of the sha256
of the normalized text (128 bits). Authors are GitHub logins; they compare case-insensitively.

Recorder (the closer):
  import closed_fingerprints as cf
  cf.record(store, [{"pr": 123, "author": "alice", "path": "proofs/X.lean", "created_at": "2026-11-30T12:00:00Z",
                     "data": b"..."}])           # or "norm" and "blob" instead of "data"; optional "id" is checked
  CLI: closed_fingerprints.py record [--store DIR] [--git-dir REPO] [--skip-invalid [--skipped-out FILE]] < rows.jsonl
       one JSON object a line with pr, author, path, created_at and one of: "file" (a local path), "data" (the text),
       or "blob" alone with --git-dir (the content is read with git cat-file from that repository).
       Without --skip-invalid one invalid line writes nothing (exit 2). With it, every valid row is recorded, each
       invalid line is reported on stderr as "skip pr=<n>: line <k>: <reason>" (pr=? without a usable pr) and, with
       --skipped-out, as one JSON object a line {"line": <n>, "pr": <n or null>, "reason": "..."} in FILE, so the
       closer knows which pull requests have no fingerprint; it prints "recorded X of Y, skipped Z" (X new rows, Y
       lines, Z skipped) and exits 0.
       The store is locked with flock on its directory (no lock file); a temporary shard is removed on a failed write,
       and the store's .gitignore keeps the .tmp-* left by a killed recorder out of a commit.

Check (the merger, trusted code, on the checked file):
  closed_fingerprints.py check [--store DIR] <path> <author>
       prints "ok" when no closed row has the same normalized hash, or when any such row is <author>'s own
       (case-insensitive), whatever the created_at order: a pull request's file can change after it is opened, so
       created_at does not say who wrote the content first, and every author who held it at the reset keeps it.
       Otherwise prints "copy-of <pr> <author>" for the earliest such row (by created_at, then pr). Exit 0 for both;
       2 on an error (unreadable file, corrupt shard).
  closed_fingerprints.py shard <path>   prints the shard's path relative to the repository (to check out only it)
  closed_fingerprints.py hash <path>    prints "<norm> <blob>"
The default store is content/closed_fingerprints next to this tools/ directory."""
import fcntl, hashlib, json, os, re, subprocess, sys, tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import prooflen  # noqa: E402  (-I leaves the script's directory off sys.path: added above)

VERSION = 1
NORM_HEX = 32
STORE_REL = "content/closed_fingerprints"
DEFAULT_STORE = Path(__file__).resolve().parents[1] / STORE_REL
PATH_RE = re.compile(r"(proofs|statements)/([A-Za-z0-9_.'\-]+)\.lean|reductions/([A-Za-z0-9_.'\-]+)\.R[0-9]+\.lean")
LOGIN_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?")  # loose: some old logins have "--" or end in "-"
HEX_RE = re.compile(r"[0-9a-f]+")


def normalize(data: bytes) -> str:
    """The text tools/prooflen.py measures: decoded like prooflen.length (utf-8, errors replaced), then stripped."""
    return prooflen.strip(data.decode("utf-8", errors="replace"))


def norm_hash(data: bytes) -> str:
    return hashlib.sha256(normalize(data).encode("utf-8")).hexdigest()[:NORM_HEX]


def blob_sha(data: bytes) -> str:
    """git hash-object of the exact bytes."""
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def fingerprint(data: bytes) -> tuple:
    return norm_hash(data), blob_sha(data)


def problem_id(path: str) -> str:
    m = PATH_RE.fullmatch(path)
    if not m:
        raise ValueError(f"not a submission path: {path!r}")
    return m.group(2) or m.group(3)


def shard_name(norm: str) -> str:
    return norm[:2] + ".json"


def _load_shard(file: Path) -> dict:
    try:
        raw = file.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    d = json.loads(raw)
    if not isinstance(d, dict) or d.get("version") != VERSION or not isinstance(d.get("entries"), dict):
        raise ValueError(f"{file}: not a version {VERSION} fingerprint shard")
    for norm, rows in d["entries"].items():
        if not (isinstance(rows, list) and all(isinstance(r, list) and len(r) == 5 and isinstance(r[0], int)
                                               and all(isinstance(x, str) for x in r[1:]) for r in rows)):
            raise ValueError(f"{file}: malformed rows for {norm}")
    return d["entries"]


def _dump_shard(entries: dict) -> str:
    lines = [json.dumps(k) + ":" + json.dumps(entries[k], separators=(",", ":"), ensure_ascii=False)
             for k in sorted(entries)]
    return '{"version":%d,"entries":{\n' % VERSION + ",\n".join(lines) + ("\n" if lines else "") + "}}\n"


def _row(entry: dict, git_dir=None) -> tuple:
    if not isinstance(entry, dict):
        raise ValueError(f"not a JSON object: {entry!r:.80}")
    pr, author, path, created = entry.get("pr"), entry.get("author"), entry.get("path"), entry.get("created_at")
    if not isinstance(pr, int) or isinstance(pr, bool) or pr <= 0:
        raise ValueError(f"bad pr: {pr!r}")
    if not isinstance(author, str) or not LOGIN_RE.fullmatch(author):
        raise ValueError(f"pr {pr}: bad author {author!r}")
    if not isinstance(path, str):
        raise ValueError(f"pr {pr}: bad path {path!r}")
    pid = problem_id(path)
    if entry.get("id") not in (None, pid):
        raise ValueError(f"pr {pr}: id {entry.get('id')!r} does not match {path}")
    if not isinstance(created, str) or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", created):
        raise ValueError(f"pr {pr}: bad created_at {created!r}")
    data = entry.get("data")
    if data is not None and not isinstance(data, (str, bytes)):
        raise ValueError(f"pr {pr}: bad data (text or bytes)")
    if data is None and entry.get("file") is not None:
        if not isinstance(entry["file"], str):
            raise ValueError(f"pr {pr}: bad file {entry['file']!r}")
        data = Path(entry["file"]).read_bytes()
    if data is None and entry.get("blob") and entry.get("norm") is None and git_dir is not None:
        if not isinstance(entry["blob"], str) or not HEX_RE.fullmatch(entry["blob"]) or len(entry["blob"]) != 40:
            raise ValueError(f"pr {pr}: bad blob {entry['blob']!r}")
        data = subprocess.run(["git", "-C", str(git_dir), "cat-file", "blob", entry["blob"]],
                              capture_output=True, check=True, timeout=60).stdout
    if data is not None:
        if isinstance(data, str):
            data = data.encode("utf-8")
        norm, blob = fingerprint(data)
        if entry.get("blob") not in (None, blob):
            raise ValueError(f"pr {pr}: content does not match blob {entry['blob']}")
    else:
        norm, blob = entry.get("norm"), entry.get("blob")
    for name, v, n in (("norm", norm, NORM_HEX), ("blob", blob, 40)):
        if not isinstance(v, str) or len(v) != n or not HEX_RE.fullmatch(v):
            raise ValueError(f"pr {pr}: bad or missing {name} (give data, file, or norm and blob)")
    return norm, [pr, author, path, blob, created]


ROW_ERRORS = (ValueError, TypeError, OSError, subprocess.SubprocessError)


def _pr_of(entry):
    pr = entry.get("pr") if isinstance(entry, dict) else None
    return pr if isinstance(pr, int) and not isinstance(pr, bool) else None


def record(store, entries, git_dir=None) -> int:
    """Adds the closed pull requests to the store; returns how many rows were new. Idempotent: a (pr, norm) already
    recorded is skipped. Every entry is validated before anything is written (one invalid entry raises and writes
    nothing); record_valid() records the valid ones instead."""
    return _write(store, [_row(e, git_dir) for e in entries])


def record_valid(store, entries, git_dir=None) -> tuple:
    """Like record(), but each entry is validated on its own: the valid ones are recorded, the invalid ones are
    returned. Returns (added, skipped), skipped = [(index, pr or None, reason)], index counting from 0."""
    rows, skipped = [], []
    for i, e in enumerate(entries):
        try:
            rows.append(_row(e, git_dir))
        except ROW_ERRORS as err:
            skipped.append((i, _pr_of(e), str(err) or type(err).__name__))
    return _write(store, rows), skipped


GITIGNORE = "/.tmp-*\n"


def _write(store, rows) -> int:
    """Each shard is replaced atomically, under flock on the store directory itself (one recorder at a time, and no
    lock file in the store). A temporary shard is removed when its write fails."""
    store = Path(store)
    by_shard = {}
    for norm, row in rows:
        by_shard.setdefault(shard_name(norm), []).append((norm, row))
    store.mkdir(parents=True, exist_ok=True)
    added = 0
    lock = os.open(store, os.O_RDONLY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if by_shard and not (store / ".gitignore").exists():
            _atomic_write(store, ".gitignore", GITIGNORE)
        for name, shard_rows in sorted(by_shard.items()):
            current = _load_shard(store / name)
            changed = False
            for norm, row in shard_rows:
                have = current.setdefault(norm, [])
                if any(r[0] == row[0] for r in have):
                    continue
                have.append(row)
                have.sort(key=lambda r: (r[4], r[0]))
                changed = True
                added += 1
            if changed:
                _atomic_write(store, name, _dump_shard(current))
    finally:
        os.close(lock)  # releases the flock
    return added


def _atomic_write(store: Path, name: str, text: str):
    fd, tmp = tempfile.mkstemp(dir=store, prefix=".tmp-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, store / name)
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise


def lookup(store, norm: str) -> list:
    """Rows with this normalized hash, earliest first (created_at, then pr)."""
    rows = _load_shard(Path(store) / shard_name(norm)).get(norm, [])
    return sorted(rows, key=lambda r: (r[4], r[0]))


def check(store, data: bytes, author: str):
    """None when the file is not a copy: no closed row has the same normalized hash, or any such row is the author's
    own (logins compared with casefold), whatever its created_at. A pull request's file can be pushed again after the
    pull request is opened, so created_at does not show who wrote the content first; every author who held it when
    the reset closed it keeps it. Otherwise the earliest row (pr, author, path, blob, created_at) with that hash."""
    rows = lookup(store, norm_hash(data))
    a = author.casefold()
    if not rows or any(r[1].casefold() == a for r in rows):
        return None
    return rows[0]


def main(argv) -> int:
    args, store, git_dir, skip_invalid, skipped_out = [], DEFAULT_STORE, None, False, None
    it = iter(argv)
    for a in it:
        if a == "--store":
            store = Path(next(it))
        elif a == "--git-dir":
            git_dir = next(it)
        elif a == "--skip-invalid":
            skip_invalid = True
        elif a == "--skipped-out":
            skipped_out = next(it)
        else:
            args.append(a)
    if len(args) == 3 and args[0] == "check":
        if not LOGIN_RE.fullmatch(args[2]):
            raise ValueError(f"bad author {args[2]!r}")
        hit = check(store, Path(args[1]).read_bytes(), args[2])
        print("ok" if hit is None else f"copy-of {hit[0]} {hit[1]}")
        return 0
    if len(args) == 2 and args[0] == "shard":
        print(f"{STORE_REL}/{shard_name(norm_hash(Path(args[1]).read_bytes()))}")
        return 0
    if len(args) == 2 and args[0] == "hash":
        print(*fingerprint(Path(args[1]).read_bytes()))
        return 0
    if len(args) == 1 and args[0] == "record" and (skip_invalid or skipped_out is None):
        lines = [(n, line) for n, line in enumerate(sys.stdin, 1) if line.strip()]
        if not skip_invalid:
            entries = [json.loads(line) for _, line in lines]
            print(f"recorded {record(store, entries, git_dir)} of {len(entries)}")
            return 0
        entries, numbers, skipped = [], [], []
        for n, line in lines:
            try:
                entries.append(json.loads(line))
                numbers.append(n)
            except ValueError as err:
                skipped.append((n, None, f"not JSON: {err}"))
        added, bad = record_valid(store, entries, git_dir)
        skipped += [(numbers[i], pr, reason) for i, pr, reason in bad]
        skipped.sort()
        for n, pr, reason in skipped:
            print(f"skip pr={'?' if pr is None else pr}: line {n}: {reason}", file=sys.stderr)
        if skipped_out is not None:
            with open(skipped_out, "w", encoding="utf-8") as f:
                for n, pr, reason in skipped:
                    f.write(json.dumps({"line": n, "pr": pr, "reason": reason}) + "\n")
        print(f"recorded {added} of {len(lines)}, skipped {len(skipped)}")
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError, StopIteration, subprocess.SubprocessError) as e:
        print(f"closed_fingerprints: {e}", file=sys.stderr)
        sys.exit(2)
