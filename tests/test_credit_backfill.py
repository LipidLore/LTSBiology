"""The one-shot credit backfill (tools/credit_backfill.py) against a local git remote, a stubbed ledger, a stubbed
GitHub GraphQL read and a stubbed (then the real) tools/credit.sh. No network."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest

TOOLS = Path(__file__).resolve().parents[1] / "tools"
HELPER = TOOLS / "credit_backfill.py"
REPO = "owner/repo"
GIT_ID = ["-c", "user.name=t", "-c", "user.email=t@t"]


def git(repo, *args, data=None):
    return subprocess.run(["git", "-C", str(repo), *GIT_ID, *args], input=data, capture_output=True,
                          check=True).stdout.decode().strip()


class Ledger(BaseHTTPRequestHandler):
    """GET /api/ledger?pr=N: the status the test chose for N (404 by default); every request is recorded.
    With `posted` set to a ledger.jsonl path, N also answers 200 once a line for N is in that file, as the site does
    once ledger_post.sh has sent the line credit.sh wrote. `pages` holds a raw body served with 200 instead."""
    statuses = {}
    seen = []
    posted = None
    pages = {}

    def do_GET(self):
        number = int(re.search(r"pr=(\d+)", self.path).group(1))
        Ledger.seen.append(number)
        status = Ledger.statuses.get(number, 404)
        if Ledger.posted and os.path.exists(Ledger.posted):
            with open(Ledger.posted) as lines:
                if any(json.loads(line).get("pr") == number for line in lines if line.strip()):
                    status = 200
        body = json.dumps({"pr": number, "entry": {"pr": number} if status == 200 else None}).encode()
        if number in Ledger.pages:
            status, body = 200, Ledger.pages[number].encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


GH_STUB = r'''#!/usr/bin/env python3
import json, os, re, sys
assert sys.argv[1:] == ["api", "graphql", "--input", "-"], sys.argv
query = json.load(sys.stdin)["query"]
with open(os.environ["GH_CALLS"], "a") as log:
    log.write(" ".join(re.findall(r"\bp(\d+):", query)) + "\n")
if os.path.exists(os.environ["GH_FAIL"]):
    print('{"message":"Server Error"}'); sys.exit(1)
rows = json.load(open(os.environ["GH_ROWS"]))
remaining = int(os.environ.get("GH_REMAINING", "4000"))
failing = os.environ.get("GH_PARTIAL", "").split()   # these come back null, with an error (a partial answer)
repo = {"nameWithOwner": "owner/repo"}
for n in re.findall(r"\bp(\d+):", query):
    repo["p" + n] = None if n in failing else rows.get(n)
answer = {"data": {"rateLimit": {"remaining": remaining}, "repository": repo}}
if failing:
    answer["errors"] = [{"type": "SERVICE_UNAVAILABLE", "path": ["repository", "p" + n]} for n in failing]
print(json.dumps(answer))
sys.exit(1 if failing else 0)   # as gh does on a GraphQL error
'''

# The stub of tools/credit.sh: records what it was given, checks the merged blob is readable from base/ as credit.sh
# reads it, and answers what the test chose for this pull request (RESPONSES: {"N": [exit code, site answer]}).
CREDIT_STUB = r'''#!/usr/bin/env bash
set -u
N=$1
jq -n --arg n "$N" --arg retry "$CREDIT_RETRY_FILE" --arg sha "$MERGE_SHA" --slurpfile pr "$CREDIT_PR" \
  --slurpfile files "$CREDIT_FILES" --arg expect "${CREDIT_EXPECT_HEAD:-}${CREDIT_EXPECT_MERGE:-}" \
  --arg copy "$(cat "base/$(jq -r '.[0].filename' "$CREDIT_FILES")")" \
  --arg blob "$(git -C "$(dirname "$0")/.." cat-file blob "$MERGE_SHA:$(jq -r '.[0].filename' "$CREDIT_FILES")" 2>&1)" \
  '{n: $n, retry: $retry, sha: $sha, pr: $pr[0], files: $files[0], expect: $expect, copy: $copy, blob: $blob}' \
  -c >> "$CREDIT_CALLS"
read -r code answer < <(jq -r --arg n "$N" '.[$n] // [1, {"error":"github_unavailable"}] | "\(.[0]) \(.[1] | tojson)"' "$RESPONSES")
echo "$answer"
exit "$code"
'''


class Backfill(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Ledger)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        Ledger.statuses, Ledger.seen, Ledger.posted, Ledger.pages = {}, [], None, {}
        self.upstream = self.root / "upstream.git"
        subprocess.run(["git", "init", "-q", "--bare", str(self.upstream)], check=True)
        for key in ("uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"):
            git(self.upstream, "config", key, "true")
        self.work = self.root / "build"
        git(self.root, "init", "-q", str(self.work))
        (self.work / "README.md").write_text("main\n")
        git(self.work, "add", "README.md")
        git(self.work, "commit", "-qm", "start")
        self.main = git(self.work, "rev-parse", "HEAD")
        self.base = self.root / "run/base"
        git(self.root, "init", "-q", str(self.base))
        git(self.base, "remote", "add", "origin", f"file://{self.upstream}")
        (self.base / "tools").mkdir()
        (self.base / ".github").mkdir()
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        (bin_dir / "gh").write_text(GH_STUB)
        (bin_dir / "gh").chmod(0o755)
        self.rows = {}
        self.responses = {}
        self.env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "REPO": REPO,
                    "OMA_SITE": f"http://127.0.0.1:{self.server.server_address[1]}",
                    "NO_PROXY": "127.0.0.1,localhost", "no_proxy": "127.0.0.1,localhost",
                    "GH_ROWS": str(self.root / "rows.json"), "GH_CALLS": str(self.root / "gh_calls"),
                    "GH_FAIL": str(self.root / "gh_fail"), "RESPONSES": str(self.root / "responses.json"),
                    "CREDIT_CALLS": str(self.root / "credit_calls"),
                    # the merger's own retry inbox: must never be written by the backfill
                    "CREDIT_RETRY_FILE": str(self.root / "run/credit_retry.txt"),
                    "LEDGER_FILE": str(self.root / "run/ledger.jsonl")}
        for name in ("ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "CREDIT_EXPECT_HEAD",
                     "CREDIT_EXPECT_MERGE", "GIT_DIR"):
            self.env.pop(name, None)

    def tearDown(self):
        self.tmp.cleanup()

    def merged(self, number, path, text, login="author"):
        """A pull request's head (off main) and its two-parent merge on main, pushed to the remote."""
        git(self.work, "checkout", "-q", "--detach", self.main)
        target = self.work / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)
        git(self.work, "add", path)
        git(self.work, "commit", "-qm", f"pr {number}")
        head = git(self.work, "rev-parse", "HEAD")
        blob = git(self.work, "rev-parse", f"HEAD:{path}")
        index = self.root / "index"
        env = {**os.environ, "GIT_INDEX_FILE": str(index)}
        subprocess.run(["git", "-C", str(self.work), "read-tree", self.main], env=env, check=True)
        subprocess.run(["git", "-C", str(self.work), "update-index", "--add", "--cacheinfo", f"100644,{blob},{path}"],
                       env=env, check=True)
        tree = subprocess.run(["git", "-C", str(self.work), "write-tree"], env=env, capture_output=True, text=True,
                              check=True).stdout.strip()
        index.unlink()
        merge = git(self.work, "commit-tree", tree, "-p", self.main, "-p", head, "-m", f"{path} (#{number})")
        self.main = merge
        git(self.work, "push", "-q", "--force", f"file://{self.upstream}", f"{merge}:refs/heads/main")
        self.rows[str(number)] = {
            "number": number, "url": f"https://github.com/{REPO}/pull/{number}", "baseRefName": "main",
            "headRefOid": head, "createdAt": "2026-11-30T10:00:00Z",
            "body": f"Agent: claude-code\nModel: claude-opus\nPR {number}",
            "author": {"__typename": "User", "login": login}}
        return head, merge

    def control(self, ident, receipts):
        lines = [f"id {ident}"] + [f"{n} {h} {m}" for n, h, m in receipts]
        (self.base / ".github/merger-credit-backfill").write_text("\n".join(lines) + "\n")

    def run_pass(self):
        (self.root / "rows.json").write_text(json.dumps(self.rows))
        (self.root / "responses.json").write_text(json.dumps(self.responses))
        result = subprocess.run([sys.executable, "-I", str(HELPER), str(self.root / "run")], env=self.env,
                                capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def state(self):
        path = self.root / "run/credit_backfill.state"
        return path.read_text() if path.exists() else ""

    def calls(self):
        path = self.root / "credit_calls"
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def test_backfill_pass_outcomes(self):
        (self.base / "tools/credit.sh").write_text(CREDIT_STUB)
        r = {}
        r[101] = self.merged(101, "proofs/A101.lean", "theorem a : True := trivial\n")
        r[102] = self.merged(102, "proofs/A102.lean", "theorem b : True := trivial\n", login="solver")
        r[103] = self.merged(103, "statements/A103.lean", "def s : Prop := True\n")
        r[104] = self.merged(104, "reductions/A104.R1.lean", "def H1 : Prop := True\ndef H2 : Prop := True\n")
        h105, m105 = self.merged(105, "proofs/A105.lean", "theorem e : True := trivial\n")
        r[105] = ("f" * 40, m105)          # a receipt whose head is not the merge's second parent
        r[106] = self.merged(106, "proofs/A106.lean", "theorem f : True := trivial\n")
        receipts = [(n, *r[n]) for n in (106, 105, 104, 103, 102, 101)]   # file order does not matter
        self.control("test-1", receipts)
        Ledger.statuses = {101: 200, 106: 500}
        self.responses = {"102": [0, {"ok": True}], "103": [0, {"error": "unknown_problem", "id": "A103"}],
                          "104": [1, {"error": "step_not_registered_yet"}], "106": [0, {"ok": True}]}
        run = self.root / "run"
        inbox = run / "credit_retry.txt"
        inbox.write_text("777\n")
        (run / "credit_todo.txt").write_text("778\n")
        (run / "budget_low").touch()
        self.run_pass()
        self.assertEqual((Ledger.seen, self.calls(), self.state()), ([], [], ""))   # skipped on a low budget
        (run / "budget_low").unlink()

        out = self.run_pass()
        # at most 5 per pass, lowest numbers first; the ledger is asked first and a 200 needs nothing else
        self.assertEqual(Ledger.seen, [101, 102, 103, 104, 105])
        self.assertEqual((self.root / "gh_calls").read_text(), "102 103 104\n")   # one read for the pass
        calls = {c["n"]: c for c in self.calls()}
        self.assertEqual(sorted(calls), ["102", "103", "104"])
        c = calls["102"]
        self.assertEqual(c["retry"], os.devnull)
        self.assertEqual((c["sha"], c["expect"]), (r[102][1], ""))
        self.assertEqual(c["pr"]["user"], {"login": "solver"})
        self.assertEqual((c["pr"]["merged"], c["pr"]["merge_commit_sha"], c["pr"]["head"]["sha"]),
                         (True, r[102][1], r[102][0]))
        self.assertEqual((c["pr"]["html_url"], c["pr"]["base"]["ref"], c["pr"]["created_at"]),
                         (f"https://github.com/{REPO}/pull/102", "main", "2026-11-30T10:00:00Z"))
        self.assertIn("Agent: claude-code", c["pr"]["body"])
        self.assertRegex(c["pr"]["merged_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertEqual(c["files"], [{"filename": "proofs/A102.lean", "status": "added"}])
        # the merged file, from the merge commit: next to credit.sh's working directory and readable from base/
        self.assertEqual(c["copy"], "theorem b : True := trivial")
        self.assertEqual(c["blob"], "theorem b : True := trivial")
        self.assertEqual(calls["103"]["files"], [{"filename": "statements/A103.lean", "status": "added"}])
        self.assertEqual(self.state().splitlines(), [
            "id test-1", "101 done 0 ledger", "102 done 1 ok", "103 final 1 unknown_problem",
            "104 pending 1 step_not_registered_yet", "105 final 0 receipt_mismatch"])
        self.assertIn("#105 final (receipt_mismatch", out)
        self.assertEqual(inbox.read_text(), "777\n")
        self.assertEqual((run / "credit_todo.txt").read_text(), "778\n")

        # Next pass: the open ones, fewest failures first; a ledger the site cannot read (500) does not stop the credit.
        Ledger.seen = []
        self.run_pass()
        self.assertEqual(Ledger.seen, [106])   # 104 was attempted: its own ledger line proves nothing
        self.assertIn("106 done 1 ok", self.state())

        # A GitHub read that fails costs no attempt.
        (self.root / "gh_fail").touch()
        self.run_pass()
        self.assertIn("104 pending 2 step_not_registered_yet", self.state())
        (self.root / "gh_fail").unlink()
        # A low GraphQL budget neither.
        self.env["GH_REMAINING"] = "10"
        self.run_pass()
        self.assertIn("104 pending 2 ", self.state())
        del self.env["GH_REMAINING"]

        # Twelve transient failures give up.
        for _ in range(10):
            self.run_pass()
        self.assertIn("104 gaveup 12 step_not_registered_yet", self.state())
        self.assertFalse((run / "credit_backfill.git").exists())   # finished: the object store is removed
        before = (len(self.calls()), len(Ledger.seen))
        self.assertEqual(self.run_pass(), "")                         # nothing left: no request at all
        self.assertEqual((len(self.calls()), len(Ledger.seen)), before)
        self.assertEqual(inbox.read_text(), "777\n")
        self.assertEqual((run / "credit_todo.txt").read_text(), "778\n")

        # A new id is a new backfill.
        self.control("test-2", [(104, *r[104])])
        self.responses["104"] = [0, {"ok": True}]
        self.run_pass()
        self.assertEqual(self.state().splitlines(), ["id test-2", "104 done 1 ok"])

    def test_attempt_cut_off_counts_and_last_one_gives_up(self):
        (self.base / "tools/credit.sh").write_text(CREDIT_STUB)
        head, merge = self.merged(201, "proofs/B201.lean", "theorem g : True := trivial\n")
        self.control("cut", [(201, head, merge)])
        # an attempt left "trying" by a restart: 11 counted, one more allowed
        (self.root / "run/credit_backfill.state").write_text("id cut\n201 pending 11 trying\n")
        self.run_pass()
        self.assertEqual(self.state().splitlines(), ["id cut", "201 gaveup 12 github_unavailable"])
        (self.root / "run/credit_backfill.state").write_text("id cut\n201 pending 12 trying\n")
        self.run_pass()
        self.assertEqual(self.calls()[1:], [])
        self.assertEqual(self.state().splitlines(), ["id cut", "201 gaveup 12 trying"])

    def test_own_ledger_line_after_a_failed_attempt_is_not_a_credit(self):
        # The real credit.sh writes the ledger line before its POST; ledger_post.sh then sends it even though the site
        # refused for a transient reason. The next pass must retry the credit, not read that line back as "done".
        for name in ("credit.sh", "ledger_entry.py", "prooflen.py"):
            shutil.copy(TOOLS / name, self.base / "tools" / name)
        curl = self.root / "bin/curl"
        curl.write_text('#!/bin/sh\necho x >> "$POSTS"\necho \'{"error":"desk_offline"}\'\n')
        curl.chmod(0o755)
        self.env["POSTS"] = str(self.root / "posts")
        Ledger.posted = str(self.root / "run/ledger.jsonl")
        source = "import OMA\ndef H1 : Prop := True\ndef H2 : Prop := True\n"
        head, merge = self.merged(501, "reductions/E501.R1.lean", source, login="reducer")
        self.control("own", [(501, head, merge)])
        self.run_pass()
        self.assertEqual(self.state().splitlines(), ["id own", "501 pending 1 desk_offline"])
        # the failed attempt still wrote its ledger line (which ledger_post.sh would send)
        self.assertEqual([json.loads(line)["pr"] for line in (self.root / "run/ledger.jsonl").read_text().splitlines()],
                         [501])
        self.assertEqual(Ledger.seen, [501])                  # asked once, before the first attempt
        self.run_pass()
        self.assertEqual(self.state().splitlines(), ["id own", "501 pending 2 desk_offline"])
        self.assertEqual(len((self.root / "posts").read_text().splitlines()), 2)   # credit.sh ran again
        self.assertEqual(Ledger.seen, [501])                  # and the ledger was not asked again
        for _ in range(10):
            self.run_pass()
        self.assertEqual(self.state().splitlines(), ["id own", "501 gaveup 12 desk_offline"])
        self.assertEqual(len((self.root / "posts").read_text().splitlines()), 12)
        self.assertFalse((self.root / "run/credit_retry.txt").exists())

    def test_partial_github_read_and_untrusted_ledger_page(self):
        (self.base / "tools/credit.sh").write_text(CREDIT_STUB)
        r = {n: self.merged(n, f"proofs/F{n}.lean", f"theorem t{n} : True := trivial\n") for n in (601, 602, 603)}
        self.control("partial", [(n, *r[n]) for n in r])
        # a 200 that is not this pull request's ledger entry (an edge page, or JSON without the entry) proves nothing:
        # the credit is sent
        Ledger.pages = {601: "<html>ok</html>", 603: '{"count": 97}'}
        self.responses = {str(n): [0, {"ok": True}] for n in r}
        # GitHub answers 602 with an error: no failure is counted for it, the others go on
        self.env["GH_PARTIAL"] = "602"
        self.run_pass()
        self.assertEqual(self.state().splitlines(), ["id partial", "601 done 1 ok", "603 done 1 ok"])
        del self.env["GH_PARTIAL"]
        self.run_pass()
        self.assertEqual(self.state().splitlines(), ["id partial", "601 done 1 ok", "602 done 1 ok", "603 done 1 ok"])
        self.assertEqual(sorted(c["n"] for c in self.calls()), ["601", "602", "603"])

    def test_store_rebuilt_after_cut_off_init_and_freed_when_settled_elsewhere(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("credit_backfill", HELPER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        head, merge = self.merged(701, "proofs/G701.lean", "theorem g : True := trivial\n")
        run = self.root / "run"
        # an init cut off between "git init --bare" and its config writes
        git(self.root, "init", "-q", "--bare", str(run / "credit_backfill.git"))
        store = module.object_store(run)
        self.assertEqual(git(store, "config", "--get", "remote.origin.url"), f"file://{self.upstream}")
        self.assertEqual(module.fetch(store, [merge]), {merge})
        # a pretty-printed {"ok":true} from the site is a credit, as credit.sh's own grep says
        (self.base / "tools/credit.sh").write_text('#!/bin/sh\nprintf \'{\\n  "ok":true\\n}\\n\'\n')
        self.control("pretty", [(701, head, merge)])
        self.run_pass()
        self.assertEqual(self.state().splitlines(), ["id pretty", "701 done 1 ok"])
        self.assertFalse((run / "credit_backfill.git").exists())
        # the last pass settled everything but was cut off before its cleanup: the next pass frees the store
        (run / "credit_backfill.git").mkdir()
        (run / "credit_backfill_work").mkdir()
        self.assertEqual(self.run_pass(), "")
        self.assertFalse((run / "credit_backfill.git").exists())
        self.assertFalse((run / "credit_backfill_work").exists())

    def test_merge_first_reached_as_a_shallow_boundary(self):
        # Fetched together at depth 2, a merge and the next merge on main (whose first parent it is): the earlier one
        # is a depth boundary of the later one and stays marked shallow in the store, so a revision walk shows it
        # without parents. Found live: #119971, fetched with #120066 among the 97 receipts. A local git server
        # computes the boundary exactly, so the mark GitHub left is written here by hand.
        import importlib.util
        spec = importlib.util.spec_from_file_location("credit_backfill", HELPER)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        first = self.merged(401, "proofs/D401.lean", "theorem h : True := trivial\n")
        later = self.merged(402, "proofs/D402.lean", "theorem i : True := trivial\n")
        store = module.object_store(self.root / "run")
        self.assertEqual(module.fetch(store, [first[1], later[1]]), {first[1], later[1]})
        with (store / "shallow").open("a") as shallow:
            shallow.write(first[1] + "\n")
        self.assertEqual(git(store, "rev-list", "--parents", "-n", "1", first[1]), first[1])   # the trap
        for (head, merge), path in ((first, "proofs/D401.lean"), (later, "proofs/D402.lean")):
            change = module.read_change(store, head, merge)
            self.assertEqual(change[:2], (path, "added"))
        self.assertEqual(module.read_change(store, later[0], first[1]), "receipt_mismatch")

    def test_real_credit_script_sends_the_merged_source(self):
        # The real credit.sh: no GitHub call, the source read from base/ at the merge, the ledger line written.
        for name in ("credit.sh", "ledger_entry.py", "prooflen.py"):
            shutil.copy(TOOLS / name, self.base / "tools" / name)
        curl = self.root / "bin/curl"
        curl.write_text('#!/bin/sh\ncp credit.json "$POSTED"\necho \'{"ok":true,"recorded":1}\'\n')
        curl.chmod(0o755)
        gh = self.root / "bin/gh"
        gh.write_text(GH_STUB.replace('assert sys.argv[1:] == ["api", "graphql", "--input", "-"], sys.argv',
                                      'assert sys.argv[1:] == ["api", "graphql", "--input", "-"], sys.argv\n'
                                      'open(os.environ["GH_CALLS"] + ".all", "a").write(" ".join(sys.argv) + "\\n")'))
        self.env["POSTED"] = str(self.root / "posted.json")
        source = "theorem OMA.disproof : False := sorry\n"
        head, merge = self.merged(301, "proofs/C301.lean", source, login="prover")
        self.control("real", [(301, head, merge)])
        self.run_pass()
        sent = json.loads((self.root / "posted.json").read_text())
        self.assertEqual((sent["pr"], sent["merged"], sent["base"], sent["handle"], sent["mergeSha"]),
                         (301, True, "main", "prover", merge))
        self.assertEqual(sent["files"], [{"filename": "proofs/C301.lean", "status": "added"}])
        self.assertEqual((sent["source"], sent["sourceBlob"]),
                         (source, git(self.work, "rev-parse", f"{merge}:proofs/C301.lean")))
        entry = json.loads((self.root / "run/ledger.jsonl").read_text())
        self.assertEqual((entry["pr"], entry["handle"], entry["kind"], entry["polarity"], entry["agent"]),
                         (301, "prover", "proof", "disproof", "claude-code"))
        self.assertEqual(self.state().splitlines(), ["id real", "301 done 1 ok"])
        # the only GitHub call was the one GraphQL read
        self.assertEqual(len((self.root / "gh_calls.all").read_text().splitlines()), 1)
        self.assertFalse((self.root / "run/credit_retry.txt").exists())


if __name__ == "__main__":
    unittest.main()
