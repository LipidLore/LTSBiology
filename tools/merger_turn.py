"""Inspect the leases of earlier reviews and preserve in-flight rows in checkpoints."""
import fcntl
import os
import re
import sys
import tempfile
import time
from pathlib import Path


def blocker(lease, path):
    try:
        other = Path(str(lease) + ".path").read_text().strip()
    except FileNotFoundError:
        other = ""
    if other and other != path:
        return None
    try:
        with lease.open("rb") as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return "same" if other else "unknown"
    except FileNotFoundError:
        pass
    return None


def wait_for_turn(mode, ticket, path):
    # A subsequently admitted worker can only have a higher sequence number.
    earlier = [p for p in ticket.parent.glob("*.lock") if p.name < ticket.name]
    encountered = set()
    while earlier:
        blocked = [(p, blocker(p, path)) for p in earlier]
        earlier = [p for p, reason in blocked if reason]
        encountered.update(reason for _, reason in blocked if reason)
        if mode == "observe" or not earlier:
            break
        time.sleep(0.1)
    print("same" if "same" in encountered else "unknown" if encountered else "clear")


def saved_rows(directory):
    rows = {}
    for item in sorted(directory.glob("[!.]*")):
        try:
            row = item.read_bytes().rstrip(b"\n")
        except FileNotFoundError:
            continue
        fields = row.split(b"\t")
        if len(fields) < 7 or item.name.encode() != fields[0] + b"." + fields[2]:
            raise ValueError("invalid saved review row")
        rows[item.name.encode()] = row
    return rows


def saved_writer_turns(directory):
    for item in sorted(directory.iterdir()) if directory.is_dir() else ():
        if item.name.endswith('.tmp'):
            continue
        try:
            data = item.read_text()
        except FileNotFoundError:
            continue
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', item.name):
            raise ValueError('invalid saved writer turn name')
        match = re.fullmatch(r"([1-9][0-9]{0,8})\t((?:proofs|statements|reductions)/[A-Za-z0-9_.'-]+\.lean)\n", data)
        if not match:
            raise ValueError('invalid saved writer turn')
        yield item.name, int(match[1]), match[2]


def writer_blockers(root, order_directory, waiting):
    """Read live and recovered ordinary reviews before a publisher push."""
    turns = {key: (number, path) for key, number, path in saved_writer_turns(root / 'writer-turns')}
    pending_runs = {f"{fields[0]}.{fields[2]}" for item in waiting
                    if (fields := item['queue_row'].split('\t'))}
    paths = {key: turn for key, turn in turns.items() if key not in pending_runs}
    resolved = set(pending_runs)
    for lease in order_directory.glob('*.lock'):
        try:
            key = Path(str(lease) + '.row').read_text().strip()
            if key not in pending_runs:
                path = Path(str(lease) + '.path')
                if path.is_file():
                    known = path.read_text().strip()
                    if known == 'none':
                        resolved.add(key)
                        continue
                else:
                    known = turns.get(key, (0, ''))[1]
                number = root / 'review-rows' / '.pr' / key
                paths[key] = (int(number.read_text()) if number.is_file() else turns.get(key, (0, ''))[0], known)
                resolved.add(key)
        except FileNotFoundError:
            if lease.exists():
                paths[lease.name] = (0, '')
    for raw_key, row in saved_rows(root / 'review-rows').items():
        key = raw_key.decode('ascii')
        if key in resolved or key in paths:
            continue
        fields = row.decode('utf-8').split('\t')
        if fields[5] == 'success':
            number = root / 'review-rows' / '.pr' / key
            try:
                paths[key] = (int(number.read_text()), '')
            except FileNotFoundError:
                title = re.fullmatch(r'(?:batch|check-proof) #([1-9][0-9]{0,8})', fields[6])
                paths[key] = (int(title[1]) if title else 0, '')
    return list(paths.values())


def writer_turn_clear(paths, number, path):
    return not any((not known or known == path) and (not older or older < number) for older, known in paths)


def restore_writer_turns(source, directory):
    records = [line.split('\t') for line in source.read_text().splitlines()]
    if not records:
        return
    directory.mkdir(exist_ok=True)
    for key, number, path in records:
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', key):
            raise ValueError('invalid saved writer turn name')
        (directory / key).write_text(f'{number}\t{path}\n')
    list(saved_writer_turns(directory))


def checkpoint(directory, destination):
    # A worker's run marker is provisional until its attempt returns. Preserve
    # the original row across a crash, along with any terminal PR + head marker.
    rows = saved_rows(directory)
    queue = destination / "queue.tsv"
    queued = queue.read_bytes().splitlines()
    waiting_keys = set(rows)
    turns = directory.parent / 'writer-turns'
    if turns.is_dir():
        # A cold runner can checkpoint again before readmitting the old row.
        # That saved turn is owned by the queued row until then.
        for row in queued:
            fields = row.split(b'\t', 3)
            if len(fields) == 4:
                waiting_keys.add(fields[0] + b'.' + fields[2])
        with (destination / 'writer-turns.tsv').open('w') as checkpoint:
            for key, number, path in saved_writer_turns(turns):
                if key.encode() in waiting_keys:
                    checkpoint.write(f'{key}\t{number}\t{path}\n')
    if not rows:
        return
    queued_rows = set(queued)
    missing = [r for r in rows.values() if r not in queued_rows]
    if missing:
        queue.write_bytes(b"\n".join(missing + queued) + b"\n")
    done = destination / "done.list"
    done.write_bytes(b"".join(line for line in done.read_bytes().splitlines(keepends=True)
                             if line.rstrip(b"\n") not in rows))


def recover(root, now, active):
    # A row outlives a killed worker. Feed it back through the ordinary spool.
    # Keep the row until an attempt finishes; a crash at any point can replay it.
    directory = root / "review-rows"
    eligible = []
    pending = set()
    if os.environ.get('OMA_DEDICATED_WRITER_STORE') == '1':
        pending = {line.split('\t', 1)[1] for line in (root / 'writer-pending.tsv').read_text().splitlines()}
    for key, row in saved_rows(directory).items():
        name = key.decode("ascii")
        if name in active or name in pending:
            continue
        item = directory / name
        # The run title is a scheduling hint. Only the worker that resolves the
        # trusted PR number acknowledges the row, including on an already-done head.
        try:
            modified = item.stat().st_mtime
        except FileNotFoundError:
            continue
        if now - modified >= 120:
            eligible.append((modified, name, row))

    def respool(name, row):
        try:
            os.utime(directory / name, None)
        except FileNotFoundError:
            return False
        with tempfile.NamedTemporaryFile(dir=root / "spool", prefix=".retry-", delete=False) as staged:
            staged.write(row + b"\n")
        (root / "done" / name).unlink(missing_ok=True)
        os.replace(staged.name, root / "spool" / ("c." + Path(staged.name).name[1:]))
        return True

    # A saved batch row whose trusted verdict file has arrived since (a historical reload) goes back first and outside
    # the allowance below, 64 per sweep at most: at 8 a minute, 2,000 waiting rows took longer to come round than a
    # runner lives, and a cold runner has to reload the files again (30 Nov).
    def hydrated(row):
        fields = row.split(b"\t")
        return (len(fields) == 8 and fields[7] == b"batch"
                and re.fullmatch(rb"b[1-9][0-9]*-[0-9a-f]{12}(?:-r[1-9][0-9]*)?", fields[0]) is not None
                and (root / "batch" / fields[0].decode("ascii") / "verdict.json").is_file())
    ready = [item for item in sorted(eligible) if hydrated(item[2])][:64]
    for _, name, row in ready:
        respool(name, row)
    sent = {name for _, name, _ in ready}

    # Repeated failures at the beginning of the directory can fill every sweep. Rotate the bounded
    # retry allowance by last attempt; normal dispatch still sorts the spool.
    # A batch row still waiting for its verdict file can only be acknowledged, released or dropped by its worker; it
    # returns through the lane above once the file arrives. Such rows and the other failed reviews (a 502 on the PR
    # read, a timed-out merge) rotate through 8 retries each: sharing 8 a minute with 1,200 saved batch rows, a review
    # of an accepted proof of 29 Nov that failed once waited about 2.5 hours for its next try (30 Nov).
    def batch(row):
        fields = row.split(b"\t")
        return len(fields) == 8 and fields[7] == b"batch"
    rest = sorted(item for item in eligible if item[1] not in sent)
    for waiting in (False, True):
        attempts = 0
        for _, name, row in rest:
            if batch(row) != waiting or not respool(name, row):
                continue
            attempts += 1
            if attempts == 8:
                break


if __name__ == "__main__":
    if sys.argv[1] == "checkpoint":
        checkpoint(Path(sys.argv[2]), Path(sys.argv[3]))
    elif sys.argv[1] == 'restore-writer':
        restore_writer_turns(Path(sys.argv[2]), Path(sys.argv[3]))
    elif sys.argv[1] == 'writer':
        directory, number, path = sys.argv[2:]
        sys.exit(any(older < int(number) and file == path
                     for _, older, file in saved_writer_turns(Path(directory))))
    elif sys.argv[1] == "recover":
        recover(Path(sys.argv[2]), int(sys.argv[3]), set(sys.argv[4:]))
    elif sys.argv[1] in ("observe", "use", "settle"):
        wait_for_turn(sys.argv[1], Path(sys.argv[2]), sys.argv[3])
    else:
        raise SystemExit("unknown operation")
