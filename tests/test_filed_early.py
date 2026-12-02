"""verdict_one.sh: a proof filed before its statement or reduction reached main is rejected for good (owner, #146024).

Labelled filed-early, explained and closed; the label keeps a later head from reviving it. A proof whose prerequisite
was on main when it was filed, and any other rejection, are handled as before."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[1]
MISSING_STATEMENT = "lint: {id} has no Lean statement yet: send statements/{id}.lean first (it must be reviewed and merged)"
MISSING_REDUCTION = ("lint: a step needs its reduction merged first: wait for reductions/{red}.lean on main before "
                     "filing proofs/{id}.lean")
GH = """#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
case "$*" in
  "api repos/example/test/pulls/7") cat "$PR_JSON" ;;
  "api repos/example/test/commits?"*) cat "$ADDED_AT" ;;
  "api repos/example/test/commits/"*"/pulls?per_page=100") cat "$MERGED_AT" ;;
  "api -X PUT repos/example/test/pulls/7/merge"*) echo '{"sha": "0000000000000000000000000000000000000001"}' ;;
  *"/comments -f body="*|*"/labels -f labels[]="*|"api -X PATCH repos/example/test/pulls/7 -f state=closed") ;;
  *) exit 1 ;;
esac
"""


class FiledEarlyTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.source, self.slot, self.bin = self.root / "origin", self.root / "work_1", self.root / "bin"
        for d in (self.source, self.slot / "artifact", self.bin):
            d.mkdir(parents=True)
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.email", "t@example.com")
        self.git("config", "user.name", "t")
        (self.source / "README").write_text("main\n")
        self.git("add", ".")
        self.git("commit", "-qm", "main")
        (self.bin / "gh").write_text(GH)
        (self.bin / "gh").chmod(0o755)
        (self.bin / "flock").write_text("#!/bin/sh\nexit 1\n")   # the comment gate stays closed
        (self.bin / "flock").chmod(0o755)

    def git(self, *args, cwd=None):
        return subprocess.check_output(["git", "-C", str(cwd or self.source), *args], text=True).strip()

    def on_main(self, path):
        (self.source / path).parent.mkdir(parents=True, exist_ok=True)
        (self.source / path).write_text("merged\n")
        self.git("add", ".")
        self.git("commit", "-qm", "prerequisite")

    def run_verdict(self, pid, verdict, reason, created="2026-11-30T07:00:00Z", added="2026-11-30T07:30:00Z", labels=(),
                    merged_at=None, title=None, path=None, extra_env=None, history=None):
        path = path or f"proofs/{pid}.lean"
        main = self.git("rev-parse", "main")
        self.git("checkout", "-q", "-B", f"pr-{pid}")
        (self.source / path).parent.mkdir(exist_ok=True)
        (self.source / path).write_text("proof\n")
        self.git("add", ".")
        self.git("commit", "-qm", "proof")
        head = self.git("rev-parse", "HEAD")
        merge = self.git("commit-tree", "HEAD^{tree}", "-p", main, "-p", head, "-m", "merge")
        self.git("update-ref", "refs/pull/7/merge", merge)
        self.git("checkout", "-q", "main")
        shutil.rmtree(self.slot / "base", ignore_errors=True)
        subprocess.run(["git", "clone", "-q", self.source.as_uri(), "base"], cwd=self.slot, check=True)
        (self.slot / "base/data").mkdir()
        (self.slot / "base/data/catalog.json").write_text('{"problems": []}')
        (self.slot / "base/tools").mkdir()
        (self.slot / "artifact/pr.txt").write_text("7\n")
        (self.slot / "artifact/verdict.json").write_text(json.dumps({"verdict": verdict, "reason": reason}))
        pr = {"number": 7, "state": "open", "base": {"ref": "main"}, "head": {"sha": head}, "changed_files": 1,
              "created_at": created, "draft": False, "labels": [{"name": n} for n in labels]}
        if title is not None:
            pr["title"] = title
        (self.root / "pr.json").write_text(json.dumps(pr))
        # the commits API answer for the prerequisite, as verdict_one.sh's --jq prints it: "<count> <oldest date>"
        prereq = (f"reductions/{pid.rsplit('.', 1)[0]}.lean" if ".R" in pid and pid.rsplit(".", 1)[1].startswith("H")
                  else f"statements/{pid}.lean")
        present = subprocess.run(["git", "-C", str(self.source), "cat-file", "-e", f"main:{prereq}"]).returncode == 0
        # commits API: "<count> <sha of the oldest commit>"; commits/<sha>/pulls: when its pull request was merged
        if history is None:
            history = f"1 {'a' * 40}" if present else "0 -"
        (self.root / "added").write_text(history + "\n")
        at = added if merged_at is None else merged_at
        prereq_id = prereq.split("/", 1)[1][:-len(".lean")]
        pulls = [{"number": 3, "merged_at": "2026-11-30T06:00:00Z", "base": {"ref": "main"}, "title": prereq_id + ".H1"}]
        if at:   # the pull request that brought the prerequisite; the other one is a step proof built on its branch
            pulls.append({"number": 2, "merged_at": at, "base": {"ref": "main"}, "title": prereq_id + " "})
        (self.root / "merged").write_text(json.dumps(pulls))
        (self.slot / "base/tools/lint.py").write_text(
            'import json\nprint(json.dumps({"ok": True, "errors": [], "polarity": "proof", "type": "proof", "kind": "open"}))\n')
        log = self.root / "gh.log"
        log.write_text("")
        for name in ("reason.txt", "decision.txt", "order_hold.flag"):
            (self.slot / name).unlink(missing_ok=True)
        env = {**os.environ, "REPO": "example/test", "HEAD_SHA": head, "RUN_URL": "https://example.invalid/run",
               "RUN_ID": "1", "RUN_ATTEMPT": "1", "GH_LOG": str(log), "PR_JSON": str(self.root / "pr.json"),
               "ADDED_AT": str(self.root / "added"), "MERGED_AT": str(self.root / "merged"), "PATH": str(self.bin) + os.pathsep + os.environ["PATH"]}
        env.pop("GITHUB_WORKSPACE", None)
        env.pop("OMA_PREREQ_CACHE", None)
        # The fixtures date pull requests on 30 Nov morning; move the grandfathering cutoff before them so the rule
        # itself is tested (the grandfathering tests below set their own cutoff).
        env["OMA_FILED_EARLY_RULE_AT"] = "2000-01-01T00:00:00Z"
        env.update(extra_env or {})
        result = subprocess.run(["bash", REPO / "tools/verdict_one.sh"], cwd=self.slot, env=env, text=True,
                                capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = log.read_text()
        reason_file = self.slot / "reason.txt"
        return result.stdout, calls, reason_file.read_text() if reason_file.exists() else ""

    def assert_closed(self, out, calls, reason, prerequisite):
        self.assertIn("REJECTED for good (filed early)", out)
        self.assertIn("labels -f labels[]=filed-early", calls)
        self.assertIn("api -X PATCH repos/example/test/pulls/7 -f state=closed", calls)
        self.assertIn("open a new pull request once it is on main", calls)
        self.assertIn(f"filed before its prerequisite `{prerequisite}`", reason)

    def assert_open(self, calls):
        self.assertNotIn("state=closed", calls)
        self.assertNotIn("filed-early", calls)

    def test_statement_missing_on_main(self):
        self.assert_closed(*self.run_verdict("mo-1", "rejected", MISSING_STATEMENT.format(id="mo-1")),
                           "statements/mo-1.lean")

    def test_step_whose_reduction_is_missing(self):
        reason = MISSING_REDUCTION.format(red="X.x.R1", id="X.x.R1.H2")
        self.assert_closed(*self.run_verdict("X.x.R1.H2", "rejected", reason), "reductions/X.x.R1.lean")

    def test_prerequisite_merged_after_the_pull_request_was_opened(self):
        self.on_main("statements/mo-2.lean")
        out, calls, reason = self.run_verdict("mo-2", "rejected", MISSING_STATEMENT.format(id="mo-2"),
                                              created="2026-11-30T07:00:00Z", added="2026-11-30T07:30:00Z")
        self.assertIn("commits?sha=main&path=statements/mo-2.lean", calls)
        self.assert_closed(out, calls, reason, "statements/mo-2.lean")

    def test_prerequisite_already_merged_when_filed(self):
        self.on_main("statements/mo-3.lean")
        out, calls, reason = self.run_verdict("mo-3", "rejected", MISSING_STATEMENT.format(id="mo-3"),
                                              created="2026-11-30T08:00:00Z", added="2026-11-30T07:30:00Z")
        self.assert_open(calls)
        self.assertEqual(reason, MISSING_STATEMENT.format(id="mo-3") + "\n")

    def test_other_rejections_unchanged(self):
        out, calls, reason = self.run_verdict("mo-4", "rejected", "does not compile")
        self.assert_open(calls)
        self.assertEqual(reason, "does not compile\n")

    def test_pushed_again_after_its_statement_merged(self):
        # #143154: opened 07:26:11, statement merged 07:52:18, new head 07:53:17 passes the checker
        self.on_main("statements/mo-7.lean")
        out, calls, reason = self.run_verdict("mo-7", "accepted", "kernel accepted", created="2026-11-30T07:26:11Z",
                                              merged_at="2026-11-30T07:52:18Z")
        self.assert_closed(out, calls, reason, "statements/mo-7.lean")
        self.assertNotIn("/merge", calls)

    def test_merge_time_not_commit_time(self):
        # the statement's commit is dated before the proof PR (contributor's clock), its merge after: filed early
        self.on_main("statements/mo-8.lean")
        out, calls, reason = self.run_verdict("mo-8", "accepted", "kernel accepted", created="2026-11-30T07:00:00Z",
                                              added="2026-11-29T21:25:27Z", merged_at="2026-11-30T08:58:40Z")
        self.assertIn("commits/" + "a" * 40 + "/pulls", calls)
        self.assert_closed(out, calls, reason, "statements/mo-8.lean")

    def test_accepted_after_its_statement_merged_is_merged(self):
        self.on_main("statements/mo-9.lean")
        out, calls, reason = self.run_verdict("mo-9", "accepted", "kernel accepted", created="2026-11-30T09:00:00Z",
                                              merged_at="2026-11-30T08:58:40Z")
        self.assert_open(calls)
        self.assertIn("api -X PUT repos/example/test/pulls/7/merge", calls)

    def test_grandfathered_rejection_not_closed(self):
        out, calls, reason = self.run_verdict("mo-31", "rejected", MISSING_STATEMENT.format(id="mo-31"),
                                              extra_env={"OMA_FILED_EARLY_RULE_AT": "2026-11-30T09:35:32Z"})
        self.assertNotIn("REJECTED for good", out)
        self.assert_open(calls)

    def test_grandfathered_accepted_is_merged(self):
        self.on_main("statements/mo-32.lean")
        out, calls, reason = self.run_verdict("mo-32", "accepted", "kernel accepted", created="2026-11-30T07:00:00Z",
                                              merged_at="2026-11-30T08:58:40Z",
                                              extra_env={"OMA_FILED_EARLY_RULE_AT": "2026-11-30T09:35:32Z"})
        self.assert_open(calls)
        self.assertIn("api -X PUT repos/example/test/pulls/7/merge", calls)

    def test_accepted_step_whose_reduction_merged_later(self):
        self.on_main("reductions/Y.y.R2.lean")
        out, calls, reason = self.run_verdict("Y.y.R2.H1", "accepted", "kernel accepted", created="2026-11-30T07:00:00Z",
                                              merged_at="2026-11-30T07:10:00Z")
        self.assert_closed(out, calls, reason, "reductions/Y.y.R2.lean")

    def test_accepted_catalogue_problem_unaffected(self):
        out, calls, reason = self.run_verdict("Erdos1.erdos_1", "accepted", "kernel accepted")
        self.assert_open(calls)
        self.assertIn("api -X PUT repos/example/test/pulls/7/merge", calls)

    def test_no_merged_pull_request_leaves_it_open(self):
        self.on_main("statements/mo-10.lean")
        out, calls, reason = self.run_verdict("mo-10", "accepted", "kernel accepted", merged_at="")
        self.assert_open(calls)

    def test_api_failure_leaves_it_open(self):
        (self.bin / "gh").write_text(GH.replace('"api repos/example/test/commits?"*) cat "$ADDED_AT" ;;',
                                                '"api repos/example/test/commits?"*) exit 1 ;;'))
        out, calls, reason = self.run_verdict("mo-6", "rejected", MISSING_STATEMENT.format(id="mo-6"))
        self.assert_open(calls)

    def test_label_keeps_a_new_head_closed(self):
        out, calls, reason = self.run_verdict("mo-5", "accepted", "kernel accepted", labels=("filed-early",))
        self.assert_closed(out, calls, reason, "statements/mo-5.lean")
        self.assertNotIn("/merge", calls)

    def assert_untouched(self, out, calls, reason):
        # an infrastructure proposal: no verdict of any kind reaches the pull request
        self.assertIn("skip: infrastructure proposal", out)
        for call in ("/merge", "/comments", "/labels", "state=closed", "commits?"):
            self.assertNotIn(call, calls)
        self.assertEqual(reason, "")
        self.assertFalse((self.slot / "decision.txt").exists())

    def test_infra_proposal_accepted_is_never_merged(self):
        self.assert_untouched(*self.run_verdict("Erdos2.erdos_2", "accepted", "kernel accepted",
                                                title="[infra] faster merger"))

    def test_infra_proposal_any_case_and_rejection(self):
        self.assert_untouched(*self.run_verdict("mo-11", "rejected", MISSING_STATEMENT.format(id="mo-11"),
                                                title="  [INFRA]: batch census cache"))

    def test_infra_proposal_not_closed_for_good(self):
        self.assert_untouched(*self.run_verdict("mo-12", "accepted", "kernel accepted", labels=("filed-early",),
                                                title="[Infra] lint speed-up"))

    def test_infra_only_as_prefix(self):
        out, calls, reason = self.run_verdict("Erdos3.erdos_3", "accepted", "kernel accepted",
                                              title="Erdos3.erdos_3 [infra]")
        self.assertIn("api -X PUT repos/example/test/pulls/7/merge", calls)


    # Flagged statements (content/open_review.json "flagged" on main): a proof of such an id, while main has none,
    # gets no verdict at all, like a number in tools/merger_hold.txt.
    def flag_on_main(self, flagged, file="content/open_review.json", confirmed=()):
        path = self.source / file
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"about": "", "confirmed": {i: {"pr": 1} for i in confirmed},
                                    "flagged": {i: {"pr": 1, "reason": "vacuous"} for i in flagged}}))
        self.git("add", ".")
        self.git("commit", "-qm", "review")

    def assert_held(self, out, calls, reason, pid):
        self.assertIn(f"held: statement {pid} is flagged", out)
        for call in ("/merge", "/comments", "/labels", "state=closed", "commits?"):
            self.assertNotIn(call, calls)
        self.assertEqual(reason, "")
        self.assertTrue((self.slot / "order_hold.flag").exists())   # merger_loop.sh: not marked done, comes back

    def assert_not_held(self, out):
        self.assertNotIn("held: statement", out)
        self.assertFalse((self.slot / "order_hold.flag").exists())

    def test_flagged_accepted_proof_is_held(self):
        self.on_main("statements/mo-20.lean")
        self.flag_on_main(["mo-20"])
        self.assert_held(*self.run_verdict("mo-20", "accepted", "kernel accepted", created="2026-11-30T09:00:00Z",
                                           merged_at="2026-11-30T08:58:40Z"), "mo-20")

    def test_flagged_catalogue_problem_and_rejection_held(self):
        self.flag_on_main(["Erdos20.erdos_20", "mo-27"])
        self.assert_held(*self.run_verdict("Erdos20.erdos_20", "accepted", "kernel accepted"), "Erdos20.erdos_20")
        self.assert_held(*self.run_verdict("mo-27", "rejected", MISSING_STATEMENT.format(id="mo-27")), "mo-27")

    def test_flagged_step_held_and_filed_early_not_applied(self):
        self.on_main("reductions/Z.z.R1.lean")
        self.flag_on_main(["Z.z.R1.H2"])
        self.assert_held(*self.run_verdict("Z.z.R1.H2", "accepted", "kernel accepted", created="2026-11-30T07:00:00Z",
                                           merged_at="2026-11-30T07:10:00Z"), "Z.z.R1.H2")

    def test_flagged_in_community_review_held(self):
        self.flag_on_main([])
        self.flag_on_main(["Erdos21.erdos_21"], file="content/community_review.json")
        self.assert_held(*self.run_verdict("Erdos21.erdos_21", "accepted", "kernel accepted"), "Erdos21.erdos_21")

    def test_resolved_flag_is_merged(self):
        self.flag_on_main(["Erdos23.erdos_23"], confirmed=["Erdos22.erdos_22"])
        out, calls, reason = self.run_verdict("Erdos22.erdos_22", "accepted", "kernel accepted")
        self.assert_not_held(out)
        self.assertIn("api -X PUT repos/example/test/pulls/7/merge", calls)

    def test_flagged_statement_pull_request_not_held(self):
        self.flag_on_main(["mo-24"])
        out, calls, reason = self.run_verdict("mo-24", "accepted", "kernel accepted", path="statements/mo-24.lean")
        self.assert_not_held(out)
        self.assertIn("api -X PUT repos/example/test/pulls/7/merge", calls)

    def test_review_file_read_from_main_not_worktree(self):
        self.flag_on_main(["Erdos25.erdos_25"])
        hold = REPO / "tools/flagged_hold.sh"
        def held(pid, *dirs):
            return subprocess.run(["bash", "-c", 'source "$0"; flagged_hold "$@"', str(hold), pid, *map(str, dirs)],
                                  capture_output=True, text=True)
        self.run_verdict("Erdos26.erdos_26", "accepted", "kernel accepted")
        base = self.slot / "base"
        review = base / "content/open_review.json"
        self.assertEqual(held("Erdos25.erdos_25", base).returncode, 0)
        # a pull request's copy in the worktree (unflagging one id, flagging another) changes nothing
        review.write_text(json.dumps({"flagged": {"Erdos26.erdos_26": {}}}))
        self.assertEqual(held("Erdos25.erdos_25", base).returncode, 0)
        self.assertNotEqual(held("Erdos26.erdos_26", base).returncode, 0)
        (base / "proofs").mkdir(exist_ok=True)
        (base / "proofs/Erdos25.erdos_25.lean").write_text("unmerged\n")   # the checked file copied in: not on main
        self.assertEqual(held("Erdos25.erdos_25", base).returncode, 0)
        # a checkout without the review file is skipped for the next one; a proof on main ends the hold
        self.assertEqual(held("Erdos25.erdos_25", self.root, self.root / "missing", base).returncode, 0)
        self.on_main("proofs/Erdos25.erdos_25.lean")
        subprocess.run(["git", "-C", str(base), "fetch", "-q", "origin", "main"], check=True)
        subprocess.run(["git", "-C", str(base), "reset", "-q", "--hard", "FETCH_HEAD"], check=True)
        self.assertNotEqual(held("Erdos25.erdos_25", base).returncode, 0)
        self.assertNotEqual(held("bad id;x", base).returncode, 0)


    def test_prerequisite_merge_time_cached_across_steps(self):
        cache = self.root / "prereq-cache"
        env = {"OMA_PREREQ_CACHE": str(cache)}
        path = "reductions/Y.y.R3.lean"
        self.on_main(path)
        _, first_calls, _ = self.run_verdict("Y.y.R3.H1", "accepted", "kernel accepted",
                                             created="2026-11-30T08:00:00Z", extra_env=env)
        self.assertIn("commits/" + "a" * 40 + "/pulls", first_calls)
        self.assert_open_with_history(first_calls, path)
        _, later_calls, _ = self.run_verdict("Y.y.R3.H2", "accepted", "kernel accepted",
                                             created="2026-11-30T08:05:00Z", extra_env=env)
        self.assert_open_with_history(later_calls, path)
        self.assertNotIn("/pulls?per_page=100", later_calls)
        out, early_calls, reason = self.run_verdict("Y.y.R3.H3", "accepted", "kernel accepted", extra_env=env)
        self.assertIn("commits?sha=main&path=" + path, early_calls)
        self.assertNotIn("/pulls?per_page=100", early_calls)
        self.assert_closed(out, early_calls, reason, path)

    def assert_open_with_history(self, calls, path):
        self.assert_open(calls)
        self.assertIn("commits?sha=main&path=" + path, calls)
        self.assertIn("api -X PUT repos/example/test/pulls/7/merge", calls)

    def test_changed_first_commit_invalidates_cached_merge_time(self):
        path = "statements/mo-31.lean"
        self.on_main(path)
        env = {"OMA_PREREQ_CACHE": str(self.root / "prereq-cache")}
        self.run_verdict("mo-31", "accepted", "kernel accepted",
                         created="2026-11-30T08:00:00Z", extra_env=env)
        out, calls, reason = self.run_verdict("mo-31", "accepted", "kernel accepted",
                                              created="2026-11-30T08:00:00Z", merged_at="2026-11-30T08:30:00Z",
                                              extra_env=env, history=f"1 {'b' * 40}")
        self.assertIn("commits/" + "b" * 40 + "/pulls", calls)
        self.assert_closed(out, calls, reason, path)

    def test_missing_local_prerequisite_still_checks_live_history(self):
        out, calls, reason = self.run_verdict("mo-32", "accepted", "kernel accepted", history=f"1 {'a' * 40}")
        self.assert_closed(out, calls, reason, "statements/mo-32.lean")

    def test_incomplete_path_history_does_not_close_or_populate_cache(self):
        cache = self.root / "prereq-cache"
        self.on_main("statements/mo-33.lean")
        _, calls, _ = self.run_verdict("mo-33", "accepted", "kernel accepted",
                                       extra_env={"OMA_PREREQ_CACHE": str(cache)}, history=f"100 {'a' * 40}")
        self.assert_open(calls)
        self.assertNotIn("/pulls?per_page=100", calls)
        self.assertEqual(list(cache.glob("*")), [])

    def test_absent_prerequisite_is_not_cached(self):
        cache = self.root / "prereq-cache"
        env = {"OMA_PREREQ_CACHE": str(cache)}
        path = "statements/mo-34.lean"
        out, calls, reason = self.run_verdict("mo-34", "rejected", MISSING_STATEMENT.format(id="mo-34"),
                                              extra_env=env)
        self.assert_closed(out, calls, reason, path)
        self.assertEqual(list(cache.glob("*")), [])
        self.on_main(path)
        _, calls, _ = self.run_verdict("mo-34", "accepted", "kernel accepted",
                                       created="2026-11-30T08:00:00Z", extra_env=env)
        self.assert_open(calls)
        self.assertIn("/pulls?per_page=100", calls)
        self.assertEqual(len(list(cache.glob("*"))), 1)

    def test_mismatched_cache_falls_back_and_refreshes(self):
        runner_temp = self.root / "runner-temp"
        env = {"GITHUB_WORKSPACE": str(self.root), "RUNNER_TEMP": str(runner_temp)}
        path = "statements/mo-35.lean"
        self.on_main(path)
        self.run_verdict("mo-35", "accepted", "kernel accepted",
                         created="2026-11-30T08:00:00Z", extra_env=env)
        entry, = (runner_temp / "oma-prereq-merged").glob("*")
        entry.write_text("other/repo\t" + path + "\t" + "a" * 40 + "\tat 2026-11-30T01:00:00Z\n")
        out, calls, reason = self.run_verdict("mo-35", "accepted", "kernel accepted", extra_env=env)
        self.assertIn("/pulls?per_page=100", calls)
        self.assert_closed(out, calls, reason, path)
        self.assertTrue(entry.read_text().startswith("example/test\t"))


if __name__ == "__main__":
    unittest.main()
