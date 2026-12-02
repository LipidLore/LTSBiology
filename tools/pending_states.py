"""Match the public submission status and desk exclusions to each open revision."""
import json
import os
import re
import sys
from pathlib import Path


def write_flags(name, numbers):
    Path(name).write_text(json.dumps(dict.fromkeys(numbers, True)))


def matching_checks(path, heads):
    matched = set()
    for line in path.open():
        fields = line.rstrip("\n").split("\t")
        if len(fields) < 7:
            continue
        title = re.fullmatch(r"(?:check-proof|batch) #([0-9]+)", fields[6])
        if title and title[1] in heads and (not heads[title[1]] or fields[1] == heads[title[1]]):
            matched.add(title[1])
    return matched


def write_reasons(root, heads, current):
    reasons = {}
    # Rows recovered at cold start precede this runner's decisions. A new decision wins.
    for name in ("reasons.recovered.jsonl", "reasons.jsonl"):
        try:
            with (root / name).open("rb") as journal:
                for line in journal:
                    try:
                        row = json.loads(line)
                    except (ValueError, UnicodeError):
                        continue  # A worker may still be appending the last line.
                    if not isinstance(row, dict) or type(row.get("pr")) is not int:
                        continue
                    number = str(row["pr"])
                    reason, head = row.get("reason"), row.get("head")
                    if number not in heads or not isinstance(reason, str) or not reason:
                        continue
                    if head and head == heads[number] and number in current:
                        reasons[number] = {"reason": reason, "reasonHead": head}
                    elif name == "reasons.jsonl" and head is None and heads[number] is None:
                        # Both came from the legacy format. Display the text without persisting a binding.
                        reasons[number] = {"reason": reason}
        except OSError:
            continue  # Feedback is optional. The live queue and desk still publish.
    Path("st_reasons.json").write_text(json.dumps(reasons))


def publish_flags(root, listing):
    heads = {}
    for line in listing.open():
        row = json.loads(line)
        # Stored rows from before the index included the head retain their previous status
        # until the next update or periodic complete census refreshes them.
        head = row.get("head")
        if head is not None and not re.fullmatch(r"[0-9a-f]{40}", head):
            raise ValueError("invalid submitted head")
        heads[str(row["number"])] = head
    rejected_file = root / "rejected.txt"
    rejected = set(rejected_file.read_text().splitlines()) & heads.keys() if rejected_file.exists() else set()
    previous, current = set(), set()
    with os.scandir(root / "done") as receipts:
        for receipt in receipts:
            match = re.fullmatch(r"pr\.([0-9]+)\.([0-9a-f]{40})", receipt.name)
            if match and match[1] in rejected and heads[match[1]]:
                if heads[match[1]] == match[2]:
                    current.add(match[1])
                else:
                    previous.add(match[1])
    # A historical refusal accompanied by a receipt only for an older revision
    # cannot free the current target or tell the contributor to fix it again.
    write_flags("st_rejected.json", rejected - (previous - current))
    write_reasons(root, heads, current)
    write_flags("st_checking.json", matching_checks(root / "prev_inprog.tsv", heads))
    write_flags("st_verdict.json", matching_checks(root / "queue.tsv", heads))


if __name__ == "__main__":
    publish_flags(Path(sys.argv[1]), Path(sys.argv[2]))
