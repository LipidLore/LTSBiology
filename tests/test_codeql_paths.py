# /// script
# requires-python = ">=3.13"
# dependencies = ["PyYAML>=6,<7"]
# ///
"""Run with: uv run tests/test_codeql_paths.py"""

import unittest
from pathlib import Path, PurePosixPath

import yaml


class CodeQLPathsTest(unittest.TestCase):
    def test_selected_analyzers(self):
        workflows = Path(__file__).resolve().parents[1] / ".github" / "workflows"
        cases = [
            (["proofs/p.lean", "reductions/p.R1.lean", "statements/p.lean"], set()),
            (["lib/site.ts", "tests/example.test.mjs"], {"javascript-typescript"}),
            (["package-lock.json"], {"javascript-typescript"}),
            (["tools/physics_requirements.txt"], {"python"}),
            ([".github/workflows/test.yml"], {"actions"}),
            ([".github/actions/example/action.yaml"], {"actions"}),
            (["app/page.tsx", "tools/lint.py"], {"javascript-typescript", "python"}),
        ]
        by_language = {}
        for path in workflows.glob("codeql-*.yml"):
            config = yaml.safe_load(path.read_text())
            steps = config["jobs"]["analyze"]["steps"]
            init = next(s for s in steps if s["uses"].startswith("github/codeql-action/init@"))
            by_language[init["with"]["languages"]] = config["on"]
            self.assertTrue(config["on"]["schedule"], path.name)

        for event in ("push", "pull_request"):
            for files, expected in cases:
                selected = {
                    language for language, triggers in by_language.items()
                    if any(PurePosixPath(f).full_match(p) for f in files for p in triggers[event]["paths"])
                }
                with self.subTest(event=event, files=files):
                    self.assertEqual(selected, expected)


if __name__ == "__main__":
    unittest.main()
