#!/usr/bin/env python3
"""tools/closed_fingerprints.py: closed submissions are fingerprinted with prooflen's normalization, and a file equal to
a closed pull request (comments and whitespace aside) is reported as a copy unless the author has a closed pull request
with that content of their own."""
import json, re, subprocess, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TOOL = ROOT / "tools/closed_fingerprints.py"
sys.path.insert(0, str(ROOT / "tools"))
import closed_fingerprints as cf  # noqa: E402
import prooflen  # noqa: E402

PROOF = b"theorem Foo.bar : 1 + 1 = 2 := by\n  norm_num\n"
REFORMATTED = b"-- my own proof!\n/- golfed /- nested -/ -/\ntheorem Foo.bar :\n    1 + 1 = 2 := by norm_num\n"
OTHER = b"theorem Foo.bar : 1 + 1 = 2 := by\n  decide\n"


def row(pr, author, created, data=PROOF, path="proofs/Foo.bar.lean", **kw):
    return {"pr": pr, "author": author, "path": path, "created_at": created, "data": data, **kw}


class Normalization(unittest.TestCase):
    def test_same_as_prooflen(self):
        for src in (PROOF, REFORMATTED, OTHER, b's := "-- x /- y" ++ t', b"a b\n c -- n\n/- x /- y -/ z -/d"):
            self.assertEqual(cf.normalize(src), prooflen.strip(src.decode()))

    def test_comments_and_whitespace_do_not_change_the_hash(self):
        self.assertEqual(cf.norm_hash(PROOF), cf.norm_hash(REFORMATTED))
        self.assertNotEqual(cf.norm_hash(PROOF), cf.norm_hash(OTHER))
        self.assertNotEqual(cf.blob_sha(PROOF), cf.blob_sha(REFORMATTED))

    def test_comment_markers_in_strings_count(self):
        # like prooflen: "--" inside a string is not a comment (whitespace inside strings is still dropped, as there)
        self.assertNotEqual(cf.norm_hash(b'#eval "a -- b"'), cf.norm_hash(b'#eval "a"'))
        self.assertEqual(cf.norm_hash(b'#eval "a b"'), cf.norm_hash(b'#eval "ab"'))

    def test_blob_sha_is_git_hash_object(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "x.lean"
            f.write_bytes(REFORMATTED)
            want = subprocess.run(["git", "hash-object", str(f)], capture_output=True, text=True, check=True).stdout
        self.assertEqual(cf.blob_sha(REFORMATTED), want.strip())

    def test_problem_id_from_path(self):
        self.assertEqual(cf.problem_id("proofs/Erdos3.erdos_3.lean"), "Erdos3.erdos_3")
        self.assertEqual(cf.problem_id("statements/oeis-a097154.lean"), "oeis-a097154")
        self.assertEqual(cf.problem_id("reductions/ABC.abc.R1.lean"), "ABC.abc")
        for bad in ("proofs/../x.lean", "tools/lint.py", "proofs/a/b.lean", "reductions/X.lean"):
            self.assertRaises(ValueError, cf.problem_id, bad)


class Store(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Path(self.tmp.name) / "content/closed_fingerprints"

    def tearDown(self):
        self.tmp.cleanup()

    def test_record_is_idempotent_and_sharded(self):
        self.assertEqual(cf.record(self.store, [row(10, "alice", "2026-11-01T00:00:00Z"),
                                                row(11, "bob", "2026-11-02T00:00:00Z", data=REFORMATTED),
                                                row(12, "carol", "2026-11-03T00:00:00Z", data=OTHER)]), 3)
        self.assertEqual(cf.record(self.store, [row(10, "alice", "2026-11-01T00:00:00Z")]), 0)
        shard = self.store / cf.shard_name(cf.norm_hash(PROOF))
        d = json.loads(shard.read_text())
        self.assertEqual(d["version"], 1)
        rows = d["entries"][cf.norm_hash(PROOF)]
        self.assertEqual([r[0] for r in rows], [10, 11])
        self.assertEqual(rows[0], [10, "alice", "proofs/Foo.bar.lean", cf.blob_sha(PROOF), "2026-11-01T00:00:00Z"])
        # one hash a line, so a closing push is a line diff
        self.assertTrue(shard.read_text().startswith('{"version":1,"entries":{\n"'))
        self.assertEqual(sorted(p.name for p in self.store.glob("*.json")),
                         sorted({cf.shard_name(cf.norm_hash(PROOF)), cf.shard_name(cf.norm_hash(OTHER))}))

    def test_every_closed_author_keeps_the_content(self):
        cf.record(self.store, [row(20, "bob", "2026-11-05T00:00:00Z", data=REFORMATTED),
                               row(10, "Alice", "2026-11-01T00:00:00Z")])
        self.assertIsNone(cf.check(self.store, PROOF, "alice"))          # an author of a closed row, any case
        self.assertIsNone(cf.check(self.store, PROOF, "ALICE"))
        self.assertIsNone(cf.check(self.store, PROOF, "bob"))            # bob has his own closed row #20
        self.assertIsNone(cf.check(self.store, REFORMATTED, "BOB"))
        self.assertEqual(cf.check(self.store, REFORMATTED, "mallory")[:2], [10, "Alice"])  # no row: the earliest
        self.assertIsNone(cf.check(self.store, OTHER, "mallory"))        # a different proof

    def test_pushed_later_into_an_older_pull_request(self):
        # alice opened #10 on Nov 20 with a broken proof; bob opened #20 on Nov 25 with X; alice then pushed X into
        # #10. created_at puts alice first, but neither of them is rejected; a third author is.
        cf.record(self.store, [row(10, "alice", "2026-11-20T00:00:00Z"), row(20, "bob", "2026-11-25T00:00:00Z")])
        self.assertIsNone(cf.check(self.store, PROOF, "bob"))
        self.assertIsNone(cf.check(self.store, PROOF, "alice"))
        self.assertEqual(cf.check(self.store, PROOF, "carol")[:2], [10, "alice"])

    def test_same_time_breaks_on_pr_number(self):
        cf.record(self.store, [row(31, "bob", "2026-11-01T00:00:00Z"), row(30, "alice", "2026-11-01T00:00:00Z")])
        self.assertEqual(cf.check(self.store, PROOF, "carol")[0], 30)
        self.assertIsNone(cf.check(self.store, PROOF, "bob"))

    def test_empty_or_missing_store_is_ok(self):
        self.assertIsNone(cf.check(self.store, PROOF, "alice"))

    def test_bad_rows_write_nothing(self):
        good = row(1, "alice", "2026-11-01T00:00:00Z")
        for bad in (row(0, "a", "2026-11-01T00:00:00Z"), row(2, "-bad", "2026-11-01T00:00:00Z"),
                    row(3, "a", "2026-11-01"), row(4, "a", "2026-11-01T00:00:00Z", path="tools/lint.py"),
                    row(5, "a", "2026-11-01T00:00:00Z", id="Other.id"),
                    row(6, "a", "2026-11-01T00:00:00Z", blob="0" * 40),
                    {"pr": 7, "author": "a", "path": "proofs/X.lean", "created_at": "2026-11-01T00:00:00Z"}):
            with self.subTest(bad=bad):
                self.assertRaises(ValueError, cf.record, self.store, [good, bad])
                self.assertEqual(list(self.store.glob("*.json")), [])

    def test_record_valid_skips_bad_rows(self):
        git_dir = Path(self.tmp.name) / "repo"
        subprocess.run(["git", "init", "-q", str(git_dir)], check=True)
        entries = [row(1, "alice", "2026-11-01T00:00:00Z"),
                   row(2, "bob", "2026-11-01T00:00:00Z", path="reductions/A.lean"),     # no .R<n>
                   row(3, "carol", "2026-11-01T00:00:00.123Z"),                        # fractional seconds
                   {"pr": 4, "author": "dave", "path": "proofs/Foo.bar.lean",          # blob not in the repo
                    "created_at": "2026-11-01T00:00:00Z", "blob": "1" * 40},
                   {"pr": 5, "author": "erin", "path": "proofs/Foo.bar.lean",          # missing file
                    "created_at": "2026-11-01T00:00:00Z", "file": str(Path(self.tmp.name) / "none.lean")},
                   row(6, "frank", "2026-11-02T00:00:00Z", data=OTHER),
                   "not an object", row(True, "x", "2026-11-01T00:00:00Z"),
                   row(8, "g", "2026-11-01T00:00:00Z", data=7)]
        added, skipped = cf.record_valid(self.store, entries, git_dir)
        self.assertEqual(added, 2)
        self.assertEqual([(i, pr) for i, pr, _ in skipped],
                         [(1, 2), (2, 3), (3, 4), (4, 5), (6, None), (7, None), (8, 8)])
        self.assertTrue(all(reason for _, _, reason in skipped))
        self.assertIsNone(cf.check(self.store, PROOF, "alice"))
        self.assertEqual(cf.check(self.store, PROOF, "bob")[0], 1)          # bob's bad row was not recorded
        self.assertEqual(cf.check(self.store, OTHER, "bob")[0], 6)

    def test_store_holds_only_shards(self):
        cf.record(self.store, [row(1, "alice", "2026-11-01T00:00:00Z"),
                               row(2, "b", "2026-11-01T00:00:00Z", data=OTHER)])
        cf.record_valid(self.store, [row(3, "c", "2026-11-03T00:00:00Z", data=b"x")])
        names = sorted(p.name for p in self.store.iterdir())
        self.assertEqual([n for n in names if not re.fullmatch(r"[0-9a-f]{2}\.json", n)], [".gitignore"])
        self.assertEqual((self.store / ".gitignore").read_text(), "/.tmp-*\n")
        self.assertEqual(sorted(p.name for p in self.store.parent.iterdir()), ["closed_fingerprints"])

    def test_failed_write_leaves_no_temp_file(self):
        cf.record(self.store, [row(1, "alice", "2026-11-01T00:00:00Z")])
        before = sorted(p.name for p in self.store.iterdir())
        real = cf.os.replace
        def boom(*a):
            raise OSError("disk full")
        cf.os.replace = boom
        try:
            self.assertRaises(OSError, cf.record, self.store, [row(2, "bob", "2026-11-02T00:00:00Z", data=OTHER)])
        finally:
            cf.os.replace = real
        self.assertEqual(sorted(p.name for p in self.store.iterdir()), before)

    def test_precomputed_fingerprint(self):
        norm, blob = cf.fingerprint(PROOF)
        cf.record(self.store, [{"pr": 9, "author": "alice", "path": "proofs/Foo.bar.lean",
                                "created_at": "2026-11-01T00:00:00Z", "norm": norm, "blob": blob, "id": "Foo.bar"}])
        self.assertEqual(cf.check(self.store, REFORMATTED, "bob")[0], 9)

    def test_corrupt_shard_is_an_error(self):
        self.store.mkdir(parents=True)
        (self.store / cf.shard_name(cf.norm_hash(PROOF))).write_text('{"version":2,"entries":{}}')
        self.assertRaises(ValueError, cf.check, self.store, PROOF, "alice")


class Cli(unittest.TestCase):
    def run_tool(self, *args, stdin=None, check=True):
        return subprocess.run([sys.executable, "-I", str(TOOL), *map(str, args)], input=stdin,
                              capture_output=True, text=True, check=check, timeout=60)

    def test_record_and_check(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            store = d / "store"
            orig, copy, mine = d / "orig.lean", d / "copy.lean", d / "mine.lean"
            orig.write_bytes(PROOF); copy.write_bytes(REFORMATTED); mine.write_bytes(OTHER)
            lines = [json.dumps({"pr": 101, "author": "alice", "path": "proofs/Foo.bar.lean",
                                 "created_at": "2026-11-01T00:00:00Z", "file": str(orig)}),
                     json.dumps({"pr": 102, "author": "bob", "path": "proofs/Foo.bar.lean",
                                 "created_at": "2026-11-02T00:00:00Z", "data": OTHER.decode()})]
            out = self.run_tool("record", "--store", store, stdin="\n".join(lines) + "\n").stdout
            self.assertEqual(out.strip(), "recorded 2 of 2")
            self.assertEqual(self.run_tool("check", "--store", store, copy, "mallory").stdout, "copy-of 101 alice\n")
            self.assertEqual(self.run_tool("check", "--store", store, copy, "alice").stdout, "ok\n")
            self.assertEqual(self.run_tool("check", "--store", store, mine, "bob").stdout, "ok\n")
            self.assertEqual(self.run_tool("check", "--store", store, mine, "alice").stdout, "copy-of 102 bob\n")
            self.assertEqual(self.run_tool("check", "--store", d / "none", copy, "x").stdout, "ok\n")
            self.assertEqual(self.run_tool("shard", copy).stdout.strip(),
                             "content/closed_fingerprints/" + cf.shard_name(cf.norm_hash(PROOF)))
            self.assertEqual(self.run_tool("hash", copy).stdout.split(), list(cf.fingerprint(REFORMATTED)))

    def test_record_from_git_blobs(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            subprocess.run(["git", "init", "-q", str(d / "repo")], check=True)
            (d / "x.lean").write_bytes(PROOF)
            blob = subprocess.run(["git", "-C", str(d / "repo"), "hash-object", "-w", str(d / "x.lean")],
                                  capture_output=True, text=True, check=True).stdout.strip()
            line = json.dumps({"pr": 5, "author": "alice", "path": "proofs/Foo.bar.lean",
                               "created_at": "2026-11-01T00:00:00Z", "blob": blob})
            self.run_tool("record", "--store", d / "s", "--git-dir", d / "repo", stdin=line + "\n")
            (d / "y.lean").write_bytes(REFORMATTED)
            self.assertEqual(self.run_tool("check", "--store", d / "s", d / "y.lean", "bob").stdout,
                             "copy-of 5 alice\n")

    def test_record_skip_invalid(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            lines = [json.dumps(row(1, "alice", "2026-11-01T00:00:00Z", data=PROOF.decode())),
                     json.dumps(row(2, "bob", "2026-11-01T00:00:00Z", data=OTHER.decode(), path="reductions/A.lean")),
                     "{not json",
                     "",
                     json.dumps(row(3, "carol", "2026-11-01T00:00:00Z", data=OTHER.decode()))]
            stdin = "\n".join(lines) + "\n"
            strict = self.run_tool("record", "--store", d / "strict", stdin=stdin, check=False)
            self.assertEqual(strict.returncode, 2)
            self.assertFalse(any((d / "strict").glob("*.json")) if (d / "strict").exists() else False)
            r = self.run_tool("record", "--store", d / "s", "--skip-invalid", "--skipped-out", d / "skipped.jsonl",
                              stdin=stdin)
            self.assertEqual(r.stdout.strip(), "recorded 2 of 4, skipped 2")
            err = r.stderr.splitlines()
            self.assertEqual(len(err), 2)
            self.assertTrue(err[0].startswith("skip pr=2: line 2: not a submission path"))
            self.assertTrue(err[1].startswith("skip pr=?: line 3: not JSON"))
            out = [json.loads(x) for x in (d / "skipped.jsonl").read_text().splitlines()]
            self.assertEqual([(o["line"], o["pr"]) for o in out], [(2, 2), (3, None)])
            self.assertEqual(self.run_tool("check", "--store", d / "s", self.write(d, OTHER), "bob").stdout,
                             "copy-of 3 carol\n")
            # --skipped-out alone is a usage error
            self.assertEqual(self.run_tool("record", "--store", d / "s", "--skipped-out", d / "x", stdin=stdin,
                                           check=False).returncode, 2)

    @staticmethod
    def write(d, data):
        f = Path(d) / "w.lean"
        f.write_bytes(data)
        return f

    def test_errors_exit_2(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual(self.run_tool("check", Path(d) / "missing.lean", "bob", check=False).returncode, 2)
            f = Path(d) / "f.lean"
            f.write_bytes(PROOF)
            self.assertEqual(self.run_tool("check", f, "bad author", check=False).returncode, 2)
            self.assertEqual(self.run_tool("frobnicate", check=False).returncode, 2)
            r = self.run_tool("record", "--store", Path(d) / "s", stdin='{"pr": 1}\n', check=False)
            self.assertEqual(r.returncode, 2)
            self.assertFalse((Path(d) / "s").exists() and any((Path(d) / "s").glob("*.json")))

    def test_default_store_is_next_to_tools(self):
        self.assertEqual(cf.DEFAULT_STORE, ROOT / "content/closed_fingerprints")


if __name__ == "__main__":
    unittest.main()
