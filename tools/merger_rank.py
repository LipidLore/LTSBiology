"""Write the dispatcher's sort keys for ordinary rows, without changing queue state."""
import os
import re
import sys


def rank(records, output):
    number = re.compile(rb"([0-9]+)$")
    for line in records:
        fields = line.removesuffix(b"\n").split(b"\t")
        if len(fields) == 7:
            fields.append(b"")
        # The shell reader collapses adjacent tabs. Leave ambiguous and older
        # formats, incomplete runs and every row with side effects to that reader.
        if len(fields) != 8 or not all(fields[:7]) or b"\0" in line:
            return False
        run, head, attempt, _, _, conclusion, title, mode = fields
        if (conclusion not in (b"success", b"failure", b"skipped")
                or not re.fullmatch(rb"[A-Za-z0-9][A-Za-z0-9._-]*", run)
                or not re.fullmatch(rb"[0-9a-f]{40}", head)
                or not re.fullmatch(rb"[1-9][0-9]*", attempt)):
            return False
        if conclusion == b"skipped" or os.path.exists(b"done/" + run + b"." + attempt):
            continue
        priority = b"1" if conclusion == b"success" or mode else b"0"
        match = number.search(title)
        output.write(b"\t".join([priority, match[1] if match else b"999999", *fields]) + b"\n")
    return True


if __name__ == "__main__":
    with open("all.tsv", "rb") as rows:
        sys.exit(0 if rank(rows, sys.stdout.buffer) else 1)
