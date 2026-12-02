"""Exercise exact-head handoff evidence and a retry after a lost storage reply."""
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tools'))
from writer_admission import checked_request, database_environment, offer, review_state, snapshot, waiting


class AdmissionTest(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(['git', '-C', self.repo, *args], text=True).strip()

    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.work = Path(temporary.name)
        self.repo = self.work / 'base'
        self.repo.mkdir()
        self.git('init', '-q')
        self.git('config', 'user.name', 'Writer fixture')
        self.git('config', 'user.email', 'writer@example.invalid')
        (self.repo / 'tools').mkdir()
        (self.repo / 'tools/lint.py').write_text('# trusted lint fixture\n')
        (self.repo / 'data').mkdir()
        (self.repo / 'data/catalog.json').write_text('{"problems": []}\n')
        self.git('add', 'tools', 'data')
        self.git('commit', '-qm', 'trusted base')
        self.base = self.git('rev-parse', 'HEAD')
        self.path = 'proofs/exact.lean'
        self.proof = self.repo / self.path
        self.proof.parent.mkdir()
        self.proof.write_text('-- original checked submission\n')
        self.git('add', self.path)
        self.git('commit', '-qm', 'submitted revision')
        self.head = self.git('rev-parse', 'HEAD')
        self.git('reset', '-q', '--mixed', self.base)
        self.artifact = self.work / 'artifact'
        self.artifact.mkdir()
        (self.artifact / 'pr.txt').write_text('19\n')
        (self.artifact / 'verdict.json').write_text('{"verdict":"accepted"}\n')
        self.lint = self.work / 'relint.json'
        self.lint.write_text(json.dumps(dict(ok=True, file=self.path)))
        (self.work / 'writer-lint-base').write_text(self.base + '\n')
        self.row = self.work / '50.1'
        self.queue_row = f'50\t{self.head}\t1\turl\ttime\tsuccess\tReviewer’s proof'
        self.row.write_text(self.queue_row + '\n')

    def request(self):
        return checked_request(self.work, self.row, '19', self.head, self.path, 'new', self.lint)

    def test_exact_blob_and_original_row(self):
        request = self.request()
        self.assertEqual(request['head'], self.head)
        self.assertEqual(request['checked_base'], self.base)
        self.assertEqual(request['blob'], self.git('rev-parse', f'{self.head}:{self.path}'))
        self.assertEqual(request['queue_row'], self.queue_row)
        self.proof.write_text('-- different content\n')
        with self.assertRaisesRegex(ValueError, 'differs from the head'):
            self.request()

    def test_rejected_or_missing_evidence(self):
        (self.artifact / 'verdict.json').write_text('{"verdict":"rejected"}\n')
        with self.assertRaisesRegex(ValueError, 'acceptance or trusted lint'):
            self.request()
        (self.artifact / 'verdict.json').write_text('{"verdict":"accepted"}\n')
        (self.work / 'writer-lint-base').unlink()
        with self.assertRaises(FileNotFoundError):
            self.request()
        self.row.write_text(self.queue_row.replace(self.head, '0' * 40) + '\n')
        with self.assertRaisesRegex(ValueError, 'original review row'):
            self.request()

    def test_changed_lint_inputs_are_deferred(self):
        (self.repo / 'data/catalog.json').write_text('{}\n')
        with self.assertRaisesRegex(ValueError, 'lint inputs differ'):
            self.request()

    def test_writer_database_requires_verified_transport(self):
        url = 'postgresql://worker%40pool:secret%3Aencoded@writer.example:6543/dedicated?sslmode=require'
        with patch.dict(os.environ, OMA_WRITER_PG_URL=url, PGHOSTADDR='wrong', PGSERVICE='wrong'):
            env = database_environment()
        self.assertNotIn('OMA_WRITER_PG_URL', env)
        self.assertNotIn('PGHOSTADDR', env)
        self.assertNotIn('PGSERVICE', env)
        self.assertEqual((env['PGHOST'], env['PGPORT'], env['PGDATABASE'], env['PGUSER']),
                         ('writer.example', '6543', 'dedicated', 'worker@pool'))
        self.assertEqual((env['PGPASSWORD'], env['PGSSLMODE']), ('secret:encoded', 'verify-full'))
        with patch.dict(os.environ, OMA_WRITER_PG_URL=url.replace('require', 'disable')):
            with self.assertRaisesRegex(ValueError, 'invalid dedicated writer database URL'):
                database_environment()

        ca = self.work / 'supabase-ca.pem'
        ca.touch()
        with patch.dict(os.environ, OMA_WRITER_PG_URL=url, OMA_WRITER_PG_CA_FILE=str(ca),
                        PGSSLROOTCERT='overridden.pem', PGSSLMODE='disable'):
            env = database_environment()
        self.assertEqual((env['PGSSLROOTCERT'], env['PGSSLMODE']), (str(ca), 'verify-full'))
        with patch.dict(os.environ, OMA_WRITER_PG_URL=url, OMA_WRITER_PG_CA_FILE='missing.pem'):
            with self.assertRaisesRegex(ValueError, 'invalid dedicated writer CA file'):
                database_environment()

    @unittest.skipUnless(os.environ.get('OMA_TEST_HANDOFF_DB') == '1', 'requires isolated Postgres fixture')
    def test_committed_request_survives_lost_acknowledgement(self):
        sql = "select count(*) from merger_handoff.review where pr = 19;"
        psql = ['psql', '-XAtq', '-v', 'ON_ERROR_STOP=1']
        self.assertEqual(subprocess.check_output(psql, input=sql, text=True).strip(), '0')
        request = self.request()
        self.assertEqual(offer(request, 2), 'closed')
        subprocess.run(psql, input="SELECT merger_handoff.admission(now() + interval '1 minute');",
                       text=True, check=True, stdout=subprocess.DEVNULL)
        # Only the reply is lost. The fixture forwards the exact SQL to the real database.
        import shutil

        wrapper = self.work / 'psql'
        real_psql = shutil.which('psql')
        wrapper.write_text(f'#!{sys.executable}\nimport subprocess, sys\n'
                           f'subprocess.run([{real_psql!r}, *sys.argv[1:]], '
                           'stdin=sys.stdin, stdout=subprocess.DEVNULL, check=True)\nraise SystemExit(1)\n')
        wrapper.chmod(0o755)
        with patch.dict(os.environ, PATH=f'{self.work}:{os.environ["PATH"]}'):
            with self.assertRaisesRegex(RuntimeError, 'could not be confirmed'):
                offer(request, 2)
        self.assertEqual(subprocess.check_output(psql, input=sql, text=True).strip(), '1')
        self.assertEqual(offer(request, 2), 'acknowledged')
        self.assertEqual(offer(dict(request, blob='0' * 40), 2), 'conflict')
        self.assertEqual(subprocess.check_output(psql, input=sql, text=True).strip(), '1')
        pending = 'select row_to_json(r) from merger_handoff.pending(2) r;'
        row = json.loads(subprocess.check_output(psql, input=pending, text=True))
        self.assertEqual({key: row[key] for key in request}, request)
        self.assertIsNone(row['disposition'])
        self.assertEqual(review_state(19, self.head), 'pending')
        self.assertEqual(review_state(20, self.head, self.path), 'blocked')
        self.assertEqual(review_state(20, self.head, 'proofs/different.lean'), 'ordinary')
        self.assertEqual(review_state(18, self.head, self.path), 'ordinary')
        sibling = dict(request, pr=20, queue_row=request['queue_row'].replace('50\t', '51\t', 1))
        self.assertEqual(offer(sibling, 2), 'acknowledged')
        self.assertEqual([r['pr'] for r in waiting()], [19, 20])
        cold = self.work / 'cold'
        (cold / 'review-rows').mkdir(parents=True)
        (cold / 'done').mkdir()
        snapshot(cold, restore=True)
        self.assertEqual((cold / 'review-rows/50.1').read_text(), request['queue_row'] + '\n')
        self.assertEqual((cold / 'writer-turns/50.1').read_text(), f'19\t{self.path}\n')
        self.assertIn(f'19.{self.head}\t50.1\n', (cold / 'writer-pending.tsv').read_text())
        (cold / 'review-rows/50.1').write_text('existing row\n')
        with self.assertRaisesRegex(ValueError, 'saved queue row disagree'):
            snapshot(cold, restore=True)
        self.assertEqual((cold / 'review-rows/50.1').read_text(), 'existing row\n')
        self.assertEqual(offer(dict(sibling, pr=21), 2), 'full')
        subprocess.run(psql, input="UPDATE merger_handoff.review SET disposition = 'retry' WHERE pr = 19;",
                       text=True, check=True)
        self.assertEqual(offer(request, 2), 'retry')
        self.assertEqual(review_state(19, self.head, self.path), 'ordinary')
        self.assertEqual([r['pr'] for r in waiting()], [20])


if __name__ == '__main__':
    unittest.main()
