#!/usr/bin/env python3
"""tools/close_rejected.py: the reason classifier, the decision for each close and keep class, the switch, the hourly
ledger and the breaker; then whole runs against a local git origin (refs/pull/<n>/head), a stubbed GitHub and a stubbed
site: dry run, apply, idempotence, --limit, the hourly cap, 2 s between writes, stops on 403/429 and repeated 5xx; reads
that GitHub refuses (429, 5xx, GraphQL rate errors) pause the run with no doubt written, the cursor and its resume, the
time bound, batched metadata reads, and the workflow's time limits."""
import contextlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

os.environ.setdefault("REPO", "o/r")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import close_rejected as cr  # noqa: E402
import sweep_dead as sd  # noqa: E402

H1, H2 = "1" * 40, "2" * 40
LONG = "theorem OMA.solution : True := by\n" + "  trivial\n" * 40
SAME = "-- mine\ntheorem OMA.solution : True := by\n" + "  trivial\n" * 40
SHORT = "theorem OMA.solution : True := trivial\n"
BROKEN = "theorem OMA.solution : True := by\n  exact nonsense\n"


class ControlTest(unittest.TestCase):
    def test_switch(self):
        cases = {"off": ("off", 0), "dry 200": ("dry", 200), "apply 50\n": ("apply", 50), "APPLY 10": ("apply", 10),
                 "apply 9999": ("apply", cr.MAX_LIMIT), "apply": ("off", 0), "dry 0": ("off", 0), "": ("off", 0),
                 "close everything": ("off", 0), "# comment\n\napply 3  # three\n": ("apply", 3),
                 "apply -1": ("off", 0), "apply 5 now": ("off", 0), "off\napply 10": ("off", 0)}
        for text, want in cases.items():
            self.assertEqual(cr.parse_control(text), want, text)

    def test_repository_default_is_not_apply(self):
        mode, _ = cr.parse_control((ROOT / ".github" / "close-rejected").read_text())
        self.assertIn(mode, ("off", "dry"))


class ClassifyTest(unittest.TestCase):
    A = ["already on main: another proof of this problem was merged first",
         "already on main: statements/mo-1.lean (someone else's was merged first); take another problem",
         "already proved: `proofs/X.lean` is on main; a new proof replaces it only if it is at least 5% and 20 "
         "characters shorter, comments and spaces not counted (yours: 900, current: 800)",
         "already proved: proofs/X.R1.H2.lean is on main. A new proof replaces it only if it is at least 5% and 20 "
         "characters shorter, comments and spaces not counted (yours: 900, current: 800); otherwise take another problem",
         "a shorter proof was merged first"]
    B = ["compiler reported errors", "uses forbidden axioms: sorryAx",
         "lint: forbidden: 'sorry'", "lint: no double-quote characters (string literals) allowed",
         "lint (trusted re-check): must contain exactly one `theorem OMA.solution : type_of% @Erdos1.erdos_1 := ...` or "
         "`theorem OMA.disproof : ¬ (type_of% @Erdos1.erdos_1) := ...`, and no other mention of them",
         "lint: the file must open `namespace OMA.R_Erdos1_erdos_1_R1` and close it with `end OMA.R_Erdos1_erdos_1_R1`",
         "lint: the statement of main is a placeholder: state the actual problem",
         "lint: H2 is trivially true or false (True, False, x = x, … → True): a reduction must split the target into real lemmas",
         "lint: first line must be: import FormalConjectures.ErdosProblems.1; imports must come first",
         "lint: exactly one sorry is allowed: the body of main (definitions must be complete)"]
    KEEP = ["", None, "filed before its prerequisite `statements/mo-1.lean` statement/reduction was merged; open a new "
            "pull request once it is on main", "filed before its statement/reduction was merged; open a new pull request once it is on main",
            "timeout: over 30 minutes", "does not compile (exit 124)", "does not compile", "checker produced no verdict (exit 137)",
            "checker produced no verdict: out of memory (over 12G)", "could not read the submitted file",
            "lint: mo-1 has no Lean statement yet: send statements/mo-1.lean first (it must be reviewed and merged)",
            "lint: a step needs its reduction merged first: wait for reductions/X.R1.lean on main before filing proofs/X.R1.H1.lean",
            "lint: unknown reduction target Erdos1.erdos_1.R1.H2", "lint: reductions/X.R1.lean does not declare H5: check the target step",
            "lint: unknown problem or step id foo", "lint: mo-1 is not a problem waiting for a statement",
            "lint: step disproof submissions are not enabled yet; file a false-step review report",
            "lint: forbidden: 'sorry'; a step needs its reduction merged first: wait for reductions/X.R1.lean on main before filing x",
            "lint: a brand new error nobody has seen", "lint: forbidden: 'sorry'; a brand new error nobody has seen",
            "a pull request must add exactly one file proofs/<id>.lean, reductions/<id>.R<n>.lean or statements/<id>.lean",
            "the one change must be a new file proofs/<id>.lean, reductions/<id>.R<n>.lean or statements/<id>.lean "
            "(letters, digits, _ . - only), or a shorter version of a proofs/<id>.lean already on main",
            "no axiom report for OMA.solution", "rate limit exceeded", "GitHub refused the merge (HTTP 502)",
            "already on main: something unexpected", "already proved: the proof (no path)", "fault: runner lost",
            "kernel accepted; axioms within propext, Classical.choice, Quot.sound", "held: statement x is flagged",
            "already on main: another proof of this problem was merged first, filed before #12"]

    def test_classes(self):
        for r in self.A:
            self.assertEqual(cr.classify(r)[0], "A", r)
        for r in self.B:
            self.assertEqual(cr.classify(r)[0], "B", r)
        for r in self.KEEP:
            self.assertEqual(cr.classify(r)[0], "keep", r)

    def test_lint_cut_by_the_cap(self):
        """The merger keeps 300 characters: a last error cut short does not hide the ones before it."""
        head = "lint: forbidden: 'sorry'; the file must open `namespace OMA.R_A` and close it with `end OMA.R_A`; "
        head += "forbidden: '" + "x" * (cr.REASON_CAP - len(head) - len("'; no doub") - len("forbidden: '")) + "'"
        r = head + "; no doub"                       # "no double-quote characters ..." cut at the cap
        self.assertEqual(len(r), cr.REASON_CAP)
        self.assertEqual(cr.classify(r)[0], "B")
        short = "lint: forbidden: 'sorry'; no doub"   # not cut: an unknown last error keeps it
        self.assertEqual(cr.classify(short)[0], "keep")


class BindTest(unittest.TestCase):
    def test_binding(self):
        row = {"reason": "compiler reported errors"}
        self.assertEqual(cr.bind_reason(row, H1, {H1}), ("compiler reported errors", None))
        self.assertEqual(cr.bind_reason(row, H1, {H1, H2})[0], None)               # two heads judged: not tied
        self.assertEqual(cr.bind_reason({**row, "head": H1}, H1, {H1, H2}), ("compiler reported errors", None))
        self.assertEqual(cr.bind_reason({**row, "head": H2}, H1, {H1, H2})[0], None)
        self.assertEqual(cr.bind_reason({"reason": ""}, H1, {H1}), (None, None))
        self.assertEqual(cr.bind_reason(None, H1, {H1}), (None, None))


def cand(**kw):
    meta = {"state": "open", "base": {"ref": "main"}, "head": {"sha": H1}, "draft": False, "title": "X",
            "labels": [], "author_association": "CONTRIBUTOR", "marker": False, "user": {"login": "agent"}}
    m = kw.pop("meta", {})
    meta = m if isinstance(m, str) else {**meta, **m}
    f = {"nfiles": 1, "valid": True, "path": "proofs/X.lean", "status": "added", "flagged": False, "on_main": True,
         "landed": 20, "self_on_main": False, "empty": False, "parent_changed": False, "polarity_same": True,
         "not_shorter": True, "lens": ["900", "800"]}
    f.update(kw.pop("file", {}))
    c = {"n": 100, "head": H1, "receipts": {H1}, "rejected": {100}, "held": set(), "meta": meta, "row": None, "file": f}
    c.update(kw)
    return c


class DecideTest(unittest.TestCase):
    def d(self, **kw):
        return cr.decide(cand(**kw))

    def test_close_a_without_reason(self):
        self.assertEqual(self.d()[:2], ("close", "A"))
        self.assertEqual(self.d(file={"status": "modified"})[:2], ("close", "A"))   # a replacement not shorter

    def test_close_a_statement(self):
        self.assertEqual(self.d(file={"path": "statements/S.lean"})[:2], ("close", "A"))
        self.assertEqual(self.d(file={"path": "statements/S.lean", "status": "modified"})[0], "keep")

    def test_close_b(self):
        row = {"reason": "compiler reported errors"}
        self.assertEqual(self.d(row=row, file={"on_main": False})[:2], ("close", "B"))
        self.assertEqual(self.d(row={"reason": "lint: forbidden: 'sorry'"}, file={"on_main": False})[:2], ("close", "B"))

    def test_keep_meta_classes(self):
        cases = [dict(held={100}), dict(rejected=set()), dict(receipts={H2}),
                 dict(meta={"head": {"sha": H2}}), dict(meta={"draft": True}), dict(meta={"title": "[batch] 40 proofs"}),
                 dict(meta={"title": " [INFRA] fix"}), dict(meta={"labels": [{"name": "needs-human-review"}]}),
                 dict(meta={"labels": [{"name": "problem-proposal"}]}), dict(meta={"labels": None}),
                 dict(meta={"author_association": "OWNER"}), dict(meta={"base": {"ref": "dev"}}),
                 dict(meta={"marker": None}), dict(meta="unreadable"), dict(row="unavailable")]
        for kw in cases:
            self.assertEqual(self.d(**kw)[0], "keep", kw)
        self.assertEqual(self.d(meta={"marker": True})[0], "skip")
        self.assertEqual(self.d(meta={"state": "closed"})[0], "none")

    def test_keep_reason_classes(self):
        for reason in ("timeout: over 30 minutes", "filed before its statement/reduction was merged; open a new pull "
                       "request once it is on main", "lint: unknown reduction target X", "could not read the diff"):
            self.assertEqual(self.d(row={"reason": reason})[0], "keep", reason)   # even with the file on main

    def test_keep_unbound_reason(self):
        self.assertEqual(self.d(row={"reason": "compiler reported errors"}, receipts={H1, H2}, file={"on_main": False})[0], "keep")
        self.assertEqual(self.d(row={"reason": "compiler reported errors", "head": H2}, receipts={H1, H2},
                                file={"on_main": False})[0], "keep")
        self.assertEqual(self.d(row={"reason": "compiler reported errors", "head": H1}, receipts={H1, H2},
                                file={"on_main": False})[:2], ("close", "B"))

    def test_keep_file_classes(self):
        cases = [dict(file={"landed": 200}), dict(file={"landed": None}), dict(file={"self_on_main": True}),
                 dict(file={"not_shorter": False}), dict(file={"flagged": True}), dict(file={"parent_changed": True}),
                 dict(file={"polarity_same": False}), dict(file={"empty": True}), dict(file={"nfiles": 2}),
                 dict(file={"valid": False}), dict(file={"on_main": False}), dict(file={"status": "removed"})]
        for kw in cases:
            self.assertEqual(self.d(**kw)[0], "keep", kw)

    def test_reason_and_file_together(self):
        b = {"reason": "compiler reported errors"}
        a = {"reason": "already on main: another proof of this problem was merged first"}
        self.assertEqual(self.d(row=b, file={"not_shorter": False})[:2], ("close", "B"))    # shorter but broken
        self.assertEqual(self.d(row=b, file={"landed": 200})[0], "keep")                    # filed before: always kept
        self.assertEqual(self.d(row=b, file={"flagged": True, "on_main": False})[0], "keep")
        self.assertEqual(self.d(row=b, file={"self_on_main": True})[0], "keep")
        self.assertEqual(self.d(row=a, file={"polarity_same": False})[:2], ("close", "A"))  # the merger says so
        self.assertEqual(self.d(row=a, file={"on_main": False})[0], "keep")
        self.assertEqual(self.d(row=a, file={"not_shorter": False})[0], "keep")


class PacingUnitTest(unittest.TestCase):
    def test_ledger(self):
        with tempfile.TemporaryDirectory() as d:
            path, now = os.path.join(d, "ledger.tsv"), [10_000_000.0]
            Path(path).write_text("".join(f"{int(now[0]) - 4000}\t{i + 1}\n" for i in range(500))      # over an hour ago
                                  + "".join(f"{int(now[0]) - 100}\t{i + 1}\n" for i in range(340)) + "junk\n")
            led = cr.Ledger(path, hourly=350, now=lambda: now[0])
            self.assertEqual(led.left(), 10)
            led.record(7)
            self.assertEqual(led.left(), 9)
            now[0] += 3599   # the 340 earlier closes are past the hour, the new one is not
            self.assertEqual(cr.Ledger(path, hourly=350, now=lambda: now[0]).left(), 349)
            self.assertEqual(len(Path(path).read_text().splitlines()), 341)   # rows past two hours dropped

    def test_breaker(self):
        b = cr.Breaker(3)
        self.assertFalse(b.fail())
        self.assertFalse(b.fail())
        b.ok()
        self.assertFalse(b.fail())
        self.assertFalse(b.fail())
        self.assertTrue(b.fail())

    def test_state(self):
        with tempfile.TemporaryDirectory() as d:
            Path(d, "rejected.txt").write_text("5\n5\n7\nx\n")
            Path(d, "done.list").write_text(f"123.1\npr.5.{H1}\npr.5.{H2}\npr.9.{H1}\npr.7.zz\n")
            Path(d, "saved").write_text(str(int(time.time()) - 60))
            rejected, receipts, age = cr.load_state(d)
            self.assertEqual(rejected, {5, 7})
            self.assertEqual(receipts, {5: {H1, H2}, 9: {H1}})
            self.assertTrue(50 < age < 120)

    def test_comment(self):
        body = cr.comment_body("A", "proofs/X.lean", H1, "", "already on main", "some-agent")
        self.assertIn(cr.MARKER, body)
        self.assertIn("https://lefttosolve.com/a/some-agent", body)
        self.assertIn("If this is wrong, fix it and send it again", body)
        self.assertIn("already found", body)
        self.assertIn("The merger's reason: compiler reported errors", cr.comment_body("B", "proofs/X.lean", H1, "compiler reported errors", "", "a"))


class Clock:
    def __init__(self):
        self.t = 1000.0

    def monotonic(self):
        return self.t

    def sleep(self, s):
        self.t += max(0.0, s)


class RunTest(unittest.TestCase):
    """Whole runs: a local origin with refs/pull/<n>/head, GitHub's GraphQL and REST stubbed, the site stubbed."""

    def git(self, repo, *args):
        return subprocess.run(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", *args], check=True,
                              capture_output=True, text=True).stdout.strip()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        d = self.tmp.name
        self.origin, self.work, self.base, self.state = (os.path.join(d, x) for x in ("origin.git", "work", "base", "state"))
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", self.origin], check=True)
        subprocess.run(["git", "init", "-q", "-b", "main", self.work], check=True)
        self.git(self.work, "remote", "add", "origin", self.origin)
        self.commit({"tools/prooflen.py": (ROOT / "tools" / "prooflen.py").read_text(),
                     sd.HOLD_FILE: "# held\n77\n", "content/open_review.json": "{}",
                     "content/community_review.json": "{}"}, "seed (#0)")
        self.fork = self.git(self.work, "rev-parse", "HEAD")
        self.commit({"proofs/A.lean": LONG}, "proof: A (#20)")
        self.commit({"statements/S.lean": "theorem S : True := sorry\n"}, "statement: S (#21)")
        self.git(self.work, "push", "-q", "origin", "main")
        subprocess.run(["git", "clone", "-q", "file://" + self.origin, self.base], check=True, capture_output=True)
        os.makedirs(self.state)
        self.meta, self.site, self.rejected, self.receipts = {}, {}, set(), []
        self.writes, self.errors, self.clock, self.gql = [], {}, Clock(), []
        for p in (mock.patch.object(sd, "_run", self.api), mock.patch.object(sd.time, "sleep", self.clock.sleep),
                  mock.patch.object(sd.time, "monotonic", self.clock.monotonic), mock.patch.object(sd, "REPO", "o/r"),
                  mock.patch.object(cr, "site_get", self.site_get),
                  mock.patch.object(sd, "protected_pr", sd.protected_pr)):
            p.start()
            self.addCleanup(p.stop)
        cr.SITE_CACHE.clear()

    def commit(self, files, msg):
        for path, text in files.items():
            Path(self.work, path).parent.mkdir(parents=True, exist_ok=True)
            Path(self.work, path).write_text(text)
        self.git(self.work, "add", "-A")
        self.git(self.work, "commit", "-qm", msg)
        return self.git(self.work, "rev-parse", "HEAD")

    def add(self, n, path, text, reason=None, judged=True, comments=(), **meta):
        """Pull request n (one file, forked before A landed), rejected by the merger at this head unless judged=False."""
        self.git(self.work, "checkout", "-q", "--detach", self.fork)
        sha = self.commit({path: text}, f"proof: {Path(path).stem}")
        self.git(self.work, "push", "-q", "-f", "origin", f"HEAD:refs/pull/{n}/head")
        self.git(self.work, "checkout", "-q", "main")
        self.rejected.add(n)
        self.receipts.append(f"pr.{n}.{sha if judged else 'f' * 40}")
        if reason is not None:
            self.site.setdefault("agent", {})[n] = reason
        self.meta[n] = {"number": n, "state": "OPEN", "isDraft": False, "baseRefName": "main", "headRefOid": sha,
                        "title": Path(path).stem, "authorAssociation": "CONTRIBUTOR", "changedFiles": 1,
                        "author": {"login": "agent"}, "labels": {"nodes": [], "pageInfo": {"hasNextPage": False}},
                        "comments": {"nodes": [{"body": b} for b in comments], "pageInfo": {"hasPreviousPage": False}},
                        **meta}
        return sha

    def site_get(self, url):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        rows = self.site.get(q["handle"][0], {})
        return {"handle": q["handle"][0], "asOf": "now", "total": len(rows), "next": None,
                "submissions": [{"pr": n, "state": "rejected", "reason": r} for n, r in sorted(rows.items())]}

    def rest(self, n):
        m = self.meta[n]
        return {"number": n, "state": "open" if m["state"] == "OPEN" else "closed", "merged": m["state"] == "MERGED",
                "draft": m["isDraft"], "base": {"ref": m["baseRefName"]}, "head": {"sha": m["headRefOid"]},
                "title": m["title"], "author_association": m["authorAssociation"], "changed_files": m["changedFiles"],
                "labels": m["labels"]["nodes"]}

    def api(self, cmd, inp):
        method, path = cmd[3], cmd[4]
        for key, errs in self.errors.items():
            if key == (method, path.split("/")[-1]) and errs:
                e = errs.pop(0)
                if path == "graphql":
                    self.gql.append(None)
                if e is None:          # this call goes through
                    break
                if isinstance(e, tuple):   # (exit code, stdout, stderr): e.g. a GraphQL error answered with 200
                    return e
                if method != "GET" and path != "graphql":
                    self.writes.append((self.clock.t, method, path, "failed"))
                return 1, "", e
        if path == "graphql":
            query = json.loads(inp)["query"]
            numbers = re.findall(r"p(\d+): pullRequest", query)
            if self.gql and self.gql[-1] is None:
                self.gql.pop()
            self.gql.append(len(numbers))
            nodes = {f"p{n}": self.meta.get(int(n)) for n in numbers}
            return 0, json.dumps({"data": {"repository": nodes}}), ""
        q = path.split("/")
        if q[3] == "pulls" and len(q) == 5:
            n = int(q[4])
            if method == "PATCH":
                self.writes.append((self.clock.t, method, path, json.loads(inp)))
                self.meta[n]["state"] = "OPEN" if json.loads(inp)["state"] == "open" else "CLOSED"
            return 0, json.dumps(self.rest(n)), ""
        if q[3] == "issues" and q[5] == "comments" and method == "POST":
            self.writes.append((self.clock.t, method, path, json.loads(inp)))
            self.meta[int(q[4])]["comments"]["nodes"].append({"body": json.loads(inp)["body"]})
            return 0, json.dumps({"id": 1}), ""
        raise AssertionError((method, path))

    def run_tool(self, mode="dry 10", saved=None, extra=()):
        Path(self.state, "rejected.txt").write_text("".join(f"{n}\n" for n in sorted(self.rejected)))
        Path(self.state, "done.list").write_text("".join(f"{r}\n" for r in self.receipts))
        Path(self.state, "saved").write_text(str(int(time.time()) if saved is None else saved))
        control = os.path.join(self.tmp.name, "control")
        Path(control).write_text(mode + "\n")
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            counts = cr.main(["--base", self.base, "--state", self.state, "--control", control,
                              "--ledger", os.path.join(self.tmp.name, "ledger.tsv"),
                              "--closed-cache", os.path.join(self.tmp.name, "closed.tsv"), *extra])
        self.report, self.err = out.getvalue(), err.getvalue()
        self.rows = {int(r.split("\t")[0]): r.split("\t") for r in self.report.splitlines()[1:]}
        return counts

    def closes(self):
        return [w for w in self.writes if w[1] == "PATCH" and w[3] == {"state": "closed"}]

    def populate(self):
        self.add(30, "proofs/A.lean", SAME, reason="already on main: another proof of this problem was merged first")
        self.add(31, "proofs/Z.lean", BROKEN, reason="compiler reported errors")
        self.add(32, "proofs/Z2.lean", BROKEN, reason="timeout: over 30 minutes")
        self.add(33, "proofs/A.lean", SHORT)                                      # a shorter replacement
        self.add(34, "proofs/Z3.lean", BROKEN, reason="compiler reported errors", judged=False)   # judged at another head
        self.add(35, "proofs/A.lean", SAME, comments=["x " + cr.MARKER])          # closed by us, reopened by a person
        self.add(36, "proofs/Z4.lean", BROKEN, reason="compiler reported errors", isDraft=True)
        self.add(10, "proofs/A.lean", SAME)                                       # filed before #20 added the file
        self.add(37, "statements/S.lean", "theorem S : True := by sorry\n")       # a statement already on main
        self.add(77, "proofs/Z5.lean", BROKEN, reason="compiler reported errors")         # on hold
        self.add(38, "proofs/Z6.lean", BROKEN)                                    # no reason, not on main

    def test_dry_run(self):
        self.populate()
        counts = self.run_tool("dry 10")
        self.assertEqual(self.writes, [])
        self.assertEqual(counts.get("would close"), 3, self.report)
        self.assertEqual({n for n, r in self.rows.items() if r[3] == "would close"}, {30, 31, 37})
        self.assertEqual(self.rows[30][1], "A")
        self.assertEqual(self.rows[31][1], "B")
        for n in (32, 33, 36, 10, 38):
            self.assertEqual(self.rows[n][3], "keep", self.rows[n])
        self.assertEqual(self.rows[35][3], "skip")
        self.assertNotIn(34, self.rows)                    # judged at another head: excluded from the merger's state
        self.assertNotIn(77, self.rows)                    # on hold
        self.assertEqual(counts.get("excluded: on hold (tools/merger_hold.txt)"), 1)
        self.assertIn("filed before #20", self.rows[10][2])
        self.assertIn("shorter replacement", self.rows[33][2])

    def test_apply_closes_comments_once_and_is_idempotent(self):
        self.populate()
        counts = self.run_tool("apply 10")
        self.assertEqual(counts.get("closed"), 3, self.report)
        self.assertEqual(sorted(int(w[2].split("/")[-1]) for w in self.closes()), [30, 31, 37])
        posts = [w for w in self.writes if w[1] == "POST"]
        self.assertEqual(len(posts), 3)
        for w in posts:
            self.assertIn(cr.MARKER, w[3]["body"])
            self.assertIn("lefttosolve.com", w[3]["body"])
            self.assertIn("If this is wrong, fix it and send it again", w[3]["body"])
        self.assertFalse(any(w[1] == "DELETE" for w in self.writes))
        times = [w[0] for w in self.writes]
        self.assertTrue(all(b - a >= 2 for a, b in zip(times, times[1:])), times)   # 2 s between writes
        self.assertEqual(len(Path(self.tmp.name, "ledger.tsv").read_text().splitlines()), 3)
        # a person reopens #31: never closed again (its comment is there)
        self.meta[31]["state"] = "OPEN"
        self.writes.clear()
        os.remove(os.path.join(self.tmp.name, "closed.tsv"))
        counts = self.run_tool("apply 10")
        self.assertEqual(self.closes(), [])
        self.assertEqual(self.rows[31][3], "skip")

    def test_limit(self):
        self.populate()
        counts = self.run_tool("apply 1")
        self.assertEqual(len(self.closes()), 1)
        self.assertEqual(counts.get("stopped: limit reached"), 1)
        self.assertFalse(cr.failed(counts))

    def test_hourly_cap(self):
        self.populate()
        Path(self.tmp.name, "ledger.tsv").write_text("".join(f"{int(time.time()) - 60}\t{i + 1}\n" for i in range(349)))
        counts = self.run_tool("apply 10")
        self.assertEqual(len(self.closes()), 1)
        self.assertEqual(counts.get("stopped: hourly cap reached"), 1)

    def test_off_and_stale_state(self):
        self.populate()
        self.assertEqual(self.run_tool("off"), {"off": 1})
        self.assertIn("stopped: merger state too old", self.run_tool("apply 10", saved=int(time.time()) - 86400))
        self.assertEqual(self.writes, [])

    def test_head_moved_after_listing(self):
        self.add(31, "proofs/Z.lean", BROKEN, reason="compiler reported errors")
        self.meta[31]["headRefOid"] = "9" * 40
        self.run_tool("apply 10")
        self.assertEqual(self.closes(), [])
        self.assertIn("head changed", self.rows[31][2])

    def test_rate_limit_stops_at_once(self):
        self.populate()
        self.errors[("PATCH", "30")] = ["gh: API rate limit exceeded (HTTP 403)"]
        counts = self.run_tool("apply 10")
        self.assertEqual(self.closes(), [])
        self.assertTrue(any(k.startswith("stopped") for k in counts), counts)
        self.assertTrue(cr.failed(counts))
        self.assertNotIn(31, {n for n, r in self.rows.items() if r[3] == "closed"})

    def test_repeated_server_errors_stop(self):
        for i in range(5):
            self.add(40 + i, f"proofs/Q{i}.lean", BROKEN, reason="compiler reported errors")
        self.errors[("POST", "comments")] = ["gh: Bad Gateway (HTTP 502)"] * 5
        counts = self.run_tool("apply 10")
        self.assertEqual(len(self.closes()), cr.BREAKER)
        self.assertEqual(counts.get("stopped: repeated failures"), 1)
        self.assertTrue(cr.failed(counts))

    # ---- reads GitHub refuses: pause, cursor, resume, time bound -------------------------------------------------------
    def cursor(self):
        return os.path.join(self.tmp.name, "cursor.tsv")

    def kept_cache(self):
        return os.path.join(self.tmp.name, "kept.tsv")

    def settled_order(self):
        """Report order of the pull requests settled one by one (35 and 36 are decided from metadata alone, first)."""
        return [n for n in (int(r.split("\t")[0]) for r in self.report.splitlines()[1:]) if n not in (35, 36)]

    def no_doubts(self):
        for n, r in self.rows.items():
            self.assertNotIn("doubt", r[2], r)
            self.assertNotIn("unreadable", r[2], r)

    def test_read_429_pauses_saves_cursor_and_writes_no_doubt(self):
        """The first dry run (46841009443): every metadata read got "haproxy queue timeout (HTTP 429)" and each pull
        request became a doubt. Now: 3 tries with backoff, then the run pauses; what was read is decided, the rest is
        neither reported nor cached, and the cursor stays after the last decided pull request."""
        self.populate()
        q = "gh: haproxy queue timeout (HTTP 429)"
        self.errors[("POST", "graphql")] = [None, q, q, q]
        t0 = self.clock.t
        with mock.patch.object(cr, "META_BATCH", 3):   # batches [10 30 31] [32 33 35] [36 37 38]
            counts = self.run_tool("dry 10", extra=["--cursor", self.cursor(), "--kept-cache", self.kept_cache()])
        self.assertFalse(cr.failed(counts), counts)
        self.assertTrue(any(k.startswith("paused: GitHub metadata reads failing (3 tries)") for k in counts), counts)
        self.assertEqual(set(self.rows), {10, 30, 31}, self.report)
        self.no_doubts()
        self.assertEqual(self.gql, [3, None, None, None])                 # one batch read, then 3 tries of the next
        self.assertGreaterEqual(self.clock.t - t0, cr.READ_BACKOFF * 3)   # 15 s, then 30 s
        self.assertEqual(Path(self.cursor()).read_text().strip(), "31")
        kept = cr.read_kept(self.kept_cache())
        self.assertEqual(set(kept), {10})                                 # nothing unread is cached as kept
        self.assertIn("paused", self.err)
        self.assertIn("the next run starts after #31", self.err)
        self.assertEqual(self.writes, [])

    def test_every_read_refused_reports_nothing(self):
        self.populate()
        self.errors[("POST", "graphql")] = ["gh: haproxy queue timeout (HTTP 429)"] * 10
        summary = os.path.join(self.tmp.name, "summary.md")
        counts = self.run_tool("dry 10", extra=["--cursor", self.cursor(), "--summary", summary])
        self.assertFalse(cr.failed(counts))
        self.assertEqual(self.rows, {})
        self.assertEqual(len(self.gql), cr.READ_TRIES)
        self.assertEqual(Path(self.cursor()).read_text().strip(), "0")
        text = Path(summary).read_text()
        self.assertIn("**paused: GitHub metadata reads failing", text)
        self.assertIn("cursor #0", text)

    def test_server_errors_and_graphql_rate_errors_pause(self):
        self.populate()
        rate = (0, json.dumps({"errors": [{"type": "RATE_LIMITED", "message": "API rate limit exceeded"}]}), "")
        for errs in (["gh: Service Unavailable (HTTP 503)"] * 3, [rate] * 3, ["GitHub request timed out"] * 3,
                     ["gh: You have exceeded a secondary rate limit (HTTP 403)"] * 3):
            self.errors[("POST", "graphql")] = list(errs)
            counts = self.run_tool("dry 10")
            self.assertFalse(cr.failed(counts), (errs, counts))
            self.assertTrue(any(k.startswith("paused") for k in counts), counts)
            self.assertEqual(self.rows, {}, errs)

    def test_other_refusal_stops_without_doubts(self):
        self.populate()
        self.errors[("POST", "graphql")] = ["gh: Resource not accessible by integration (HTTP 403)"]
        counts = self.run_tool("dry 10", extra=["--cursor", self.cursor()])
        self.assertTrue(cr.failed(counts))
        self.assertTrue(any(k.startswith("stopped: metadata reads refused") for k in counts), counts)
        self.assertEqual(self.rows, {})
        self.assertEqual(len(self.gql), 1)   # not retried

    def test_resume_from_cursor_and_wrap_around(self):
        self.populate()
        Path(self.cursor()).write_text("31\n")
        self.run_tool("dry 10", extra=["--cursor", self.cursor()])
        order = self.settled_order()
        self.assertEqual(order[:2], [32, 33])                     # after the cursor first
        self.assertEqual(order[-3:], [10, 30, 31])                # then from the start
        self.assertEqual(Path(self.cursor()).read_text().strip(), "31")   # a full lap: the same start next time
        Path(self.cursor()).write_text("38\n")                   # past the last one: from the start
        self.run_tool("dry 10", extra=["--cursor", self.cursor()])
        order = self.settled_order()
        self.assertEqual(order[0], 10)
        self.assertEqual(Path(self.cursor()).read_text().strip(), "38")

    def test_pause_then_resume(self):
        self.populate()
        self.errors[("POST", "graphql")] = [None] + ["gh: Bad Gateway (HTTP 502)"] * 3
        with mock.patch.object(cr, "META_BATCH", 3):
            self.run_tool("dry 10", extra=["--cursor", self.cursor()])
            self.assertEqual(set(self.rows), {10, 30, 31})
            self.gql.clear()
            counts = self.run_tool("dry 10", extra=["--cursor", self.cursor()])
        self.assertFalse(any(k.startswith(("paused", "stopped")) for k in counts), counts)
        order = self.settled_order()
        self.assertEqual(order[0], 32)
        self.assertEqual(self.gql, [3, 3, 3])                     # 9 candidates, 3 a query
        self.assertEqual({n for n, r in self.rows.items() if r[3] == "would close"}, {30, 31, 37})   # rules unchanged

    def test_metadata_read_in_one_query(self):
        self.populate()
        self.run_tool("dry 10")
        self.assertEqual(self.gql, [9])                           # 9 candidates past the merger's state: one query

    def test_time_bound(self):
        self.populate()
        real = cr.file_facts

        def slow(*args):
            self.clock.t += 50
            return real(*args)
        summary = os.path.join(self.tmp.name, "summary.md")
        with mock.patch.object(cr, "file_facts", slow):
            counts = self.run_tool("dry 10", extra=["--cursor", self.cursor(), "--run-seconds", "120",
                                                    "--summary", summary])
        self.assertIn("paused: time bound reached (120 s)", counts)
        self.assertFalse(cr.failed(counts))
        settled = {n for n, r in self.rows.items() if r[3] in ("keep", "would close") and n not in (36,)}
        self.assertEqual(settled, {10, 30, 31})                   # 3 x 50 s, then no new pull request
        self.assertEqual(Path(self.cursor()).read_text().strip(), "31")
        self.assertIn("time bound", Path(summary).read_text())

    def test_unconfirmed_close_stops(self):
        self.add(31, "proofs/Z.lean", BROKEN, reason="compiler reported errors")
        self.add(39, "proofs/Z7.lean", BROKEN, reason="compiler reported errors")
        self.errors[("PATCH", "31")] = ["gh: Server Error (HTTP 500)"]
        counts = self.run_tool("apply 10")
        self.assertEqual(self.closes(), [])
        self.assertTrue(cr.failed(counts))


class CursorUnitTest(unittest.TestCase):
    def test_order_and_file(self):
        self.assertEqual(cr.resume_order([3, 5, 9, 12], 0), [3, 5, 9, 12])
        self.assertEqual(cr.resume_order([3, 5, 9, 12], 5), [9, 12, 3, 5])
        self.assertEqual(cr.resume_order([3, 5, 9, 12], 99), [3, 5, 9, 12])
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "c")
            self.assertEqual(cr.read_cursor(path), 0)
            cr.write_cursor(path, 4711)
            self.assertEqual(cr.read_cursor(path), 4711)
            Path(path).write_text("junk")
            self.assertEqual(cr.read_cursor(path), 0)

    def test_transient(self):
        self.assertTrue(cr.transient(sd.RateLimited("x")))
        self.assertTrue(cr.transient(sd.Doubt("x", 502)))
        self.assertTrue(cr.transient(sd.Doubt("x", None)))
        self.assertFalse(cr.transient(sd.Doubt("x", 404)))
        self.assertFalse(cr.transient(sd.Doubt("cannot read the files from git")))


class WorkflowTest(unittest.TestCase):
    def test_time_limits_and_cache(self):
        text = (ROOT / ".github" / "workflows" / "close-rejected.yml").read_text()
        job = int(re.search(r"^    timeout-minutes: (\d+)", text, re.M).group(1))
        step = int(re.search(r"^        timeout-minutes: (\d+)", text, re.M).group(1))
        run = int(re.search(r'RUN_SECONDS: "(\d+)"', text).group(1))
        self.assertEqual(run, cr.RUN_SECONDS)
        self.assertLess(run / 60 + 5, step)       # the pull request in hand after the time bound
        self.assertLess(step + 8, job)            # clone before, cache save and artifact after
        self.assertEqual(text.count("close-cursor.tsv"), 4)   # restored, passed, saved (and in the save condition)
        self.assertIn("--cursor close-cursor.tsv", text)


if __name__ == "__main__":
    unittest.main(verbosity=1)
