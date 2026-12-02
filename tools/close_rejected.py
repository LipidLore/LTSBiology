#!/usr/bin/env python3
"""Close open pull requests the merger already rejected, when it is certain they are wrong or already found.

The merger (tools/merger_loop.sh, tools/verdict_one.sh) rejects pull requests without closing them: their numbers are
in rejected.txt on the branch merger-state, the head each verdict was given for in done.list (pr.<n>.<head>), and the
reason, when it was kept, on the site (GET /api/pending?handle=<author>&view=open-rejections). Owner's rule (2 Dec):
close them, but only when it is certain that they are wrong or already found. A pull request is closed only when

  - the merger gave a verdict for its CURRENT head (done.list has pr.<n>.<head>) and lists it in rejected.txt, and the
    pull request is open, into main, not a draft, has no label at all, is not a maintainer's, is not "[batch]" or
    "[infra]", is not in tools/merger_hold.txt, and carries no comment of this tool (one that was reopened by a person
    stays open);
  - the reason the site shows, if any, is tied to that head (its `head` field, or done.list has no other head of it)
    and is neither transient (timeout, fetch or read failures, rate limits, faults), nor about a prerequisite not yet
    on main (statement, reduction, step), nor "filed before", nor any other text this tool does not know;
  - and then either
      A (already found): its one file is on main now, it did not land it itself, it was filed after the pull request
        that added the file, and for a proof: its statement is not flagged, neither the statement nor a parent
        reduction changed after the proof on main landed, it has the polarity of the proof on main (a disproof of a
        proved target only when the merger's own reason says already on main), and tools/prooflen.py says
        `not_shorter` against main at --ref and against live main (a shorter replacement is never closed). All of it
        is checked again from git, whatever the recorded reason says; the reason may be missing;
      B (wrong): the recorded reason is Lean's or the linter's verdict on the file itself: "does not compile",
        "compiler reported errors", "uses forbidden axioms", or lint errors that are all about the file's own text
        (forbidden constructs, a changed or missing OMA.solution statement, imports, sorry, ...). A proof of a flagged
        statement, or one filed before the pull request that added its file, is never closed.
Anything else, and every doubt (an unreadable answer, a head that moved, main moving under a protected path), keeps
the pull request open.

Each close: the pull request is read again (open, same head, still one file, not protected) and main must still agree
(tools/sweep_dead.py main_still_agrees), then it is closed, the close verified (reopened if something changed while
closing) and one comment posted (marked with MARKER, so it is never posted twice and a pull request a person reopened
is left alone). Branches are never deleted.

Pacing: at most --limit closes per run and HOURLY closes in any hour (--ledger keeps the times of past closes across
runs), WRITE_GAP (at least 2) seconds between writes; a rate limit (403/429) on a write stops the run at once, BREAKER
failed writes or unreadable answers in a row (5xx, transport) stop it too.

Reads that GitHub refuses or fails (429, 403 rate limit, 5xx, timeouts, a GraphQL rate or load error) are never a
doubt about a pull request: READ_TRIES tries with exponential backoff, then the run PAUSES (exits 0, "paused: ..." in
the counts and the summary). --cursor keeps the last pull request fully decided (in the same Actions cache as the
ledger); the next run starts after it and wraps around to the lowest number once it reaches the end. A pull request
not decided (its read failed, the run paused or ran out of time) is neither reported nor cached as kept. The run
stops picking new pull requests after --run-seconds (RUN_SECONDS, default 40 minutes), so the summary and the
artifact steps always run.

Reads: open pull requests and their files from git (tools/sweep_dead.py --source git machinery: one ls-remote, head
fetches into --base), metadata by GraphQL (META_BATCH aliased pull requests per query: one query per META_BATCH
candidates, nothing per pull request), reasons from the site (one listing per author).

Default is a dry run: a TSV report (pr, class, reason, decision, head, path) on stdout, counts on stderr. --control
FILE (.github/close-rejected on main: "off", "dry N" or "apply N") sets the mode and the limit.

Usage: REPO=owner/name python3 -I tools/close_rejected.py --base <full-history checkout of main> --state <dir with
       merger-state's rejected.txt and done.list> [--control FILE | --apply --limit N] [--ledger FILE]
       [--closed-cache FILE] [--kept-cache FILE] [--cursor FILE] [--summary FILE] [--max-scan N] [--run-seconds S]
"""
import argparse
import json
import os
import re
import signal
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import sweep_dead as sd  # noqa: E402  (the same rules, git reads, close and pacing)

SITE = os.environ.get("OMA_SITE", "https://lefttosolve.com")
HOURLY = 350               # closes in any hour, all runs together
MAX_LIMIT = 350            # most closes one run may be asked for
BREAKER = 3                # failed writes (or unreadable reads) in a row that stop the run
META_BATCH = 50
CHUNK = 200                # candidates read (metadata, files) at a time
SITE_PAGES = 400           # pages of 100 rejections read per author at most
MARKER = "<!-- oma:close-rejected -->"
SHA_RE = re.compile(r"[0-9a-f]{40}")
META_FIELDS = sd.META_FIELDS + " comments(last: 30) { nodes { body } pageInfo { hasPreviousPage } }"
KEPT_TTL = 12 * 3600       # a kept pull request is not read again for this long while its head is unchanged
ORIG_PROTECTED = sd.protected_pr
RUN_SECONDS = 2400         # default --run-seconds: no new pull request is picked after this long (RUN_SECONDS env)
READ_TRIES = 3             # tries of one metadata read before the run pauses
READ_BACKOFF = 15.0        # seconds before the second try, doubled before each later one
READS = {"graphql": 0}     # metadata queries sent this run
TRANSIENT_GQL = re.compile(r"rate.?limit|abuse|time.?out|timed out|try again|went wrong|server|load|queue|unavailable",
                           re.I)


class Paused(Exception):
    """GitHub kept refusing or failing reads (429, 403 rate limit, 5xx, timeouts): the run stops cleanly, nothing
    unread is reported or cached, and the next run resumes from the cursor."""


class Refused(Exception):
    """A metadata read refused for another reason (a 4xx that is not a rate limit, a GraphQL error that is not load):
    the run stops (and fails) instead of answering every pull request with a doubt."""


def transient(e):
    """Whether a failed GitHub read is GitHub's load or limits, not an answer: RateLimited, or a Doubt from sd.gh with
    a 5xx, a timeout or a malformed answer (status None). Git's doubts carry no status and are not transient."""
    if isinstance(e, sd.RateLimited):
        return True
    return isinstance(e, sd.Doubt) and len(e.args) > 1 and (e.args[1] is None or e.args[1] >= 500)


def strict_protected(pr):
    """sweep_dead's re-read check before the close, plus: no label at all (a label means a person looked at it)."""
    return ORIG_PROTECTED(pr) or bool(pr.get("labels"))


# ---- the switch -------------------------------------------------------------------------------------------------------
def parse_control(text):
    """("off" | "dry" | "apply", limit) from the first meaningful line of .github/close-rejected; anything else is off."""
    for line in (text or "").splitlines():
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        m = re.fullmatch(r"(off|dry|apply)(?:\s+([0-9]{1,6}))?", line.lower())
        if not m or m.group(1) == "off":
            return "off", 0
        limit = int(m.group(2) or 0)
        if limit <= 0:
            return "off", 0
        return m.group(1), min(limit, MAX_LIMIT)
    return "off", 0


# ---- what the merger recorded ----------------------------------------------------------------------------------------
def load_state(directory):
    """(rejected numbers, {number: heads given a verdict}, seconds since the checkpoint was saved or None)."""
    rejected, receipts = set(), {}
    with open(os.path.join(directory, "rejected.txt"), encoding="utf-8", errors="replace") as f:
        for line in f:
            if re.fullmatch(r"[1-9][0-9]{0,8}", line.strip()):
                rejected.add(int(line))
    with open(os.path.join(directory, "done.list"), encoding="utf-8", errors="replace") as f:
        for line in f:
            m = re.fullmatch(r"pr\.([1-9][0-9]{0,8})\.([0-9a-f]{40})", line.strip())
            if m:
                receipts.setdefault(int(m.group(1)), set()).add(m.group(2))
    age = None
    try:
        with open(os.path.join(directory, "saved"), encoding="ascii") as f:
            saved = f.read().strip()
        if re.fullmatch(r"[1-9][0-9]{0,10}", saved):
            age = time.time() - int(saved)
    except OSError:
        pass
    return rejected, receipts, age


# ---- the merger's reason ---------------------------------------------------------------------------------------------
# Reasons that never close: transient or ours (A doubt about infrastructure is never the contributor's fault).
TRANSIENT = ("timeout", "timed out", "time out", "cannot read", "could not", "couldn't", "fetch failed", "failed to fetch",
             "rate limit", "exit 124", "exit 137", "out of memory", "fault", "no verdict", "unreadable", "secondary",
             "server load", "try again", "http 5", "502", "503", "504", "refused the merge", "unexpected", "unavailable",
             "not found", "retry", "retried", "network", "runner", "cancel", "interrupted")
# About main, not the file: the prerequisite is missing now and may land later; or the filing-order rules.
MAIN_DEPENDENT = ("has no lean statement yet", "a step needs its reduction merged first", "unknown reduction target",
                  "unknown problem or step id", "does not declare h", "is not a problem waiting for a statement",
                  "step disproof submissions are not enabled", "wait for", "filed before", "filed early",
                  "prerequisite", "held", "flagged", "review")
# Lint errors about the file's own text (tools/lint.py): the file is wrong whatever main holds.
INTRINSIC_LINT = (
    "unterminated", "file larger than", "file is not utf-8", "no double-quote characters", "nul byte", "forbidden: ",
    "attribute @[", "set_option ", "a statement imports mathlib only", "first line must be: ",
    "only mathlib imports may follow", "imports must come first", "the file must not use the upstream declaration",
    "this problem asks for an explicit asymptotic formula", "this problem asks for a value: ",
    "define the value exactly once", "oma.answer may not", "oma.answer must be an explicit value",
    "must contain exactly one `theorem oma.solution", "the file must open `namespace", "must contain exactly one `theorem main",
    "the statement of main is a placeholder", "the statement of main is trivially true", "exactly one sorry is allowed",
    "only `theorem main` may be declared", "declare 2 to 4 hypotheses", "two hypotheses are identical",
    "only the h definitions may be declared", "reduction number must be 1..99")
INTRINSIC_H = re.compile(r"h[0-9]+ (may not mention|is longer than|is trivially|reaches the target through)")
PATH_IN = r"`?((?:proofs|statements|reductions)/[A-Za-z0-9_.'\-]+\.lean)`?"
REASON_CAP = 300           # the merger publishes at most this many characters of a reason


def classify(reason):
    """("A" | "B" | "keep", what): the class a recorded reason supports. A needs the git checks still; keep wins."""
    r = re.sub(r"\s+", " ", reason or "").strip()
    low = r.lower()
    if not r:
        return "keep", "no reason recorded"
    if low.startswith(("already proved: ", "already on main: ")) or low == "a shorter proof was merged first":
        if any(w in low for w in ("filed before", "flagged", "held", "timeout", "fault")):
            return "keep", "unexpected wording"
        m = re.match(r"already (?:proved|on main): " + PATH_IN, r)
        if low.startswith("already proved: "):
            return ("A", "not shorter than the proof on main") if m else ("keep", "unexpected wording")
        if low.startswith("already on main: ") and not m and not low.startswith("already on main: another proof"):
            return "keep", "unexpected wording"
        return "A", "already on main"
    if any(w in low for w in MAIN_DEPENDENT):
        return "keep", "depends on main (a prerequisite, the filing order or a review), not on the file"
    # "does not compile" is kept: tools/check.sh writes it for any non-zero Lean exit, an out-of-memory kill included
    if low.startswith("does not compile"):
        return "keep", "does not compile (could be an out-of-memory kill, not the file)"
    if low.startswith(("compiler reported errors", "uses forbidden axioms: ")):
        if any(w in low for w in TRANSIENT):
            return "keep", "transient or infrastructure"
        return "B", "Lean refused the file"
    lint = re.match(r"lint(?: \(trusted re-check\))?: (.+)$", r, re.I)
    if lint:
        parts = [p.strip() for p in lint.group(1).split("; ")]
        truncated = len(r) >= REASON_CAP - 5
        for i, part in enumerate(parts):
            p = part.lower()
            if p.startswith(INTRINSIC_LINT) or INTRINSIC_H.match(p):
                continue
            if truncated and i == len(parts) - 1 and len(p) < 40:
                continue   # the last error cut by the 300-character cap: the ones before it decide
            return "keep", "a lint error this tool does not know"
        if any(w in low for w in TRANSIENT if w not in ("unexpected",)):
            return "keep", "transient or infrastructure"
        return "B", "the linter refused the file"
    if any(w in low for w in TRANSIENT):
        return "keep", "transient or infrastructure"
    return "keep", "a reason this tool does not know"


def bind_reason(row, head, receipts):
    """(reason or None, why not) for the site's row: only a reason given for the current head counts."""
    if not row or not isinstance(row.get("reason"), str) or not row["reason"].strip():
        return None, None
    tied = row.get("head")
    if isinstance(tied, str) and tied:
        return (row["reason"], None) if tied == head else (None, "the recorded reason is for an older head")
    if receipts == {head}:
        return row["reason"], None   # the only head the merger ever judged
    return None, "the recorded reason cannot be tied to the current head"


# ---- the decision ------------------------------------------------------------------------------------------------------
def gate(c):
    """The rules before any file is read: (decision, class, why) or None. c: n, head, meta, held, receipts, rejected."""
    if c["n"] in c["held"]:
        return "keep", "", "on hold (tools/merger_hold.txt)"
    if c["n"] not in c["rejected"]:
        return "keep", "", "not rejected by the merger"
    if c["head"] not in c["receipts"]:
        return "keep", "", "the merger's verdict was for another head (updated after the rejection)"
    meta = c.get("meta")
    if meta is None:
        return None
    if not isinstance(meta, dict):
        return "keep", "", "doubt: metadata unreadable"
    if meta.get("state") != "open":
        return "none", "", "not open"
    if (meta.get("base") or {}).get("ref") != "main":
        return "keep", "", "not into main"
    if sd.pr_head(meta) != c["head"]:
        return "keep", "", "head changed since it was listed"
    if meta.get("draft") is not False:
        return "keep", "", "draft"
    if re.match(r"^\s*\[(infra|batch)\]", meta.get("title") or "", re.I):
        return "keep", "", "[batch] or [infra] pull request"
    labels = meta.get("labels")
    if not isinstance(labels, list):
        return "keep", "", "labels unreadable"
    if labels:
        return "keep", "", "labelled " + ",".join(sorted(str(lb.get("name")) for lb in labels)) + ": left for a person"
    if meta.get("author_association") in sd.STAFF:
        return "keep", "", "maintainer's pull request"
    if meta.get("marker") is None:
        return "keep", "", "comments unreadable"
    if meta["marker"]:
        return "skip", "", "already commented by this tool (reopened by a person?)"
    return None


def decide(c):
    """(decision, class, why) for one candidate: close, keep, skip or none. c: gate()'s fields plus row (the site's
    row, or "unavailable"), file (file_facts())."""
    pre = gate(c)
    if pre:
        return pre
    if c.get("row") == "unavailable":
        return "keep", "", "the site's reasons for this author could not be read"
    reason, unbound = bind_reason(c.get("row"), c["head"], c["receipts"])
    if unbound:
        return "keep", "", unbound
    rcls, rwhat = classify(reason) if reason else (None, None)
    if rcls == "keep":
        return "keep", "", f"reason kept ({rwhat})"
    f = c["file"]
    if f.get("nfiles") != 1 or not f.get("valid"):
        return "keep", "", "not a one-file submission"
    if f.get("flagged"):
        return "keep", "", "statement flagged: left for the merger"
    path = f["path"]
    a_fail = None
    if f.get("on_main"):
        if f.get("self_on_main"):
            return "keep", "", "a commit of this pull request is on main (not yet marked merged)"
        landed = f.get("landed")
        if landed is None:
            return "keep", "", "no pull request number on the commit that added the file"
        if c["n"] < landed:
            return "keep", "", f"filed before #{landed}, which added the file: left for a person"
        if f.get("empty"):
            return "keep", "", "empty or unreadable file"
        if path.startswith("proofs/"):
            if f.get("status") not in ("added", "modified"):
                a_fail = f"status {f.get('status')}"
            elif f.get("parent_changed"):
                a_fail = "its statement or reduction changed after the proof on main landed"
            elif not f.get("polarity_same") and rcls != "A":
                a_fail = "proof and disproof (or unknown polarity): the statement may need a look"
            elif not f.get("not_shorter"):
                a_fail = "shorter replacement, left for the merger"
        elif f.get("status") != "added":
            a_fail = f"status {f.get('status')}"
        if a_fail is None:
            lens = f.get("lens")
            return "close", "A", "already on main" + (f" (not shorter: yours {lens[0]}, main {lens[1]})" if lens else "")
    elif rcls == "A":
        return "keep", "", "the reason says already on main, but the file is not on main now"
    if rcls == "B":
        return "close", "B", rwhat
    if a_fail:
        return "keep", "", a_fail
    if reason is None:
        return "keep", "", "no reason recorded and the file is not on main"
    return "keep", "", "nothing certain"


def comment_body(cls, path, head, reason, why, author):
    who = f"{SITE}/a/{urllib.parse.quote(author)}" if author else SITE
    if cls == "A":
        what = (f"**already found**: `{path}` is already on main (another submission of the same target was merged "
                f"first)" + ("; a proof replaces the one on main only if it is at least 5% and 20 characters shorter, "
                             "comments and spaces not counted" if path.startswith("proofs/") else ""))
    else:
        what = "**does not pass the checker**: Lean, the axiom audit or the linter refused this file"
    said = f"The merger's reason: {reason.strip()}" if reason else f"Checked again against main now: {why}."
    return (f"Closing: the merger already rejected this pull request at its current head (`{head[:12]}`), and it is "
            f"{what}.\n\n{said}\n\nYour submissions on Left to Solve: {who}\n\n"
            "If this is wrong, fix it and send it again. Thank you, and take the next problem.\n" + MARKER)


# ---- pacing: the hourly ledger and the breaker -----------------------------------------------------------------------
class Ledger:
    """Times of past closes (one "epoch<TAB>pr" a line, kept across runs): at most HOURLY in any hour."""

    def __init__(self, path, hourly=HOURLY, now=time.time):
        self.path, self.hourly, self.now, self.times = path, hourly, now, []
        self.rows = []
        try:
            with open(path, encoding="ascii") as f:
                for line in f:
                    m = re.fullmatch(r"([1-9][0-9]{0,10})\t[1-9][0-9]*", line.strip())
                    if m and 0 <= now() - int(m.group(1)) < 7200:   # older rows no longer count: dropped
                        self.times.append(int(m.group(1)))
                        self.rows.append(line.strip() + "\n")
        except (OSError, TypeError, ValueError):
            pass
        if path:
            try:
                with open(path + ".tmp", "w", encoding="ascii") as f:
                    f.writelines(self.rows)
                os.replace(path + ".tmp", path)
            except OSError as e:
                print(f"ledger not rewritten: {e}", file=sys.stderr)

    def left(self):
        t = self.now()
        return max(0, self.hourly - sum(1 for x in self.times if t - x < 3600))

    def record(self, n):
        t = int(self.now())
        self.times.append(t)
        self.rows.append(f"{t}\t{n}\n")
        if self.path:
            try:   # appended at once: a cancelled run keeps what it did
                with open(self.path, "a", encoding="ascii") as f:
                    f.write(self.rows[-1])
            except OSError as e:
                print(f"ledger not written: {e}", file=sys.stderr)


class Breaker:
    """Stops after `limit` failures in a row; any success resets it."""

    def __init__(self, limit=BREAKER):
        self.limit, self.run = limit, 0

    def ok(self):
        self.run = 0

    def fail(self):
        self.run += 1
        return self.run >= self.limit


# ---- reads -----------------------------------------------------------------------------------------------------------
def read_batch(query, variables, deadline=None):
    """The repository object of one GraphQL read, with READ_TRIES tries and exponential backoff (a wait that would pass
    the deadline is not waited). Paused when GitHub keeps refusing or failing; Refused on any other refusal."""
    last, tries = "", 0
    for attempt in range(READ_TRIES):
        if attempt:
            wait = READ_BACKOFF * 2 ** (attempt - 1)
            if deadline is not None and time.monotonic() + wait > deadline:
                break
            time.sleep(wait)
        tries += 1
        READS["graphql"] += 1
        try:
            data = sd.gh("graphql", "POST", {"query": query, "variables": variables}, expect=dict, retry=False)
        except (sd.RateLimited, sd.Doubt) as e:
            if not transient(e):
                raise Refused(str(e.args[0])[:200]) from e
            last = str(e.args[0])
            continue
        errors = [x for x in data.get("errors") or [] if isinstance(x, dict)] if isinstance(data.get("errors"), list) else []
        what = "; ".join(f"{x.get('type') or ''} {x.get('message') or ''}".strip() for x in errors)[:200]
        inner = data.get("data")
        repo = inner.get("repository") if isinstance(inner, dict) else None
        if any(TRANSIENT_GQL.search(f"{x.get('type') or ''} {x.get('message') or ''}") for x in errors):
            last = what
            continue   # a rate or load error: what came with it is not trusted either
        if isinstance(repo, dict):
            return repo   # pull requests GraphQL did not answer (NOT_FOUND, ...) are each a doubt
        if errors:
            raise Refused(what)
        last = "no repository in the answer"
    raise Paused(f"GitHub metadata reads failing ({tries} tries): {last.strip()[:160]}")


def pr_meta(numbers, deadline=None):
    """({n: metadata in the REST shape plus author login and marker (True/False, None when unreadable), or None for a
    pull request the read did not answer}, Paused/Refused or None). One GraphQL query per META_BATCH numbers; a batch
    that cannot be read stops the reads: the numbers of that batch and the later ones are missing from the answer."""
    owner, name = sd.REPO.split("/", 1)
    found = {}
    for i in range(0, len(numbers), META_BATCH):
        part = numbers[i:i + META_BATCH]
        query = ("query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { "
                 + " ".join(f"p{int(n)}: pullRequest(number: {int(n)}) {{ {META_FIELDS} }}" for n in part) + " } }")
        try:
            repo = read_batch(query, {"owner": owner, "name": name}, deadline)
        except (Paused, Refused) as e:
            return found, e
        for n in part:
            node = repo.get(f"p{n}")
            pr = sd.rest_shape(node, n)
            if pr is not None:
                comments = node.get("comments")
                nodes = comments.get("nodes") if isinstance(comments, dict) else None
                page = comments.get("pageInfo") if isinstance(comments, dict) else None
                if (isinstance(nodes, list) and isinstance(page, dict) and page.get("hasPreviousPage") is False
                        and all(isinstance(x, dict) and isinstance(x.get("body"), str) for x in nodes)):
                    pr["marker"] = any(MARKER in x["body"] for x in nodes)
                else:
                    pr["marker"] = None
            found[n] = pr
    return found, None


def site_get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "oma-close-rejected", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


SITE_CACHE = {}


def site_rows(author):
    """{pr: {"reason", "head"?}} the site lists as rejected for this author, or "unavailable"."""
    if author in SITE_CACHE:
        return SITE_CACHE[author]
    rows, url, pages = {}, f"{SITE}/api/pending?handle={urllib.parse.quote(author)}&view=open-rejections", 0
    result = "unavailable"
    while url and pages < SITE_PAGES:
        data = None
        for attempt in range(3):
            try:
                data = site_get(url)
                break
            except (OSError, ValueError, urllib.error.URLError):
                time.sleep(2 * (attempt + 1))
        if not isinstance(data, dict) or not isinstance(data.get("submissions"), list):
            break
        for s in data["submissions"]:
            if isinstance(s, dict) and type(s.get("pr")) is int and s.get("state") == "rejected":
                rows[s["pr"]] = {"reason": s.get("reason") if isinstance(s.get("reason"), str) else "",
                                 **({"head": s["head"]} if isinstance(s.get("head"), str) else {})}
        pages += 1
        nxt = data.get("next")
        if nxt is None:
            result = rows
            break
        if not isinstance(nxt, str) or not nxt.startswith("/api/pending?"):
            break
        url = SITE + nxt
    SITE_CACHE[author] = result
    return result


def file_facts(n, sha, ref, on_main, merged):
    """What git says of the pull request's one file (sweep_dead's reads; Doubt on any unreadable answer)."""
    base = sd.GIT["base"]
    files = sd.pr_files(n, sha)
    f = {"nfiles": len(files)}
    if len(files) != 1 or not isinstance(files[0], dict):
        return f
    path, status = files[0].get("filename", ""), files[0].get("status")
    f.update(path=path, status=status, valid=bool(sd.PATH_RE.fullmatch(path)))
    if not f["valid"]:
        return f
    pid = re.sub(r"^\w+/|\.lean$", "", path)
    f["flagged"] = path.startswith("proofs/") and pid in sd.FLAGGED
    f["on_main"] = path in on_main
    if not f["on_main"]:
        return f
    f["landed"] = sd.landed_by(base, ref, path)
    f["self_on_main"] = n in merged or sd.touched_by_self(base, ref, path, n)
    submitted, live = sd.contents(path, sha), sd.contents(path, "main")
    local = sd.git_out(base, "show", f"{ref}:{path}") or ""
    f["empty"] = not (submitted.strip() and live.strip() and local.strip())
    if f["empty"] or not path.startswith("proofs/"):
        return f
    after = [sd.changed_after(base, ref, path, p) for p in sd.parents_of(pid) if p in on_main]
    f["parent_changed"] = any(a is None or a for a in after)
    mine = sd.polarity(submitted)
    f["polarity_same"] = mine is not None and mine == sd.polarity(local) == sd.polarity(live)
    r_local, r_live = sd.prooflen(local, submitted), sd.prooflen(live, submitted)
    f["not_shorter"] = r_local.startswith("not_shorter ") and r_live.startswith("not_shorter ")
    f["lens"] = r_live.split()[1:3]
    return f


# ---- the run ---------------------------------------------------------------------------------------------------------
def tsv(x):
    return sd.tsv(x)


def cacheable(why):
    """A keep worth remembering for KEPT_TTL: not a doubt, which the next run should try again."""
    return not re.match(r"(doubt|labels unreadable|comments unreadable|the site's reasons|head changed)", why)


def read_kept(path):
    kept = {}
    try:
        with open(path, encoding="ascii") as f:
            for line in f:
                m = re.fullmatch(r"([1-9][0-9]*)\t([0-9a-f]{40})\t([1-9][0-9]{0,10})", line.strip())
                if m:
                    kept[int(m.group(1))] = (m.group(2), int(m.group(3)))
    except (OSError, ValueError):
        pass
    return kept


def write_kept(path, kept, now):
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="ascii") as f:
            f.writelines(f"{n}\t{h}\t{t}\n" for n, (h, t) in sorted(kept.items()) if 0 <= now - t < KEPT_TTL)
        os.replace(tmp, path)
    except OSError as e:
        print(f"kept cache not written: {e}", file=sys.stderr)


def read_cursor(path):
    """The last pull request a run fully decided (0: none, start from the lowest number)."""
    try:
        with open(path, encoding="ascii") as f:
            text = f.read().strip()
    except (OSError, ValueError):
        return 0
    return int(text) if re.fullmatch(r"[0-9]{1,9}", text) else 0


def write_cursor(path, n):
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="ascii") as f:
            f.write(f"{int(n)}\n")
        os.replace(tmp, path)
    except OSError as e:
        print(f"cursor not written: {e}", file=sys.stderr)


def resume_order(cands, cursor):
    """The candidates after the cursor, then (wrapping around) the ones up to it."""
    return [n for n in cands if n > cursor] + [n for n in cands if n <= cursor]


def advance(ctx):
    """Move the cursor over the decided prefix of the run's order; written at once when it moves."""
    order, pos = ctx["order"], ctx["pos"]
    while pos < len(order) and order[pos] in ctx["decided"]:
        pos += 1
    if pos != ctx["pos"]:
        ctx["pos"] = pos
        ctx["cursor"] = order[pos - 1]
        if ctx["a"].cursor:
            write_cursor(ctx["a"].cursor, ctx["cursor"])


def over_time(run, ctx):
    """True (and the run pauses) once the run's time is up or the job asked it to stop: no new pull request."""
    if ctx.get("signal"):
        run["pause"] = f"stopped by signal {ctx['signal']} (step timeout or cancel)"
        return True
    if time.monotonic() >= ctx["deadline"]:
        run["pause"] = f"time bound reached ({ctx['a'].run_seconds} s)"
        return True
    return False


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--base", required=True, help="a full-history checkout of main (blobs may be missing)")
    ap.add_argument("--ref", default="HEAD")
    ap.add_argument("--state", required=True, help="directory with merger-state's rejected.txt and done.list")
    ap.add_argument("--control", help=".github/close-rejected: off | dry N | apply N (wins over --apply/--limit)")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--limit", type=int, default=200)
    ap.add_argument("--ledger", help="times of past closes, read and appended (hourly cap)")
    ap.add_argument("--closed-cache", help="pull requests known closed (pr<TAB>head), read and updated")
    ap.add_argument("--kept-cache", help="pull requests kept recently (pr<TAB>head<TAB>epoch), read and updated: "
                    "not read again for KEPT_TTL seconds while the head is unchanged")
    ap.add_argument("--cursor", help="the last pull request fully decided, read and updated: the run resumes after it "
                    "and wraps around at the end")
    ap.add_argument("--run-seconds", type=int, default=int(os.environ.get("RUN_SECONDS") or RUN_SECONDS),
                    help="no new pull request is picked after this many seconds (default RUN_SECONDS, 2400)")
    ap.add_argument("--summary", help="Markdown summary written here (e.g. $GITHUB_STEP_SUMMARY)")
    ap.add_argument("--max-scan", type=int, default=6000, help="candidates read at most in one run")
    ap.add_argument("--max-state-age", type=int, default=43200, help="seconds; an older merger-state stops the run")
    a = ap.parse_args(argv)
    started = time.monotonic()
    READS["graphql"] = 0
    counts = {}
    run = {"rows": [], "counts": counts, "stop": None, "pause": None}
    if a.control is not None:
        try:
            with open(a.control, encoding="utf-8") as f:
                mode, limit = parse_control(f.read())
        except OSError:
            mode, limit = "off", 0
    else:
        mode, limit = ("apply" if a.apply else "dry"), min(max(a.limit, 0), MAX_LIMIT)
    if mode == "off" or limit <= 0:
        print("close-rejected is off", file=sys.stderr)
        return {"off": 1}
    sd.WRITE_GAP = max(2.0, float(os.environ.get("WRITE_GAP", "2")))
    try:
        rejected, receipts, age = load_state(a.state)
    except OSError as e:
        print(f"merger state unreadable: {e}", file=sys.stderr)
        return {"stopped: merger state unreadable": 1}
    if age is None or age > a.max_state_age or age < -300:
        print("merger state too old or undated", file=sys.stderr)
        return {"stopped: merger state too old": 1}
    stop = setup(a)
    if stop:
        if a.summary:
            write_summary(a.summary, mode, limit, {stop: 1}, [])
        print(stop, file=sys.stderr)
        return {stop: 1}
    ledger = Ledger(a.ledger)
    heads = sd.remote_heads(a.base)
    if heads is None:
        return {"stopped: listing failed": 1}
    known = sd.read_cache(a.closed_cache) if a.closed_cache else {}
    kept = read_kept(a.kept_cache) if a.kept_cache else {}
    now = time.time()
    try:
        merged = sd.merged_numbers(a.base, sd.GIT["ref"])
    except sd.Doubt:
        return {"stopped: main's history unreadable": 1}
    cands = []
    for n in sorted(rejected):
        if n not in heads or n in merged:
            continue
        if known.get(n) == heads[n]:
            counts["excluded: known closed"] = counts.get("excluded: known closed", 0) + 1
            continue
        if n in kept and kept[n][0] == heads[n] and 0 <= now - kept[n][1] < KEPT_TTL:
            counts["excluded: kept recently"] = counts.get("excluded: kept recently", 0) + 1
            continue
        cands.append(n)
    counts["candidates"] = len(cands)
    start_after = read_cursor(a.cursor) if a.cursor else 0
    order = resume_order(cands, start_after)
    print("pr\tclass\treason\tdecision\thead\tpath")
    seen_closed = {}
    ctx = {"a": a, "mode": mode, "limit": limit, "rejected": rejected, "receipts": receipts, "heads": heads,
           "merged": merged, "ledger": ledger, "breaker": Breaker(), "doubts": Breaker(10), "done": 0,
           "scanned": 0, "seen_closed": seen_closed, "kept": kept, "order": order, "pos": 0, "decided": set(),
           "cursor": start_after, "doubt_run": [], "deadline": started + max(0, a.run_seconds), "signal": None}
    handlers = {}

    def on_signal(signum, _frame):   # finish the pull request in hand (never stop between a close and its comment)
        ctx["signal"] = signal.Signals(signum).name

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            handlers[sig] = signal.signal(sig, on_signal)
        except (ValueError, OSError):   # not the main thread
            pass
    try:
        for i in range(0, len(order), CHUNK):
            if not chunk(run, ctx, order[i:i + CHUNK]):
                break
    finally:
        for sig, old in handlers.items():
            signal.signal(sig, old)
        sd.drop_head_refs(a.base)
        if a.closed_cache:
            sd.write_cache(a.closed_cache, {**known, **seen_closed})
        if a.kept_cache:
            write_kept(a.kept_cache, kept, time.time())
        ctx["decided"].update(ctx["doubt_run"])
        advance(ctx)
        if a.cursor:
            write_cursor(a.cursor, ctx["cursor"])
    if run["stop"]:
        counts["stopped: " + run["stop"]] = 1
    elif run["pause"]:
        counts["paused: " + run["pause"]] = 1
    counts["reads: metadata queries"] = READS["graphql"]
    left = len(order) - ctx["pos"]
    note = (f"cursor #{ctx['cursor']}: {ctx['pos']} of {len(order)} candidates decided this run (resumed after "
            f"#{start_after}); {left} left, the next run starts after #{ctx['cursor']}")
    if run["pause"] and not run["stop"]:
        note = f"paused ({run['pause']}): nothing unread was reported or cached; " + note
    for k in sorted(counts):
        print(f"{k}\t{counts[k]}", file=sys.stderr)
    print(note, file=sys.stderr)
    if a.summary:
        write_summary(a.summary, mode, limit, counts, run["rows"], note)
    return counts


def setup(a):
    """sweep_dead's run state for --base (git source); a reason to stop, or None."""
    sd._cached_history_read.cache_clear()
    sd._main_delta.clear()
    sd.COMPARE_BASE["path"] = a.base
    sd.GIT.clear()
    sd.GIT.update(base=a.base, files={}, blobs={})
    sd.STOP.clear()
    sd.protected_pr = strict_protected
    if sd.is_shallow(a.base):
        return "stopped: --base is shallow (main's history is needed)"
    refsha = (sd.git_out(a.base, "rev-parse", "--verify", a.ref + "^{commit}") or "").strip()
    try:
        live = sd.live_main()
        cmp = sd.main_delta(refsha, live) if refsha and refsha != live else {}
        if not (refsha == live or cmp.get("status") == "ahead"):
            return "stopped: --ref not on main"
        sd.FLAGGED.clear()
        sd.FLAGGED.update(sd.flagged_ids(a.base, refsha))
        sd.HELD.clear()
        sd.HELD.update(sd.held_prs(a.base, refsha))
    except (sd.Doubt, sd.RateLimited) as e:
        print(e.args[0] if e.args else e, file=sys.stderr)
        if transient(e):
            return f"paused: main could not be read ({str(e.args[0])[:80]})"
        return "stopped: main could not be read"
    sd.PROOFLEN["source"] = sd.git_out(a.base, "show", f"{refsha}:{sd.PROOFLEN_FILE}")
    if not sd.PROOFLEN["source"]:
        return "stopped: tools/prooflen.py unreadable"
    sd.GIT.update(on=True, ref=refsha, on_main=sd.main_files(a.base, refsha))
    return None


def report(run, n, cls, why, decision, head, path=""):
    c = run["counts"]
    c[decision] = c.get(decision, 0) + 1
    if cls:
        c[f"{decision} {cls}"] = c.get(f"{decision} {cls}", 0) + 1
    row = (n, cls or "-", why, decision, head or "", path or "")
    run["rows"].append(row)
    print("\t".join(tsv(x) for x in row), flush=True)


def chunk(run, ctx, numbers):
    """One chunk of candidates in the run's order; False when the run stops or pauses."""
    a, heads, ref = ctx["a"], ctx["heads"], sd.GIT["ref"]
    base_c = {"held": sd.HELD, "rejected": ctx["rejected"]}
    todo = []
    for n in numbers:
        c = {**base_c, "n": n, "head": heads[n], "receipts": ctx["receipts"].get(n, set()), "meta": None}
        pre = gate(c)
        if pre:   # decided from the merger's state alone, before reading whether it is still open: counted only
            key = "excluded: " + pre[2]
            run["counts"][key] = run["counts"].get(key, 0) + 1
            ctx["decided"].add(n)
        else:
            todo.append(c)
    advance(ctx)
    if not todo:
        return True
    if over_time(run, ctx):
        return False
    if ctx["scanned"] >= a.max_scan:
        run["stop"] = "max scan reached"
        return False
    metas, failure = pr_meta([c["n"] for c in todo], ctx["deadline"])
    todo = [c for c in todo if c["n"] in metas]   # an unread batch: not decided, read again by the next run
    ctx["scanned"] += len(todo)
    ready = []
    for c in todo:
        c["meta"] = metas.get(c["n"])
        if c["meta"] is None:
            c["meta"] = "unreadable"
        pre = gate(c)
        if pre:
            if pre[0] == "none" and sd.pr_head(c["meta"]) == c["head"]:
                ctx["seen_closed"][c["n"]] = c["head"]
            elif pre[0] == "keep" and cacheable(pre[2]):
                ctx["kept"][c["n"]] = (c["head"], int(time.time()))
            report(run, c["n"], pre[1], pre[2], pre[0], c["head"])
            ctx["decided"].add(c["n"])
            continue
        author = ((c["meta"].get("user") or {}).get("login") or "") if isinstance(c["meta"], dict) else ""
        c["author"] = author
        rows = site_rows(author) if author else "unavailable"
        c["row"] = rows if rows == "unavailable" else rows.get(c["n"])
        ready.append(c)
    advance(ctx)
    if ready:
        shas = [c["head"] for c in ready]
        base = a.base
        if not sd.fetch_heads(base, shas) and not any(sd.have_commit(base, h) for h in shas):
            run["stop"] = "git fetch failed"
            return False
        pairs = []
        for c in ready:
            files = sd.git_files(c["head"]) if sd.have_commit(base, c["head"]) else None
            if files and len(files) == 1 and files[0]["filename"] in sd.GIT["on_main"]:
                pairs.append((c["head"], files[0]["filename"]))
        sd.prefetch_blobs(base, ref, pairs)
        for c in ready:
            if over_time(run, ctx):
                return False
            if not settle(run, ctx, c):
                return False
            advance(ctx)
    if isinstance(failure, Paused):
        run["pause"] = str(failure.args[0])
        return False
    if isinstance(failure, Refused):
        run["stop"] = f"metadata reads refused ({str(failure.args[0])[:120]})"
        return False
    return True


def settle(run, ctx, c):
    n, head = c["n"], c["head"]
    try:
        c["file"] = file_facts(n, head, sd.GIT["ref"], sd.GIT["on_main"], ctx["merged"])
        decision, cls, why = decide(c)
        ctx["doubts"].ok()
        ctx["decided"].update(ctx["doubt_run"])   # the doubts before this answer were about their pull requests
        ctx["doubt_run"].clear()
    except (sd.RateLimited, sd.Doubt) as e:
        if transient(e):   # GitHub's load or limits, not this pull request: pause, nothing reported
            run["pause"] = f"GitHub read failing ({str(e.args[0])[:80]})"
            return False
        return doubt(run, ctx, n, head, e)
    except (KeyError, TypeError, AttributeError, ValueError) as e:
        return doubt(run, ctx, n, head, e)
    path = (c.get("file") or {}).get("path", "")
    reason, _ = bind_reason(c.get("row") if isinstance(c.get("row"), dict) else None, head, c["receipts"])
    shown = f"{why} | merger: {reason}" if reason else why
    if decision != "close":
        report(run, n, cls, shown, decision, head, path)
        ctx["decided"].add(n)
        if decision == "keep" and cacheable(why):
            ctx["kept"][n] = (head, int(time.time()))
        return True
    if ctx["done"] >= ctx["limit"]:
        run["stop"] = "limit reached"
        return False
    try:
        agrees = sd.main_still_agrees(sd.GIT["ref"], n, path)
    except (sd.RateLimited, sd.Doubt) as e:
        if transient(e):
            run["pause"] = f"GitHub read failing ({str(e.args[0])[:80]})"
            return False
        agrees = False
    if not agrees:
        report(run, n, cls, "main changed or comparison incomplete: refresh --base", "keep", head, path)
        ctx["decided"].add(n)
        return True
    if ctx["mode"] != "apply":
        ctx["done"] += 1
        report(run, n, cls, shown, "would close", head, path)
        ctx["decided"].add(n)
        return True
    if ctx["ledger"].left() <= 0:
        run["stop"] = "hourly cap reached"
        return False
    try:
        ok, why_close, observed = sd.close(n, head, path, False, sd.GIT["ref"])
    except sd.RateLimited as e:
        run["stop"] = f"rate limited ({e.args[0][:80]})"
        report(run, n, cls, f"rate limited: {e.args[0][:120]}", "keep", head, path)
        return False
    except sd.Doubt as e:
        report(run, n, cls, f"doubt: {e.args[0]}"[:200], "keep", head, path)
        if ctx["breaker"].fail():
            run["stop"] = "repeated failures"
            return False
        return True
    ctx["decided"].add(n)
    if ok is False:
        report(run, n, cls, why_close, "keep", head, path)
        return not sd.STOP.get("why")
    if ok is None:
        report(run, n, cls, why_close, "closed?", head, path)
        run["stop"] = sd.STOP.get("why") or "unconfirmed close"
        return False
    ctx["done"] += 1
    ctx["ledger"].record(n)
    ctx["seen_closed"][n] = observed if isinstance(observed, str) and SHA_RE.fullmatch(observed) else head
    body = comment_body(cls, path, head, reason, why, c.get("author", ""))
    try:
        sd.write(f"repos/{sd.REPO}/issues/{n}/comments", "POST", {"body": body})
        ctx["breaker"].ok()
        report(run, n, cls, shown, "closed", head, path)
    except sd.RateLimited as e:
        report(run, n, cls, "closed; comment refused (rate limit)", "closed", head, path)
        run["stop"] = f"rate limited ({e.args[0][:80]})"
        return False
    except sd.Doubt:
        report(run, n, cls, "closed; comment failed", "closed", head, path)
        if ctx["breaker"].fail():
            run["stop"] = "repeated failures"
            return False
    if sd.STOP.get("why"):
        run["stop"] = sd.STOP["why"]
        return False
    return True


def doubt(run, ctx, n, head, e):
    """A doubt about this pull request (kept, not cached). DOUBTS in a row stop the run, and then those pull requests
    count as not decided (the cursor stays before them): so many doubts are more likely the reads than the files."""
    report(run, n, "", f"doubt: {e.args[0] if e.args else e!r}"[:200], "keep", head)
    ctx["doubt_run"].append(n)   # decided once an answer follows (or the run ends without the breaker)
    if ctx["doubts"].fail():
        ctx["doubt_run"].clear()
        run["stop"] = "too many unreadable answers in a row"
        return False
    return True


def write_summary(path, mode, limit, counts, rows, note=None, max_rows=300):
    lines = [f"## close-rejected ({mode}, limit {limit})", ""]
    for k in sorted(counts):
        if k.startswith(("paused", "stopped")):
            lines += [f"**{k}**", ""]
    lines += [note, ""] if note else []
    lines += ["| count | n |", "|---|---|"]
    lines += [f"| {k} | {v} |" for k, v in sorted(counts.items())]
    acted = [r for r in rows if r[3] in ("would close", "closed", "closed?")]
    lines += ["", f"### {len(acted)} closed or to close (first {max_rows})", "", "| pr | class | reason | decision |",
              "|---|---|---|---|"]
    for n, cls, why, decision, _, _ in acted[:max_rows]:
        lines.append(f"| #{n} | {cls} | {str(why).replace('|', '/')[:200]} | {decision} |")
    try:
        with open(path, "a", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
    except OSError as e:
        print(f"summary not written: {e}", file=sys.stderr)


def failed(counts):
    return bool(counts.get("closed?")) or any(k.startswith("stopped") and k not in (
        "stopped: limit reached", "stopped: hourly cap reached", "stopped: max scan reached") for k in counts)


if __name__ == "__main__":
    sys.exit(1 if failed(main()) else 0)
