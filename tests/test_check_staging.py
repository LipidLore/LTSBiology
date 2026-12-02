#!/usr/bin/env python3
"""Exercise staging with real Lean and Lake. Run with the pinned toolchain on PATH."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
STATEMENT = """import Mathlib
namespace OMA.S_staging_fixture
theorem main : ∀ n : Nat, (0 + n) + 0 = n := by sorry
end OMA.S_staging_fixture
"""
REDUCTION = """import /- explanation -/OMAStatements.S_staging_fixture
/- This import is documentation only.
import OMAStatements.S_unused
-/
namespace OMA.R_staging_fixture_R1
def H1 : Prop := ∀ n : Nat, 0 + n = n
def H2 : Prop := ∀ n : Nat, n + 0 = n
theorem main : H1 → H2 → type_of% @OMA.S_staging_fixture.main := by
  intro h1 h2 n
  rw [h2, h1]
end OMA.R_staging_fixture_R1
"""
NESTED_REDUCTION = """import OMAReductions.R_staging_fixture_R1
namespace OMA.R_staging_fixture_R1_H1_R1
def H1 : Prop := ∀ n : Nat, 0 + Nat.succ n = Nat.succ n
def H2 : Prop := ∀ n : Nat, n + 0 = n
theorem main : H1 → H2 → OMA.R_staging_fixture_R1.H1 := by
  intro h1 h2
  exact Nat.zero_add
end OMA.R_staging_fixture_R1_H1_R1
"""
PROOF = """import OMAReductions.R_staging_fixture_R1_H1_R1
theorem OMA.solution : OMA.R_staging_fixture_R1_H1_R1.H1 := by
  intro n
  exact Nat.zero_add _
"""
SUBMISSION = "proofs/staging-fixture.R1.H1.R1.H1.lean"


class CheckStagingTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        temp = Path(scratch.name)
        self.repo, self.fc = temp / "repo", temp / "fc"
        self.fc.mkdir()
        subprocess.run(["git", "init", "-q", "--template=", self.fc], check=True)
        git = ["git", "-C", self.fc]
        subprocess.run(git + ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit",
                              "--allow-empty", "--no-gpg-sign", "-qm", "checker staging fixture"], check=True)
        pin = subprocess.check_output(git + ["rev-parse", "HEAD"], text=True).strip()
        (self.fc / "lakefile.toml").write_text('name = "fixture"\n\n[[lean_lib]]\nname = "Mathlib"\n', encoding="utf-8")
        (self.fc / "Mathlib.lean").write_text("import Lean\n", encoding="utf-8")
        self.run_checked(["lake", "build", "Mathlib"], self.fc)
        for folder in ("tools", "data", "statements", "reductions", "proofs"):
            (self.repo / folder).mkdir(parents=True)
        for tool in ("check.sh", "lint.py", "oma_stage.lean", "proof_checkout.py"):
            shutil.copy2(ROOT / "tools" / tool, self.repo / "tools" / tool)
        fixtures = {
            "data/catalog.json": json.dumps({"meta": {"upstreamCommit": pin}, "problems": []}),
            "data/extra.json": json.dumps({"problems": [{"id": "staging-fixture"}]}),
            "statements/staging-fixture.lean": STATEMENT,
            "statements/unused.lean": "import Mathlib\n",
            "reductions/staging-fixture.R1.lean": REDUCTION,
            "reductions/staging-fixture.R1.H1.R1.lean": NESTED_REDUCTION,
            SUBMISSION: PROOF,
        }
        for path, content in fixtures.items():
            (self.repo / path).write_text(content, encoding="utf-8")
        self.staged_statement = self.fc / "OMAStatements/S_staging_fixture.lean"
        self.unused_statement = self.fc / "OMAStatements/S_unused.lean"

    def run_checked(self, args, cwd, **options):
        env = dict(os.environ, OMA_FC=str(self.fc), LC_ALL="C", **options)
        result = subprocess.run(args, cwd=cwd, env=env, capture_output=True, text=True, encoding="utf-8", timeout=120)
        if result.returncode:
            verdict = cwd / "verdict.json"
            self.fail(f"{args} exited {result.returncode}\n{result.stdout}\n{result.stderr}\n"
                      f"{verdict.read_text(encoding='utf-8') if verdict.is_file() else ''}")

    def check_proof(self, **options):
        self.run_checked(["bash", "tools/check.sh", SUBMISSION, "verdict.json"], self.repo, **options)
        verdict = json.loads((self.repo / "verdict.json").read_text(encoding="utf-8"))
        self.assertEqual(verdict["verdict"], "accepted", verdict)

    def test_real_transitive_imports_and_unchanged_source(self):
        self.check_proof()
        self.assertEqual(self.staged_statement.read_text(encoding="utf-8"), STATEMENT)
        self.assertFalse(self.unused_statement.exists())
        self.assertEqual({p.stem for p in (self.fc / "OMAReductions").glob("*.lean")},
                         {"R_staging_fixture_R1", "R_staging_fixture_R1_H1_R1"})
        before = self.staged_statement.stat().st_mtime_ns
        self.check_proof()
        self.assertEqual(self.staged_statement.stat().st_mtime_ns, before)

    def test_collision_keeps_original_glob_order(self):
        winner = STATEMENT + "\n-- Historical filename sorts last in the C locale.\n"
        (self.repo / "statements/staging_fixture.lean").write_text(winner, encoding="utf-8")
        self.check_proof()
        self.assertEqual(self.staged_statement.read_text(encoding="utf-8"), winner)
        self.assertTrue(self.unused_statement.is_file())

    def test_sparse_checkout_stages_lint_and_transitive_build_inputs(self):
        source = self.repo / "reductions/staging-fixture.R1.lean"
        source.write_text(REDUCTION.replace("import /-", "import OMAReductions.R_build_only\nimport /-"),
                          encoding="utf-8")
        (self.repo / "reductions/build-only.lean").write_text("import Mathlib\n", encoding="utf-8")
        git = ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"]
        for args in (["init", "-qb", "main"], ["add", "data", "tools", "reductions", "statements"],
                     ["commit", "-qm", "trusted prerequisites"], ["switch", "-qc", "submission"],
                     ["add", SUBMISSION], ["commit", "-qm", "submission"], ["switch", "-q", "main"],
                     ["merge", "--no-ff", "-qm", "test merge", "submission"],
                     ["sparse-checkout", "set", "data", "tools"]):
            self.run_checked(git + args, self.repo)
        (self.repo / SUBMISSION).parent.mkdir()
        (self.repo / SUBMISSION).write_text(PROOF, encoding="utf-8")
        self.run_checked(["python3", "-I", "tools/proof_checkout.py", SUBMISSION], self.repo)
        self.assertTrue((self.repo / "statements/staging-fixture.lean").is_file())
        self.assertFalse((self.repo / "reductions/build-only.lean").exists())
        self.check_proof(OMA_CHECK_GIT_SOURCE="1")
        self.assertTrue((self.fc / "OMAReductions/R_build_only.lean").is_file())
        self.assertFalse(self.unused_statement.exists())


if __name__ == "__main__":
    unittest.main()
