"""Check the rejected-review reader against the ordinary first-parent Git diff."""
import json
import os
import shutil
from pathlib import Path
import subprocess
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[1]


class RejectedDiffTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.source = self.root / "receiver"
        self.slot = self.root / "work_4"
        self.source.mkdir()
        (self.slot / "artifact").mkdir(parents=True)
        self.control = self.root / "base/.github/merger-rejected-diff"
        self.control.parent.mkdir(parents=True)
        self.control.write_text("use 4 4102444800\n")
        self.git("init", "-q")
        self.git("config", "user.email", "test@example.com")
        self.git("config", "user.name", "test")
        self.git("config", "uploadpack.allowFilter", "true")
        (self.source / "proofs").mkdir()
        (self.source / "proofs/old.lean").write_text("existing proof\n")
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.base = self.git("rev-parse", "HEAD")
        subprocess.run(["git", "clone", "-q", self.source.as_uri(), "base"], cwd=self.slot, check=True)

    def git(self, *args):
        return subprocess.check_output(["git", "-C", self.source, *args], text=True).strip()

    def publish(self):
        self.git("add", "-A")
        self.git("commit", "-qm", "submission")
        self.head = self.git("rev-parse", "HEAD")
        self.tip = self.git("commit-tree", "HEAD^{tree}", "-p", self.base, "-p", self.head, "-m", "preview")
        self.git("update-ref", "refs/pull/7/merge", self.tip)

    def read(self, verdict="rejected", changed=1, head=None):
        head = self.head if head is None else head
        (self.slot / "artifact/verdict.json").write_text(json.dumps({"verdict": verdict}))
        (self.slot / "pr.json").write_text(json.dumps({"state": "open", "base": {"ref": "main"},
                                                       "head": {"sha": head}, "changed_files": changed}))
        result = subprocess.run(["bash", REPO / "tools/rejected_diff.sh"], cwd=self.slot,
                                env={**os.environ, "GITHUB_WORKSPACE": str(self.root), "PR": "7", "HEAD_SHA": head},
                                text=True, capture_output=True)
        self.assertEqual(list(self.slot.glob("rejected-diff.*")), [])
        return json.loads(result.stdout) if result.returncode == 0 else None

    def test_one_file_and_fallbacks(self):
        path = "proofs/added.lean"
        (self.source / path).write_text("submitted proof\n")
        self.publish()
        self.assertEqual(self.git("diff", "--name-status", self.base, self.tip), "A\t" + path)
        self.assertEqual(self.read(), [{"filename": path, "status": "added"}])
        # The remote metadata and worker input alone cannot authorize a different head.
        self.assertIsNone(self.read(head=self.base))
        for verdict in ("accepted", "fault"):
            self.assertIsNone(self.read(verdict=verdict))
        self.assertIsNone(self.read(changed=2))
        for marker in ("use 3 4102444800", "use 4 1000000000", "use 4 4102444800 extra"):
            self.control.write_text(marker + "\n")
            self.assertIsNone(self.read())
        self.control.unlink()
        self.assertIsNone(self.read())
        self.assertFalse((self.slot / "base/.git/shallow").exists())

    def test_verdict_entry_point(self):
        (self.source / "proofs/added.lean").write_text("submitted proof\n")
        self.publish()
        (self.slot / "artifact/pr.txt").write_text("7\n")
        (self.slot / "artifact/verdict.json").write_text(json.dumps({"verdict": "rejected", "reason": "test reason"}))
        metadata = {"state": "open", "base": {"ref": "main"}, "head": {"sha": self.head}, "changed_files": 1}
        (self.slot / "github-pr.json").write_text(json.dumps(metadata))
        (self.slot / "base/data").mkdir()
        (self.slot / "base/data/catalog.json").write_text('{"problems": []}')
        (self.slot / "base/tools").mkdir()
        shutil.copy(REPO / "tools/rejected_diff.sh", self.slot / "base/tools")
        commands = self.root / "bin"
        commands.mkdir()
        gh = commands / "gh"
        gh.write_text('#!/bin/sh\n[ "$*" = "api repos/example/test/pulls/7" ] && cat github-pr.json\n')
        gh.chmod(0o755)
        gate = commands / "flock"
        gate.write_text("#!/bin/sh\nexit 1\n")
        gate.chmod(0o755)
        env = {**os.environ, "GITHUB_WORKSPACE": str(self.root), "REPO": "example/test",
               "HEAD_SHA": self.head, "PATH": str(commands) + os.pathsep + os.environ["PATH"]}
        outcomes = []
        for enabled in (True, False):
            if not enabled:
                self.control.unlink()
            result = subprocess.run(["bash", REPO / "tools/verdict_one.sh"], cwd=self.slot,
                                    env=env, text=True, capture_output=True, check=True)
            self.assertEqual("filteredrefs=" in result.stdout, enabled)
            outcomes.append([(self.slot / name).read_text() for name in ("decision.txt", "reason.txt")])
        self.assertEqual(outcomes[0], outcomes[1])
        self.assertEqual(outcomes[0][1], "test reason\n")

    def test_modified_proof(self):
        path = "proofs/old.lean"
        (self.source / path).write_text("updated proof\n")
        self.publish()
        self.assertEqual(self.git("diff", "--name-status", self.base, self.tip), "M\t" + path)
        self.assertEqual(self.read(), [{"filename": path, "status": "modified"}])

    def test_rename_requires_the_ordinary_diff(self):
        (self.source / "proofs/old.lean").rename(self.source / "proofs/new.lean")
        self.publish()
        self.assertTrue(self.git("diff", "--name-status", self.base, self.tip).startswith("R"))
        self.assertIsNone(self.read())


if __name__ == "__main__":
    unittest.main()
