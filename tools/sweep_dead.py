#!/usr/bin/env python3
"""Close open pull requests whose file is already on main and which cannot be merged any more.

Each pull request still open is re-checked for mergeability by GitHub on every push to main, so the duplicates that
lost the race (another submission of the same target was merged first) slow every merge until the merger reaches them
in its queue. This sweeper closes them ahead of the queue, by the same rules as tools/backlog_pass.sh and
tools/verdict_one.sh:
  - exactly one changed file, proofs/<id>.lean, statements/<id>.lean or reductions/<id>.lean, added (not modified),
    and that path is on main; --ref must be main or an ancestor of it (checked against live main);
  - no commit of main that touched the file is this pull request's own (a merge GitHub has not registered yet,
    including a shorter replacement that modified the file), and its text is not the text on main;
  - the pull request is newer than (not the same as) the one that added the file (its "(#N)" on main): an older one lost no race, so it
    was skipped or held by the merger and is left for a person;
  - a proof is added, not modified (a modified proof may repair one broken by a corrected statement), has the same
    polarity as the file on main (OMA.solution or OMA.disproof: a disproof of a proved target may mean the statement
    is wrong), its statement is not flagged (content/open_review.json, content/community_review.json) and neither its
    statement nor its parent reduction changed on main after the proof there landed (a proof of the corrected
    statement from a stale fork shows as added), and tools/prooflen.py (from --ref) says `not_shorter` against the proof on main, read from the local checkout and
    again from live main: a proof that qualifies as a shorter replacement stays open for the merger;
  - a statement or reduction is closed when its path is on main (the merger rejects a second one; a modified one is
    rejected, not closed, and is left alone here);
  - pull requests on hold (tools/merger_hold.txt at --ref; the live comparison guards changes to it), drafts,
    "[infra] ..." titles, pull requests labelled needs-human-review (tools/backlog_pass.sh) and pull requests
    by owners, members or collaborators are skipped;
  - right before closing, the pull request is read again and main must still agree with the snapshot on all
    relevant paths. A close is sent once because GitHub does not support an expected head on this endpoint.
    After a confirmed close, the tool checks for a concurrent change and verifies any necessary reopen.
Any doubt (an unreadable file, an unexpected answer, an error that retries do not clear) leaves the pull request open.

Main's file list comes from a local checkout (--base, no API call); the title (a bare target id) preselects the pull
requests whose file list is read (--thorough reads every one).

Reads through git (--source git; --source auto, the default, uses git whenever --base's origin answers ls-remote): the
GitHub API budget of this repository is exhausted most of the day (1 Dec), so the sweep stalled on its reads. Then
  - the open pull requests are the refs/pull/<n>/head refs of one ls-remote, less the numbers already landed on main
    ("(#n)" in main's history: the merger's, never closed here) and those --closed-cache knows closed at that head;
  - the head commit's subject ("proof: <id>", tools/oma.sh) stands for the title in the preselection; the heads
    preselected are fetched (commits and trees, --filter=blob:none) in chunks, and their file list is
    diff-tree --no-renames from the merge base with live main to the head, as GitHub lists it;
  - file texts (the head's, main's in --base and live main's) are read from git, their blobs fetched once per chunk;
  - live main is read with ls-remote and compared with --ref locally (compare_git);
  - the metadata the rules read (open, base, draft, labels, title, author association) is read once per pull request
    the git rules would close, by GraphQL in batches of META_BATCH (REST for a pull request GraphQL did not answer, at
    most META_REST_MAX per run), and applied with the same rules; a pull request that is not open is left out and
    written to --closed-cache, so the next run does not read it again (a reopened one with the same head stays open).
The API is then left with the close itself, as before: the pull request read again, the close, its check and the
comment, paced by WRITE_GAP.

Default is a dry run: a TSV report (pr, head, path, decision) on stdout and counts on stderr; the closed rows of an
--apply report double as an undo list (reopen pull request pr if its head is still head, and check all closed? rows;
a reopen starts a new
check-proof run, whose pull_request trigger includes reopened). --apply closes (PATCH
state=closed, then the comment once the close is confirmed), at most --limit per run, WRITE_GAP seconds between
writes (GitHub's secondary limit on content-creating requests is about 80 per minute and 500 per hour, shared with
everything else using the token). --no-comment closes without the comment (one write per pull request instead of two).

--thorough reads the file list of every open pull request (one call each): mind the API budget.

Not checked: comments and reviews on the pull request (reading them costs an API call per candidate); a person who
wants one kept can reopen it, and the report lists every closed pull request with its head.

Load on GitHub: every closed proof pull request starts a (skipped) run of verdict.yml (pull_request_target: closed),
so prefer small --limit runs, --no-comment with a pinned notice, and quiet hours. Run it with a token of its own
(GH_TOKEN) so the sweep does not spend the merger's API budget.

Finding the pull request that added a file walks main's history. Successful history reads from the same pinned
commit are reused across candidates in one sweep. Build the changed-path index once in --base to make it fast: git commit-graph write --reachable --changed-paths

Exit status 1 when a run stopped early (listing failed, rate limited, hold list unreadable); 0 otherwise, including
a stop at --limit.

Usage: REPO=owner/name python3 -I tools/sweep_dead.py --base <checkout of main> [--ref HEAD] [--apply] [--limit 200]
       [--no-comment] [--max-pages N] [--newest-first] [--thorough] [--source auto|git|api] [--closed-cache FILE]
"""
import argparse
from functools import lru_cache
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse

REPO = os.environ.get("REPO", "lefttosolve2/open-math-agents")
WRITE_GAP = float(os.environ.get("WRITE_GAP", "1.0"))
RETRIES = 4
CHUNK = 400            # heads fetched per git fetch (tools/batch_check.sh fetches 400 at a time too)
META_BATCH = 50        # pull requests per GraphQL metadata read
META_REST_MAX = 200    # REST reads per run for pull requests GraphQL did not answer
LIVE_TTL = 60.0        # seconds a live main read serves the file reads (main_still_agrees always reads it afresh)
PATH_RE = re.compile(r"(proofs|reductions|statements)/[A-Za-z0-9_.'\-]+\.lean")
ID_RE = re.compile(r"[A-Za-z0-9_.'\-]+")
HOLD_LABELS = {"needs-human-review"}
REVIEW_FILES = ("content/open_review.json", "content/community_review.json")
HOLD_FILE = "tools/merger_hold.txt"
PROOFLEN_FILE = "tools/prooflen.py"
COMMENT = ("Closing: `{path}` is already on main (another {what} of the same target was merged first). "
           "Thank you; take the next problem. A shorter proof can still replace it: open a new pull request with it.")


class Doubt(Exception):
    """An answer that could not be trusted: the pull request stays open."""


class RateLimited(Exception):
    """A rate limit (429, or 403 "rate limit") on any call, or a write refused with 403: the run stops at once
    instead of carrying on without its comments or answering every later pull request with a doubt."""


STOP = {}


def _run(cmd, inp):
    # errors="replace": a submitted file with invalid UTF-8 must not stop the run (prooflen.py reads the same way)
    try:
        r = subprocess.run(cmd, input=inp, capture_output=True, text=True, encoding="utf-8", errors="replace",
                           timeout=45)
    except subprocess.TimeoutExpired:
        return 1, "", "GitHub request timed out"
    return r.returncode, r.stdout, r.stderr


def gh(path, method="GET", fields=None, raw=False, expect=None, retry=True):
    """Retry read transport errors, 5xx and malformed responses. Stop on rate limits."""
    accept = "application/vnd.github.raw+json" if raw else "application/vnd.github+json"
    cmd = ["gh", "api", "-X", method, path, "-H", f"Accept: {accept}"]
    inp = None
    if fields is not None:
        cmd += ["--input", "-"]
        inp = json.dumps(fields)
    err, status = "", None
    for attempt in range(RETRIES if retry else 1):
        if attempt:
            time.sleep(2 ** attempt)
        rc, out, err = _run(cmd, inp)
        if rc != 0:
            m = re.search(r"HTTP (\d{3})", err)
            status = int(m.group(1)) if m else None
            # GitHub sheds load on this repository with a 429 "could not be processed due to heavy server load. Please
            # try again" (1 Dec), not a rate limit: a read is retried after a longer pause; a write still stops the run.
            if (status == 429 and method == "GET" and "heavy server load" in err.lower()
                    and attempt + 1 < (RETRIES if retry else 1)):
                time.sleep(15 * (attempt + 1))
                continue
            if status == 429 or (status == 403 and "rate limit" in err.lower()):
                raise RateLimited(f"{method} {path}: {err.strip()[:200]}")
            if status is not None and status < 500:
                raise Doubt(f"{method} {path}: {err.strip()[:200]}", status)
            continue
        if raw:
            return out
        try:
            data = json.loads(out)
        except ValueError:
            err, status = "truncated or empty JSON", None
            continue
        if expect is not None and not isinstance(data, expect):
            err, status = f"unexpected answer {str(data)[:80]}", None
            continue
        return data
    raise Doubt(f"{method} {path}: {err.strip()[:200]}", status)


def main_files(base, ref):
    out = subprocess.run(["git", "-C", base, "ls-tree", "-r", "--name-only", ref, "--", "proofs", "statements",
                          "reductions"], capture_output=True, text=True, encoding="utf-8", errors="replace", check=True).stdout
    return set(out.split("\n")) - {""}


def title_id(title):
    t = re.sub(r"^\s*(proof|statement|reduction)s?\s*:\s*", "", title or "", flags=re.I).strip()
    return t if ID_RE.fullmatch(t) else None


def prooflen(old_text, new_text):
    """'shorter|not_shorter NEW OLD' from tools/prooflen.py, run as the merger runs it."""
    if not PROOFLEN["source"]:
        raise Doubt("cannot read prooflen.py from the selected main snapshot")
    with tempfile.TemporaryDirectory() as d:
        old, new = os.path.join(d, "incumbent.lean"), os.path.join(d, "submitted.lean")
        script = os.path.join(d, "prooflen.py")
        with open(old, "w", encoding="utf-8") as f:
            f.write(old_text)
        with open(new, "w", encoding="utf-8") as f:
            f.write(new_text)
        with open(script, "w", encoding="utf-8") as f:
            f.write(PROOFLEN["source"])
        r = subprocess.run([sys.executable, "-I", script, old, new],
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.returncode != 0:
        raise Doubt("prooflen failed")
    return r.stdout.strip()


LANDED_RE = re.compile(r"\(#(\d+)\)\s*$")
MERGE_RE = re.compile(r"^Merge pull request #(\d+) from ")
POLARITY_RE = re.compile(r"\btheorem\s+OMA\.(solution|disproof)\b")
STAFF = {"OWNER", "MEMBER", "COLLABORATOR"}


def landing_pr(subject):
    match = LANDED_RE.search(subject) or MERGE_RE.match(subject)
    return int(match.group(1)) if match else None


def added_on_main(base, ref, path):
    """The commit that added path on main, and its pull request number if known."""
    line = history_log(base, ref, path, "-1", "--diff-filter=A", "--format=%H%x09%s") or ""
    commit, _, subject = line.strip().partition("\t")
    return commit, landing_pr(subject.strip())


def landed_by(base, ref, path):
    """Number of the pull request whose commit last added path on main, or None."""
    return added_on_main(base, ref, path)[1]


FLAGGED = set()
PROOFLEN = {"source": None}


# Every fetch here (and every on-demand fetch of a partial clone) adds a pack: no automatic gc, which would repack
# the whole checkout in the middle of a run.
NO_GC = ("-c", "gc.auto=0", "-c", "maintenance.auto=false")


def no_lazy_env():
    """The environment of a git read that must never fetch a missing object on demand (git 2.44 and later honour
    GIT_NO_LAZY_FETCH; older git ignores it, so the reads that name a head also check have_commit() first)."""
    return {**os.environ, "GIT_NO_LAZY_FETCH": "1"}


def git_out(base, *args, lazy=True):
    r = subprocess.run(["git", *NO_GC, "-C", base, *args], capture_output=True, text=True, encoding="utf-8",
                       errors="replace", env=None if lazy else no_lazy_env())
    return r.stdout if r.returncode == 0 else None


@lru_cache(maxsize=4096)
def _cached_history_read(base, args):
    out = git_out(base, *args)
    if out is None:
        # Exceptions are never cached. A later candidate can still read this history.
        raise Doubt("could not read Git history")
    return out


def history_log(base, ref, path, *options, since=None):
    """Reuse history reads only when both ends of the walk name immutable commits."""
    revision = f"{since}..{ref}" if since else ref
    args = ("log", "--first-parent", *options, revision, "--", path)
    if not re.fullmatch(r"[0-9a-f]{40}", ref) or (since and not re.fullmatch(r"[0-9a-f]{40}", since)):
        return git_out(base, *args)
    try:
        return _cached_history_read(base, args)
    except Doubt:
        return None


def touched_by_self(base, ref, path, n):
    """Any first-parent commit of main that touched path is pull request n's own ("... (#n)")."""
    out = history_log(base, ref, path, "--format=%s")
    if out is None:
        raise Doubt(f"cannot read the history of {path}")
    return any(landing_pr(line.strip()) == n for line in out.splitlines())


def changed_after(base, ref, path, parent):
    """True when parent changed after the commit that added path, or None if unknown."""
    added, _ = added_on_main(base, ref, path)
    if not added:
        return None
    later = history_log(base, ref, parent, "-1", "--format=%H", since=added)
    return None if later is None else bool(later.strip())


def parents_of(pid):
    out = [f"statements/{pid}.lean"]
    while m := re.fullmatch(r"(.+)\.(R[0-9]{1,2})\.H[1-4]", pid):
        pid, reduction = m.groups()
        out.extend((f"reductions/{pid}.{reduction}.lean", f"statements/{pid}.lean"))
    return out


def flagged_ids(base, ref):
    ids = set()
    for src in REVIEW_FILES:
        try:
            f = json.loads(git_out(base, "show", f"{ref}:{src}") or "").get("flagged", {})
        except (ValueError, AttributeError) as e:
            raise Doubt(f"cannot read {src} at the selected main snapshot") from e
        if not isinstance(f, dict):
            raise Doubt(f"invalid flagged map in {src} at the selected main snapshot")
        ids.update(f)
    return ids


HELD = set()


def held_prs(base, ref):
    """Numbers in tools/merger_hold.txt on main (one per line, # comments): the merger leaves them alone."""
    text = git_out(base, "show", f"{ref}:{HOLD_FILE}")
    if text is None:
        raise Doubt(f"cannot read {HOLD_FILE} at the selected main snapshot")
    return parse_hold(text)


def parse_hold(text):
    return {int(x) for x in (re.sub(r"[^0-9]", "", line.split("#")[0]) for line in text.splitlines()) if x}


_shallow = {}


def is_shallow(base):
    """A shallow clone treats its boundary commit as a root, so it seems to add every file: landed_by would be wrong."""
    if base not in _shallow:
        r = subprocess.run(["git", "-C", base, "rev-parse", "--is-shallow-repository"], capture_output=True, text=True, encoding="utf-8", errors="replace")
        _shallow[base] = r.returncode != 0 or r.stdout.strip() != "false"
    return _shallow[base]


def polarity(text):
    found = set(POLARITY_RE.findall(text))
    return found.pop() if len(found) == 1 else None


def contents(path, ref):
    if GIT.get("on"):
        rev = live_main(max_age=LIVE_TTL) if ref == "main" else ref
        text = git_blob(rev, path, live=ref == "main")
        if text is None:
            raise Doubt(f"cannot read {path} at {rev[:12]} from git")
        return text
    return gh(f"repos/{REPO}/contents/{urllib.parse.quote(path)}?ref={ref}", raw=True)


def pr_files(n, sha):
    """The pull request's changed files as GitHub's files endpoint lists them ({"filename", "status"})."""
    if GIT.get("on"):
        if not have_commit(GIT["base"], sha):   # its fetch failed: never read it by name (see have_commit)
            raise Doubt(f"head {sha[:12]} not fetched")
        files = git_files(sha)
        if files is None:
            raise Doubt(f"cannot read the files of {sha[:12]} from git")
        return files
    return gh(f"repos/{REPO}/pulls/{n}/files?per_page=100", expect=list)


# ---- reads through git (--source git) --------------------------------------------------------------------------------
# GIT holds the run's git state: on (the reads above use git), base (the checkout), live (live main's commit, local,
# read at most LIVE_TTL seconds ago), files (head -> its file list) and blobs ((head, path) -> blob id, from diff-tree).
GIT = {}
STATUS = {"A": "added", "M": "modified", "D": "removed", "T": "changed"}


def git_run(base, *args, inp=None, timeout=300, lazy=True):
    """git in base, bytes in and out; None on a failure or a timeout. lazy=False: no on-demand fetch (no_lazy_env)."""
    try:
        r = subprocess.run(["git", *NO_GC, "-C", base, *args], input=inp, capture_output=True, timeout=timeout,
                           env=None if lazy else no_lazy_env())
    except (subprocess.TimeoutExpired, OSError):
        return None
    return r.stdout if r.returncode == 0 else None


def git_retry(base, *args, inp=None, timeout=300, tries=3):
    for attempt in range(tries):
        if attempt:
            time.sleep(2 ** attempt)
        out = git_run(base, *args, inp=inp, timeout=timeout)
        if out is not None:
            return out
    return None


def partial_clone(base):
    return (git_out(base, "config", "--get", "remote.origin.promisor") or "").strip() == "true"


def have_commit(base, sha):
    """Whether base has the commit, never by asking for it: a partial clone fetches a missing object on demand, and
    for a commit that fetch (no negotiation) brings main's whole history again, 600 MB here (1 Dec). In a partial
    clone a commit counts as there only when a ref points to it: HEAD, refs/sweep/live-main or a fetched head."""
    known = GIT.setdefault("commits", set())
    if sha in known:
        return True
    if partial_clone(base):
        tips = git_out(base, "for-each-ref", "--format=%(objectname)", "refs/sweep/live-main", "refs/sweep/h/") or ""
        ok = sha in tips.split() or sha == (git_out(base, "rev-parse", "HEAD") or "").strip()
    else:
        ok = git_out(base, "cat-file", "-e", sha + "^{commit}") is not None
    if ok:
        known.add(sha)
    return ok


def fetch_live(base, live):
    """live main's commit in base (main fetched when it is not there yet)."""
    if have_commit(base, live):
        return True
    # bounded: main moves every few seconds, so this runs about once per LIVE_TTL, and a stalled fetch must not hang
    # the job (a failure is a doubt for the reader)
    git_retry(base, "fetch", "-q", "--no-tags", "origin", "+refs/heads/main:refs/sweep/live-main", timeout=300,
              tries=2)
    return have_commit(base, live)


def live_main_git(base):
    out = git_retry(base, "ls-remote", "--refs", "origin", "refs/heads/main", timeout=60)
    lines = out.decode("ascii", "replace").splitlines() if out is not None else []
    m = re.fullmatch(r"([a-f0-9]{40})\trefs/heads/main", lines[0]) if len(lines) == 1 else None
    return m.group(1) if m else None


def remote_heads(base):
    """{pull request: head} from one ls-remote of refs/pull/*/head, or None when origin does not answer."""
    out = git_retry(base, "ls-remote", "--refs", "origin", "refs/pull/*/head", timeout=300)
    if out is None:
        return None
    heads = {}
    for line in out.decode("ascii", "replace").splitlines():
        m = re.fullmatch(r"([a-f0-9]{40})\trefs/pull/([1-9][0-9]*)/head", line)
        if m:
            heads[int(m.group(2))] = m.group(1)
    return heads


def merged_numbers(base, ref):
    """Pull requests with a commit of their own on main ("... (#n)", first parent): the merger's, never closed here
    (judge() keeps every one whose commit touched its file; GitHub lists the others as merged or closed)."""
    out = git_out(base, "log", "--first-parent", "--format=%s", ref)
    if out is None:
        raise Doubt("cannot read main's history")
    return {n for n in (landing_pr(s.strip()) for s in out.splitlines()) if n}


def head_subjects(base, heads):
    """{head: subject of the head commit}: commits only (depth 1, no trees), in a new scratch repository beside --base
    for each call, so --base never becomes shallow. The filtered fetch makes the scratch a promisor repository, which
    would fetch a head the fetch missed on demand (all of main's history, with no negotiation): only the objects it
    holds are read (cat-file --batch-all-objects), never one by name. A head that could not be fetched is missing from
    the answer; the others are still there."""
    url = (git_out(base, "remote", "get-url", "origin") or "").strip()
    parent = GIT.get("scratch")
    if not url or not parent:
        return {}
    with tempfile.TemporaryDirectory(prefix="subjects-", dir=parent) as scratch:
        if git_run(scratch, "init", "-q", "--bare") is None:
            return {}
        fetch_oids(scratch, ["--depth", "1", "--filter=tree:0"], url, heads)
        out = git_run(scratch, "cat-file", "--batch-all-objects", "--batch", "--unordered", timeout=120,
                      lazy=False) or b""
    wanted, found, i = set(heads), {}, 0
    while i < len(out):
        end = out.find(b"\n", i)
        if end < 0:
            break
        header = out[i:end].split()
        i = end + 1
        if len(header) != 3:
            continue   # "<oid> missing"
        size = int(header[2])
        body = out[i:i + size]
        i += size + 1
        if header[1] == b"commit" and header[0].decode() in wanted:
            msg = body.split(b"\n\n", 1)
            found[header[0].decode()] = msg[1].split(b"\n", 1)[0].decode("utf-8", "replace") if len(msg) == 2 else ""
    return found


def fetch_heads(base, heads):
    """Commits and trees of the heads (no blobs) into base, each under refs/sweep/h/<head> (what have_commit() reads);
    True when every one arrived."""
    # --filter only for a partial clone (git refuses it otherwise); a full clone fetches the blobs too
    fetch_oids(base, ["--filter=blob:none"] if partial_clone(base) else [], "origin", heads, "refs/sweep/h/")
    return all(have_commit(base, h) for h in heads)


def drop_head_refs(base):
    refs = git_out(base, "for-each-ref", "--format=delete %(refname)", "refs/sweep/h/")
    if refs:
        git_run(base, "update-ref", "--stdin", inp=refs.encode())


def fetch_oids(repo, opts, remote, oids, prefix=None):
    """Fetch objects by id (each under prefix<id> when prefix is given). One id the server no longer serves (a head
    force-pushed since the listing) fails the whole fetch: then in parts of 50, then one by one for a part that still
    fails. A missing object is the caller's doubt."""
    def fetch(part, tries):
        specs = "".join((f"+{o}:{prefix}{o}" if prefix else o) + "\n" for o in part)
        return git_retry(repo, "fetch", "-q", "--no-tags", "--no-write-fetch-head", *opts, "--stdin", remote,
                         inp=specs.encode(), timeout=600, tries=tries) is not None
    if not oids or fetch(oids, 3) or len(oids) == 1:
        return
    for i in range(0, len(oids), 50):
        part = oids[i:i + 50]
        if not fetch(part, 1) and len(part) > 1:
            for oid in part:
                fetch([oid], 1)


def git_files(sha):
    """diff-tree --no-renames from the merge base of live main and the head to the head: the list GitHub's files
    endpoint shows (a rename shows as a deletion and an addition, two files, which keep the pull request open as a
    renamed file does)."""
    if sha in GIT["files"]:
        return GIT["files"][sha]
    base = GIT["base"]
    if not have_commit(base, sha):   # never let merge-base ask a partial clone for the head (a full-history fetch)
        return None
    live = live_main(max_age=LIVE_TTL)
    merge_base = (git_out(base, "merge-base", live, sha, lazy=False) or "").strip() if fetch_live(base, live) else ""
    out = (git_run(base, "diff-tree", "-r", "--no-renames", "--raw", "-z", merge_base, sha, lazy=False)
           if merge_base else None)
    if out is None:
        return None
    toks, files, i = out.split(b"\0"), [], 0
    while i + 1 < len(toks) and toks[i].startswith(b":"):
        meta, path = toks[i][1:].split(b" "), toks[i + 1].decode("utf-8", "replace")
        if len(meta) != 5:
            return None
        files.append({"filename": path, "status": STATUS.get(meta[4][:1].decode(), meta[4].decode())})
        GIT["blobs"][(sha, path)] = meta[3].decode()
        i += 2
    GIT["files"][sha] = files
    return files


def git_blob(rev, path, live=False):
    """The file's text at rev (a commit) or None; its blob is fetched on demand when prefetch_blobs() missed it. The
    commit itself must be there: live main (live=True) is fetched when it is not, any other commit (a head) never."""
    base = GIT["base"]
    if SHA_RE.fullmatch(rev) and not (fetch_live(base, rev) if live else have_commit(base, rev)):
        return None
    out = git_run(base, "cat-file", "blob", f"{rev}:{path}", timeout=120)
    return None if out is None else out.decode("utf-8", "replace")


def tree_blobs(base, rev, paths):
    """{path: blob id} at rev for those of paths that exist there (trees only, no blob is read)."""
    out = git_run(base, "ls-tree", "-z", rev, "--", *paths) if paths and have_commit(base, rev) else None
    found = {}
    for entry in (out or b"").split(b"\0"):
        meta, _, path = entry.partition(b"\t")
        meta = meta.split()
        if len(meta) == 3 and meta[1] == b"blob":
            found[path.decode("utf-8", "replace")] = meta[2].decode()
    return found


def prefetch_blobs(base, ref, pairs):
    """One fetch for the blobs the rules may read: each (head, path)'s text at the head, in --ref and on live main.
    Best effort: a blob that does not arrive is fetched on demand when it is read."""
    paths = sorted({p for _, p in pairs})
    want = {GIT["blobs"][k] for k in pairs if k in GIT["blobs"]}
    for rev in {ref, live_main(max_age=LIVE_TTL)}:
        for i in range(0, len(paths), 500):
            want.update(tree_blobs(base, rev, paths[i:i + 500]).values())
    if want:   # one fetch, best effort: what does not arrive is fetched on demand
        git_run(base, "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--stdin", "origin",
                inp="".join(o + "\n" for o in sorted(want)).encode(), timeout=600)


# ---- pull request metadata for the pull requests the git rules would close ------------------------------------------
META_FIELDS = ("number state isDraft baseRefName headRefOid title authorAssociation changedFiles author { login } "
               "labels(first: 50) { nodes { name } pageInfo { hasNextPage } }")


def rest_shape(node, n):
    """A GraphQL pull request in the shape of the REST fields the rules read, or None when anything is off."""
    if not isinstance(node, dict) or node.get("number") != n:
        return None
    labels = node.get("labels")
    state, base, head = node.get("state"), node.get("baseRefName"), node.get("headRefOid")
    if (state not in ("OPEN", "CLOSED", "MERGED") or not isinstance(node.get("isDraft"), bool)
            or not isinstance(base, str) or not isinstance(head, str) or not isinstance(node.get("title"), str)
            or not isinstance(node.get("authorAssociation"), str) or not isinstance(labels, dict)
            or not isinstance(labels.get("nodes"), list) or not isinstance(labels.get("pageInfo"), dict)):
        return None
    names = [lb.get("name") if isinstance(lb, dict) else None for lb in labels["nodes"]]
    author = node.get("author")
    return {"number": n, "state": "open" if state == "OPEN" else "closed", "merged": state == "MERGED",
            "draft": node["isDraft"], "base": {"ref": base}, "head": {"sha": head}, "title": node["title"],
            "author_association": node["authorAssociation"], "changed_files": node.get("changedFiles"),
            "user": {"login": author.get("login")} if isinstance(author, dict) else None,
            # more labels than one page: a label that is not there stands for the ones not read (protected_pr())
            "labels": [{"name": nm} for nm in names] if labels["pageInfo"].get("hasNextPage") is False
            and all(isinstance(nm, str) for nm in names) else None}


def pr_meta(numbers):
    """{n: pull request (REST shape) or None when unreadable}: GraphQL in batches, REST for what it did not answer."""
    owner, name = REPO.split("/", 1)
    found = {}
    for i in range(0, len(numbers), META_BATCH):
        part = numbers[i:i + META_BATCH]
        query = ("query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { "
                 + " ".join(f"p{n}: pullRequest(number: {int(n)}) {{ {META_FIELDS} }}" for n in part) + " } }")
        try:
            data = gh("graphql", "POST", {"query": query, "variables": {"owner": owner, "name": name}}, expect=dict)
            repo = (data.get("data") or {}).get("repository") if isinstance(data.get("data"), dict) else None
        except Doubt:
            repo = None
        for n in part:
            pr = rest_shape(repo.get(f"p{n}") if isinstance(repo, dict) else None, n)
            if pr is None and GIT.get("rest", 0) < META_REST_MAX:
                GIT["rest"] = GIT.get("rest", 0) + 1
                try:
                    pr = gh(f"repos/{REPO}/pulls/{n}", expect=dict)
                except Doubt:
                    pr = None
            found[n] = pr
    return found


def read_cache(path):
    known = {}
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                m = re.fullmatch(r"([1-9][0-9]*)\t([a-f0-9]{40})", line.strip())
                if m:
                    known[int(m.group(1))] = m.group(2)
    except OSError:
        pass
    return known


def write_cache(path, known):
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.writelines(f"{n}\t{h}\n" for n, h in sorted(known.items()))
        os.replace(tmp, path)
    except OSError as e:
        print(f"closed cache not written: {e}", file=sys.stderr)


# The same comparison from git when --base can reach the live main: one fetch of main, then local reads. GitHub's
# compare API answered truncated JSON for this repository under load (1 Dec), which stopped every sweep at its first
# check. The fields are those main() and main_still_agrees() read from the API's answer; None (then the API) when git
# cannot answer or anything does not add up.
COMPARE_BASE = {}
SHA_RE = re.compile(r"[a-f0-9]{40}")


def compare_git(ref, live):
    base = COMPARE_BASE.get("path")
    if not base or not SHA_RE.fullmatch(ref or "") or not SHA_RE.fullmatch(live or ""):
        return None
    if not have_commit(base, ref) or not fetch_live(base, live):
        return None
    merge_base = (git_out(base, "merge-base", ref, live) or "").strip()
    behind = (git_out(base, "rev-list", "--count", f"{live}..{ref}") or "").strip()
    ahead = (git_out(base, "rev-list", "--count", f"{ref}..{live}") or "").strip()
    if not SHA_RE.fullmatch(merge_base) or not behind.isdigit() or not ahead.isdigit():
        return None
    behind, ahead = int(behind), int(ahead)
    status = ("identical" if not (ahead or behind) else "ahead" if not behind
              else "behind" if not ahead else "diverged")
    log = git_out(base, "log", "--reverse", "--format=%B%x00", f"{ref}..{live}")
    diff = git_out(base, "diff", "--name-status", "-M", "-z", merge_base, live)
    if log is None or diff is None:
        return None
    parts = log.split("\0")
    if parts and not parts[-1].strip():
        parts.pop()
    commits = [{"commit": {"message": part.strip("\n")}} for part in parts]
    if len(commits) != ahead:
        return None
    files, toks, i = [], diff.split("\0"), 0
    while i < len(toks) and toks[i]:
        st = toks[i]
        if st[:1] in ("R", "C"):
            if i + 2 >= len(toks):
                return None
            files.append({"filename": toks[i + 2], "previous_filename": toks[i + 1], "status": "renamed"})
            i += 3
        else:
            if i + 1 >= len(toks):
                return None
            files.append({"filename": toks[i + 1], "status": st})
            i += 2
    return {"status": status, "ahead_by": ahead, "behind_by": behind, "merge_base_commit": {"sha": merge_base},
            "commits": commits, "files": files}


def compare_main(ref, live):
    delta = compare_git(ref, live)
    return delta if delta is not None else gh(f"repos/{REPO}/compare/{ref}...{live}", expect=dict)


_main_delta = {}


def live_main(max_age=0.0):
    """Live main's commit: ls-remote when --base's origin answers (the API otherwise). max_age > 0 accepts a read
    that recent (the file reads of the git source); main_still_agrees() always reads afresh."""
    cached = GIT.get("live")
    if max_age and cached and time.monotonic() - cached[1] <= max_age:
        return cached[0]
    base = COMPARE_BASE.get("path")
    live = live_main_git(base) if base and not GIT.get("no_ls_remote") else None
    if live is None:
        GIT["no_ls_remote"] = not GIT.get("on")   # an origin that did not answer is not asked again this run
        live = live_main_api()
    GIT["live"] = (live, time.monotonic())
    return live


def live_main_api():
    obj = gh(f"repos/{REPO}/git/ref/heads/main", expect=dict).get("object")
    live = obj.get("sha") if isinstance(obj, dict) and obj.get("type") == "commit" else None
    if not isinstance(live, str) or not re.fullmatch(r"[a-f0-9]{40}", live):
        raise Doubt("unexpected GitHub response for the main ref")
    return live


def main_delta(ref, live):
    key = (ref, live)
    if key not in _main_delta:
        delta = compare_main(ref, live)
        _main_delta.clear()
        _main_delta[key] = delta
    return _main_delta[key]


def main_still_agrees(ref, n, path):
    """Check a complete bounded comparison. GitHub caps the first page at 250 commits and 300 files."""
    live = live_main()
    if live == ref:
        return True
    delta = main_delta(ref, live)
    merge_base = delta.get("merge_base_commit")
    if not isinstance(merge_base, dict) or merge_base.get("sha") != ref or delta.get("behind_by") != 0:
        return False
    if delta.get("status") == "identical":
        return delta.get("ahead_by") == 0
    commits, files, ahead = delta.get("commits"), delta.get("files"), delta.get("ahead_by")
    if (delta.get("status") != "ahead" or not isinstance(commits, list) or not isinstance(files, list)
            or type(ahead) is not int or not 0 < ahead == len(commits) <= 250 or len(files) >= 300):
        return False

    protected = {path, HOLD_FILE}
    if path.startswith("proofs/"):
        protected.update((*REVIEW_FILES, PROOFLEN_FILE, *parents_of(path[len("proofs/"):-len(".lean")])))
    for item in files:
        if (not isinstance(item, dict) or not isinstance(item.get("filename"), str)
                or item["filename"] in protected
                or item.get("previous_filename") in protected):
            return False
    for item in commits:
        commit = item.get("commit") if isinstance(item, dict) else None
        msg = commit.get("message") if isinstance(commit, dict) else None
        if not isinstance(msg, str) or not msg.strip():
            return False
        if landing_pr(msg.splitlines()[0].strip()) == n:
            return False
    return True


def meta_verdict(pr):
    """The rules on the pull request's metadata: (decision, path, reason) when one applies, else None."""
    title = pr.get("title") or ""
    if pr.get("draft"):
        return "skip", "", "draft"
    if pr.get("labels") is None and pr.get("meta") is not False:   # unread labels (more than one GraphQL page)
        return "skip", "", "labels unreadable"
    if HOLD_LABELS & {lb.get("name") for lb in pr.get("labels") or []}:
        return "skip", "", "label needs-human-review"
    if re.match(r"^\s*\[(infra|batch)\]", title, re.I):
        return "skip", "", "infrastructure proposal"
    if (pr.get("base") or {}).get("ref") != "main":
        return "skip", "", "not into main"
    if pr.get("author_association") in STAFF:
        return "skip", "", "maintainer's pull request"
    return None


def preselected(title, files_on_main):
    tid = title_id(title)
    return bool(tid and any(f"{d}/{tid}.lean" in files_on_main for d in ("proofs", "statements", "reductions")))


def judge(pr, files_on_main, base, ref, thorough):
    """(decision, path, reason) for one listed pull request; decision is dead, keep, skip or none (not preselected).
    A pull request listed from git ("meta": False) has no metadata yet: the caller applies meta_verdict() to it once
    read, before a dead one is closed."""
    n, title = pr["number"], pr.get("title") or ""
    if n in HELD:
        return "skip", "", "on hold (tools/merger_hold.txt)"
    if pr.get("meta") is not False:
        verdict = meta_verdict(pr)
        if verdict:
            return verdict
    if not thorough and not preselected(title, files_on_main):
        return "none", "", "title names no file on main"
    files = pr_files(n, pr["head"]["sha"])
    if len(files) != 1 or not isinstance(files[0], dict):
        return "keep", "", f"{len(files)} changed files"
    path, status = files[0].get("filename", ""), files[0].get("status")
    if not PATH_RE.fullmatch(path):
        return "keep", path, "unexpected path"
    if path not in files_on_main:
        return "keep", path, "path not on main"
    sha = pr["head"]["sha"]
    if not isinstance(sha, str) or not sha:
        return "keep", path, "unknown head"
    if is_shallow(base):
        return "keep", path, "needs full history (--base is a shallow clone)"
    landed = landed_by(base, ref, path)
    if landed is None:
        return "keep", path, "no pull request number on the commit that added the file"
    if n == landed:
        # this pull request's own commit is on main: GitHub has not marked it merged yet (its events lag at times);
        # closing it now would record a merged proof as closed
        return "keep", path, "landed by this pull request itself (not yet marked merged)"
    if n < landed:
        return "keep", path, f"filed before #{landed}, which added the file: left for a person"
    if touched_by_self(base, ref, path, n):
        return "keep", path, "a commit of this pull request is on main (not yet marked merged)"
    if path.startswith("proofs/"):
        if status != "added":
            return "keep", path, f"status {status}, left for the merger"
        pid = path[len("proofs/"):-len(".lean")]
        if pid in FLAGGED:
            return "keep", path, "statement flagged: left for the merger"
        for parent in parents_of(pid):
            if parent not in files_on_main:
                continue
            after = changed_after(base, ref, path, parent)
            if after is None or after:
                return "keep", path, f"{parent} changed after the proof on main landed (or unknown): left for a person"
        submitted = contents(path, sha)
        local = git_out(base, "show", f"{ref}:{path}")
        if not local or not local.strip() or not submitted.strip():
            return "keep", path, "empty or unreadable file"
        mine, theirs = polarity(submitted), polarity(local)
        if mine is None or theirs is None or mine != theirs:
            return "keep", path, "proof and disproof (or unknown polarity): the statement may need a look"
        res = prooflen(local, submitted)
        if not res.startswith("not_shorter "):
            return "keep", path, f"shorter replacement ({res})"
        # main moves: the decision is taken against the proof on main now, as the merger takes it
        live = contents(path, "main")
        if not live.strip():
            return "keep", path, "empty file on main"
        if live == submitted:
            return "keep", path, "identical to the file on main (its own merge, not yet registered?)"
        if polarity(live) != mine:
            return "keep", path, "proof and disproof on live main (or unknown polarity): the statement may need a look"
        res = prooflen(live, submitted)
        if not res.startswith("not_shorter "):
            return "keep", path, f"shorter replacement ({res})"
        return "dead", path, res
    if status != "added":
        return "keep", path, f"status {status}, left for the merger"
    submitted = contents(path, sha)
    live = contents(path, "main")
    if not submitted.strip() or not live.strip():
        return "keep", path, "empty or unreadable file"
    if live == submitted:
        return "keep", path, "identical to the file on main (its own merge, not yet registered?)"
    return "dead", path, "already on main"


_writes = {"last": 0.0}


def wait_write_slot():
    wait = _writes["last"] + WRITE_GAP - time.monotonic()
    if wait > 0:
        time.sleep(wait)


def write(path, method, fields):
    wait_write_slot()
    try:
        return gh(path, method, fields, expect=dict, retry=False)
    except Doubt as e:
        if len(e.args) > 1 and e.args[1] in (403, 429):
            raise RateLimited(e.args[0]) from e
        raise
    finally:
        _writes["last"] = time.monotonic()


def pr_head(pr):
    head = pr.get("head")
    return head.get("sha") if isinstance(head, dict) else None


def protected_pr(pr):
    base, labels = pr.get("base"), pr.get("labels")
    return (not isinstance(base, dict) or base.get("ref") != "main"
            or pr.get("draft") is not False or pr.get("changed_files") != 1
            or not isinstance(pr.get("author_association"), str) or pr["author_association"] in STAFF
            or not isinstance(pr.get("title"), str) or re.match(r"^\s*\[(infra|batch)\]", pr["title"], re.I)
            or not isinstance(labels, list)
            or any(not isinstance(lb, dict) or lb.get("name") in HOLD_LABELS for lb in labels))


def reopen(endpoint, head, reason):
    """Try once to undo a confirmed close and reconcile a lost reopen response."""
    try:
        res = write(endpoint, "PATCH", {"state": "open"})
    except RateLimited:
        STOP["why"] = "rate limited"
        return None, f"{reason}; reopen unconfirmed (rate limit): check this pull request", head
    except Doubt:
        res = {}
    if res.get("state") != "open":
        try:
            res = gh(endpoint, expect=dict)
        except RateLimited:
            STOP["why"] = "rate limited"
            return None, f"{reason}; reopen unconfirmed (rate limit): check this pull request", head
        except Doubt:
            return None, f"{reason}; reopen unconfirmed: check this pull request", head
    head = pr_head(res) or head
    if res.get("state") == "open":
        return False, f"{reason}; reopened", head
    if res.get("state") == "closed" and res.get("merged") is False:
        STOP["why"] = "reopen failed"
        return True, f"{reason}; still closed: reopen it", head
    return None, f"{reason}; reopen unconfirmed: check this pull request", head


def close(n, sha, path, comment, ref):
    """Return (closed, reason, observed head), with closed=None when the close is unconfirmed."""
    endpoint = f"repos/{REPO}/pulls/{n}"
    wait_write_slot()
    if not main_still_agrees(ref, n, path):
        return False, "main changed or comparison incomplete: refresh --base", sha
    cur = gh(endpoint, expect=dict)
    if cur.get("state") != "open":
        return False, "no longer open", pr_head(cur) or sha
    if pr_head(cur) != sha:
        return False, "head changed", pr_head(cur) or sha
    if protected_pr(cur):
        return False, "pull request is now protected or its metadata is incomplete", sha
    try:
        res = write(endpoint, "PATCH", {"state": "closed"})
    except RateLimited:
        STOP["why"] = "rate limited"
        return None, "close refused or unconfirmed (rate limit): check this pull request", sha
    except Doubt:
        res = {}
    confirmed_write = res.get("state") == "closed" and res.get("merged") is False
    head = pr_head(res) or sha
    try:
        cur = gh(endpoint, expect=dict)
    except RateLimited:
        STOP["why"] = "rate limited"
        return None, "close verification rate limited: check this pull request", head
    except Doubt:
        if confirmed_write:
            return reopen(endpoint, head, "could not verify the close")
        return None, "close sent; follow-up read unconfirmed: check this pull request", head
    head = pr_head(cur) or head
    if cur.get("state") == "open" and not confirmed_write:
        return None, "pull request still open after an unconfirmed close: check for a delayed update", head
    if cur.get("state") == "open" or cur.get("merged"):
        return False, "pull request is open or merged", head
    if cur.get("state") != "closed" or cur.get("merged") is not False:
        return None, "unexpected state after close: check this pull request", head
    try:
        agrees = main_still_agrees(ref, n, path)
    except RateLimited:
        STOP["why"] = "rate limited"
        return None, "main verification rate limited: check this pull request", head
    except Doubt:
        agrees = False
    if pr_head(cur) != sha or pr_head(res) not in (None, sha) or protected_pr(cur) or not agrees:
        reason = "pull request or main changed while closing, or could not be verified"
        if confirmed_write:
            return reopen(endpoint, head, reason)
        return None, f"{reason}; close response unconfirmed: check this pull request", head
    if comment and confirmed_write:
        what = "proof" if path.startswith("proofs/") else "submission"
        try:
            write(f"repos/{REPO}/issues/{n}/comments", "POST", {"body": COMMENT.format(path=path, what=what)})
        except RateLimited:
            STOP["why"] = "rate limited"
            return True, "closed; comment refused (rate limit)", head
        except Doubt:
            return True, "closed; comment failed", head
    return True, "closed", head


def list_open(max_pages, newest_first):
    page = 1
    while not max_pages or page <= max_pages:
        direction = "desc" if newest_first else "asc"
        prs = gh(f"repos/{REPO}/pulls?state=open&base=main&per_page=100&sort=created&direction={direction}&page={page}",
                 expect=list)
        for p in prs:
            yield {"number": p.get("number"), "title": p.get("title"), "draft": p.get("draft"),
                   "labels": [{"name": lb.get("name")} for lb in p.get("labels") or []],
                   "base": {"ref": (p.get("base") or {}).get("ref")}, "head": {"sha": (p.get("head") or {}).get("sha")},
                   "author_association": p.get("author_association")}
        if len(prs) < 100:
            return
        page += 1


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--base", required=True, help="a local checkout of main")
    ap.add_argument("--ref", default="HEAD", help="the commit of main in --base (default HEAD)")
    ap.add_argument("--apply", action="store_true", help="close (default: dry run)")
    ap.add_argument("--limit", type=int, default=200, help="most pull requests closed in one run (default 200)")
    ap.add_argument("--no-comment", action="store_true", help="close without the comment")
    ap.add_argument("--max-pages", type=int, default=0, help="pages of 100 open pull requests to read (0: all; "
                    "with the git source, 100 listed pull requests per page)")
    ap.add_argument("--newest-first", action="store_true", help="newest pull requests first (default oldest)")
    ap.add_argument("--thorough", action="store_true", help="read the file list of every pull request, not only "
                    "those whose title names a file on main")
    ap.add_argument("--source", choices=("auto", "git", "api"), default="auto",
                    help="where the open pull requests, their files and texts are read: git (ls-remote and fetches), "
                    "api (GitHub's REST API), auto (git when --base's origin answers, default)")
    ap.add_argument("--closed-cache", help="file of pull requests known closed (\"pr<TAB>head\" rows), read and "
                    "updated: the git source does not read them again while their head is unchanged")
    a = ap.parse_args(argv)
    _cached_history_read.cache_clear()
    _main_delta.clear()
    COMPARE_BASE["path"] = a.base
    GIT.clear()
    GIT.update(base=a.base, files={}, blobs={})
    shallow = is_shallow(a.base)
    if a.apply and shallow:
        ap.error("--base is a shallow clone: git fetch --unshallow first (the pull request that added a file is "
                 "read from main's history)")
    refsha = (git_out(a.base, "rev-parse", "--verify", a.ref + "^{commit}") or "").strip()
    try:  # files, holds and "(#N)" come from --ref: it must be main or behind it, never a branch beside it
        live = live_main()
        cmp = main_delta(refsha, live) if refsha and refsha != live else {}
        ok_ref = refsha == live or cmp.get("status") == "ahead"
    except (Doubt, RateLimited) as e:
        print(f"cannot verify --ref against main: {e.args[0]}", file=sys.stderr)
        return {"stopped: main could not be verified": 1}
    if not ok_ref:
        print(f"--ref {a.ref} ({refsha or 'unknown'}) is not main or an ancestor of it", file=sys.stderr)
        return {"stopped: --ref not on main": 1}
    FLAGGED.clear()
    if not shallow:
        try:
            FLAGGED.update(flagged_ids(a.base, refsha))
        except Doubt as e:
            print(e, file=sys.stderr)
            return {"stopped: review files unreadable": 1}
    PROOFLEN["source"] = git_out(a.base, "show", f"{refsha}:{PROOFLEN_FILE}")
    on_main = main_files(a.base, refsha)
    HELD.clear()
    try:
        HELD.update(held_prs(a.base, refsha))
    except Doubt as e:
        print(e, file=sys.stderr)
        return {"stopped: hold list unreadable": 1}
    heads = remote_heads(a.base) if a.source != "api" else None
    if heads is None and a.source == "git":
        print("listing stopped: ls-remote of refs/pull/*/head failed", file=sys.stderr)
        return {"stopped: listing failed": 1}
    GIT["on"] = heads is not None
    if GIT["on"]:
        GIT.pop("no_ls_remote", None)
    run = {"a": a, "ref": refsha, "counts": {}, "closed": 0, "known": {}, "seen_closed": {}}
    if a.closed_cache:
        run["known"] = read_cache(a.closed_cache)
    STOP.clear()
    print("pr\thead\tpath\tdecision")
    if GIT["on"]:
        with tempfile.TemporaryDirectory(prefix="sweep-heads-") as scratch:
            GIT["scratch"] = scratch   # head_subjects() makes a scratch repository in it for each chunk
            try:
                sweep_git(run, on_main, heads)
            finally:
                GIT.pop("scratch", None)
                drop_head_refs(a.base)
    else:
        sweep_api(run, on_main)
    save_cache(run)
    counts = run["counts"]
    if run.get("early"):
        return counts
    counts["listed"] = sum(v for k, v in counts.items() if not k.startswith(("stopped", "excluded")))
    for k in sorted(counts):
        print(f"{k}\t{counts[k]}", file=sys.stderr)
    return counts


def judged(pr, on_main, base, ref, thorough):
    """judge() with its doubts and rate limits turned into a kept pull request (a rate limit also stops the run)."""
    try:
        return judge(pr, on_main, base, ref, thorough)
    except RateLimited as e:
        STOP["why"] = "rate limited"
        return "keep", "", f"rate limited, stopping: {e.args[0]}"
    except Doubt as e:
        return "keep", "", f"doubt: {e.args[0]}"
    except (KeyError, TypeError, AttributeError) as e:
        return "keep", "", f"doubt: unexpected answer ({e!r})"


def settle(run, pr, decision, path, reason):
    """Close a dead pull request (--apply) or check it against live main (dry run), then report it. False when the
    run stops here."""
    a, counts, n = run["a"], run["counts"], pr.get("number")
    head = pr_head(pr)
    try:
        if decision == "dead" and a.apply:
            ok, why, head = close(n, head, path, not a.no_comment, run["ref"])
            decision, reason = ("closed", why) if ok else ("closed?", why) if ok is None else ("keep", why)
            run["closed"] += ok is not False
            if ok is None:
                STOP.setdefault("why", "unconfirmed close")
            elif ok and isinstance(head, str) and SHA_RE.fullmatch(head):
                run["seen_closed"][n] = head
        elif decision == "dead":
            if main_still_agrees(run["ref"], n, path):
                decision = "would close"
            else:
                decision, reason = "keep", "main changed or comparison incomplete: refresh --base"
    except RateLimited as e:
        decision, reason, STOP["why"] = "keep", f"rate limited, stopping: {e.args[0]}", "rate limited"
    except Doubt as e:
        decision, path, reason = "keep", "", f"doubt: {e.args[0]}"
    except (KeyError, TypeError, AttributeError) as e:
        decision, path, reason = "keep", "", f"doubt: unexpected answer ({e!r})"
    counts[decision] = counts.get(decision, 0) + 1
    if decision != "none":
        print(f"{n}\t{tsv(head or '')}\t{tsv(path)}\t{decision}: {tsv(reason)}",
              flush=True)
    if STOP.get("why"):
        counts["stopped: " + STOP["why"]] = 1
        return False
    return True


def at_limit(run):
    if run["a"].apply and run["closed"] >= run["a"].limit:
        run["counts"]["stopped at limit"] = 1
        return True
    return False


def sweep_api(run, on_main):
    """The open pull requests, their files and texts read from GitHub's REST API (--source api)."""
    a, counts = run["a"], run["counts"]
    listing = list_open(a.max_pages, a.newest_first)
    if a.apply:
        # each close removes a pull request from the open list and shifts every later page by one: read the whole
        # listing before the first close, so no pull request is skipped
        try:
            listing = iter(list(listing))
        except Doubt as e:
            print(f"listing stopped: {e.args[0]}", file=sys.stderr)
            run.update(counts={"stopped: listing failed": 1}, early=True)
            return
        except RateLimited as e:
            print(f"listing stopped: {e.args[0]}", file=sys.stderr)
            run.update(counts={"stopped: rate limited": 1}, early=True)
            return
    while True:
        try:
            pr = next(listing)
        except StopIteration:
            break
        except Doubt as e:  # a listing page that keeps failing: stop cleanly, the next run starts over
            print(f"listing stopped: {e.args[0]}", file=sys.stderr)
            counts["stopped: listing failed"] = 1
            break
        except RateLimited as e:
            print(f"listing stopped: {e.args[0]}", file=sys.stderr)
            counts["stopped: rate limited"] = 1
            break
        if at_limit(run):
            break
        decision, path, reason = judged(pr, on_main, a.base, run["ref"], a.thorough)
        if not settle(run, pr, decision, path, reason):
            break


def sweep_git(run, on_main, heads):
    """The open pull requests from ls-remote, their files and texts from git (--source git), in chunks of CHUNK."""
    a, counts = run["a"], run["counts"]
    try:
        merged = merged_numbers(a.base, run["ref"])
    except Doubt as e:
        print(f"listing stopped: {e.args[0]}", file=sys.stderr)
        counts["stopped: listing failed"] = 1
        return
    rows = []
    for n in sorted(heads, reverse=a.newest_first):
        if n in merged:
            counts["excluded: landed on main"] = counts.get("excluded: landed on main", 0) + 1
        elif run["known"].get(n) == heads[n]:
            counts["excluded: known closed"] = counts.get("excluded: known closed", 0) + 1
        else:
            rows.append({"number": n, "head": {"sha": heads[n]}, "meta": False})
    if a.max_pages:
        rows = rows[:a.max_pages * 100]
    for i in range(0, len(rows), CHUNK):
        try:
            going = sweep_chunk(run, on_main, rows[i:i + CHUNK])
        except RateLimited as e:   # live main read through the API (ls-remote failing) outside judge(): a clean stop
            print(f"stopped: {e.args[0]}", file=sys.stderr)
            counts["stopped: rate limited"], going = 1, False
        except Doubt as e:
            print(f"stopped: {e.args[0]}", file=sys.stderr)
            counts["stopped: main could not be read"], going = 1, False
        finally:
            save_cache(run)   # after every chunk: a cancelled or stopped run keeps what it learned
        if not going:
            return


def save_cache(run):
    path = run["a"].closed_cache
    if path and (len(run["seen_closed"]) != run.get("saved", -1) or not os.path.exists(path)):
        write_cache(path, {**run["known"], **run["seen_closed"]})
        run["saved"] = len(run["seen_closed"])


def sweep_chunk(run, on_main, prs):
    """One chunk of git-listed pull requests; False when the run stops."""
    a, ref, counts, base = run["a"], run["ref"], run["counts"], run["a"].base
    def emit(pr, *verdict):   # the --limit stop comes before the next pull request is reported, as in sweep_api()
        return not at_limit(run) and settle(run, pr, *verdict)
    todo = []
    for pr in prs:
        if pr["number"] in HELD:
            if not emit(pr, *judged(pr, on_main, base, ref, True)):
                return False
        else:
            todo.append(pr)
    if todo and not a.thorough:
        # the head commit's subject ("proof: <id>") stands for the title: read for every head, commits only
        subjects = head_subjects(base, [pr["head"]["sha"] for pr in todo])
        if not subjects:
            print("listing stopped: head commits could not be fetched", file=sys.stderr)
            counts["stopped: git fetch failed"] = 1
            return False
        chosen = []
        for pr in todo:
            subject = subjects.get(pr["head"]["sha"])
            if subject is not None and not preselected(subject, on_main):
                counts["none"] = counts.get("none", 0) + 1
            else:   # preselected, or a head whose commit did not arrive: its fetch below decides
                chosen.append(pr)
        todo = chosen
    if not todo:
        return True
    shas = [pr["head"]["sha"] for pr in todo]
    if not fetch_heads(base, shas) and not any(have_commit(base, h) for h in shas):
        print("listing stopped: heads could not be fetched", file=sys.stderr)
        counts["stopped: git fetch failed"] = 1
        return False
    pairs = []
    for pr in todo:
        sha = pr["head"]["sha"]
        files = git_files(sha) if have_commit(base, sha) else None
        if files and len(files) == 1 and files[0]["filename"] in on_main:
            pairs.append((sha, files[0]["filename"]))
    prefetch_blobs(base, ref, pairs)
    pending = []
    for pr in todo:
        decision, path, reason = judged(pr, on_main, base, ref, True)
        if decision == "dead":
            pending.append((pr, path, reason))
        elif not emit(pr, decision, path, reason):
            return False
    if not pending:
        return True
    try:
        metas = pr_meta([pr["number"] for pr, _, _ in pending])
    except RateLimited as e:
        STOP["why"] = "rate limited"
        pr, path, _ = pending[0]
        settle(run, pr, "keep", path, f"rate limited, stopping: {e.args[0]}")
        return False
    for pr, path, reason in pending:
        n, sha = pr["number"], pr["head"]["sha"]
        meta = metas.get(n)
        if not isinstance(meta, dict):
            verdict = ("keep", path, "doubt: pull request metadata unreadable")
        elif meta.get("state") != "open":
            verdict = ("none", path, "not open")
            if pr_head(meta) == sha:
                run["seen_closed"][n] = sha
        elif (meta.get("base") or {}).get("ref") != "main":
            verdict = ("none", path, "not into main")
        elif pr_head(meta) != sha:
            verdict = ("keep", path, "head changed since it was listed")
        else:
            verdict = meta_verdict(meta) or ("dead", path, reason)
            pr = {**meta, "number": n}
        if not emit(pr, *verdict):
            return False
    return True


def tsv(x):
    """A field of the report: control characters (tab, newline, escape) from a pull request's file name escaped."""
    return re.sub(r"[\x00-\x1f\x7f]", lambda m: "\\x%02x" % ord(m.group()), str(x))


def failed(counts):
    """A run that stopped early (listing, rate limit, hold list) is a failure for cron; the --limit stop is not."""
    return bool(counts.get("closed?")) or any(k.startswith("stopped") and k != "stopped at limit" for k in counts)


if __name__ == "__main__":
    sys.exit(1 if failed(main()) else 0)
