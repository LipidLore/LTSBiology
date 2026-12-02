"""Settle durable writer credits through the existing idempotent credit path."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
from credit_retries import batch_inputs, credit_acknowledged
from writer_admission import OID, literal, store


def claim(token):
    output = store(f'SELECT row_to_json(c) FROM merger_handoff.claim_credit({literal(token)}::uuid, 32) c;')
    rows = [json.loads(line) for line in output.splitlines()]
    for row in rows:
        if (type(row['id']) is not int or row['id'] < 1 or type(row['pr']) is not int or not 0 < row['pr'] < 10**9
                or not OID.fullmatch(row['head']) or not OID.fullmatch(row['merge'])):
            raise ValueError('invalid durable credit record')
    return rows


def settle(root, row, inputs):
    env = dict(os.environ, CREDIT_RETRY_FILE=os.devnull)
    for name in ('CREDIT_PR', 'CREDIT_FILES', 'MERGE_SHA'):
        env.pop(name, None)
    with TemporaryDirectory(prefix='writer-credit-', dir=root) as work:
        if inputs is None:
            env.update(CREDIT_EXPECT_HEAD=row['head'], CREDIT_EXPECT_MERGE=row['merge'])
        else:
            pr, files = inputs
            pr_file, files_file = Path(work) / 'pr.json', Path(work) / 'files.json'
            pr_file.write_text(json.dumps(pr))
            files_file.write_text(json.dumps(files))
            env.update(CREDIT_PR=str(pr_file), CREDIT_FILES=str(files_file), MERGE_SHA=row['merge'])
            env.pop('CREDIT_EXPECT_HEAD', None)
            env.pop('CREDIT_EXPECT_MERGE', None)
        try:
            result = subprocess.run(['bash', root / 'base/tools/credit.sh', str(row['pr'])], cwd=work,
                                    env=env, capture_output=True, timeout=60)
        except (OSError, subprocess.SubprocessError):
            return False
        return credit_acknowledged(result)


def process(root):
    if (root / 'budget_low').exists():
        return 0, 0
    token = str(uuid.uuid4())
    rows = claim(token)
    if not rows:
        return 0, 0
    by_number = {str(row['pr']).encode('ascii'): (row['head'], row['merge']) for row in rows}
    inputs = batch_inputs(list(by_number), exact=by_number)
    # A delayed GitHub merge event leaves the credit queued. Keep the REST
    # fallback bounded even when the batch response is unavailable.
    fallback = 0
    work = []
    for row in rows:
        number = str(row['pr']).encode('ascii')
        if number not in inputs:
            if fallback >= 4:
                continue
            fallback += 1
        work.append((row, inputs.get(number)))
    settled = 0
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = pool.map(lambda item: settle(root, *item), work)
        for (row, _), success in zip(work, results, strict=True):
            if success and store(f"SELECT merger_handoff.acknowledge_credit({row['id']}, {literal(token)}::uuid);") == 't':
                settled += 1
    return len(rows), settled


if __name__ == '__main__':
    try:
        claimed, settled = process(Path(sys.argv[1]).resolve())
        print(f'dedicated writer credits: {settled}/{claimed} acknowledged')
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, subprocess.SubprocessError):
        print('dedicated writer credit reconciliation deferred', file=sys.stderr)
        sys.exit(1)
