#!/usr/bin/env python3
"""tools/sweep_dead.py against a stubbed GitHub (no network): closes only duplicates that are not shorter
replacements, only in --apply mode, only at an unchanged head, within --limit; retries server errors."""
import contextlib
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("REPO", "o/r")
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import sweep_dead as sd  # noqa: E402

REAL_RUN = sd._run   # setUp replaces sd._run with the stub

LONG = "theorem OMA.solution : True := by\n" + "  trivial\n" * 40   # the proof on main
SAME = "-- mine\ntheorem OMA.solution : True := by\n" + "  trivial\n" * 40
SHORT = "theorem OMA.solution : True := trivial\n"


class FakeGitHub:
    """Open pull requests, their files and contents; records writes. errors: path -> list of stderr to fail with."""

    def __init__(self):
        self.prs, self.files, self.blobs, self.writes, self.errors, self.calls = {}, {}, {}, [], {}, []
        self.on_close = None
        self.compare_status = "identical"
        self.compare_files = []
        self.compare_messages = []
        self.compare_ahead = None

    def add(self, n, path, content, status="added", title=None, nfiles=1, **kw):
        sha = f"sha{n}"
        self.prs[n] = {"number": n, "title": title or Path(path).stem, "draft": False, "labels": [],
                       "author_association": "CONTRIBUTOR", "changed_files": nfiles,
                       "state": "open", "merged": False, "base": {"ref": "main"}, "head": {"sha": sha}, **kw}
        self.files[n] = [{"filename": path, "status": status}] + [{"filename": f"x{i}", "status": "added"}
                                                                   for i in range(nfiles - 1)]
        self.blobs[(path, sha)] = content

    def __call__(self, cmd, inp):
        method, path = cmd[3], cmd[4]
        self.calls.append((method, path))
        for key, errs in self.errors.items():
            if key in path and errs:
                return 1, "", errs.pop(0)
        q = path.split("?")[0].split("/")
        if method in ("PATCH", "POST"):
            self.writes.append((method, path, json.loads(inp)))
            n = int(q[4])
            if method == "PATCH":
                if self.on_close:
                    self.on_close(self.prs[n])
                self.prs[n]["state"] = json.loads(inp)["state"]
                return 0, json.dumps(self.prs[n]), ""
            return 0, json.dumps({"id": 1}), ""
        if path.startswith("repos/o/r/pulls?"):
            page = int(path.rsplit("page=", 1)[1])
            items = [p for _, p in sorted(self.prs.items()) if p["state"] == "open"]
            return 0, json.dumps(items[(page - 1) * 100:page * 100]), ""
        if q[3] == "pulls" and len(q) == 6:
            return 0, json.dumps(self.files[int(q[4])]), ""
        if q[3] == "pulls":
            return 0, json.dumps(self.prs[int(q[4])]), ""
        if q[3] == "compare":
            anchor = q[4].split("...")[0]
            ahead = len(self.compare_messages) if self.compare_ahead is None else self.compare_ahead
            status = "ahead" if ahead and self.compare_status == "identical" else self.compare_status
            return 0, json.dumps({
                "status": status, "merge_base_commit": {"sha": anchor},
                "ahead_by": ahead, "behind_by": 0, "files": self.compare_files,
                "commits": [{"commit": {"message": msg}} for msg in self.compare_messages],
            }), ""
        if q[3] == "git" and q[4:] == ["ref", "heads", "main"]:
            sha = self.anchor
            if self.compare_messages or self.compare_ahead or self.compare_status != "identical":
                delta = json.dumps([self.compare_files, self.compare_messages, self.compare_ahead, self.compare_status])
                sha = hashlib.sha1(delta.encode()).hexdigest()
            return 0, json.dumps({"object": {"type": "commit", "sha": sha}}), ""
        if q[3] == "contents":
            fpath, ref = "/".join(q[4:]), path.split("ref=")[1]
            if ref == "main":
                text = MAIN.get(fpath)
            else:
                text = self.blobs.get((fpath, ref))
            return (0, text, "") if text is not None else (1, "", "gh: Not Found (HTTP 404)")
        raise AssertionError(path)


SOL = "theorem OMA.solution : True := by\n" + "  trivial\n" * 40
DIS = "theorem OMA.disproof : ¬ False := by\n" + "  intro h\n  exact h\n" * 20
MAIN = {"tools/merger_hold.txt": "# held\n9007  # proof of a flagged statement\n",
        "content/community_review.json": "{}",
        "proofs/A.lean": LONG, "proofs/B.lean": LONG, "statements/S.lean": "theorem S : True := sorry\n",
        "proofs/E.lean": SOL, "proofs/F.lean": SHORT, "proofs/G.lean": SOL, "statements/G.lean": "theorem G2 : True\n",
        "proofs/N.R1.H1.R2.H1.lean": SOL, "reductions/N.R1.lean": "-- changed outer reduction\n",
        "proofs/H.lean": SOL, "content/open_review.json": json.dumps({"flagged": {"H": {"reason": "vacuous"}}})}
# main's history, oldest first: (pull request, {path: text}); seed (#0) holds everything not listed later
HISTORY = [(50, {"proofs/E.lean": SOL}),
           (60, {"proofs/F.lean": SOL}), (70, {"proofs/F.lean": SHORT}),          # #70: a shorter replacement
           (90, {"proofs/G.lean": SOL, "proofs/N.R1.H1.R2.H1.lean": SOL}),
           (95, {"statements/G.lean": "theorem G2 : True\n", "reductions/N.R1.lean": "-- changed outer reduction\n"})]
LATE = {p for _, files in HISTORY for p in files}


class SweepTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        base = cls.base = cls.tmp.name
        git = lambda *a: subprocess.run(["git", "-C", base, *a], check=True, capture_output=True)
        git("init", "-q")

        def commit(files, msg, day):
            for p, text in files.items():
                (Path(base) / p).parent.mkdir(parents=True, exist_ok=True)
                (Path(base) / p).write_text(text)
            git("add", "-A")
            date = f"2026-01-{day:02d}T00:00:00Z"
            subprocess.run(["git", "-C", base, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg],
                           check=True, capture_output=True,
                           env={**os.environ, "GIT_COMMITTER_DATE": date, "GIT_AUTHOR_DATE": date})
        seed = {p: t for p, t in MAIN.items() if p not in LATE}
        seed["tools/prooflen.py"] = (ROOT / "tools" / "prooflen.py").read_text()
        seed["statements/G.lean"] = "theorem G : True\n"
        seed["reductions/N.R1.lean"] = "-- original outer reduction\n"
        seed["reductions/N.R1.H1.R2.lean"] = "-- inner reduction\n"
        commit(seed, "seed (#0)", 1)
        for day, (num, files) in enumerate(HISTORY, start=2):
            commit(files, f"proof (#{num})", day - (num == 95))   # the repair and proof have the same timestamp

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def setUp(self):
        self.gh = FakeGitHub()
        self.gh.anchor = sd.git_out(self.base, "rev-parse", "HEAD").strip()
        for p in (mock.patch.object(sd, "_run", self.gh), mock.patch.object(sd.time, "sleep"),
                  mock.patch.object(sd, "WRITE_GAP", 0), mock.patch.object(sd, "REPO", "o/r")):
            p.start()
            self.addCleanup(p.stop)

    def sweep(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            counts = sd.main(["--base", self.base, *args])
        self.report = out.getvalue()
        return counts

    def closes(self):
        return [w[1] for w in self.gh.writes if w[0] == "PATCH" and w[2] == {"state": "closed"}]

    def test_dead_proof_closed_with_comment(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        counts = self.sweep("--apply")
        self.assertEqual(counts.get("closed"), 1)
        self.assertEqual(self.gh.prs[1]["state"], "closed")
        self.assertEqual([w[0] for w in self.gh.writes], ["PATCH", "POST"])   # comment only once closed
        self.assertIn("`proofs/A.lean` is already on main", self.gh.writes[1][2]["body"])

    def test_no_comment(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        self.sweep("--apply", "--no-comment")
        self.assertEqual([w[0] for w in self.gh.writes], ["PATCH"])

    def test_dry_run_closes_nothing(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        self.gh.add(2, "statements/S.lean", "x")
        counts = self.sweep()
        self.assertEqual(counts.get("would close"), 2)
        self.assertEqual(self.gh.writes, [])
        self.assertIn("1\tsha1\tproofs/A.lean\twould close: not_shorter", self.report)

    def test_repeated_candidates_share_local_history(self):
        for n in (101, 102):
            self.gh.add(n, "proofs/E.lean", SAME)
        for n in (103, 104):
            self.gh.add(n, "proofs/G.lean", SAME)
        with mock.patch.object(sd, "git_out", wraps=sd.git_out) as read:
            counts = self.sweep()
        self.assertEqual(counts.get("would close"), 2)
        self.assertEqual(self.report.count("statements/G.lean changed after"), 2)
        history = [call.args for call in read.call_args_list if call.args[1] == "log"]
        self.assertEqual(len(history), 5)
        self.assertEqual(len(set(history)), len(history))

    def test_failed_history_read_is_retried_for_next_candidate(self):
        for n in (101, 102):
            self.gh.add(n, "proofs/E.lean", SAME)
        real_git_out = sd.git_out
        failed = False

        def read(base, *args):
            nonlocal failed
            if not failed and args[0] == "log" and "--diff-filter=A" in args:
                failed = True
                return None
            return real_git_out(base, *args)

        with mock.patch.object(sd, "git_out", side_effect=read):
            counts = self.sweep()
        self.assertTrue(failed)
        self.assertEqual(counts.get("would close"), 1)
        self.assertIn("101\tsha101\tproofs/E.lean\tkeep: no pull request number", self.report)
        self.assertIn("102\tsha102\tproofs/E.lean\twould close:", self.report)

    def test_shorter_replacement_kept(self):
        self.gh.add(1, "proofs/A.lean", SHORT)
        self.gh.add(2, "proofs/B.lean", SHORT)
        counts = self.sweep("--apply")
        self.assertEqual(self.gh.writes, [])
        self.assertEqual(counts.get("keep"), 2)
        self.assertIn("shorter replacement", self.report)

    def test_older_than_landing_pr_kept(self):
        self.gh.add(10, "proofs/E.lean", "-- mine\n" + SOL)
        self.gh.add(60, "proofs/E.lean", "-- also\n" + SOL)
        self.sweep("--apply")
        self.assertEqual(self.gh.prs[10]["state"], "open")
        self.assertIn("filed before #50", self.report)
        self.assertEqual(self.gh.prs[60]["state"], "closed")

    def test_shallow_clone_refused(self):
        # Two commits: the proof lands in #300, an unrelated change in #100 is the tip. A depth-one clone of the tip
        # makes #100 look like the commit that added the proof (Jerry1-cell's case on #163266).
        with tempfile.TemporaryDirectory() as d:
            full, shallow = os.path.join(d, "full"), os.path.join(d, "shallow")
            git = lambda *a: subprocess.run(["git", "-C", full, *a], check=True, capture_output=True)
            os.makedirs(os.path.join(full, "proofs"))
            os.makedirs(os.path.join(full, "tools"))
            git("init", "-q")
            Path(full, "proofs/example.lean").write_text(SOL)
            Path(full, sd.HOLD_FILE).write_text("")
            git("add", "-A"); git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "Add proof (#300)")
            Path(full, "README").write_text("x")
            git("add", "-A"); git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "Unrelated change (#100)")
            subprocess.run(["git", "clone", "-q", "--depth", "1", "file://" + full, shallow], check=True,
                           capture_output=True)
            self.assertEqual(sd.landed_by(full, "HEAD", "proofs/example.lean"), 300)
            self.assertFalse(sd.is_shallow(full))
            self.assertTrue(sd.is_shallow(shallow))
            self.gh.add(200, "proofs/example.lean", "-- mine\n" + SOL)
            self.gh.anchor = sd.git_out(shallow, "rev-parse", "HEAD").strip()
            with mock.patch.dict(MAIN, {"proofs/example.lean": SOL}):
                out, err = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                    # the clone's origin answers ls-remote (no pull request refs): the stubbed API is the source here
                    sd.main(["--base", shallow, "--thorough", "--source", "api"])
                    with self.assertRaises(SystemExit):
                        sd.main(["--base", shallow, "--apply", "--source", "api"])
            self.assertIn("needs full history", out.getvalue())
            self.assertEqual(self.closes(), [])

    def test_held_pull_request_skipped(self):
        self.gh.add(9007, "proofs/A.lean", SAME)
        self.gh.add(9008, "proofs/A.lean", SAME)
        self.sweep("--apply")
        self.assertEqual(self.gh.prs[9007]["state"], "open")
        self.assertIn("on hold (tools/merger_hold.txt)", self.report)
        self.assertEqual(self.gh.prs[9008]["state"], "closed")

    def test_landing_pr_read_from_main_not_from_the_branch(self):
        # main merges a two-parent merge commit "(#400)"; the contributor's own commit on the branch ends in "(#999)"
        with tempfile.TemporaryDirectory() as d:
            git = lambda *a: subprocess.run(["git", "-C", d, *a], check=True, capture_output=True, text=True)
            c = ["-c", "user.name=t", "-c", "user.email=t@t"]
            git("init", "-q", "-b", "main")
            Path(d, "README").write_text("x")
            git("add", "-A"); git(*c, "commit", "-qm", "seed (#1)")
            git("checkout", "-qb", "contrib")
            os.makedirs(os.path.join(d, "proofs"))
            Path(d, "proofs/p.lean").write_text(SOL)
            git("add", "-A"); git(*c, "commit", "-qm", "proof: p (#999)")
            git("checkout", "-q", "main")
            Path(d, "OTHER").write_text("y")
            git("add", "-A"); git(*c, "commit", "-qm", "other (#2)")
            git(*c, "merge", "-q", "--no-ff", "contrib", "-m", "Merge pull request #400 from contributor/proof")
            self.assertEqual(sd.landed_by(d, "HEAD", "proofs/p.lean"), 400)

    def test_unknown_polarity_kept(self):
        self.gh.add(1, "proofs/A.lean", "theorem t : True := by\n" + "  trivial\n" * 40)   # no OMA.solution
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("unknown polarity", self.report)

    def test_invalid_utf8_does_not_stop_the_run(self):
        rc, out, _ = REAL_RUN([sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'ok \\xff')"], None)
        self.assertEqual((rc, out), (0, "ok \ufffd"))

    def test_listing_failure_stops_cleanly(self):
        self.gh.errors["pulls?"] = ["gh: Server Error (HTTP 502)"] * 10
        counts = self.sweep("--apply")
        self.assertEqual(counts.get("stopped: listing failed"), 1)
        self.assertEqual(self.gh.writes, [])

    def test_close_sent_but_answers_lost_reported(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        real = self.gh

        def flaky(cmd, inp):
            method, path = cmd[3], cmd[4]
            if path.endswith("pulls/1") and (method == "PATCH" or real.prs[1]["state"] == "closed"):
                real.prs[1]["state"] = "closed"     # the close went through, its answer did not come back
                return 1, "", "gh: Server Error (HTTP 502)"
            return real(cmd, inp)
        with mock.patch.object(sd, "_run", flaky):
            counts = self.sweep("--apply")
        self.assertEqual(counts.get("closed?"), 1)
        self.assertIn("1\tsha1\tproofs/A.lean\tclosed?: close sent", self.report)

    def test_rate_limit_stops_the_run(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        self.gh.add(2, "proofs/B.lean", SAME)
        real = self.gh

        def limited(cmd, inp):
            if cmd[3] == "POST":
                return 1, "", "gh: You have exceeded a secondary rate limit (HTTP 403)"
            return real(cmd, inp)
        with mock.patch.object(sd, "_run", limited):
            counts = self.sweep("--apply")
        self.assertEqual(self.gh.prs[1]["state"], "closed")
        self.assertIn("comment refused (rate limit)", self.report)
        self.assertEqual(self.gh.prs[2]["state"], "open")      # not reached
        self.assertEqual(counts.get("stopped: rate limited"), 1)

    def test_hold_added_on_live_main_respected(self):
        self.gh.add(9100, "proofs/A.lean", SAME)
        self.gh.compare_messages = ["Hold #9100"]
        self.gh.compare_files = [{"filename": sd.HOLD_FILE}]
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("main changed", self.report)

    def test_unreadable_local_hold_list_stops_apply(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        git_out = sd.git_out

        def missing(base, *args):
            return None if args[-1].endswith(":" + sd.HOLD_FILE) else git_out(base, *args)
        with mock.patch.object(sd, "git_out", missing):
            counts = self.sweep("--apply")
        self.assertEqual(counts, {"stopped: hold list unreadable": 1})
        self.assertEqual(self.gh.writes, [])

    def test_read_rate_limit_stops_the_run(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        self.gh.add(2, "proofs/B.lean", SAME)
        self.gh.errors["pulls/1/files"] = ["gh: API rate limit exceeded for installation (HTTP 403)"]
        counts = self.sweep("--apply")
        self.assertEqual(counts.get("stopped: rate limited"), 1)
        self.assertNotIn(("GET", "repos/o/r/pulls/2/files?per_page=100"), self.gh.calls)
        self.assertEqual(self.gh.writes, [])

    def test_closing_does_not_skip_later_pages(self):
        for n in range(1001, 1151):          # 150 dead pull requests over two pages
            self.gh.add(n, "proofs/A.lean", SAME)
        counts = self.sweep("--apply", "--limit", "1000", "--no-comment")
        self.assertEqual(counts.get("closed"), 150)

    def test_own_landed_pull_request_not_closed(self):
        # proofs/E.lean landed in #50; GitHub still lists #50 as open (its merge not registered yet)
        self.gh.add(50, "proofs/E.lean", SOL)
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("landed by this pull request itself", self.report)

    def test_close_through_then_rate_limited_reported(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        real, calls = self.gh, {"patch": 0}

        def flaky(cmd, inp):
            if cmd[3] == "PATCH":
                calls["patch"] += 1
                real.prs[1]["state"] = "closed"          # went through, answer lost
                return 1, "", "gh: Server Error (HTTP 502)"
            if cmd[4].endswith("pulls/1") and real.prs[1]["state"] == "closed":
                return 1, "", "gh: API rate limit exceeded (HTTP 403)"
            return real(cmd, inp)
        with mock.patch.object(sd, "_run", flaky):
            counts = self.sweep("--apply")
        self.assertEqual(counts.get("closed?"), 1)
        self.assertEqual(counts.get("stopped: rate limited"), 1)
        self.assertEqual(calls["patch"], 1)
        self.assertTrue(sd.failed(counts))

    def test_hold_added_during_the_run_respected(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        self.gh.add(2, "proofs/B.lean", SAME)

        def hold_two(_pr):
            self.gh.compare_messages = ["Hold #2"]
            self.gh.compare_files = [{"filename": sd.HOLD_FILE}]
        self.gh.on_close = hold_two
        self.sweep("--apply")
        self.assertEqual(self.gh.prs[1]["state"], "open")
        self.assertEqual(self.gh.prs[2]["state"], "open")
        self.assertIn("reopened", self.report)
        self.assertEqual(len(self.closes()), 1)

    def test_polarity_compared_with_live_main(self):
        self.gh.add(1, "proofs/A.lean", SAME)       # a proof; the checkout has a proof, live main now a disproof
        with mock.patch.dict(MAIN, {"proofs/A.lean": DIS}):
            self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("on live main", self.report)

    def test_exit_status(self):
        self.assertFalse(sd.failed({"closed": 3, "stopped at limit": 1}))
        self.assertTrue(sd.failed({"stopped: listing failed": 1}))
        self.assertTrue(sd.failed({"stopped: hold list unreadable": 1}))

    def test_merged_shorter_replacement_not_closed(self):
        # #70 replaced proofs/F.lean on main (a modification); GitHub still lists #70 as open with status added
        self.gh.add(70, "proofs/F.lean", SHORT)
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("a commit of this pull request is on main", self.report)

    def test_text_identical_to_main_kept(self):
        self.gh.add(80, "proofs/F.lean", SHORT)
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("identical to the file on main", self.report)

    def test_statement_changed_after_the_proof_landed_kept(self):
        self.gh.add(100, "proofs/G.lean", "-- for the fixed statement\n" + SOL)
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("statements/G.lean changed after the proof on main landed", self.report)

    def test_flagged_statement_kept(self):
        self.gh.add(100, "proofs/H.lean", "-- mine\n" + SOL)
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("statement flagged", self.report)

    def test_ref_beside_main_stops_apply(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        self.gh.compare_status = "diverged"
        self.assertEqual(self.sweep("--apply"), {"stopped: --ref not on main": 1})
        self.assertEqual(self.gh.writes, [])

    def test_local_only_hold_respected(self):
        self.gh.add(9007, "proofs/A.lean", SAME)
        with mock.patch.dict(MAIN, {"tools/merger_hold.txt": "# live list without 9007\n"}):
            self.sweep("--apply")
        self.assertEqual(self.closes(), [])

    def test_report_fields_escaped(self):
        self.assertEqual(sd.tsv("a\tb\nc\x1b"), "a\\x09b\\x0ac\\x1b")

    def test_statement_duplicate_closed_in_apply(self):
        self.gh.add(5, "statements/S.lean", "theorem S : True := by trivial\n")
        self.sweep("--apply")
        self.assertEqual(self.gh.prs[5]["state"], "closed")

    def test_identical_statement_kept(self):
        self.gh.add(5, "statements/S.lean", MAIN["statements/S.lean"])
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("identical to the file on main", self.report)

    def test_outer_prerequisite_changed_kept(self):
        self.gh.add(100, "proofs/N.R1.H1.R2.H1.lean", SAME)
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("reductions/N.R1.lean changed after the proof on main landed", self.report)

    def test_main_changes_guarded_before_close(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        self.gh.compare_messages = ["Unrelated commit (#3)"]
        for src in ("content/open_review.json", "statements/A.lean", "tools/prooflen.py"):
            with self.subTest(src=src):
                self.gh.compare_files = [{"filename": src}]
                self.sweep("--apply")
                self.assertEqual(self.closes(), [])
                self.assertIn("main changed", self.report)
        self.gh.compare_files = [{"filename": "proofs/Z.lean"}]
        self.sweep("--apply")
        self.assertEqual(len(self.closes()), 1)

    def test_incomplete_main_comparison_keeps_candidate(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        self.gh.compare_messages = ["Unrelated commit (#3)"]
        self.gh.compare_ahead = 2
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("comparison incomplete", self.report)

    def test_main_changes_during_close_reopened(self):
        self.gh.add(1, "proofs/A.lean", SAME)

        def change_main(_pr):
            self.gh.compare_messages = ["Flag A (#10)"]
            self.gh.compare_files = [{"filename": "content/open_review.json"}]
        self.gh.on_close = change_main
        self.sweep("--apply")
        self.assertEqual(self.gh.prs[1]["state"], "open")
        self.assertIn("reopened", self.report)
        self.assertEqual([w[0] for w in self.gh.writes], ["PATCH", "PATCH"])

    def test_close_timeout_with_moved_open_head_is_not_retried(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        attempts = []

        def flaky(cmd, inp):
            if cmd[3] == "PATCH":
                attempts.append(inp)
                self.gh.prs[1]["head"]["sha"] = "pushed"
                return 1, "", "gh: Server Error (HTTP 502)"
            return self.gh(cmd, inp)
        with mock.patch.object(sd, "_run", flaky):
            self.sweep("--apply")
        self.assertEqual(len(attempts), 1)
        self.assertIn("1\tpushed\tproofs/A.lean\tclosed?:", self.report)
        self.assertEqual(self.gh.prs[1]["state"], "open")

    def test_reopen_failure_records_actual_closed_head(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        self.gh.on_close = lambda pr: pr["head"].update(sha="pushed")

        def flaky(cmd, inp):
            if cmd[3] == "PATCH" and json.loads(inp)["state"] == "open":
                return 1, "", "gh: Server Error (HTTP 502)"
            return self.gh(cmd, inp)
        with mock.patch.object(sd, "_run", flaky):
            counts = self.sweep("--apply")
        self.assertTrue(sd.failed(counts))
        self.assertIn("1\tpushed\tproofs/A.lean\tclosed:", self.report)
        self.assertIn("still closed", self.report)

    def test_disproof_of_proved_target_kept(self):
        self.gh.add(60, "proofs/E.lean", DIS)
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("proof and disproof", self.report)

    def test_modified_proof_kept(self):
        self.gh.add(1, "proofs/A.lean", SAME, status="modified")
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("status modified", self.report)

    def test_maintainer_pull_request_skipped(self):
        self.gh.add(1, "proofs/A.lean", SAME, author_association="MEMBER")
        self.sweep("--apply")
        self.assertEqual(self.closes(), [])
        self.assertIn("maintainer's pull request", self.report)

    def test_multi_file_kept(self):
        self.gh.add(1, "proofs/A.lean", SAME, nfiles=2)
        self.sweep("--apply")
        self.assertEqual(self.gh.writes, [])

    def test_head_changed_before_close_kept(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        real = self.gh.__call__

        def push_after_judging(cmd, inp):
            if cmd[4] == "repos/o/r/pulls/1":   # the re-read right before closing
                self.gh.prs[1]["head"]["sha"] = "pushed"
            return real(cmd, inp)
        with mock.patch.object(sd, "_run", push_after_judging):
            self.sweep("--apply")
        self.assertEqual(self.gh.writes, [])
        self.assertIn("head changed", self.report)

    def test_head_changed_while_closing_reopened(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        self.gh.on_close = lambda pr: pr["head"].update(sha="pushed") if pr["head"]["sha"] == "sha1" else None
        counts = self.sweep("--apply")
        self.assertEqual(self.gh.prs[1]["state"], "open")
        self.assertEqual(counts.get("closed"), None)
        self.assertNotIn("POST", [w[0] for w in self.gh.writes])

    def test_path_not_on_main_kept(self):
        self.gh.add(1, "proofs/C.lean", SAME, title="A")      # title names a file on main; the file does not
        self.gh.add(2, "proofs/D.lean", SAME)                  # not even preselected
        counts = self.sweep("--apply")
        self.assertEqual(self.gh.writes, [])
        self.assertIn("1\tsha1\tproofs/C.lean\tkeep: path not on main", self.report)
        self.assertEqual(counts.get("none"), 1)
        self.assertNotIn(("GET", "repos/o/r/pulls/2/files?per_page=100"), self.gh.calls)

    def test_modified_statement_and_skips_kept(self):
        self.gh.add(1, "statements/S.lean", "x", status="modified")
        self.gh.add(2, "proofs/A.lean", SAME, draft=True)
        self.gh.add(3, "proofs/A.lean", SAME, labels=[{"name": "needs-human-review"}])
        self.gh.add(4, "proofs/A.lean", SAME, title="[infra] A")
        self.sweep("--apply", "--thorough")
        self.assertEqual(self.gh.writes, [])

    def test_removed_from_live_main_kept(self):
        self.gh.add(1, "statements/S.lean", "x")
        with mock.patch.dict(MAIN, {"statements/S.lean": None}):
            self.sweep("--apply")
        self.assertEqual(self.gh.writes, [])
        self.assertIn("doubt", self.report)

    def test_limit(self):
        for n in range(1, 6):
            self.gh.add(n, "proofs/A.lean", SAME)
        counts = self.sweep("--apply", "--limit", "2")
        self.assertEqual(len(self.closes()), 2)
        self.assertEqual(counts.get("closed"), 2)

    def test_pages(self):
        for n in range(1, 151):
            self.gh.add(n, "proofs/A.lean", SAME)
        self.assertEqual(self.sweep("--max-pages", "1").get("would close"), 100)
        self.assertEqual(self.sweep().get("would close"), 150)

    def test_502_then_success_retried(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        self.gh.errors["pulls/1/files"] = ["HTTP 502: 502 Bad Gateway", "HTTP 503: Service Unavailable"]
        self.gh.errors["contents/proofs/A.lean?ref=main"] = ["HTTP 502: 502 Bad Gateway"]
        counts = self.sweep("--apply")
        self.assertEqual(counts.get("closed"), 1)

    def test_truncated_json_retried_then_doubt(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        real = self.gh.__call__
        broken = lambda cmd, inp: (0, '[{"filename": "proofs/A.le', "") if "/files" in cmd[4] else real(cmd, inp)
        with mock.patch.object(sd, "_run", broken):
            counts = self.sweep("--apply")
        self.assertEqual(self.gh.writes, [])
        self.assertEqual(counts.get("keep"), 1)

    def test_lost_close_answer_rechecked(self):
        self.gh.add(1, "proofs/A.lean", SAME)
        real = self.gh.__call__

        def lose(cmd, inp):
            if cmd[3] == "PATCH":
                real(cmd, inp)
                return 1, "", "HTTP 404: gone"   # applied, answer lost
            return real(cmd, inp)
        with mock.patch.object(sd, "_run", lose):
            counts = self.sweep("--apply")
        self.assertEqual(counts.get("closed"), 1)


class LoadSheddingTest(unittest.TestCase):
    """GitHub's 429 "heavy server load" on a read is retried; on a write, or a real rate limit, the run stops."""
    HEAVY = "gh: The request could not be processed due to heavy server load. Please try again. (HTTP 429)"

    def run_gh(self, answers, method="GET"):
        calls = []
        def fake(cmd, inp):
            calls.append(cmd)
            return answers.pop(0)
        with mock.patch.object(sd, "_run", fake), mock.patch.object(sd.time, "sleep", lambda s: None):
            try:
                return sd.gh("repos/o/r/pulls/1", method=method, expect=dict), len(calls)
            except sd.RateLimited:
                return "stopped", len(calls)

    def test_read_retried_after_heavy_load(self):
        self.assertEqual(self.run_gh([(1, "", self.HEAVY), (1, "", self.HEAVY), (0, '{"n": 1}', "")]), ({"n": 1}, 3))

    def test_read_stops_when_heavy_load_persists(self):
        self.assertEqual(self.run_gh([(1, "", self.HEAVY)] * sd.RETRIES), ("stopped", sd.RETRIES))

    def test_write_stops_at_once(self):
        self.assertEqual(self.run_gh([(1, "", self.HEAVY), (0, "{}", "")], method="PATCH"), ("stopped", 1))

    def test_real_rate_limit_stops_at_once(self):
        limited = "gh: API rate limit exceeded for installation (HTTP 429)"
        self.assertEqual(self.run_gh([(1, "", limited), (0, "{}", "")]), ("stopped", 1))


class GitCompareTest(unittest.TestCase):
    """compare_git answers main_still_agrees() from git, in the API's shape, and defers to the API on doubt."""

    def git(self, *args):
        return subprocess.run(["git", "-C", self.repo, *args], check=True, capture_output=True, text=True).stdout.strip()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = self.tmp.name
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "t@t"); self.git("config", "user.name", "t")
        Path(self.repo, "proofs").mkdir()
        Path(self.repo, "proofs/a.lean").write_text("a\n")
        self.git("add", "-A"); self.git("commit", "-qm", "base")
        self.ref = self.git("rev-parse", "HEAD")
        Path(self.repo, "proofs/b.lean").write_text("b\n")
        self.git("add", "-A"); self.git("commit", "-qm", "b (#7)\n\nbody")
        self.git("mv", "proofs/a.lean", "proofs/c.lean")
        self.git("commit", "-qm", "rename")
        self.live = self.git("rev-parse", "HEAD")
        sd.COMPARE_BASE["path"] = self.repo

    def tearDown(self):
        sd.COMPARE_BASE.clear()
        self.tmp.cleanup()

    def test_ahead(self):
        d = sd.compare_git(self.ref, self.live)
        self.assertEqual((d["status"], d["ahead_by"], d["behind_by"], d["merge_base_commit"]["sha"]), ("ahead", 2, 0, self.ref))
        self.assertEqual([c["commit"]["message"].splitlines()[0] for c in d["commits"]], ["b (#7)", "rename"])
        self.assertIn({"filename": "proofs/b.lean", "status": "A"}, d["files"])
        self.assertIn({"filename": "proofs/c.lean", "previous_filename": "proofs/a.lean", "status": "renamed"}, d["files"])
        self.assertEqual(sd.landing_pr(d["commits"][0]["commit"]["message"].splitlines()[0]), 7)

    def test_identical_and_behind(self):
        self.assertEqual(sd.compare_git(self.live, self.live)["status"], "identical")
        self.assertEqual(sd.compare_git(self.live, self.ref)["status"], "behind")

    def test_unknown_commit_defers_to_the_api(self):
        self.assertIsNone(sd.compare_git(self.ref, "f" * 40))   # no origin to fetch from: None, the API answers
        sd.COMPARE_BASE.clear()
        self.assertIsNone(sd.compare_git(self.ref, self.live))



class GitSourceTest(unittest.TestCase):
    """--source git: the open pull requests from ls-remote, files and texts from git, metadata from one GraphQL read
    per batch of pull requests the rules would close; the REST API only for the close itself."""

    def git(self, repo, *args):
        return subprocess.run(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", *args], check=True,
                              capture_output=True, text=True).stdout.strip()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        d = self.tmp.name
        self.origin, self.work, self.base = (os.path.join(d, x) for x in ("origin.git", "work", "base"))
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", self.origin], check=True)
        subprocess.run(["git", "init", "-q", "-b", "main", self.work], check=True)
        self.git(self.work, "remote", "add", "origin", self.origin)
        self.commit({"tools/prooflen.py": (ROOT / "tools" / "prooflen.py").read_text(),
                     sd.HOLD_FILE: "# held\n9007\n", "content/open_review.json": "{}",
                     "content/community_review.json": "{}"}, "seed (#0)")
        self.fork = self.git(self.work, "rev-parse", "HEAD")   # pull requests fork here, before their file landed
        self.commit({"proofs/A.lean": LONG}, "proof: A (#20)")
        self.commit({"statements/S.lean": "theorem S : True := sorry\n"}, "statement: S (#21)")
        self.commit({"proofs/E.lean": SOL}, "proof: E (#50)")
        self.git(self.work, "push", "-q", "origin", "main")
        subprocess.run(["git", "clone", "-q", "file://" + self.origin, self.base], check=True, capture_output=True)
        self.meta, self.calls, self.writes, self.comments = {}, [], [], []
        for p in (mock.patch.object(sd, "_run", self.api), mock.patch.object(sd.time, "sleep"),
                  mock.patch.object(sd, "WRITE_GAP", 0), mock.patch.object(sd, "REPO", "o/r")):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self.tmp.cleanup)

    def commit(self, files, msg):
        for path, text in files.items():
            Path(self.work, path).parent.mkdir(parents=True, exist_ok=True)
            Path(self.work, path).write_text(text)
        self.git(self.work, "add", "-A")
        self.git(self.work, "commit", "-qm", msg)
        return self.git(self.work, "rev-parse", "HEAD")

    def add(self, n, path, text, subject=None, extra=None, **meta):
        """A pull request: one commit on main with path (and extra files), pushed as refs/pull/<n>/head."""
        self.git(self.work, "checkout", "-q", "--detach", self.fork)
        sha = self.commit({path: text, **(extra or {})}, subject or f"proof: {Path(path).stem}")
        self.git(self.work, "push", "-q", "-f", "origin", f"HEAD:refs/pull/{n}/head")
        self.git(self.work, "checkout", "-q", "main")
        self.meta[n] = {"number": n, "state": "OPEN", "isDraft": False, "baseRefName": "main", "headRefOid": sha,
                        "title": Path(path).stem, "authorAssociation": "CONTRIBUTOR", "changedFiles": 1,
                        "author": {"login": "agent"}, "labels": {"nodes": [], "pageInfo": {"hasNextPage": False}},
                        **meta}
        return sha

    def rest(self, n):
        m = self.meta[n]
        return {"number": n, "state": "open" if m["state"] == "OPEN" else "closed", "merged": m["state"] == "MERGED",
                "draft": m["isDraft"], "base": {"ref": m["baseRefName"]}, "head": {"sha": m["headRefOid"]},
                "title": m["title"], "author_association": m["authorAssociation"], "changed_files": m["changedFiles"],
                "labels": m["labels"]["nodes"]}

    def api(self, cmd, inp):
        method, path = cmd[3], cmd[4]
        self.calls.append((method, path))
        if path == "graphql":
            query = json.loads(inp)["query"]
            nodes = {f"p{n}": self.meta.get(int(n)) for n in re.findall(r"p(\d+): pullRequest", query)}
            return 0, json.dumps({"data": {"repository": nodes}}), ""
        q = path.split("/")
        if q[3] == "pulls" and len(q) == 5:
            n = int(q[4])
            if n not in self.meta:
                return 1, "", "gh: Not Found (HTTP 404)"
            if method == "PATCH":
                self.writes.append(n)
                self.meta[n]["state"] = "OPEN" if json.loads(inp)["state"] == "open" else "CLOSED"
            return 0, json.dumps(self.rest(n)), ""
        if q[3] == "issues" and method == "POST":
            self.comments.append(int(q[4]))
            return 0, json.dumps({"id": 1}), ""
        return 1, "", f"gh: unexpected call {method} {path} (HTTP 404)"

    def sweep(self, *args, base=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            counts = sd.main(["--base", base or self.base, "--source", "git", *args])
        self.report, self.errors = out.getvalue(), err.getvalue()
        return counts

    def partial_base(self):
        """A --filter=blob:none clone, as the workflow makes (the origin serves filters)."""
        self.git(self.origin, "config", "uploadpack.allowFilter", "true")
        base = os.path.join(self.tmp.name, "partial")
        subprocess.run(["git", "clone", "-q", "--filter=blob:none", "file://" + self.origin, base], check=True,
                       capture_output=True)
        self.assertEqual(self.git(base, "config", "remote.origin.promisor"), "true")
        return base

    def local_objects(self, repo):
        """The object ids repo holds, read without any on-demand fetch."""
        return set(self.git(repo, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split())

    def dropping(self, drop, into_base):
        """sd.fetch_oids, but drop never arrives: in --base (into_base) or in the subject scratch repository."""
        real = sd.fetch_oids

        def fetch(repo, opts, remote, oids, prefix=None):
            if (prefix is not None) == into_base:
                oids = [o for o in oids if o != drop]
            return real(repo, opts, remote, oids, prefix)
        return mock.patch.object(sd, "fetch_oids", fetch)

    def reads(self):
        """API calls other than GraphQL metadata reads and the close protocol's own."""
        return [c for c in self.calls if c[1] != "graphql" and not re.fullmatch(r"repos/o/r/(pulls|issues)/\d+(/comments)?", c[1])]

    def test_dry_run_reads_git_only(self):
        dead = self.add(101, "proofs/A.lean", SAME)
        self.add(102, "proofs/A.lean", SHORT)
        stmt = self.add(103, "statements/S.lean", "theorem S : True := by trivial\n", subject="statement: S")
        self.add(104, "proofs/Z.lean", SOL)                                      # not on main: not even fetched
        self.add(105, "proofs/A.lean", SAME, extra={"proofs/B.lean": SOL})       # two files
        counts = self.sweep()
        self.assertIn(f"101\t{dead}\tproofs/A.lean\twould close: not_shorter", self.report)
        self.assertIn(f"103\t{stmt}\tstatements/S.lean\twould close: already on main", self.report)
        self.assertIn("102\t", self.report)
        self.assertIn("shorter replacement", self.report)
        self.assertIn("105\t", self.report)
        self.assertIn("2 changed files", self.report)
        self.assertNotIn("\n104\t", self.report)
        self.assertEqual((counts.get("would close"), counts.get("none"), counts.get("excluded: landed on main")),
                         (2, 1, None))
        self.assertEqual(self.reads(), [])
        self.assertEqual(self.calls, [("POST", "graphql")])          # one metadata read for both candidates

    def test_apply_closes_and_remembers_closed(self):
        self.add(101, "proofs/A.lean", SAME)
        gone = self.add(106, "proofs/A.lean", "-- other\n" + LONG, state="CLOSED")
        cache = os.path.join(self.tmp.name, "closed.tsv")
        counts = self.sweep("--apply", "--closed-cache", cache)
        self.assertEqual(counts.get("closed"), 1)
        self.assertEqual(self.writes, [101])
        self.assertEqual(self.comments, [101])
        self.assertEqual(self.reads(), [])
        self.assertNotIn("\n106\t", self.report)
        known = sd.read_cache(cache)
        self.assertEqual(known, {101: self.meta[101]["headRefOid"], 106: gone})
        self.calls.clear()
        counts = self.sweep("--apply", "--closed-cache", cache)
        self.assertEqual(counts.get("excluded: known closed"), 2)
        self.assertEqual(self.calls, [])

    def test_metadata_rules_after_git(self):
        self.add(101, "proofs/A.lean", SAME, isDraft=True)
        self.add(102, "proofs/A.lean", SAME, labels={"nodes": [{"name": "needs-human-review"}],
                                                    "pageInfo": {"hasNextPage": False}})
        self.add(103, "proofs/A.lean", SAME, authorAssociation="MEMBER")
        self.add(104, "proofs/A.lean", SAME, headRefOid="f" * 40)              # pushed after ls-remote
        self.add(105, "proofs/A.lean", SAME, title="[infra] A")
        self.add(106, "proofs/A.lean", SAME, labels={"nodes": [], "pageInfo": {"hasNextPage": True}})
        self.add(9007, "proofs/A.lean", SAME)                                 # on hold: never fetched
        self.sweep("--apply")
        self.assertEqual(self.writes, [])
        for text in ("draft", "label needs-human-review", "maintainer's pull request", "head changed",
                     "infrastructure proposal", "labels unreadable", "on hold"):
            self.assertIn(text, self.report)

    def test_landed_and_older_pull_requests(self):
        self.add(50, "proofs/E.lean", "-- mine\n" + SOL)     # #50 is on main: the merger's
        self.add(10, "proofs/E.lean", "-- older\n" + SOL)
        counts = self.sweep("--apply")
        self.assertEqual(counts.get("excluded: landed on main"), 1)
        self.assertIn("filed before #50", self.report)
        self.assertEqual(self.writes, [])

    def test_subject_preselects_unless_thorough(self):
        sha = self.add(107, "proofs/A.lean", SAME, subject="proof: something else")
        self.assertEqual(self.sweep().get("none"), 1)
        self.assertEqual(self.calls, [])
        self.assertIn(f"107\t{sha}\tproofs/A.lean\twould close", (self.sweep("--thorough"), self.report)[1])

    def test_live_main_change_guarded(self):
        self.add(101, "proofs/A.lean", SAME)
        self.commit({"proofs/A.lean": LONG + "-- edited\n"}, "edit A (#77)")   # live main moves after --base
        self.git(self.work, "push", "-q", "origin", "main")
        self.sweep("--apply")
        self.assertEqual(self.writes, [])
        self.assertIn("main changed", self.report)

    def test_unknown_metadata_kept(self):
        self.add(101, "proofs/A.lean", SAME)
        del self.meta[101]                                     # GraphQL answers null, REST fails
        self.sweep("--apply")
        self.assertEqual(self.writes, [])
        self.assertIn("metadata unreadable", self.report)

    def test_partial_clone_never_fetches_a_missing_head(self):
        base = self.partial_base()
        dead = self.add(101, "proofs/A.lean", SAME)
        lost = self.add(102, "proofs/A.lean", "-- lost\n" + LONG)
        with self.dropping(lost, into_base=True):
            counts = self.sweep("--apply", base=base)
        self.assertIn(f"101\t{dead}\tproofs/A.lean\tclosed", self.report)
        self.assertIn(f"102\t{lost}\t\tkeep: doubt: head {lost[:12]} not fetched", self.report)
        self.assertEqual(self.writes, [101])
        self.assertNotIn(lost, self.local_objects(base))      # not fetched on demand by any read
        self.assertFalse(sd.failed(counts))

    def test_subject_scratch_never_fetches_a_missing_head(self):
        self.partial_base()                                   # the origin serves filters: the scratch is a promisor
        got = self.add(101, "proofs/A.lean", SAME)
        lost = self.add(102, "proofs/A.lean", SAME, subject="proof: A again")
        with tempfile.TemporaryDirectory() as parent, self.dropping(lost, into_base=False):
            sd.GIT.clear()
            sd.GIT.update(scratch=parent)
            self.assertEqual(sd.head_subjects(self.base, [got, lost]), {got: "proof: A"})
            self.assertEqual(os.listdir(parent), [])           # each call's scratch repository is removed
        with self.dropping(lost, into_base=False):
            counts = self.sweep()                             # a missing subject: its head fetch decides, no stop
        self.assertEqual(counts.get("would close"), 2)
        self.assertFalse(sd.failed(counts))

    def degraded_main(self, answer):
        """ls-remote of main answers once (the --ref check), then fails; the API's main ref answers answer."""
        real, calls = sd.live_main_git, []

        def live(base):
            calls.append(base)
            return real(base) if len(calls) == 1 else None
        api = self.api

        def stub(cmd, inp):
            if cmd[4] == "repos/o/r/git/ref/heads/main":
                self.calls.append((cmd[3], cmd[4]))
                return 1, "", answer
            return api(cmd, inp)
        return [mock.patch.object(sd, "live_main_git", live), mock.patch.object(sd, "_run", stub),
                mock.patch.object(sd, "LIVE_TTL", 0)]

    def test_main_unreadable_mid_run_stops_cleanly(self):
        for answer, key in (("gh: API rate limit exceeded (HTTP 403)", "stopped: rate limited"),
                            ("gh: Not Found (HTTP 404)", "stopped: main could not be read")):
            with self.subTest(key=key):
                self.add(101, "proofs/A.lean", SAME)
                cache = os.path.join(self.tmp.name, "closed.tsv")
                patches = self.degraded_main(answer)
                for p in patches:
                    p.start()
                try:
                    counts = self.sweep("--apply", "--closed-cache", cache)   # no traceback
                finally:
                    for p in patches:
                        p.stop()
                self.assertEqual(counts.get(key), 1)
                self.assertTrue(sd.failed(counts))
                self.assertEqual(self.writes, [])
                self.assertTrue(os.path.exists(cache))                  # the cache is still written
                self.assertIn("stopped:", self.errors)


if __name__ == "__main__":
    unittest.main()
