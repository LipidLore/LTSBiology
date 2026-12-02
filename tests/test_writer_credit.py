"""Ensure durable settlement only releases credits with a site acknowledgement."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'tools'))
import writer_credit as credit


class DurableCreditTest(unittest.TestCase):
    def test_match_and_retry_are_bounded(self):
        rows = [dict(id=n, pr=n, head='a' * 40, merge=f'{n:040x}') for n in range(1, 10)]
        matched = {b'9': ({}, [])}
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            with (patch.object(credit, 'claim', return_value=rows) as claim,
                  patch.object(credit, 'batch_inputs', return_value=matched) as batch,
                  patch.object(credit, 'settle', side_effect=lambda root, row, inputs: row['pr'] == 9) as settle,
                  patch.object(credit, 'store', return_value='t') as store):
                self.assertEqual(credit.process(root), (9, 1))
                self.assertEqual(sorted(call.args[1]['pr'] for call in settle.call_args_list), [1, 2, 3, 4, 9])
                self.assertEqual(batch.call_args.kwargs['exact'][b'9'], ('a' * 40, f'{9:040x}'))
                store.assert_called_once_with(f"SELECT merger_handoff.acknowledge_credit(9, {credit.literal(claim.call_args.args[0])}::uuid);")
                (root / 'budget_low').touch()
                self.assertEqual(credit.process(root), (0, 0))
                claim.assert_called_once()


if __name__ == '__main__':
    unittest.main()
