"""Exercise retry interruption, concurrent intake and restore through the actual CLI."""
import importlib.util
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

HELPER = Path(__file__).resolve().parents[1] / "tools/credit_retries.py"

spec = importlib.util.spec_from_file_location("credit_retries", HELPER)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RetryRecovery(unittest.TestCase):
    def test_interrupted_batch_and_handoff(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tool = root / "base/tools/credit.sh"
            tool.parent.mkdir(parents=True)
            tool.write_text('case "$1" in 10) exit 0;; 11) exit 1;; 12) touch "$ROOT/started"; sleep 60;; esac\n')
            inbox = root / "credit_retry.txt"
            inbox.write_text("10\n11\n12\n13\n13\n")
            (root / "credit_todo.txt").write_text("14\n10\n")
            env = {**os.environ, "ROOT": tmp, "CREDIT_RETRY_FILE": str(inbox)}
            cmd = [sys.executable, "-I", str(HELPER)]
            def snapshot():
                return subprocess.check_output([*cmd, "snapshot"], env=env, text=True)
            process = subprocess.Popen([*cmd, "retry"], env=env, start_new_session=True)
            try:
                for _ in range(200):
                    if (root / "started").exists():
                        break
                    time.sleep(0.025)
                self.assertTrue((root / "started").exists())
                with inbox.open("a") as stream:
                    stream.write("15\n")
                saved = snapshot()
                self.assertEqual(saved, "13\n14\n15\n11\n12\n")  # untried first, then by PR number
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGTERM)
                process.wait()
            self.assertEqual(snapshot(), saved)
            # New runners restore precisely the existing, one-number-per-line file.
            (root / "credit_attempts.log").unlink()
            (root / "credit_todo.txt").unlink()
            inbox.write_text(saved)
            # A new runner has no attempt journal: the same PRs, parents (lower numbers) first.
            self.assertEqual(snapshot(), "11\n12\n13\n14\n15\n")
            tool.write_text("exit 0\n")
            subprocess.run([*cmd, "retry"], env=env, check=True)
            self.assertEqual(snapshot(), "")

    def test_initial_credit_records_a_failed_file_read(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            gh = root / "gh"
            gh.write_text("#!/bin/sh\nexit 1\n")
            gh.chmod(0o755)
            pr = root / "pr.json"
            pr.write_text('{"number":17}')
            inbox = root / "credit_retry.txt"
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}",
                   "REPO": "owner/repo", "CREDIT_PR": str(pr), "CREDIT_FILES": "",
                   "CREDIT_RETRY_FILE": str(inbox), "MERGE_SHA": "a" * 40}
            result = subprocess.run(["bash", HELPER.with_name("credit.sh"), "17"],
                                    cwd=root, env=env)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(inbox.read_text(), "17\n")

    def test_exact_receipt_survives_legacy_acknowledgement_and_refused_credit(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = root / "base/tools/credit.sh"
            script.parent.mkdir(parents=True)
            script.write_text(
                '[[ "$1" == 17 && "$CREDIT_EXPECT_HEAD" == "$EXPECTED_HEAD" && '
                '"$CREDIT_EXPECT_MERGE" == "$EXPECTED_MERGE" ]] || exit 1\n'
                'printf "%s\\n" "$RESPONSE"\n'
            )
            record = f"17 {'a' * 40} {'b' * 40}\n"
            inbox = root / "credit_retry.txt"
            inbox.write_text("17\n" + record)
            journal = root / "credit_attempts.log"
            journal.write_text("done 17\n")
            env = {**os.environ, "CREDIT_RETRY_FILE": str(inbox), "EXPECTED_HEAD": "a" * 40,
                   "EXPECTED_MERGE": "b" * 40}
            cli = [sys.executable, "-I", str(HELPER)]
            self.assertEqual(subprocess.check_output([*cli, "snapshot"], env=env, text=True), record)
            subprocess.run([*cli, "retry"], env={**env, "RESPONSE": '{"error":"bad_request"}'}, check=True)
            self.assertEqual(subprocess.check_output([*cli, "snapshot"], env=env, text=True), record)
            subprocess.run([*cli, "retry"], env={**env, "RESPONSE": '{"ok":true}'}, check=True)
            self.assertEqual(subprocess.check_output([*cli, "snapshot"], env=env, text=True), "")

    def test_exact_credit_checks_live_merge_before_post(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "gh").write_text(
                '#!/bin/sh\ncase "$2" in */files) cat "$FILES";; *) cat "$PULL";; esac\n'
            )
            (root / "curl").write_text("#!/bin/sh\ncp credit.json \"$POSTED\"\necho '{\"ok\":true}'\n")
            for name in ("gh", "curl"):
                (root / name).chmod(0o755)
            pull, files, posted = (root / name for name in ("pull", "files", "posted"))
            files.write_text('[{"filename":"proofs/test.lean","status":"added"}]')
            head, sha = "a" * 40, "b" * 40
            pr = dict(number=17, merged=True, base={"ref": "main"}, head={"sha": head},
                      merge_commit_sha=sha, changed_files=1, user={"login": "author"})
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}", "REPO": "owner/repo",
                   "CREDIT_RETRY_FILE": os.devnull, "CREDIT_EXPECT_HEAD": head, "CREDIT_EXPECT_MERGE": sha,
                   "PULL": str(pull), "FILES": str(files), "POSTED": str(posted)}
            cmd = ["bash", HELPER.with_name("credit.sh"), "17"]
            for change in ({"merged": False}, {"head": {"sha": "c" * 40}}, {"merge_commit_sha": "d" * 40}):
                pull.write_text(json.dumps({**pr, **change}))
                self.assertNotEqual(subprocess.run(cmd, cwd=root, env=env).returncode, 0)
                self.assertFalse(posted.exists())
            pull.write_text(json.dumps(pr))
            subprocess.run(cmd, cwd=root, env=env, check=True, capture_output=True)
            self.assertEqual(json.loads(posted.read_text())["mergeSha"], sha)

    def test_default_credit_needs_the_pull_requests_own_merge_commit(self):
        # Default mode (verdict.yml, backlog_pass.sh): GitHub's merged flag follows the head commit, so a pull request
        # that only reuses the head of another merged one is "merged" too. Only its own merge commit earns a credit.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "gh").write_text('#!/bin/sh\necho "$2" >> "$CALLS"\n'
                                     'case "$2" in */files) cat "$FILES";; */commits/*) cat "$COMMIT" || exit 1;;\n'
                                     '*/compare/*) cat "$COMPARE" || exit 1;; *) cat "$PULL";; esac\n')
            (root / "curl").write_text("#!/bin/sh\ncp credit.json \"$POSTED\"\necho '{\"ok\":true}'\n")
            for name in ("gh", "curl"):
                (root / name).chmod(0o755)
            pull, files, commit, compare, posted, calls, retry = (
                root / name for name in ("pull", "files", "commit", "compare", "posted", "calls", "retry"))
            files.write_text('[{"filename":"proofs/Demo.lean","status":"modified"}]')
            head, sha, main = "a" * 40, "b" * 40, "c" * 40
            pr = dict(number=17, merged=True, base={"ref": "main"}, head={"sha": head}, merge_commit_sha=sha,
                      changed_files=1, user={"login": "author"}, html_url="https://github.com/owner/repo/pull/17")
            pull.write_text(json.dumps(pr))
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}", "REPO": "owner/repo",
                   "CREDIT_RETRY_FILE": str(retry), "PULL": str(pull), "FILES": str(files), "COMMIT": str(commit),
                   "COMPARE": str(compare), "POSTED": str(posted), "CALLS": str(calls)}
            for name in ("CREDIT_PR", "CREDIT_FILES", "MERGE_SHA", "CREDIT_EXPECT_HEAD", "CREDIT_EXPECT_MERGE",
                         "LEDGER_FILE", "ACTIONS_ID_TOKEN_REQUEST_URL"):
                env.pop(name, None)

            def run(parents, subject, status="behind", merge=sha):
                for path in (posted, retry, commit, compare):
                    path.unlink(missing_ok=True)
                calls.write_text("")
                if parents is not None:
                    commit.write_text(json.dumps({"sha": merge, "parents": [{"sha": p} for p in parents],
                                                  "commit": {"message": subject + "\n\nbody"}}))
                if status is not None:
                    compare.write_text(status + "\n")
                return subprocess.run(["bash", HELPER.with_name("credit.sh"), "17"], cwd=root, env=env,
                                      capture_output=True, text=True)

            # its own merge: a squash, a merge commit by tools/git_merge.sh, a merge by GitHub's button
            for parents, subject in (([main], "Demo proof (#17)"), ([main, head], "proofs/Demo.lean (#17)"),
                                     ([main, head], "Merge pull request #17 from someone/branch")):
                with self.subTest(subject=subject):
                    self.assertEqual(run(parents, subject).returncode, 0)
                    self.assertEqual(json.loads(posted.read_text())["mergeSha"], sha)
                    self.assertFalse(retry.exists())
                    self.assertNotIn("/compare/", calls.read_text())   # no extra read when the check passes
            # the head reused from #16, whose merge commit (on main) GitHub names: final, nothing sent, not retried
            for parents, subject in (([main, head], "Other proof (#16)"), ([main, head], "Merge pull request #16 from x/y"),
                                     ([main, head], "Other proof (#170)"), ([main, "d" * 40], "Demo proof (#17)"),
                                     ([main], "Demo proof"), ([main, head, "e" * 40], "Demo proof (#17)")):
                with self.subTest(subject=subject, parents=len(parents)):
                    result = run(parents, subject)
                    self.assertEqual(result.returncode, 0)
                    self.assertIn("not credited", result.stdout)
                    self.assertFalse(posted.exists())
                    self.assertFalse(retry.exists())
            # GitHub names the head itself as the merge (a fast-forward): not this pull request's own merge either
            pull.write_text(json.dumps({**pr, "merge_commit_sha": head}))
            self.assertEqual(run([main], "Demo proof (#17)", merge=head).returncode, 0)
            self.assertFalse(posted.exists())
            pull.write_text(json.dumps(pr))
            # not on main yet (a provisional merge commit), or GitHub unreadable: retried, nothing sent
            for parents, status in (([main, head], "diverged"), ([main, head], None), (None, "behind")):
                with self.subTest(parents=parents, status=status):
                    result = run(parents, "Merge %s into %s" % (head, main), status=status)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertFalse(posted.exists())
                    self.assertEqual(retry.read_text(), "17\n")

    def test_credit_survives_failing_file_list_and_sends_checked_source(self):
        # GitHub answers /pulls/N/files with 500/502 (30 Nov): the file list and the merged file come from the merge
        # commit, and the source is sent only when it hashes to the blob id GitHub gives for it.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "gh").write_text('#!/bin/sh\necho "$2" >> "$CALLS"\n'
                                     'case "$2" in */files) echo \'{"message":"Server Error"}\'; exit 1;;\n'
                                     '*/commits/*) cat "$COMMIT";; *) cat "$PULL";; esac\n')
            (root / "curl").write_text("#!/bin/sh\ncp credit.json \"$POSTED\"\necho '{\"ok\":true}'\n")
            for name in ("gh", "curl"):
                (root / name).chmod(0o755)
            pull, commit, posted, calls = (root / name for name in ("pull", "commit", "posted", "calls"))
            head, sha, main = "a" * 40, "b" * 40, "c" * 40
            path = "reductions/Demo.R1.lean"
            source = "theorem OMA.h1 : True := trivial\n\ntheorem OMA.h2 : True := trivial"
            blob = subprocess.run(["git", "hash-object", "--stdin"], input=source, capture_output=True,
                                  text=True, check=True).stdout.strip()
            patch = "@@ -0,0 +1,3 @@\n" + "\n".join("+" + line for line in source.split("\n")) + "\n\\ No newline at end of file"
            pr = dict(number=17, merged=True, base={"ref": "main"}, head={"sha": head}, merge_commit_sha=sha,
                      changed_files=1, user={"login": "author"}, html_url="https://github.com/owner/repo/pull/17")
            pull.write_text(json.dumps(pr))
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}", "REPO": "owner/repo",
                   "CREDIT_RETRY_FILE": str(root / "retry"), "CREDIT_EXPECT_HEAD": head, "CREDIT_EXPECT_MERGE": sha,
                   "PULL": str(pull), "COMMIT": str(commit), "POSTED": str(posted), "CALLS": str(calls)}
            # credit.sh outside any checkout: nothing to read locally, as in the merger's depth-1 base for old merges
            script = root / "base/tools/credit.sh"
            script.parent.mkdir(parents=True)
            script.write_text(HELPER.with_name("credit.sh").read_text())
            def run(parents, file_blob=blob, file_patch=patch):
                posted.unlink(missing_ok=True)
                calls.write_text("")
                commit.write_text(json.dumps({"sha": sha, "parents": [{"sha": p} for p in parents], "files": [
                    {"filename": path, "status": "added", "sha": file_blob, "patch": file_patch}]}))
                return subprocess.run(["bash", script, "17"], cwd=root, env=env, capture_output=True)
            self.assertEqual(run([main, head]).returncode, 0)
            sent = json.loads(posted.read_text())
            self.assertEqual(sent["files"], [{"filename": path, "status": "added"}])
            self.assertEqual((sent["source"], sent["sourceBlob"]), (source, blob))
            # one read of the merge commit serves both the file list and the source
            self.assertEqual(calls.read_text().count("/commits/"), 1)
            # a squash commit (one parent) is the pull request's change too; with a trailing newline this time
            self.assertEqual(run([main], *(lambda s: (subprocess.run(["git", "hash-object", "--stdin"], input=s,
                capture_output=True, text=True, check=True).stdout.strip(),
                "@@ -0,0 +1,3 @@\n" + "\n".join("+" + l for l in source.split("\n"))))(source + "\n")).returncode, 0)
            self.assertEqual(json.loads(posted.read_text())["source"], source + "\n")
            # a merge whose second parent is not the head says nothing about this pull request: retried, not posted
            self.assertNotEqual(run([main, "d" * 40]).returncode, 0)
            self.assertFalse(posted.exists())
            self.assertEqual((root / "retry").read_text(), "17\n")
            # a copy that does not hash to GitHub's blob id is never sent: the site reads GitHub as before
            self.assertEqual(run([main, head], file_blob="e" * 40).returncode, 0)
            sent = json.loads(posted.read_text())
            self.assertNotIn("source", sent)
            self.assertEqual(sent["files"], [{"filename": path, "status": "added"}])
            self.assertEqual(run([main, head], file_patch=patch.replace("+theorem OMA.h2", " theorem OMA.h2")).returncode, 0)
            self.assertNotIn("source", json.loads(posted.read_text()))

    def test_merge_time_credit_reads_the_merged_file_locally(self):
        # At merge time the slot's checkout holds the head (tools/git_merge.sh): no GitHub call is needed at all.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            base = root / "base"
            (base / "tools").mkdir(parents=True)
            (base / "tools/credit.sh").write_text(HELPER.with_name("credit.sh").read_text())
            (base / "proofs").mkdir()
            (base / "proofs/Demo.lean").write_text("theorem OMA.disproof : False := sorry\n")
            git = ["git", "-C", str(base), "-c", "user.name=t", "-c", "user.email=t@t"]
            subprocess.run([*git, "init", "-q"], check=True)
            subprocess.run([*git, "add", "proofs/Demo.lean"], check=True)
            subprocess.run([*git, "commit", "-qm", "head"], check=True)
            head = subprocess.run([*git, "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
            blob = subprocess.run([*git, "rev-parse", "HEAD:proofs/Demo.lean"], capture_output=True, text=True,
                                  check=True).stdout.strip()
            (root / "gh").write_text("#!/bin/sh\necho called >> \"$CALLS\"\nexit 1\n")
            (root / "curl").write_text("#!/bin/sh\ncp credit.json \"$POSTED\"\necho '{\"ok\":true}'\n")
            for name in ("gh", "curl"):
                (root / name).chmod(0o755)
            (root / "pr.json").write_text(json.dumps(dict(number=17, merged=True, base={"ref": "main"},
                head={"sha": head}, user={"login": "author"}, html_url="https://github.com/owner/repo/pull/17")))
            (root / "files.json").write_text('[{"filename":"proofs/Demo.lean","status":"added"}]')
            env = {**os.environ, "PATH": f"{root}:{os.environ['PATH']}", "REPO": "owner/repo",
                   "CREDIT_RETRY_FILE": os.devnull, "CREDIT_PR": str(root / "pr.json"),
                   "CREDIT_FILES": str(root / "files.json"), "MERGE_SHA": "f" * 40,
                   "POSTED": str(root / "posted"), "CALLS": str(root / "calls")}
            subprocess.run(["bash", base / "tools/credit.sh", "17"], cwd=root, env=env, check=True, capture_output=True)
            sent = json.loads((root / "posted").read_text())
            self.assertEqual((sent["source"], sent["sourceBlob"], sent["mergeSha"]),
                             ("theorem OMA.disproof : False := sorry\n", blob, "f" * 40))
            self.assertFalse((root / "calls").exists())

    def test_limit_and_retry_rotation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tool = root / "base/tools/credit.sh"
            tool.parent.mkdir(parents=True)
            tool.write_text('echo "$1" >> "$ROOT/started"; exit 1\n')
            inbox = root / "credit_retry.txt"
            inbox.write_text("".join(f"{n}\n" for n in range(1, 42)))
            env = {**os.environ, "ROOT": tmp, "CREDIT_RETRY_FILE": str(inbox)}
            for _ in range(2):
                subprocess.run([sys.executable, "-I", HELPER, "retry"], env=env, check=True)
            seen = (root / "started").read_text().splitlines()
            self.assertEqual(len(seen), 60)
            self.assertEqual(seen[:41], [str(n) for n in range(1, 42)])

    def test_credit_batch_requires_complete_matching_github_data(self):
        number = b"17"
        repo = "owner/repo"
        row = dict(number=17, merged=True, url="https://github.com/owner/repo/pull/17",
                   mergedAt="2026-11-29T08:00:00Z", createdAt="2026-11-28T08:00:00Z",
                   mergeCommit={"oid": "a" * 40}, author={"__typename": "User", "login": "author"},
                   baseRefName="main", body="credit", changedFiles=1,
                   files={"totalCount": 1, "nodes": [{"path": "proofs/test.lean", "changeType": "MODIFIED"}]})
        pr, files = module.merged_input(repo, number, row)
        self.assertEqual((pr["user"]["login"], pr["merge_commit_sha"]), ("author", "a" * 40))
        self.assertEqual(files, [{"filename": "proofs/test.lean", "status": "modified"}])
        for change in ({"merged": False}, {"number": 18}, {"url": "elsewhere"}, {"baseRefName": "next"},
                       {"author": None}, {"author": {"__typename": "Bot", "login": "author"}},
                       {"changedFiles": 2}, {"mergeCommit": None}, {"body": None},
                       {"files": {"totalCount": 2, "nodes": row["files"]["nodes"]}}):
            with self.subTest(change=change):
                self.assertIsNone(module.merged_input(repo, number, {**row, **change}))
        reply = {"data": {"rateLimit": {"remaining": 4000},
                          "repository": {"nameWithOwner": repo, "p17": row}}}
        with mock.patch.dict(os.environ, REPO=repo), mock.patch.object(module.subprocess, "run") as gh:
            gh.return_value.stdout = json.dumps(reply)
            self.assertEqual(module.batch_inputs([number]), {number: (pr, files)})
            exact = {number: ("b" * 40, "a" * 40)}
            row["headRefOid"] = "b" * 40
            gh.return_value.stdout = json.dumps(reply)
            self.assertEqual(module.batch_inputs([number], exact=exact), {number: (pr, files)})
            self.assertIn("headRefOid", json.loads(gh.call_args.kwargs["input"])["query"])
            for key, value in (("headRefOid", "c" * 40), ("mergeCommit", {"oid": "d" * 40})):
                response = {**row, key: value}
                reply["data"]["repository"]["p17"] = response
                gh.return_value.stdout = json.dumps(reply)
                self.assertEqual(module.batch_inputs([number], exact=exact), {})
            reply["data"]["repository"]["p17"] = row
            reply["data"]["rateLimit"]["remaining"] = 50
            gh.return_value.stdout = json.dumps(reply)
            self.assertEqual(module.batch_inputs([number]), {})
            reply["errors"] = [{"message": "unavailable"}]
            reply["data"]["rateLimit"]["remaining"] = 4000
            gh.return_value.stdout = json.dumps(reply)
            self.assertEqual(module.batch_inputs([number]), {})
            gh.side_effect = subprocess.TimeoutExpired("read", 15)
            self.assertEqual(module.batch_inputs([number]), {})

    def test_extra_retries_need_confirmations_and_batched_github_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            control = root / "base/.github/merger-credit-retries"
            control.parent.mkdir(parents=True)
            tool = root / "base/tools/credit.sh"
            tool.parent.mkdir()
            tool.write_text('if [[ -n ${CREDIT_PR:-} ]]; then echo "$1 batched"; else echo "$1 rest"; fi >> "$ROOT/calls"\n'
                            'if [[ $1 == 32 ]]; then echo limit; exit 1; fi\n'
                            'if [[ ${REPLY:-ok} == ok ]]; then echo \'{"ok":true}\'; else echo \'{"error":"bad_request"}\'; fi\n')
            inbox = root / "credit_retry.txt"
            numbers = [str(i).encode() for i in range(1, 51)]
            inbox.write_bytes(b"\n".join(numbers) + b"\n")
            def inputs(chunk):
                return {n: ({"merge_commit_sha": "a" * 40}, []) for n in chunk if n != b"8"}
            env = {"ROOT": tmp, "CREDIT_RETRY_FILE": str(inbox)}
            with mock.patch.dict(os.environ, env), mock.patch.object(module.time, "sleep"), \
                    mock.patch.object(module, "batch_inputs", side_effect=inputs) as lookup:
                control.write_text("batch 60 4102444800\n")
                for reply, expected in (("final-refusal", 30), ("ok", 32)):
                    with self.subTest(reply=reply), mock.patch.dict(os.environ, REPLY=reply):
                        (root / "calls").write_text("")
                        (root / "credit_attempts.log").write_text("")
                        module.retry(root, numbers)
                        calls = (root / "calls").read_text().splitlines()
                        self.assertEqual(len(calls), expected)
                        self.assertEqual(calls[7], "8 rest")
                        self.assertEqual(calls[-1], f"{expected} batched")
                        if expected == 32:
                            self.assertIn(b"32", module.pending(root))
                            self.assertNotIn(b"31", module.pending(root))
                (root / "budget_low").touch()
                self.assertEqual(module.batch_limit(root), 0)
                (root / "budget_low").unlink()
                control.write_text("batch 60 1000000000\n")
                lookup.reset_mock()
                module.retry(root, numbers)
                lookup.assert_not_called()


if __name__ == "__main__":
    unittest.main()
