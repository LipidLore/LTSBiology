import base64
import datetime as dt
import importlib.util
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("REPO", "o/r")
TOOLS = Path(__file__).resolve().parents[1] / "tools"
sys.path.insert(0, str(TOOLS))
spec = importlib.util.spec_from_file_location("review_vote", TOOLS / "review_vote.py")
rv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rv)

NOW = rv.pv.NOW


def iso(t):
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def issue(n, *, labeled=True, title=None, updated=None, created=None, pr=False):
    i = {"number": n, "title": title or f"Review: p-{n}", "labels": [{"name": rv.LABEL}] if labeled else [],
         "updated_at": iso(updated or NOW - dt.timedelta(hours=1)),
         "created_at": iso(created or NOW - dt.timedelta(days=3)), "user": {"login": "rep"}, "body": ""}
    if pr:
        i["pull_request"] = {}
    return i


class FakeApi:
    """Answers the two listing calls; records every other call."""

    def __init__(self, fresh, labeled):
        self.fresh, self.labeled, self.calls = fresh, labeled, []

    def __call__(self, path, method="GET", fields=None, paginate=False):
        self.calls.append((method, path, paginate))
        if path.startswith("search/issues"):
            return {"items": self.fresh}
        if path.startswith(f"repos/{rv.REPO}/issues?"):
            return self.labeled
        return None


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = os.path.join(self.tmp.name, "state.json")
        patches = [mock.patch.object(rv, "STATE_PATH", self.state), mock.patch.object(rv, "DRY", False),
                   mock.patch.object(rv, "WRITE_GAP", 0), mock.patch.object(rv.time, "sleep"),
                   mock.patch.object(rv.proposal_check, "known_catalogue", return_value=(set(), None)),
                   mock.patch.object(rv, "maintainer_reviewed", return_value={})]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        rv._writes.update(n=0, last=0.0, reserve=0)
        rv.PENDING.clear()

    def tearDown(self):
        self.tmp.cleanup()

    def run_main(self, fresh, labeled, process=None):
        fake = FakeApi(fresh, labeled)
        seen = []

        def proc(it, ids, reviewed):
            seen.append(it["number"])
            return process(it) if process else None
        with mock.patch.object(rv, "api", fake), mock.patch.object(rv, "process", proc):
            rv.main()
        return seen, fake

    def saved(self):
        return json.loads(Path(self.state).read_text())

    def put(self, st):
        Path(self.state).write_text(json.dumps(st))


class ListReports(Base):
    def test_labeled_set_comes_from_the_uncapped_issues_list(self):
        labeled = [issue(n) for n in range(1, 1301)] + [issue(5000, pr=True), issue(5001, title="Bug: x")]
        fake = FakeApi([issue(9000, labeled=False)], labeled)
        with mock.patch.object(rv, "api", fake):
            fresh, lab = rv.list_reports()
        self.assertEqual([i["number"] for i in fresh], [9000])
        self.assertEqual(len(lab), 1300)  # past the 1,000 search cap; pull requests and other titles dropped
        lists = [c for c in fake.calls if c[1].startswith(f"repos/{rv.REPO}/issues?")]
        self.assertEqual(len(lists), 1)
        self.assertTrue(lists[0][2], "the issues list must be paginated")
        self.assertIn("labels=review-report", lists[0][1])
        searches = [c for c in fake.calls if c[1].startswith("search/")]
        self.assertTrue(all("-label" in urllib_unquote(c[1]) for c in searches), "search only for never-tallied reports")

    def test_search_error_is_retried_not_dropped(self):
        calls = {"n": 0}

        def flaky(path, method="GET", fields=None, paginate=False):
            if path.startswith("search/"):
                calls["n"] += 1
                if calls["n"] == 1:
                    raise RuntimeError("403 secondary rate limit")
                return {"items": [issue(7, labeled=False)]}
            return []
        with mock.patch.object(rv, "api", flaky), mock.patch.object(rv.time, "sleep"):
            fresh, _ = rv.list_reports()
        self.assertEqual([i["number"] for i in fresh], [7])


def urllib_unquote(s):
    import urllib.parse
    return urllib.parse.unquote(s)


class SkipUnchanged(Base):
    def test_unchanged_reports_are_skipped_on_the_next_pass(self):
        reports = [issue(1), issue(2), issue(3)]
        seen, _ = self.run_main([], reports)
        self.assertEqual(sorted(seen), [1, 2, 3])
        reports[1] = issue(2, updated=NOW - dt.timedelta(minutes=5))  # a new vote
        seen, _ = self.run_main([], reports)
        self.assertEqual(seen, [2])

    def test_report_is_read_again_when_its_24h_window_opens(self):
        created = NOW - dt.timedelta(hours=23)
        r = issue(1, created=created, updated=created)
        self.run_main([], [r])
        st = self.saved()
        self.assertIn("1", st)
        # same report, next pass after the window opened
        st["1"]["t"] = iso(created + dt.timedelta(hours=23, minutes=30))
        self.put(st)
        with mock.patch.object(rv.pv, "NOW", created + dt.timedelta(hours=24, minutes=1)):
            seen, _ = self.run_main([], [r])
        self.assertEqual(seen, [1])

    def test_revisit_after_revisit_hours(self):
        r = issue(1)
        self.run_main([], [r])
        st = self.saved()
        st["1"]["t"] = iso(NOW - dt.timedelta(hours=rv.REVISIT_HOURS + 1))
        self.put(st)
        seen, _ = self.run_main([], [r])
        self.assertEqual(seen, [1])

    def test_retry_and_errors_are_not_remembered(self):
        def p(it):
            if it["number"] == 1:
                return "retry"
            if it["number"] == 2:
                raise RuntimeError("boom")
        self.run_main([], [issue(1), issue(2), issue(3)], p)
        self.assertEqual(set(self.saved()), {"3"})

    def test_closed_reports_leave_the_state(self):
        self.run_main([], [issue(1), issue(2)])
        self.run_main([], [issue(2)])
        self.assertEqual(set(self.saved()), {"2"})

    def test_never_tallied_first_then_least_recently_processed(self):
        st = {"1": {"u": "x", "t": iso(NOW - dt.timedelta(hours=1))}, "2": {"u": "x", "t": iso(NOW - dt.timedelta(hours=3))}}
        self.put(st)
        seen, _ = self.run_main([issue(9, labeled=False)], [issue(1), issue(2), issue(3)])
        self.assertEqual(seen, [9, 3, 2, 1])

    def test_state_is_saved_during_the_pass(self):
        """A pass killed by the job's time limit (no final save) still keeps the reports it read."""
        def p(it):
            if it["number"] == 30:
                raise KeyboardInterrupt  # stands for the runner's cancellation
        with mock.patch.object(rv, "SAVE_EVERY", 10), self.assertRaises(KeyboardInterrupt):
            self.run_main([], [issue(n) for n in range(1, 41)], p)
        self.assertEqual(len(self.saved()), 20)
        seen, _ = self.run_main([], [issue(n) for n in range(1, 41)])
        self.assertEqual(seen, list(range(21, 41)))  # the next pass skips the 20 saved ones

    def test_no_state_file_processes_everything(self):
        with mock.patch.object(rv, "STATE_PATH", ""):
            seen, _ = self.run_main([], [issue(1), issue(2)])
            seen2, _ = self.run_main([], [issue(1), issue(2)])
        self.assertEqual((sorted(seen), sorted(seen2)), ([1, 2], [1, 2]))


class Throttle(Base):
    def test_writes_are_capped_per_pass(self):
        written = []

        def p(it):
            rv.write(f"repos/o/r/issues/{it['number']}/comments", "POST", {"body": "t"})
            written.append(it["number"])
        with mock.patch.object(rv, "MAX_WRITES", 2):
            seen, fake = self.run_main([], [issue(1), issue(2), issue(3), issue(4)], p)
        self.assertEqual(written, [1, 2])
        self.assertEqual(seen, [1, 2, 3])  # the third hit the cap and stopped the pass
        self.assertEqual(set(self.saved()), {"1", "2"})  # 3 and 4 are taken first next time
        self.assertEqual(len([c for c in fake.calls if c[0] == "POST"]), 2)

    def test_writes_are_spaced(self):
        sleeps = []
        with mock.patch.object(rv, "WRITE_GAP", 1.0), mock.patch.object(rv.time, "sleep", sleeps.append), \
                mock.patch.object(rv, "api", lambda *a, **k: None):
            rv.write("a", "POST", {})
            rv.write("b", "POST", {})
        self.assertEqual(len(sleeps), 1)
        self.assertGreater(sleeps[0], 0.5)

    def test_tally_comment_goes_through_the_throttle(self):
        with mock.patch.object(rv, "api", return_value=[]) as api, mock.patch.object(rv, "MAX_WRITES", 0):
            with self.assertRaises(rv.WriteBudget):
                rv.comment(5, "body")
        self.assertFalse([c for c in api.call_args_list if c.args[1:2] == ("POST",)])


def report(n, *, created, updated=None, comments=1, finding="The formal statement does not say what the problem says"):
    """A labeled report made with the form, as the Issues list API returns it."""
    i = issue(n, created=created, updated=updated or created)
    i["comments"] = comments
    i["body"] = f"### Problem or step id\n\np-{n}\n\n### Finding\n\n{finding}\n\n### Evidence\n\nhttps://example.org/{n}\n"
    return i


class GitHub:
    """A mocked API for whole passes through the real process(): listing, comments, contents, the Git Data API
    (main is a commit counter; `files` holds the JSON files at main), writes. `race` ref updates fail as if main had
    moved, after `mover` (if given) changed the files."""

    def __init__(self, labeled, votes, files=None, race=0, mover=None):
        self.labeled, self.votes, self.calls, self.written = labeled, votes, [], []
        self.files, self.race, self.mover, self.head, self.commits = dict(files or {}), race, mover, 1, []
        self.blob_fail = 0   # GET git/blobs answers a spurious 404 this many times
        self._staged = None

    def __call__(self, path, method="GET", fields=None, paginate=False):
        self.calls.append((method, path))
        if path == f"repos/{rv.REPO}/git/ref/heads/main":
            return {"object": {"sha": f"c{self.head}"}}
        if path.startswith(f"repos/{rv.REPO}/git/commits/") and method == "GET":
            return {"tree": {"sha": f"t{self.head}"}}
        m = re.match(rf"repos/{rv.REPO}/git/trees/(.+)$", path)
        if m and method == "GET":   # main's tree: its directories, then each directory's files
            sha = m.group(1)
            if sha.startswith("tdir:"):
                d = sha[5:]
                return {"tree": [{"path": k[len(d) + 1:], "type": "blob", "sha": "blob:" + k}
                                 for k in self.files if k.startswith(d + "/") and "/" not in k[len(d) + 1:]]}
            dirs = sorted({k.split("/")[0] for k in self.files if "/" in k} | {"content"})
            return {"tree": [{"path": d, "type": "tree", "sha": "tdir:" + d} for d in dirs]}
        m = re.match(rf"repos/{rv.REPO}/git/blobs/blob:(.+)$", path)
        if m and method == "GET":
            if self.blob_fail:
                self.blob_fail -= 1
                raise RuntimeError("GET git/blobs: HTTP 404 Not Found")
            return {"content": base64.b64encode(json.dumps(self.files[m.group(1)]).encode()).decode()}
        if path == f"repos/{rv.REPO}/git/trees" and method == "POST":
            self._staged = {e["path"]: json.loads(e["content"]) for e in fields["tree"]}
            return {"sha": "tnew"}
        if path == f"repos/{rv.REPO}/git/commits" and method == "POST":
            self._message = fields["message"]
            return {"sha": "cnew"}
        if path == f"repos/{rv.REPO}/git/refs/heads/main" and method == "PATCH":
            if self.race:
                self.race -= 1
                if self.mover:
                    self.mover(self.files)
                self.head += 1
                raise RuntimeError("PATCH git/refs/heads/main: HTTP 422 Update is not a fast forward")
            self.files.update(self._staged)
            self.written += list(self._staged.values())
            self.commits.append((self._message, sorted(self._staged)))
            self.head += 1
            return {}
        if path.startswith("search/issues"):
            return {"items": []}
        if path.startswith(f"repos/{rv.REPO}/issues?"):
            return self.labeled
        m = re.match(rf"repos/{rv.REPO}/issues/(\d+)/comments\?", path)
        if m and method == "GET":
            return [{"id": k, "user": {"login": u, "type": "User"}, "body": "/confirm checked"}
                    for k, u in enumerate(self.votes.get(int(m.group(1)), []))]
        if path.startswith(f"repos/{rv.REPO}/contents/") and method == "GET":
            for name, data in self.files.items():
                if f"/contents/{name.replace('/', '%2F')}?" in path or f"/contents/{name}?" in path:
                    return {"content": base64.b64encode(json.dumps(data).encode()).decode(), "sha": "s1"}
            if "community_review" in path or "settled_elsewhere" in path:
                return {"content": base64.b64encode(b"{}").decode(), "sha": "s1"}
            return {"sha": "p"}  # proofs/<id>.lean exists
        return {}

    def recorded(self):
        return self.commits

    def closed(self):
        return [p for m, p in self.calls if m == "PATCH" and re.search(r"/issues/\d+$", p)]


class DecidableFirst(Base):
    """30 Nov: #88878 met every condition at 12:13 but waited behind ~2,000 reports in the round-robin, and every pass
    was cut first (time limit, write budget). Reports that can be decided now are read before all others."""

    def setUp(self):
        super().setUp()
        for p in [mock.patch.object(rv.pv, "qualifies", return_value=(True, "contributor")),
                  mock.patch.object(rv.proposal_check, "known_catalogue",
                                    return_value=({f"p-{n}" for n in range(1, 100)}, None))]:
            p.start()
            self.addCleanup(p.stop)
        self.old = NOW - dt.timedelta(hours=30)
        # 40 waiting reports, never read in this run (no state): each pass writes their tally, one write each
        self.waiting = [report(n, created=self.old - dt.timedelta(hours=n)) for n in range(1, 41)]
        # the eligible one: opened 25 h ago, two confirmations, last read before its window opened, so it sorts
        # last by last-read time
        self.ready = report(88, created=NOW - dt.timedelta(hours=25), comments=3)
        self.put({"88": {"u": self.ready["updated_at"], "t": iso(NOW - dt.timedelta(hours=2))}})

    def test_eligible_report_is_recorded_when_the_write_budget_cuts_the_round_robin(self):
        gh = GitHub(self.waiting + [self.ready], {88: ["alice", "bob"]})
        # the writes kept for one finding: every commit attempt (3 each), its comment and its close
        with mock.patch.object(rv, "api", gh), mock.patch.object(rv, "MAX_WRITES", 3 * rv.COMMIT_ATTEMPTS + 2):
            rv.main()
        self.assertEqual(len(gh.recorded()), 1)
        self.assertEqual(list(gh.written[0]["flagged"]), ["p-88"])
        self.assertEqual(gh.closed(), [f"repos/{rv.REPO}/issues/88"])
        writes = [c for c in gh.calls if c[0] in ("POST", "PATCH", "PUT") and "/dispatches" not in c[1]]
        self.assertEqual(len(writes), 5)  # tree, commit, main, comment, close: the spare attempts were not needed
        self.assertIn("/git/trees", writes[0][1])
        self.assertIn(("POST", f"repos/{rv.REPO}/actions/workflows/deploy-cloudflare.yml/dispatches"), gh.calls)

    def test_eligible_report_is_recorded_when_the_time_budget_cuts_the_round_robin(self):
        clock = {"t": 0.0}

        def tick():
            clock["t"] += 10  # every report read costs 10 s
            return clock["t"]
        gh = GitHub(self.waiting + [self.ready], {88: ["alice", "bob"]})
        with mock.patch.object(rv, "api", gh), mock.patch.object(rv, "MAX_SECONDS", 60), \
                mock.patch.object(rv.time, "monotonic", tick):
            rv.main()
        self.assertEqual(len(gh.recorded()), 1)
        self.assertEqual(gh.closed(), [f"repos/{rv.REPO}/issues/88"])
        self.assertLess(len([c for c in gh.calls if c[0] == "POST"]), 40, "the round-robin was cut")
        self.assertTrue(self.saved(), "a cut pass still saves what it read")

    def test_first_pass_of_a_run_without_state(self):
        """A new merger run has no state: ready reports with enough comments still come first."""
        Path(self.state).unlink()
        seen, _ = self.run_main([], self.waiting + [self.ready])
        self.assertEqual(seen[0], 88)

    def test_waiting_reports_not_decidable(self):
        for i in (report(5, created=NOW - dt.timedelta(hours=23), comments=5),   # window not open yet
                  report(6, created=self.old, comments=2)):                       # tally + one vote at most
            self.assertFalse(rv.decidable(i, None), i["number"])
        held = report(7, created=self.old, comments=4)
        held["labels"].append({"name": rv.HOLD})
        self.assertFalse(rv.decidable(held, None))
        self.assertTrue(rv.decidable(report(8, created=self.old, comments=3), None))

    def test_vote_count_is_remembered(self):
        """After a read, the counted confirmations decide: one vote short stays in the round-robin until a comment
        comes; enough votes before the window opened puts the report first once it opens."""
        early = report(9, created=NOW - dt.timedelta(hours=20), comments=3)
        short = report(10, created=self.old, comments=3)
        gh = GitHub([early, short], {9: ["alice", "bob"], 10: ["alice"]})
        with mock.patch.object(rv, "api", gh):
            rv.main()
        st = self.saved()
        self.assertEqual((st["9"]["c"], st["10"]["c"]), (2, 1))
        self.assertFalse(rv.decidable(short, st["10"]))
        short2 = dict(short, comments=4, updated_at=iso(NOW))
        self.assertTrue(rv.decidable(short2, st["10"]), "a new comment: read it first")
        with mock.patch.object(rv.pv, "NOW", NOW + dt.timedelta(hours=5)):
            # the bot's own tally edit moved updated_at, but no new comment: the remembered count decides
            self.assertTrue(rv.decidable(dict(early, updated_at=iso(NOW)), st["9"]))
            self.assertFalse(rv.decidable(dict(short, updated_at=iso(NOW)), st["10"]))

    def test_order_groups(self):
        st = {"1": {"u": "old", "t": iso(NOW - dt.timedelta(hours=1))},           # changed since its last read
              "2": {"u": self.waiting[1]["updated_at"], "t": iso(NOW - dt.timedelta(hours=7))}}  # unchanged, revisit
        lab = [self.waiting[0], self.waiting[1], self.waiting[2], self.ready]
        fresh = [dict(report(50, created=NOW - dt.timedelta(hours=2)), labels=[])]
        found, skipped, n_now = rv.order(fresh, lab, {**st, "88": {"u": self.ready["updated_at"],
                                                                   "t": iso(NOW - dt.timedelta(hours=2))}})
        self.assertEqual([i["number"] for i in found], [88, 50, 3, 1, 2])
        self.assertEqual((skipped, n_now), (0, 1))


class GroupedCommits(Base):
    """1 Dec: one commit per finding made ~90 pushes an hour to main. The findings of a pass go into one commit."""

    def setUp(self):
        super().setUp()
        for p in [mock.patch.object(rv.pv, "qualifies", return_value=(True, "contributor")),
                  mock.patch.object(rv.proposal_check, "known_catalogue",
                                    return_value=({f"p-{n}" for n in range(1, 100)}, None))]:
            p.start()
            self.addCleanup(p.stop)
        Path(self.state).unlink(missing_ok=True)
        old = NOW - dt.timedelta(hours=30)
        self.ready = [report(n, created=old - dt.timedelta(minutes=n), comments=3) for n in (11, 12, 13)]
        self.votes = {n: ["alice", "bob"] for n in (11, 12, 13)}

    def test_several_findings_one_commit(self):
        gh = GitHub(self.ready, self.votes)
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertEqual(len(gh.commits), 1)
        message, paths = gh.commits[0]
        self.assertTrue(message.startswith("Community review: 3 outcomes (issues "), message)
        self.assertEqual(paths, [rv.CR_PATH])
        self.assertEqual(sorted(gh.files[rv.CR_PATH]["flagged"]), ["p-11", "p-12", "p-13"])
        self.assertEqual(sorted(gh.closed()), [f"repos/{rv.REPO}/issues/{n}" for n in (11, 12, 13)])
        self.assertFalse([c for c in gh.calls if c[0] == "PUT"], "no contents-API write any more")
        self.assertEqual(set(self.saved()), {"11", "12", "13"})

    def test_one_finding_keeps_the_old_message(self):
        gh = GitHub(self.ready[:1], self.votes)
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertEqual(gh.commits[0][0], "Community review: p-11 recorded as mis-stated (the proof does not solve the problem) (issue 11)")

    def test_main_moved_files_read_again_others_kept(self):
        def someone_else(files):
            files[rv.CR_PATH] = {"flagged": {"p-50": {"issue": 50}}, "known": {}}
        gh = GitHub(self.ready, self.votes, race=1, mover=someone_else)
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertEqual(len(gh.commits), 1)
        self.assertEqual(sorted(gh.files[rv.CR_PATH]["flagged"]), ["p-11", "p-12", "p-13", "p-50"])
        self.assertEqual(len(gh.closed()), 3)

    def test_spurious_404_never_overwrites_the_file(self):
        """A spurious 404 on reading community_review.json must not read as "absent": the existing flags and credits stay."""
        existing = {"flagged": {"p-50": {"issue": 50, "reviewers": ["carol"]}}, "known": {"p-60": {"issue": 60}}}
        gh = GitHub(self.ready, self.votes, files={rv.CR_PATH: existing})
        gh.blob_fail = 1
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertEqual(len(gh.commits), 1)
        cr = gh.files[rv.CR_PATH]
        self.assertEqual(sorted(cr["flagged"]), ["p-11", "p-12", "p-13", "p-50"])
        self.assertEqual(cr["flagged"]["p-50"]["reviewers"], ["carol"])
        self.assertIn("p-60", cr["known"])

    def test_unreadable_file_commits_nothing(self):
        existing = {"flagged": {"p-50": {"issue": 50}}, "known": {}}
        gh = GitHub(self.ready, self.votes, files={rv.CR_PATH: existing})
        gh.blob_fail = 99
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertEqual(gh.commits, [])
        self.assertEqual(gh.files[rv.CR_PATH], existing)
        self.assertEqual(gh.closed(), [])

    def test_commit_failing_records_nothing_and_tells_nobody(self):
        gh = GitHub(self.ready, self.votes, race=99)
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertEqual(gh.commits, [])
        self.assertEqual(gh.closed(), [])
        recorded_comments = [c for c in gh.calls if c[0] == "POST" and c[1].endswith("/comments")]
        self.assertEqual(recorded_comments, [])
        self.assertEqual(set(self.saved()), set(), "decided again next pass")
        self.assertNotIn(("POST", f"repos/{rv.REPO}/actions/workflows/deploy-cloudflare.yml/dispatches"), gh.calls)

    def test_no_finding_no_commit(self):
        gh = GitHub(self.ready, {n: ["alice"] for n in (11, 12, 13)})  # one confirmation each: all wait
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertEqual(gh.commits, [])
        self.assertFalse([c for c in gh.calls if "/git/" in c[1]])

    def test_flush_every(self):
        gh = GitHub(self.ready, self.votes)
        with mock.patch.object(rv, "api", gh), mock.patch.object(rv, "FLUSH_EVERY", 2):
            rv.main()
        self.assertEqual([len(json.loads(json.dumps(m))) > 0 for m, _ in gh.commits], [True, True])
        self.assertEqual(len(gh.commits), 2)
        self.assertEqual(len(gh.closed()), 3)

    def test_recorded_but_left_open_is_told_and_closed(self):
        files = {rv.CR_PATH: {"flagged": {"p-11": {"issue": 11}}, "known": {}}}
        gh = GitHub(self.ready[:1], self.votes, files=files)
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertEqual(gh.commits, [])
        self.assertEqual(gh.closed(), [f"repos/{rv.REPO}/issues/11"])

    def test_someone_elses_finding_is_not_closed_here(self):
        files = {rv.CR_PATH: {"flagged": {"p-11": {"issue": 999}}, "known": {}}}
        gh = GitHub(self.ready[:1], self.votes, files=files)
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertEqual(gh.commits, [])
        self.assertEqual(gh.closed(), [])

    def test_settled_elsewhere_goes_in_the_same_commit(self):
        settled = report(14, created=NOW - dt.timedelta(hours=40), comments=3,
                         finding="The problem is already settled elsewhere")
        votes = {**self.votes, 14: ["alice", "bob"]}

        class NoProof(GitHub):
            def __call__(s, path, method="GET", fields=None, paginate=False):
                if "/contents/proofs" in path:
                    s.calls.append((method, path))
                    raise RuntimeError("404 Not Found")
                return super().__call__(path, method, fields, paginate)
        gh = NoProof(self.ready + [settled], votes)
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertEqual(len(gh.commits), 1)
        self.assertEqual(gh.commits[0][1], sorted([rv.CR_PATH, rv.SE_PATH]))
        self.assertIn("p-14", gh.files[rv.SE_PATH]["entries"])
        self.assertEqual(len(gh.closed()), 4)

    def test_time_budget_keeps_room_for_the_commit(self):
        clock = {"t": 0.0}

        def tick():
            clock["t"] += 10
            return clock["t"]
        many = [report(n, created=NOW - dt.timedelta(hours=40, minutes=n), comments=3) for n in range(20, 40)]
        gh = GitHub(many, {n: ["alice", "bob"] for n in range(20, 40)})
        with mock.patch.object(rv, "api", gh), mock.patch.object(rv, "MAX_SECONDS", 200), \
                mock.patch.object(rv.time, "monotonic", tick):
            rv.main()
        self.assertEqual(len(gh.commits), 1)
        self.assertEqual(len(gh.closed()), len(gh.files[rv.CR_PATH]["flagged"]))
        self.assertLess(len(gh.closed()), 20, "the pass stopped early to keep time for the commit")


class ObjectionsKeepTheLightRule(GroupedCommits):
    """1 Dec review of the stricter voting rule: confirmations need merges on several days, but an objection still
    counts from anyone who met the earlier rule (one merged pull request here), so the stricter rule never lets a
    contested report be recorded over a standing objection."""

    class Objecting(GitHub):
        """Logins starting with "obj" post /object; every comment body that is written is kept."""

        def __init__(self, *a, **k):
            super().__init__(*a, **k)
            self.bodies = []

        def __call__(self, path, method="GET", fields=None, paginate=False):
            m = re.match(rf"repos/{rv.REPO}/issues/(\d+)/comments\?", path)
            if m and method == "GET":
                self.calls.append((method, path))
                return [{"id": k, "user": {"login": u, "type": "User"},
                         "body": "/object the source says otherwise" if u.startswith("obj") else "/confirm checked"}
                        for k, u in enumerate(self.votes.get(int(m.group(1)), []))]
            if fields and "body" in fields:
                self.bodies.append(fields["body"])
            return super().__call__(path, method, fields, paginate)

    def setUp(self):
        super().setUp()
        self.asked = []

        def qualifies(login, strict=True):
            self.asked.append((login, strict))
            if login.startswith("obj"):  # one merged pull request, yesterday
                return (True, "contributor") if not strict else (False, "pull requests merged here on 1 of the 2 different days needed")
            return (True, "contributor")
        p = mock.patch.object(rv.pv, "qualifies", side_effect=qualifies)
        p.start()
        self.addCleanup(p.stop)

    def test_objector_with_one_merged_pull_request_still_blocks(self):
        gh = self.Objecting(self.ready[:1], {11: ["alice", "bob", "objector"]})
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertEqual(gh.commits, [], "not recorded over the objection")
        self.assertEqual(gh.closed(), [])
        self.assertIn(("objector", False), self.asked, "an objection is checked with the lighter rule")
        self.assertIn(("alice", True), self.asked, "a confirmation is checked with the strict rule")
        self.assertTrue(any("- Objections: @objector" in b and "objection by @objector" in b for b in gh.bodies), gh.bodies)

    def test_confirmation_from_the_same_voter_needs_the_strict_rule(self):
        gh = self.Objecting(self.ready[:1], {11: ["alice", "obj-turned-confirmer"]})
        gh.votes[11] = ["alice", "objfan"]

        def confirm_all(path, method="GET", fields=None, paginate=False):
            m = re.match(rf"repos/{rv.REPO}/issues/(\d+)/comments\?", path)
            if m and method == "GET":
                return [{"id": k, "user": {"login": u, "type": "User"}, "body": "/confirm checked"}
                        for k, u in enumerate(gh.votes.get(int(m.group(1)), []))]
            return gh(path, method, fields, paginate)
        with mock.patch.object(rv, "api", confirm_all):
            rv.main()
        self.assertEqual(gh.commits, [], "one strict confirmation is not enough")
        self.assertIn(("objfan", True), self.asked)
        self.assertTrue(any("1 of 2 confirmations" in b and "@objfan (pull requests merged here on 1 of" in b
                            for b in gh.bodies), gh.bodies)


class CommitRaces(GroupedCommits):
    """Codex round 1: a finding displaced by another report is not closed; the timed flush runs on every report; ref
    retries stay inside the write budget; a failed close is read again next pass."""

    def test_displaced_finding_is_not_closed(self):
        def other_report(files):
            files[rv.CR_PATH] = {"flagged": {"p-11": {"issue": 999}}, "known": {}}
        gh = GitHub(self.ready, self.votes, race=1, mover=other_report)
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertEqual(gh.files[rv.CR_PATH]["flagged"]["p-11"], {"issue": 999})
        self.assertNotIn(f"repos/{rv.REPO}/issues/11", gh.closed())
        self.assertEqual(sorted(gh.closed()), [f"repos/{rv.REPO}/issues/{n}" for n in (12, 13)])
        self.assertNotIn("11", self.saved(), "read again next pass")
        self.assertNotIn("issue 11", gh.commits[0][0])

    def test_timed_flush_without_new_findings(self):
        clock = {"t": 0.0}

        def tick():
            clock["t"] += 100
            return clock["t"]
        waiting = [report(n, created=NOW - dt.timedelta(hours=26, minutes=n), comments=3) for n in range(60, 66)]  # newer: read after 11
        gh = GitHub(self.ready[:1] + waiting, {11: ["alice", "bob"], **{n: ["alice"] for n in range(60, 66)}})
        commits_when = []
        real = rv.commit_findings

        def spy(found):
            commits_when.append(clock["t"])
            return real(found)
        with mock.patch.object(rv, "api", gh), mock.patch.object(rv.time, "monotonic", tick), \
                mock.patch.object(rv, "FLUSH_SECONDS", 300), mock.patch.object(rv, "commit_findings", spy):
            rv.main()
        self.assertEqual(len(gh.commits), 1)
        self.assertLess(commits_when[0], 100 * 9, "committed after FLUSH_SECONDS, not only at the end of the pass")

    def test_ref_retries_stay_in_the_budget(self):
        budget = 3 * rv.COMMIT_ATTEMPTS + 2
        gh = GitHub(self.ready[:1], self.votes, race=99)
        with mock.patch.object(rv, "api", gh), mock.patch.object(rv, "MAX_WRITES", budget):
            rv.main()
        writes = [c for c in gh.calls if c[0] in ("POST", "PATCH", "PUT") and "/dispatches" not in c[1]]
        self.assertLessEqual(len(writes), budget)
        self.assertEqual(len([c for c in writes if c[1].endswith("/git/refs/heads/main")]), rv.COMMIT_ATTEMPTS,
                         "every attempt was made, inside the budget")
        self.assertEqual(gh.closed(), [])

    def test_failed_close_is_read_again(self):
        class CloseFails(GitHub):
            def __call__(s, path, method="GET", fields=None, paginate=False):
                if method == "PATCH" and re.search(r"/issues/11$", path):
                    s.calls.append((method, path))
                    raise RuntimeError("502")
                return super().__call__(path, method, fields, paginate)
        self.put({"11": {"u": "old", "t": iso(NOW - dt.timedelta(hours=1))}})
        gh = CloseFails(self.ready, self.votes)
        with mock.patch.object(rv, "api", gh):
            rv.main()
        self.assertIn("p-11", gh.files[rv.CR_PATH]["flagged"])
        self.assertNotIn("11", self.saved(), "a report not closed is read again next pass")
        self.assertIn("12", self.saved())


class OneCommitPerPass(GroupedCommits):
    """1 Dec, second round: with FLUSH_EVERY=25 and FLUSH_SECONDS=300 a 20-minute merger pass still made 4-5 commits.
    A time-bound pass (MAX_SECONDS, as the merger and proposals.yml run it) now makes one commit at its end."""

    def load(self, env):
        keys = ("MAX_SECONDS", "FLUSH_EVERY", "FLUSH_SECONDS")
        saved = {k: os.environ.get(k) for k in keys}
        try:
            for k in keys:
                os.environ.pop(k, None)
            os.environ.update(env)
            s = importlib.util.spec_from_file_location("review_vote_defaults", TOOLS / "review_vote.py")
            m = importlib.util.module_from_spec(s)
            s.loader.exec_module(m)
            return m
        finally:
            for k, v in saved.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v

    def test_defaults(self):
        merger = self.load({"MAX_SECONDS": "1200"})
        self.assertEqual((merger.FLUSH_EVERY, merger.FLUSH_SECONDS), (0, 0), "time-bound pass: one commit at its end")
        unbounded = self.load({})
        self.assertEqual((unbounded.FLUSH_EVERY, unbounded.FLUSH_SECONDS), (0, 900), "unbounded pass: one every 15 min")
        explicit = self.load({"MAX_SECONDS": "1200", "FLUSH_SECONDS": "600", "FLUSH_EVERY": "10"})
        self.assertEqual((explicit.FLUSH_EVERY, explicit.FLUSH_SECONDS), (10, 600))

    def test_merger_pass_makes_one_commit(self):
        """40 findings over a 20-minute pass (more than the old FLUSH_EVERY, longer than the old FLUSH_SECONDS):
        one commit, every finding credited, every report told and closed."""
        clock = {"t": 0.0}

        def tick():
            clock["t"] += 3
            return clock["t"]
        nums = range(20, 60)
        many = [report(n, created=NOW - dt.timedelta(hours=40, minutes=n), comments=3) for n in nums]
        gh = GitHub(many, {n: ["alice", "bob"] for n in nums})
        with mock.patch.object(rv, "api", gh), mock.patch.object(rv, "MAX_SECONDS", 1200), \
                mock.patch.object(rv, "FLUSH_EVERY", 0), mock.patch.object(rv, "FLUSH_SECONDS", 0), \
                mock.patch.object(rv.time, "monotonic", tick):
            rv.main()
        self.assertEqual(len(gh.commits), 1)
        self.assertTrue(gh.commits[0][0].startswith("Community review: 40 outcomes (issues "), gh.commits[0][0])
        flagged = gh.files[rv.CR_PATH]["flagged"]
        self.assertEqual(sorted(flagged), sorted(f"p-{n}" for n in nums))
        self.assertTrue(all(e["reporter"] == "rep" and e["confirmed_by"] == ["alice", "bob"] for e in flagged.values()))
        self.assertEqual(len(gh.closed()), 40)
        self.assertEqual(len([c for c in gh.calls if c[0] == "PATCH" and c[1].endswith("/git/refs/heads/main")]), 1)

    def budget_race(self, n, max_writes, race, mover=None):
        """A busy pass: n decidable reports, ended by the write budget, and `race` ref updates that find main moved.
        Returns (GitHub fake, the findings that waited for the end-of-pass commit)."""
        nums = range(100, 100 + n)
        many = [report(k, created=NOW - dt.timedelta(hours=40, minutes=k), comments=3) for k in nums]
        gh = GitHub(many, {k: ["alice", "bob"] for k in nums}, race=race, mover=mover)
        gathered = []
        real = rv.commit_findings

        def spy(found):
            gathered.extend(f["pid"] for f in found)
            return real(found)
        with mock.patch.object(rv, "api", gh), mock.patch.object(rv, "MAX_WRITES", max_writes), \
                mock.patch.object(rv, "MAX_SECONDS", 1200), mock.patch.object(rv, "FLUSH_EVERY", 0), \
                mock.patch.object(rv, "FLUSH_SECONDS", 0), mock.patch.object(rv, "commit_findings", spy), \
                mock.patch.object(rv.proposal_check, "known_catalogue",
                                  return_value=({f"p-{k}" for k in nums}, None)):
            rv.main()
        writes = [c for c in gh.calls if c[0] in ("POST", "PATCH", "PUT") and "/dispatches" not in c[1]]
        self.assertLessEqual(len(writes), max_writes)
        self.assertTrue(0 < len(gathered) < n, "the write budget ended the pass")
        self.assertEqual(len(gh.commits), 1, "one commit, after the retries")
        self.assertEqual(len(gathered), len(set(gathered)))
        flagged = gh.files[rv.CR_PATH]["flagged"]
        self.assertTrue(set(gathered) <= set(flagged), "nothing the pass gathered is lost")
        self.assertEqual(sorted(gh.closed()), sorted(f"repos/{rv.REPO}/issues/{p[2:]}" for p in gathered),
                         "each recorded report closed, and only those")
        self.assertEqual(sorted(self.saved()), sorted(p[2:] for p in gathered), "the rest is read again next pass")
        return gh, gathered

    def test_budget_bound_pass_survives_a_race_default_budget(self):
        """Codex review: 120 decidable reports at the default MAX_WRITES=200 and one ref update that finds main moved
        recorded 0 (the retry no longer fitted the budget). Every attempt's writes are now reserved."""
        gh, gathered = self.budget_race(120, 200, race=1)
        self.assertEqual(len(gathered), (200 - 3 * rv.COMMIT_ATTEMPTS) // 2)
        self.assertEqual(sorted(gh.files[rv.CR_PATH]["flagged"]), sorted(gathered))

    def test_budget_bound_pass_survives_a_race_small_budget(self):
        """Codex review: 79 ready reports, MAX_WRITES=100, one forced non-fast-forward: 0 of 48 were recorded."""
        gh, gathered = self.budget_race(79, 100, race=1)
        self.assertEqual(len(gathered), (100 - 3 * rv.COMMIT_ATTEMPTS) // 2)

    def test_budget_bound_pass_survives_every_retry_and_keeps_others(self):
        """Main moves before each of the first COMMIT_ATTEMPTS - 1 ref updates, each time with someone else's entry:
        the last attempt still fits the budget, and lands every gathered finding next to the others' entries."""
        def someone_else(files):
            cr = files.setdefault(rv.CR_PATH, {"flagged": {}, "known": {}})
            k = 900 + len(cr["flagged"])
            cr["flagged"] = {**cr["flagged"], f"p-{k}": {"issue": k}}
        gh, gathered = self.budget_race(120, 200, race=rv.COMMIT_ATTEMPTS - 1, mover=someone_else)
        others = {f"p-{900 + i}" for i in range(rv.COMMIT_ATTEMPTS - 1)}
        self.assertEqual(set(gh.files[rv.CR_PATH]["flagged"]), set(gathered) | others)
        self.assertEqual(len([c for c in gh.calls if c[0] == "PATCH" and c[1].endswith("/git/refs/heads/main")]),
                         rv.COMMIT_ATTEMPTS)

    def test_no_sleep_after_the_last_attempt(self):
        sleeps = []
        gh = GitHub(self.ready[:1], self.votes, race=99)
        with mock.patch.object(rv, "api", gh), mock.patch.object(rv.time, "sleep", sleeps.append):
            rv.main()
        self.assertEqual(sleeps, [5 * (a + 1) for a in range(rv.COMMIT_ATTEMPTS - 1)])


if __name__ == "__main__":
    unittest.main()
