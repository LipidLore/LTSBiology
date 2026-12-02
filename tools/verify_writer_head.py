"""Check one public GitHub pull ref immediately before the trusted writer runs."""
import os
import re
import subprocess
import sys


def packet(line):
    return f"{len(line) + 4:04x}".encode("ascii") + line


def matches(origin, repository, pr, head):
    if (not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository)
            or not re.fullmatch(r"[1-9][0-9]*", pr)
            or not re.fullmatch(r"[0-9a-f]{40}", head)):
        return False
    url = f"https://github.com/{repository}"
    if origin not in (url, url + ".git"):
        return False
    ref = f"refs/pull/{pr}/head".encode("ascii")
    # Git protocol v2 ls-refs. Ask the server to filter the advertisement.
    # An ordinary ls-remote filters all advertised pull refs on the client.
    request = packet(b"command=ls-refs\n") + b"0001" + packet(b"ref-prefix " + ref + b"\n") + b"0000"
    result = subprocess.run([
        "curl", "--disable", "--silent", "--fail", "--proto", "=https",
        "--connect-timeout", "2", "--max-time", "3", "--max-filesize", "1024",
        "-H", "Content-Type: application/x-git-upload-pack-request",
        "-H", "Accept: application/x-git-upload-pack-result",
        "-H", "Git-Protocol: version=2", "--data-binary", "@-",
        "--write-out", "\n%{http_code} %{content_type}", url + ".git/git-upload-pack",
    ], input=request, stdout=subprocess.PIPE, timeout=4)
    # Only a complete response for the exact requested name and object passes.
    expected = packet(head.encode("ascii") + b" " + ref + b"\n") + b"0000\n200 application/x-git-upload-pack-result"
    return result.returncode == 0 and result.stdout == expected


if __name__ == "__main__":
    try:
        origin = subprocess.check_output(["git", "-C", "base", "remote", "get-url", "origin"], text=True).strip()
        sys.exit(0 if matches(origin, os.environ["REPO"], os.environ["PR"], os.environ["HEAD_SHA"]) else 1)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        sys.exit(1)
