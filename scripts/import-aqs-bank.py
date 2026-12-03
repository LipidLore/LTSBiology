#!/usr/bin/env python3
"""Verify the pinned OpenStax question bank or emit a private PostgreSQL seed on stdout."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import re
import sys
from urllib.request import urlopen
import xml.etree.ElementTree as ET

BANK = "openstax-bio-phys-v1"
LICENSE = "CC-BY-4.0"
NS = {"c": "http://cnx.rice.edu/cnxml", "md": "http://cnx.rice.edu/mdml"}
SOURCES = {
    "BIOLOGY": (
        "osbooks-biology-bundle",
        "d2779c2edfb435e75047325434fe2fe93d5aa120",
        "biology-2e",
        "Biology 2e",
        "Mary Ann Clark, Matthew Douglas, Jung Choi and OpenStax, Rice University",
        {
            "m66373": ["fs-id1511651", "fs-id1268735", "fs-id2163365"],
            "m66374": ["fs-id1422483", "fs-id1243838", "fs-id1986270", "fs-idm71000720"],
            "m66454": ["fs-id1645274", "fs-idm71000714"],
            "m66465": ["fs-id1957993", "fs-id1419484"],
            "m66473": ["fs-idp62360928", "fs-idm83342320"],
            "m66474": ["fs-idm197809616", "fs-idm133171248"],
            "m66486": ["fs-id1438253", "fs-id2571565", "fs-id1635350"],
        },
    ),
    "PHYSIOLOGY": (
        "osbooks-anatomy-physiology",
        "b0058a743bdd2cc08196abaaa7d5469970c0d80c",
        "anatomy-and-physiology-2e",
        "Anatomy and Physiology 2e",
        "J. Gordon Betts and contributing authors, OpenStax, Rice University",
        {
            "m45989": ["fs-id2200529", "fs-id1284438"],
            "m46431": ["fs-id2057188", "fs-id2582561", "fs-id1483005"],
            "m46521": ["fs-id2347595", "fs-id2228521", "fs-id2602080", "fs-id2041910"],
            "m46549": ["fs-id1748683", "fs-id2568609", "fs-id2502141", "fs-id2304737"],
            "m46661": ["fs-id2001918", "fs-id2672256", "fs-id2060926"],
            "m46672": ["fs-id2187635", "fs-id2161526", "fs-id1305775"],
        },
    ),
}


def load_xml(repo, revision, path):
    base = f"https://raw.githubusercontent.com/openstax/{repo}/{revision}"
    with urlopen(f"{base}/{path}", timeout=15) as response:
        return ET.fromstring(response.read(2_000_000))


def plain(node):
    return " ".join("".join(node.itertext()).split())


def read_items(subject, source, module, ids):
    repo, revision, _, book_title, authors, _ = source
    path = f"modules/{module}/index.cnxml"
    root = load_xml(repo, revision, path)
    review = {e.attrib["id"]: e for e in root.findall(".//c:section[@class='multiple-choice']/c:exercise", NS)}
    for item_id in ids:
        exercise = review[item_id]
        problem = exercise.find("c:problem", NS)
        paragraphs = problem.findall("c:para", NS)
        options = [plain(item) for item in problem.findall("c:list/c:item", NS)]
        answer = plain(exercise.find("c:solution/c:para", NS)).upper()
        has_unsupported_markup = any(
            tag.rsplit("}", 1)[-1] in {"image", "figure", "media", "math", "equation", "table", "code"}
            for tag in (node.tag for node in problem.iter())
        )
        if (len(paragraphs) != 1 or len(options) != 4 or len(set(options)) != 4 or not all(options)
                or not re.fullmatch("[A-D]", answer) or has_unsupported_markup
                or any(re.search(r"\b(?:of the above|of the following options)\b", o, re.I) for o in options)):
            raise ValueError(f"{repo}/{module}/{item_id}: incompatible question format")
        prompt = plain(paragraphs[0])
        if not 1 <= len(prompt) <= 600 or any(len(option) > 400 for option in options):
            raise ValueError(f"{repo}/{module}/{item_id}: question or options too long")
        title = f"{book_title} — {root.findtext('c:title', namespaces=NS).strip()}"
        url = f"https://github.com/openstax/{repo}/blob/{revision}/{path}"
        attribution = f"{authors}. CC BY 4.0. Formatting simplified and options shuffled by LTSBiology."
        yield (BANK, f"{module}/{item_id}", subject, prompt, options, ord(answer) - ord("A"), title, url, LICENSE, attribution)


def read_bank():
    rows = []
    with ThreadPoolExecutor(max_workers=5) as pool:
        jobs = []
        for subject, source in SOURCES.items():
            repo, revision, collection, _, _, modules = source
            metadata = load_xml(repo, revision, f"collections/{collection}.collection.xml")
            license_node = metadata.find(".//md:license", NS)
            if license_node is None or license_node.get("url", "").rstrip("/") not in {
                "https://creativecommons.org/licenses/by/4.0", "http://creativecommons.org/licenses/by/4.0"
            }:
                raise ValueError(f"{repo}@{revision}: expected a CC BY 4.0 collection")
            for module, ids in modules.items():
                jobs.append(pool.submit(lambda s, src, m, selected: list(read_items(s, src, m, selected)),
                                        subject, source, module, ids))
        for job in jobs:
            rows.extend(job.result())
    return rows


def sql_literal(value):
    if isinstance(value, int):
        return str(value)
    if isinstance(value, list):
        return "array[" + ", ".join(map(sql_literal, value)) + "]"
    return "'" + value.replace("'", "''") + "'"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true", help="print counts only")
    mode.add_argument("--emit-sql", action="store_true", help="emit answer-bearing SQL for an isolated database import")
    args = parser.parse_args()
    try:
        rows = read_bank()
    except (OSError, ValueError, KeyError, AttributeError, ET.ParseError) as error:
        sys.exit(f"Qualification bank import failed: {error}")
    if args.check:
        for subject in SOURCES:
            print(f"{subject}: {sum(row[2] == subject for row in rows)} items ({LICENSE})")
        return
    values = ",\n".join("(" + ", ".join(map(sql_literal, row)) + ")" for row in rows)
    print("begin;\nset local standard_conforming_strings = on;")
    print("insert into ltsb_private.aqs_questions "
          "(bank_version, item_id, subject, prompt, options, correct_index, source_title, source_url, source_license, attribution) values")
    print(values + "\non conflict (bank_version, item_id) do nothing;\ncommit;")


if __name__ == "__main__":
    main()
