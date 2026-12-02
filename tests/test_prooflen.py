#!/usr/bin/env python3
"""tools/prooflen.py: comments and whitespace do not count; a replacement must be 5% and 20 characters shorter."""
import subprocess, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import prooflen  # noqa: E402


class ProofLenTest(unittest.TestCase):
    def test_comments_and_whitespace_ignored(self):
        self.assertEqual(prooflen.strip("a b\n  c -- note\n/- x /- nested -/ y -/d"), "abcd")

    def test_comment_marker_inside_string_is_not_a_comment(self):
        self.assertEqual(prooflen.strip('s := "-- x /- y" ++ t'), 's:="--x/-y"++t')

    def test_thresholds(self):
        self.assertTrue(prooflen.shorter(1000, 950))       # exactly 5% and 50 characters
        self.assertFalse(prooflen.shorter(1000, 951))      # under 5%
        self.assertFalse(prooflen.shorter(100, 81))        # 19% but only 19 characters
        self.assertTrue(prooflen.shorter(100, 80))

    def test_cli(self):
        with tempfile.TemporaryDirectory() as d:
            old, new, same = (Path(d) / n for n in ("old.lean", "new.lean", "same.lean"))
            old.write_text("by\n" + "  simp [h]\n" * 20)
            new.write_text("by simp [h]\n")
            same.write_text("-- golfed\nby\n" + "simp [h]\n" * 20)
            run = lambda a, b: subprocess.run([sys.executable, "-I", str(ROOT / "tools/prooflen.py"), str(a), str(b)],
                                              capture_output=True, text=True, check=True).stdout.split()
            self.assertEqual(run(old, new), ["shorter", "9", "142"])
            self.assertEqual(run(old, same)[0], "not_shorter")


if __name__ == "__main__":
    unittest.main()
