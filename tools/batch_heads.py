"""Describe a pull request from its head when GitHub gives it no usable merge ref (none yet, or one computed before the
current head). Since 30 Nov ~18:20 UTC GitHub has not computed the test merge of most new pull requests: no
refs/pull/<n>/merge, so check-proof cannot start (startup_failure) and the batch checker never lists them.

A head is described only when the answer is provably the one-file diff GitHub's merge into main would show:
  - the head commit has exactly one parent P, and P is an ancestor of main (in a commits-only graph of bounded depth);
  - diff-tree --no-renames P head is exactly one added file proofs|reductions|statements/<id>.lean;
  - main does not have that file.
Then P is the merge base, main never touched the file, and the merge's first-parent diff is that one added file.
Anything else (two parents, more commits, a base older than the graph, a change other than one added file, the file
already on main) is "-": the pull request keeps today's path and waits for its merge ref.
Trusted: reads git objects only, never runs or parses pull request content.

  batch_heads.py open <ls-remote refs> <repo>            open pull requests into main with no merge ref: "pr head"
                                                         (GraphQL, newest first; needs GH_TOKEN)
  batch_heads.py describe <git> <graph> <main> [cache]   stdin "pr head", stdout "pr head path reason parent" (tabs):
                                                         path "-" when not provable; parent empty when the answer
                                                         may change (it is not cached); cache rows "head parent path"
                                                         spare the objects, and are checked against main again
  batch_heads.py files <git> <graph> <main> <pr> <head>  the merger's files.json for one head, or exit 1
"""
import json
import os
import re
import subprocess
import sys

OID = re.compile(r"[0-9a-f]{40}")
FILE = re.compile(r"(?:proofs|reductions|statements)/[A-Za-z0-9_.'-]+\.lean")


def git(repo, *args, stdin=None):
    return subprocess.run(["git", "--no-lazy-fetch", "-C", repo, *args], input=stdin, capture_output=True)


def raw_parents(repo, heads):
    """parents written in each commit object (a shallow commit still names them)"""
    out = git(repo, "cat-file", "--batch", stdin=("\n".join(heads) + "\n").encode()).stdout
    found, i = {}, 0
    while i < len(out):
        end = out.index(b"\n", i)
        header = out[i:end].split()
        i = end + 1
        if len(header) != 3:
            continue   # "<oid> missing"
        size = int(header[2])
        body = out[i:i + size]
        i += size + 1
        if header[1] == b"commit":
            # Parents as git reads them: the "parent" lines right after the first line ("tree"). A malformed header (a
            # stray "parent" line later, a bare "parent", bytes that are not an object id) makes the head unprovable
            # (two fake parents), never an exception that would drop a whole chunk of heads.
            lines = body.split(b"\n\n", 1)[0].split(b"\n")
            parents, ok = [], bool(lines) and lines[0].startswith(b"tree ")
            k = 1
            while ok and k < len(lines) and lines[k].startswith(b"parent "):
                oid = lines[k][7:].strip()
                if re.fullmatch(rb"[0-9a-f]{40}", oid):
                    parents.append(oid.decode())
                else:
                    ok = False
                k += 1
            if ok and any(l.startswith(b"parent") for l in lines[k:]):
                ok = False
            found[header[0].decode()] = parents if ok else ["-", "-"]
    return found


def ancestors(graph, main):
    """every commit of main within the graph's depth, or None when the graph does not hold main"""
    run = subprocess.run(["git", "-C", graph, "rev-list", main], capture_output=True, text=True)
    return set(run.stdout.split()) if run.returncode == 0 and run.stdout else None


def main_files(repo, main):
    run = git(repo, "ls-tree", "-r", "--name-only", main, "--", "proofs", "reductions", "statements")
    if run.returncode:
        raise SystemExit(2)
    return set(run.stdout.decode().splitlines())


def changes(repo, head, parent):
    run = git(repo, "diff-tree", "-r", "--name-status", "--no-renames", parent, head)
    if run.returncode:
        return None
    return [line.split("\t", 1) for line in run.stdout.decode().splitlines() if "\t" in line]


def all_changes(repo, pairs):
    """changes() for many (head, parent) pairs in one process; a pair whose trees are missing is left out"""
    run = git(repo, "diff-tree", "--stdin", "--always", "-r", "--name-status", "--no-renames",
              stdin="".join(f"{h} {p}\n" for h, p in pairs).encode())   # "<commit> <parent>": parent to commit
    if run.returncode:
        return {h: changes(repo, h, p) for h, p in pairs}
    found, current = {}, None
    for line in run.stdout.decode().splitlines():
        if "\t" in line and current:
            found[current].append(line.split("\t", 1))
        elif OID.fullmatch(line):
            current = line
            found[current] = []
    return found


def judge(repo, head, parents, reach, on_main, diff=None):
    """(parent, path or "-", reason, cacheable): cacheable answers depend on the head's own objects only"""
    if parents is None:
        return "-", "-", "head not fetched", False
    if len(parents) != 1:
        return "-", "-", f"{len(parents)} parents", True
    parent = parents[0]
    if parent not in reach:
        return parent, "-", "parent not on main within the graph", False
    if diff is None:
        diff = changes(repo, head, parent)
    if diff is None:
        return parent, "-", "trees not fetched", False
    if len(diff) != 1:
        return parent, "-", f"{len(diff)} changed paths", True
    status, path = diff[0]
    if status != "A":
        return parent, "-", f"status {status}", True
    if not FILE.fullmatch(path):
        return parent, "-", "not a submission path", True
    if path in on_main:
        return parent, "-", "file already on main", False
    return parent, path, "added file", True


def describe(repo, graph, main, cache_path=None):
    rows = [l.split() for l in sys.stdin if len(l.split()) == 2]
    rows = [(pr, head) for pr, head in rows if pr.isdigit() and OID.fullmatch(head)]
    reach = ancestors(graph, main)
    if reach is None:
        sys.exit(3)   # refresh the graph first
    on_main = main_files(repo, main)
    cached = {}
    if cache_path and os.path.exists(cache_path):
        for line in open(cache_path):
            f = line.rstrip("\n").split("\t")
            if len(f) == 3 and OID.fullmatch(f[0]) and (f[1] == "-" or OID.fullmatch(f[1])) and (f[2] == "-" or FILE.fullmatch(f[2])):
                cached[f[0]] = (f[1], f[2])
    todo = sorted({head for _, head in rows if head not in cached})
    parents = raw_parents(repo, todo) if todo else {}
    diffs = all_changes(repo, [(h, p[0]) for h, p in parents.items() if len(p) == 1 and p[0] in reach])
    for pr, head in rows:
        if head in cached:
            parent, path = cached[head]
            if path == "-":
                answer = (parent, "-", "cached", True)
            elif parent not in reach:
                answer = (parent, "-", "parent not on main within the graph", False)
            elif path in on_main:
                answer = (parent, "-", "file already on main", False)
            else:
                answer = (parent, path, "cached", True)
        else:
            answer = judge(repo, head, parents.get(head), reach, on_main, diffs.get(head))
        parent, path, reason, cacheable = answer
        print("\t".join((pr, head, path, reason, parent if cacheable else "")))


def list_open(refs_path, repo, pages=int(os.environ.get("HEAD_LIST_PAGES", "80"))):
    heads, merges = {}, set()
    for line in open(refs_path):
        m = re.fullmatch(r"([0-9a-f]{40})\trefs/pull/(\d+)/(head|merge)", line.strip())
        if m:
            if m.group(3) == "head":
                heads[m.group(2)] = m.group(1)
            else:
                merges.add(m.group(2))
    owner, name = repo.split("/", 1)
    query = ("query($owner: String!, $name: String!, $cursor: String) { repository(owner: $owner, name: $name) {"
             " pullRequests(states: OPEN, first: 100, after: $cursor, orderBy: {field: CREATED_AT, direction: DESC}) {"
             " pageInfo { hasNextPage endCursor } nodes { number headRefOid baseRefName } } } }")
    cursor, quiet = None, 0
    for _ in range(pages):
        args = ["gh", "api", "graphql", "-f", f"query={query}", "-f", f"owner={owner}", "-f", f"name={name}"]
        if cursor:
            args += ["-f", f"cursor={cursor}"]
        page = None
        for _try in range(2):
            try:
                run = subprocess.run(args, capture_output=True, text=True, timeout=60)
                page = json.loads(run.stdout)["data"]["repository"]["pullRequests"]
                break
            except (subprocess.TimeoutExpired, ValueError, KeyError, TypeError):
                page = None
        if page is None:
            print("heads: open pull requests: a page could not be read, list kept as it is", file=sys.stderr)
            break
        found = 0
        for node in page["nodes"]:
            if not isinstance(node, dict):
                continue
            pr = str(node.get("number"))
            head = node.get("headRefOid")
            # the listing and the refs must name the same head; a merge ref (even a stale one) leaves today's path
            if node.get("baseRefName") == "main" and pr not in merges and head and heads.get(pr) == head:
                print(pr, head)
                found += 1
        quiet = 0 if found else quiet + 1
        if quiet >= 3 or not page["pageInfo"]["hasNextPage"]:
            break
        cursor = page["pageInfo"]["endCursor"]


def files(repo, graph, main, pr, head):
    if not (pr.isdigit() and OID.fullmatch(head)):
        sys.exit(1)
    reach = ancestors(graph, main)
    if reach is None:
        sys.exit(1)
    parent, path, _, _ = judge(repo, head, raw_parents(repo, [head]).get(head), reach, main_files(repo, main))
    if path == "-":
        sys.exit(1)
    json.dump([{"filename": path, "status": "added"}], sys.stdout)


if __name__ == "__main__":
    mode, *args = sys.argv[1:]
    if mode == "open":
        list_open(*args)
    elif mode == "describe":
        describe(*args)
    elif mode == "files":
        files(*args)
    else:
        sys.exit(2)
