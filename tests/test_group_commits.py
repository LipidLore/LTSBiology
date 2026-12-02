"""Exercise the verified group builder on local Git objects."""
import base64
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import group_commits


class GroupCommitsTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        previous = Path.cwd()
        os.chdir(scratch.name)
        self.addCleanup(os.chdir, previous)
        self.base = Path("base")
        self.req = Path("req")
        self.req.mkdir()
        self.git("init", "-q", "-b", "main", "base", inside=False)
        self.git("config", "user.name", "fixture")
        self.git("config", "user.email", "fixture@example.test")
        (self.base / "proofs").mkdir()
        (self.base / "tools").mkdir()
        shutil.copy(ROOT / "tools/prooflen.py", self.base / "tools")
        self.write("proofs/existing.lean", "long " * 80)
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.main = self.git("rev-parse", "HEAD")
        self.heads = []
        self.paths = []
        self.add_submissions(["proofs/new.lean", "proofs/existing.lean", "proofs/O'Neil.lean", "proofs/last.lean"])

    def add_submissions(self, paths):
        for path in paths:
            i = len(self.paths)
            self.paths.append(path)
            self.git("checkout", "-q", "--detach", self.main)
            self.write(path, f"accepted file {i}\n")
            self.git("add", path)
            self.git("commit", "-qm", f"submission {i}")
            head = self.git("rev-parse", "HEAD")
            self.heads.append(head)
            mode = "replace" if i == 1 else "new"
            title = base64.b64encode(f"Contributor's title #{i}\nsecond line".encode()).decode()
            (self.req / str(i)).write_text(f"{i}\t{head}\t{path}\t{mode}\t1\t{title}\t-\n")

    def git(self, *args, inside=True):
        cmd = ["git", "-C", "base"] if inside else ["git"]
        return subprocess.check_output(cmd + list(args)).decode().strip()

    def write(self, path, content):
        (self.base / path).write_text(content)

    def build(self, main=None):
        return subprocess.run([sys.executable, "-I", str(ROOT / "tools/group_commits.py"),
                               main or self.main, str(self.req), "0", "1", "2", "3"],
                              capture_output=True, text=True)

    def test_filtered_group_push_and_ordinary_fallback(self):
        self.add_submissions([f"proofs/group-{i}.lean" for i in range(5, 18)])
        root = Path.cwd()
        writer = root / "base_1"
        self.base.rename(writer)
        self.base.symlink_to(writer, target_is_directory=True)
        policy = self.base / ".github"
        policy.mkdir()
        (policy / "merger-group-build").write_text("use 1 4102444800\n")
        shutil.copy(ROOT / "tools/group_commits.py", self.base / "tools")
        remote = root / "server.git"
        self.git("init", "-q", "--bare", str(remote), inside=False)
        def server(*args):
            return self.git("-C", str(remote), *args, inside=False)
        server("config", "uploadpack.allowFilter", "true")
        server("config", "uploadpack.allowAnySHA1InWant", "true")
        self.git("remote", "add", "origin", remote.as_uri())
        refs = [head + ":refs/pull/" + str(i) + "/head" for i, head in enumerate(self.heads, 1)]
        self.git("push", "-q", "origin", "main", *refs)
        config = (writer / ".git/config").read_bytes()
        # Run the production leader and its result publication, with only the
        # remote and the spool redirected to this private fixture.
        source = (ROOT / "tools/git_merge.sh").read_text()
        ref_retry = source[source.index("REFS_FAIL="):source.index("\nmerge_alone()")]
        functions = ref_retry + source[source.index("\ntry_group_build()"):source.index("\nfor (( ROUND=")]
        functions = functions.replace("/tmp/oma-last-group-push", '"$GITHUB_WORKSPACE/last-group-push"')
        work = root / "work_1"
        work.mkdir()
        (work / "base").symlink_to(writer, target_is_directory=True)
        spool = root / "spool"
        spool.mkdir()
        self.req.rename(spool / "req")
        self.req = spool / "req"
        (spool / "res").mkdir()
        templates = [(self.req / str(i)).read_text().strip().split("\t") for i in range(len(self.heads))]
        # Production request IDs start with a fixed-width epoch timestamp.
        for request in self.req.iterdir():
            request.unlink()
        script = functions + '''
G="git -C base"; MAXCHAIN=60; RACE="non-fast-forward"; MYREPO=$(git -C base rev-parse --absolute-git-dir)
ID=(-c user.name=fixture -c user.email=fixture@example.test)
lead
'''
        cases = [
            (2, "small-fetch", "index small-fetch"),
            (3, "small-fetch", "index small-fetch"),
            (2, "small-fallback", "index small-fetch-fallback"),
            (2, "small-expired", "index"),
            (4, "use", "filtered"),
            (3, "use-small", "index"),
            (4, "use-small", "filtered"),
            (7, "use-small", "filtered"),
            (8, "use-small", "group"),
            (4, "use-slot-objects", "slots"),
            (4, "missing-slot", "group"),
            (4, "other-slot", "filtered"),
            (4, "invalid-slot-limit", "group"),
            (3, "use-slot-objects", "index"),
            (4, "disabled", "group"),
            (4, "refused-group", None),
            (4, "transport-retry", "filtered retried-push"),
            (4, "transport-ack", "filtered confirmed-push"),
            (4, "transport-double-ack", "filtered confirmed-push"),
            (4, "transport-stale", None),
            (4, "transport-main-moved", None),
            (4, "transport-expired", None),
            (4, "transport-disabled", None),
            (4, "transport-policy", None),
            (4, "transport-permanent", None),
            (8, "complete-pilot", "filtered"),
            (8, "expired-pilot", "group"),
            (17, "complete-pilot", "group"),
            (8, "transport-complete", "filtered complete-retry"),
            (8, "transport-complete-changed", None),
            (8, "transport-complete-fetch-error", None),
            (8, "transport-complete-disabled-during-fetch", None),
            (8, "transport-complete-rate-limited", None),
            (8, "transport-complete-lost-ack", "filtered confirmed-push"),
            (4, "incomplete-pack", "group pack-retry"),
            (4, "missing-source", "group"),
            (3, "use", "index"),
            (3, "use-triples", "filtered"),
            (2, "use-triples", "index"),
            (3, "expired", "index"),
            (3, "missing-source", "index"),
        ]
        for count, case, builder in cases:
            with self.subTest(count=count, case=case):
                server("update-ref", "refs/heads/main", self.main)
                switch = policy / "merger-filtered-groups"
                mode = "use-triples" if case in ("missing-source", "expired") else case
                if case == "missing-slot":
                    mode = "use-slot-objects"
                expiry = 1000000000 if case == "expired" else 4102444800
                if mode == "use-slot-objects":
                    switch.write_text(f"{mode} 1 {expiry} 1\n")
                elif case == "other-slot":
                    switch.write_text(f"use-slot-objects 2 {expiry} 1\n")
                elif case == "invalid-slot-limit":
                    switch.write_text(f"use-slot-objects 1 {expiry} 2\n")
                else:
                    switch.write_text(f"{mode} 1 {expiry}\n")
                if case == "other-slot":
                    (policy / "merger-group-build").write_text("use 2 4102444800\n")
                    target = root / "work_2"
                    work.rename(target)
                else:
                    target = work
                small = case.startswith("small-")
                if small:
                    # A fresh leader has only its own head. The waiting slots
                    # retain their private request refs for the ordinary fallback.
                    small_control = policy / "merger-small-fetch"
                    limit = 1000000000 if case == "small-expired" else 4102444800
                    small_control.write_text(f"use 1 {limit}\n")
                    leader = work / "leader"
                    self.git("init", "-q", str(leader), inside=False)
                    self.git("-C", str(leader), "remote", "add", "origin", remote.as_uri(), inside=False)
                    self.git("-C", str(leader), "fetch", "-q", "--depth=1", "origin", "refs/pull/1/head", inside=False)
                    shutil.copytree(writer / "tools", leader / "tools")
                    (work / "base").unlink()
                    (work / "base").symlink_to(leader, target_is_directory=True)
                    for i, head in enumerate(self.heads[:count], 1):
                        self.git("update-ref", f"refs/oma/req/{i}", head)
                    if case == "small-fallback":
                        server("update-ref", "refs/heads/contributor", self.heads[1])
                        server("update-ref", "-d", "refs/pull/2/head")
                if case == "incomplete-pack":
                    switch.write_text("use 1 4102444800\n")
                    hook = remote / "hooks/pre-receive"
                    hook.write_text("#!/bin/sh\nrm -f hooks/pre-receive\n"
                                    "echo 'missing object from promisor remote; unpack failed' >&2\nexit 1\n")
                    hook.chmod(0o755)
                if case == "refused-group":
                    (root / "merger_out.txt").touch()
                    hook = remote / "hooks/pre-receive"
                    hook.write_text("#!/bin/sh\nrm -f hooks/pre-receive\n"
                                    "echo 'remote detail that stays private' >&2\n"
                                    # an object id with 403 in it is not an HTTP 403 (this made the test flaky)
                                    "echo 'see object 4030c0ffee' >&2\nexit 1\n")
                    hook.chmod(0o755)
                # These are independent pushes to a local fixture repository.
                env = dict(os.environ, GITHUB_WORKSPACE=str(root), Q=str(spool), OMA_PUSH_GAP="0")
                retry_marker = policy / "merger-transport-retry"
                retry_marker.unlink(missing_ok=True)
                if case in ("complete-pilot", "expired-pilot"):
                    switch.write_text("use-small 1 4102444800\n")
                    until = 1000000000 if case == "expired-pilot" else 4102444800
                    retry_marker.write_text(f"complete 1 {until}\n")
                if case.startswith("transport-"):
                    switch.write_text("use 1 4102444800\n")
                    if case != "transport-disabled":
                        until = 1000000000 if case == "transport-expired" else 4102444800
                        retry_mode = "complete" if case.startswith("transport-complete") else "use"
                        retry_marker.write_text(f"{retry_mode} 1 {until}\n")
                    (root / "merger_out.txt").touch()
                    shim = root / case
                    shim.mkdir()
                    wrapper = shim / "git"
                    wrapper.write_text("""#!/bin/sh
case " $* " in
  *" push "*)
    for arg do ref=$arg; done
    echo "$ref" >> "$PUSH_COUNT"
    count=$(wc -l < "$PUSH_COUNT")
    if [ "$count" -gt 1 ] && [ "$TEST_CASE" = transport-retry ]; then exec "$REAL_GIT" "$@"; fi
    if [ "$count" -gt 1 ]; then
      case "$TEST_CASE" in
        transport-complete|transport-complete-lost-ack)
          case " $* " in *"--git-dir="*) exit 2 ;; esac
          "$REAL_GIT" "$@" || exit 1
          [ "$TEST_CASE" = transport-complete ] && exit 0 ;;
      esac
    fi
    if [ "$TEST_CASE" = transport-ack ] || { [ "$TEST_CASE" = transport-double-ack ] && [ "$count" -gt 1 ]; }; then
      "$REAL_GIT" "$@" || exit 1
    fi
    if [ "$TEST_CASE" = transport-stale ]; then "$REAL_GIT" --git-dir="$SERVER" update-ref refs/pull/1/head "$OTHER"; fi
    if [ "$TEST_CASE" = transport-main-moved ]; then "$REAL_GIT" --git-dir="$SERVER" update-ref refs/heads/main "$OTHER"; fi
    case "$TEST_CASE" in
      transport-policy) echo "RPC failed: HTTP 403" >&2 ;;
      transport-complete-rate-limited) echo "RPC failed: HTTP 429" >&2 ;;
      *) echo "RPC failed: connection reset" >&2 ;;
    esac
    exit 1 ;;
  *" --no-write-fetch-head "*)
    case "$TEST_CASE" in
      transport-complete-fetch-error) exit 1 ;;
      transport-complete-disabled-during-fetch) rm "$GITHUB_WORKSPACE/base/.github/merger-transport-retry" ;;
      transport-complete-changed) "$REAL_GIT" --git-dir="$SERVER" update-ref refs/pull/1/head "$OTHER" ;;
    esac ;;
esac
exec "$REAL_GIT" "$@"
""")
                    if case.startswith("transport-complete"):
                        switch.write_text("use-small 1 4102444800\n")
                    wrapper.chmod(0o755)
                    env.update(PATH=str(shim) + os.pathsep + env["PATH"], REAL_GIT=shutil.which("git"),
                               PUSH_COUNT=str(shim / "count"), TEST_CASE=case, SERVER=str(remote), OTHER=self.heads[1])
                if case == "disabled":
                    switch.unlink()
                for i, fields in enumerate(templates[:count]):
                    fields = fields.copy()
                    fields[0] = str(i + 1)
                    fields[4] = str(os.getpid())
                    fields[6] = str(writer / ".git") if case not in ("missing-source", "missing-slot") else "-"
                    (self.req / f"{i:03}").write_text("\t".join(fields) + "\n")
                run = subprocess.run(["bash", "-u", "-c", script], cwd=target, text=True,
                                     env=env, capture_output=True)
                self.assertEqual(len(list((spool / "res").iterdir())), count, run.stderr)
                if small:
                    if case == "small-fallback":
                        server("update-ref", "refs/pull/2/head", self.heads[1])
                        server("update-ref", "-d", "refs/heads/contributor")
                    small_control.unlink()
                    (work / "base").unlink()
                    (work / "base").symlink_to(writer, target_is_directory=True)
                    shutil.rmtree(leader)
                    if case == "small-expired":
                        self.assertNotIn("small-fetch", run.stderr)
                if case == "other-slot":
                    target.rename(work)
                    (policy / "merger-group-build").write_text("use 1 4102444800\n")
                self.assertEqual(run.returncode, 0, run.stderr)
                if case.startswith("transport-"):
                    expected = 2 if case in ("transport-retry", "transport-double-ack", "transport-permanent",
                                             "transport-complete", "transport-complete-lost-ack") else 1
                    pushed = (shim / "count").read_text().splitlines()
                    self.assertEqual(len(pushed), expected, run.stderr)
                    self.assertEqual(len(set(pushed)), 1, "a retry must use the very same commit")
                    if case in ("transport-stale", "transport-complete-changed"):
                        server("update-ref", "refs/pull/1/head", self.heads[0])
                    if builder is None:
                        expected_main = self.heads[1] if case == "transport-main-moved" else self.main
                        self.assertEqual(server("rev-parse", "main"), expected_main)
                        for i in range(count):
                            receipt = spool / "res" / f"{i:03}"
                            self.assertEqual(receipt.read_text(), "ALONE\t-\n")
                            receipt.unlink()
                        continue
                if case == "refused-group":
                    self.assertEqual(server("rev-parse", "main"), self.main)
                    self.assertRegex((root / "merger_out.txt").read_text(),
                                     r"^\d\d:\d\d:\d\d writer fallback: 4/4 individual, slot=1, builder=group, reason=other-refusal\n$")
                    for i in range(count):
                        receipt = spool / "res" / f"{i:03}"
                        self.assertEqual(receipt.read_text(), "ALONE\t-\n")
                        receipt.unlink()
                    continue
                self.assertIn("builder=" + builder, run.stderr)
                self.assertIn(f"slot={target.name.removeprefix('work_')} requests={count}\n", run.stderr)
                parent = self.main
                for i, (path, head) in enumerate(zip(self.paths[:count], self.heads[:count], strict=True)):
                    receipt = spool / "res" / f"{i:03}"
                    result, commit = receipt.read_text().strip().split("\t")
                    self.assertEqual(result, "OK")
                    self.assertEqual(server("show", "-s", "--format=%P", commit), parent + " " + head)
                    self.assertEqual(server("diff", "--name-only", parent, commit), path)
                    self.assertEqual(server("rev-parse", commit + ":" + path), self.git("rev-parse", head + ":" + path))
                    parent = commit
                    receipt.unlink()
                self.assertEqual(server("rev-parse", "refs/heads/main"), parent)
                self.assertEqual((writer / ".git/config").read_bytes(), config)

    def test_chain_and_independent_diff(self):
        result = self.build()
        self.assertEqual(result.returncode, 0, result.stderr)
        commits = [row.split("\t")[2] for row in result.stdout.splitlines()]
        self.assertEqual(len(commits), len(self.paths))
        before = self.main
        requests = []
        for i, (commit, head, path) in enumerate(zip(commits, self.heads, self.paths, strict=True)):
            self.assertEqual(self.git("show", "-s", "--format=%P", commit), before + " " + head)
            self.assertEqual(self.git("diff", "--name-only", before, commit), path)
            blob = self.git("rev-parse", head + ":" + path)
            self.assertEqual(self.git("rev-parse", commit + ":" + path), blob)
            self.assertEqual(self.git("show", "-s", "--format=%B", commit), f"Contributor's title #{i}\nsecond line")
            mode = b"replace" if i == 1 else b"new"
            requests.append((head.encode(), path.encode(), mode, b"", blob.encode()))
            before = commit
        self.assertEqual(self.git("for-each-ref", "refs/oma"), "")

        # Returning a chain with the wrong checked blob must send the entire group back.
        h, p, mode, msg, _ = requests[-1]
        requests[-1] = h, p, mode, msg, requests[0][-1]
        self.assertFalse(group_commits.verify([c.encode() for c in commits], requests, self.main.encode(), Path.cwd()))

    def test_moved_tip_and_unchanged_shortest_rule(self):
        result = self.build(self.heads[0])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.splitlines()[0], "0\tRULE\talready on main")
        self.assertEqual([r.split("\t")[1] for r in result.stdout.splitlines()[1:]], ["OK"] * 3)
        trailing_duplicate = self.build(self.heads[-1])
        self.assertEqual(trailing_duplicate.returncode, 0, trailing_duplicate.stderr)
        self.assertEqual(trailing_duplicate.stdout.splitlines()[-1], "3\tRULE\talready on main")
        unchanged = self.build(self.heads[1])
        self.assertNotEqual(unchanged.returncode, 0)
        self.assertEqual(unchanged.stdout, "")

    def test_conflicting_paths_or_heads(self):
        request = self.req / "3"
        orig = request.read_text()
        for invalid in (orig.replace(self.paths[3], self.paths[0]),
                        orig.replace(self.heads[3], self.heads[2])):
            request.write_text(invalid)
            result = self.build()
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, "")



class WriterHeadTest(unittest.TestCase):
    def test_packet_and_fallback_through_writer(self):
        # Deliberately stop at the next writer check. This exercises admission
        # and its ordinary fallback without needing a pushable repository.
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            slot = root / "work_2"
            slot.mkdir()
            (slot / "base").symlink_to(ROOT, target_is_directory=True)
            control = root / "base/.github/merger-head-reads"
            control.parent.mkdir(parents=True)
            commands = root / "commands"
            commands.mkdir()
            git = commands / "git"
            git.write_text("""#!/bin/sh
case "$3" in
  remote) printf '%s\\n' "$ORIGIN" ;;
  ls-remote) echo ordinary >> "$CALLS"; printf '%s\\trefs/pull/10/head\\n' "$LIVE" ;;
  *) exit 1 ;;
esac
""")
            curl = commands / "curl"
            curl.write_text("""#!/bin/sh
cat > "$REQUEST"
echo limited >> "$CALLS"
cat "$RESPONSE"
exit "$HTTP_RC"
""")
            git.chmod(0o755)
            curl.chmod(0o755)
            calls, request, response = [root / name for name in ("calls", "request", "response")]
            sha, moved = "a" * 40, "b" * 40
            repo = "fixture/repository"
            origin = "https://github.com/" + repo + ".git"
            env = dict(os.environ, PATH=str(commands) + ":" + os.environ["PATH"], CALLS=str(calls), REQUEST=str(request),
                       RESPONSE=str(response), GITHUB_WORKSPACE=str(root), PR="10", FPATH="proofs/q.lean",
                       MODE="new", REPO=repo, HEAD_SHA=sha)
            # The lengths include the four hexadecimal digits and final newline.
            positive = b"003f" + sha.encode() + b" refs/pull/10/head\n0000\n200 application/x-git-upload-pack-result"
            use = "use 2 4102444800"
            for policy, url, reply, rc, live, reads, admitted in [
                (use, origin, positive, 0, sha, ["limited"], True),
                ("shadow 2 4102444800", origin, positive, 0, moved, ["limited", "ordinary"], False),
                (use, origin, positive.replace(sha.encode(), moved.encode()), 0, moved, ["limited", "ordinary"], False),
                (use, origin, positive.replace(b"10/head", b"11/head"), 0, moved, ["limited", "ordinary"], False),
                (use, origin, positive.replace(b"0000\n", b""), 0, sha, ["limited", "ordinary"], True),
                (use, origin, positive + b"\x00", 0, moved, ["limited", "ordinary"], False),
                (use, origin, positive.replace(b"200", b"302"), 0, moved, ["limited", "ordinary"], False),
                (use, origin, positive, 28, sha, ["limited", "ordinary"], True),
                (use, origin + ".other", positive, 0, moved, ["ordinary"], False),
                ("use 1 4102444800", origin, positive, 0, moved, ["ordinary"], False),
                ("use 2 1000000000", origin, positive, 0, moved, ["ordinary"], False),
                ("", origin, positive, 0, sha, ["ordinary"], True),
            ]:
                with self.subTest(policy=policy, reads=reads, admitted=admitted, reply=reply):
                    calls.write_bytes(b"")
                    response.write_bytes(reply)
                    if policy:
                        control.write_text(policy + "\n")
                    else:
                        control.unlink(missing_ok=True)
                    result = subprocess.run(["bash", ROOT / "tools/git_merge.sh"], cwd=slot, capture_output=True,
                                            text=True, env=dict(env, ORIGIN=url, LIVE=live, HTTP_RC=str(rc)))
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("cannot fetch the head" if admitted else "head moved", result.stderr)
                    self.assertEqual(calls.read_text().splitlines(), reads)
                    if "limited" in reads:
                        self.assertEqual(request.read_bytes(), b"0014command=ls-refs\n00010021ref-prefix refs/pull/10/head\n0000")
            self.assertIn("shadow disagreement", (root / "merger_out.txt").read_text())


if __name__ == "__main__":
    unittest.main()
