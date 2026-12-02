"""Prepare one group of merge commits locally and verify it before the writer can push."""
import base64
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import uuid


def git(*args, data=None):
    return subprocess.check_output(["git", "-C", "base", *args], input=data)


def verify(commits, requests, main, scratch):
    # Read the finished objects back with commands independent of fast-import.
    # Check both parents and the full raw diff against each actual predecessor.
    log = git("log", "--stdin", "--no-walk=unsorted", "--format=%H %T %P",
              data=b"\n".join(commits) + b"\n").splitlines()
    if len(log) != len(requests):
        return False
    before = main
    tree = git("rev-parse", main + b"^{tree}").strip()
    pairs = []
    for line, commit, (head, _, _, _, _) in zip(log, commits, requests, strict=True):
        oid, after, *parents = line.split()
        if oid != commit or parents != [before, head]:
            return False
        pairs.append(tree + b" " + after)
        tree, before = after, oid
    changes = git("diff-tree", "--stdin", "-r", "--no-renames", "--raw", "--no-abbrev",
                  data=b"\n".join(pairs) + b"\n").splitlines()
    if len(changes) != 2 * len(requests):
        return False
    for i, (_, path, mode, _, blob) in enumerate(requests):
        if changes[2 * i] != pairs[i]:
            return False
        meta, changed = changes[2 * i + 1].split(b"\t")
        old_mode, new_mode, old_blob, new_blob, status = meta.split()
        if changed != path or new_blob != blob or new_mode != b"100644":
            return False
        if status == b"A" and old_mode == b":000000" and old_blob == b"0" * 40:
            continue
        if status != b"M" or mode != b"replace" or old_mode not in (b":100644", b":100755"):
            return False
        old, new = scratch / "old.lean", scratch / "new.lean"
        old.write_bytes(git("cat-file", "blob", old_blob))
        new.write_bytes(git("cat-file", "blob", new_blob))
        result = subprocess.check_output([sys.executable, "-I", "base/tools/prooflen.py", old, new])
        if result.split()[:1] != [b"shorter"]:
            return False
    return True


def prepare(main, spool, names, scratch):
    rows = [(spool / name).read_bytes().rstrip(b"\n").split(b"\t") for name in names]
    queries = []
    paths = set()
    for _, head, path, mode, _, _, _ in rows:
        if (not re.fullmatch(rb"[0-9a-f]{40}", head)
                or not re.fullmatch(rb"(proofs|reductions|statements)/[A-Za-z0-9_.'-]+\.lean", path)
                or mode not in (b"new", b"replace") or path in paths):
            return False
        paths.add(path)
        queries.append(head + b":" + path)
    objects = git("cat-file", "--batch-check=%(objectname) %(objecttype)",
                  data=b"\n".join(queries) + b"\n").splitlines()
    # Requests hold distinct file locks. An existing path for a new-file
    # request is a definite duplicate on this tip, even if a sibling merges.
    existing = {line.split(b"\t", 1)[1] for line in git("ls-tree", main, "--", *paths).splitlines()}
    duplicates = set()
    requests = []
    for name, row, obj in zip(names, rows, objects, strict=True):
        if not re.fullmatch(rb"[0-9a-f]{40} blob", obj):
            return False
        _, head, path, mode, _, encoded, _ = row
        if mode == b"new" and path in existing:
            duplicates.add(name)
        else:
            requests.append((head, path, mode, base64.b64decode(encoded, validate=True), obj.split()[0]))
    if not requests:
        return False

    # A private ref groups Git's object writes. Reset it before publishing any
    # refs. The caller alone pushes, after verify() accepts the whole chain.
    ref = b"refs/oma/group-" + uuid.uuid4().hex.encode()
    identity = ("-c", "user.name=github-actions[bot]", "-c",
                "user.email=41898282+github-actions[bot]@users.noreply.github.com")
    author = git(*identity, "var", "GIT_AUTHOR_IDENT").rstrip(b"\n")
    committer = git(*identity, "var", "GIT_COMMITTER_IDENT").rstrip(b"\n")
    commands = []
    for i, (head, path, _, title, blob) in enumerate(requests, 1):
        parent = main if i == 1 else b":" + str(i - 1).encode()
        commands.extend([b"commit " + ref, b"mark :" + str(i).encode(), b"author " + author,
                         b"committer " + committer,
                         b"data " + str(len(title)).encode(), title, b"from " + parent,
                         b"merge " + head, b"M 100644 " + blob + b" " + path, b""])
    commands.extend([b"reset " + ref, b"", b"done", b""])
    marks = scratch / "marks"
    git("fast-import", "--quiet", "--done", "--export-marks=" + str(marks), data=b"\n".join(commands))
    by_mark = dict(line.split() for line in marks.read_bytes().splitlines())
    commits = [by_mark[b":" + str(i).encode()] for i in range(1, len(requests) + 1)]
    if not verify(commits, requests, main, scratch):
        return False
    accepted = iter(commits)
    for name in names:
        if name in duplicates:
            print(f"{name}\tRULE\talready on main")
        else:
            print(f"{name}\tOK\t{next(accepted).decode('ascii')}")
    return True


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=os.getcwd()) as directory:
        ok = prepare(sys.argv[1].encode("ascii"), Path(sys.argv[2]), sys.argv[3:], Path(directory))
    sys.exit(0 if ok else 1)
