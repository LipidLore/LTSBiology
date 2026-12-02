#!/usr/bin/env python3
"""Compare a program's output with its claim (physics contributions, evidence/physics/<id>/<login>-<n>/claim.json).

    python3 -I tools/physics_claim.py claim.json output.txt

The last non-empty line of output.txt must be JSON. Two kinds of claim:

1. certified   {"interval": ["lo", "hi"]}
   The output must be {"interval": ["lo", "hi"]} (or ["lo", "hi"]) and lie inside the claimed interval. Every endpoint
   is a JSON string, "p/q" or a decimal such as "0.3183" or "1e-3", parsed exactly with fractions.Fraction and compared
   in exact rational arithmetic. JSON numbers are refused, so no floating-point value is trusted anywhere.
   Prints "certified: ...".
2. reproducible {"result": <value>, "tolerance": "<relative tolerance>"}
   Numbers must agree within the relative tolerance (a decimal string, at most 0.1; default "1e-9"), everything else
   exactly; lists and objects element by element. Prints "reproduced". This shows that the run is reproducible, not
   that its result is correct.

Exit status 0 when the claim holds, 1 otherwise. Adapted from the open-physics prototype's compare_claim.py.
"""
import json
import math
import re
import sys
from fractions import Fraction

EXACT = re.compile(r"[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?(/\d+)?")


class Refused(Exception):
    pass


def exact(x, where):
    if not isinstance(x, str):
        raise Refused(f"{where} endpoint {json.dumps(x)} is not a string; give exact endpoints as \"p/q\" or decimal strings (floats are not trusted)")
    s = x.strip()
    if not EXACT.fullmatch(s) or len(s) > 400:
        raise Refused(f"{where} endpoint {json.dumps(x)[:60]} is not an exact rational (\"p/q\" or a decimal)")
    if "/" in s and re.search(r"[.eE]", s.split("/")[0]):
        raise Refused(f"{where} endpoint {json.dumps(x)} mixes a decimal and a fraction")
    try:
        exp = re.search(r"[eE]([+-]?\d+)", s)
        if exp and abs(int(exp.group(1))) > 1000:
            raise Refused(f"{where} endpoint {json.dumps(x)} has an exponent beyond ±1000")
        return Fraction(s)
    except (ValueError, ZeroDivisionError):
        raise Refused(f"{where} endpoint {json.dumps(x)} is not an exact rational")


def interval(v, where):
    if isinstance(v, dict):
        v = v.get("interval")
    if not (isinstance(v, list) and len(v) == 2):
        raise Refused(f"{where} must be an interval [lo, hi]")
    lo, hi = exact(v[0], where), exact(v[1], where)
    if lo > hi:
        raise Refused(f"{where} interval has lo > hi")
    return lo, hi


def tolerance(claim):
    t = claim.get("tolerance", "1e-9")
    if not isinstance(t, str):
        raise Refused("tolerance must be a decimal string such as \"1e-9\"")
    f = exact(t, "tolerance")
    if not (0 < f <= Fraction(1, 10)):
        raise Refused("tolerance must be positive and at most 0.1")
    return float(f)


def same(a, b, tol):
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        try:
            if not (math.isfinite(a) and math.isfinite(b)):
                return False
            return math.isclose(a, b, rel_tol=tol, abs_tol=tol * 1e-3)
        except OverflowError:  # an integer beyond the float range: only an exactly equal one matches
            return a == b
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(same(x, y, tol) for x, y in zip(a, b))
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(same(a[k], b[k], tol) for k in a)
    return a == b


def no_constant(c):
    raise Refused(f"{c} in the output (NaN and Infinity are not numbers here)")


def compare(claim, output_text):
    """(ok, message). claim: the parsed claim.json; output_text: the program's standard output."""
    try:
        if not isinstance(claim, dict) or not (("interval" in claim) ^ ("result" in claim)):
            raise Refused('the claim must be {"interval": [lo, hi]} or {"result": ..., "tolerance": "..."}')
        lines = [l for l in output_text.splitlines() if l.strip()]
        if not lines:
            return False, "no output"
        try:
            got = json.loads(lines[-1], parse_constant=no_constant)
        except Refused:
            raise
        except Exception:
            return False, "the last line of output is not JSON"
        if "interval" in claim:
            if set(claim) != {"interval"}:
                raise Refused("a certified claim has only the key \"interval\"")
            clo, chi = interval(claim["interval"], "claimed")
            glo, ghi = interval(got, "output")
            show = lambda a, b: f"[{a}, {b}]"
            if clo <= glo and ghi <= chi:
                return True, f"certified: the run's interval {show(glo, ghi)} lies inside the claimed {show(clo, chi)} (exact rational comparison)"
            return False, f"not contained: the run's interval {show(glo, ghi)} is not inside the claimed {show(clo, chi)}"
        if set(claim) - {"result", "tolerance"}:
            raise Refused("a reproducible claim has only the keys \"result\" and \"tolerance\"")
        tol = tolerance(claim)
        if same(claim["result"], got, tol):
            return True, "reproduced"
        return False, f"mismatch: claimed {json.dumps(claim['result'])[:200]}, got {json.dumps(got)[:200]}"
    except Refused as e:
        return False, f"refused: {e}"


def main(argv):
    if len(argv) != 2:
        print("usage: python3 -I tools/physics_claim.py claim.json output.txt")
        return 2
    try:
        claim = json.load(open(argv[0], encoding="utf-8"))
    except Exception as e:
        print(f"refused: claim.json is not valid JSON ({e})")
        return 1
    out = open(argv[1], encoding="utf-8", errors="replace").read()
    good, msg = compare(claim, out)
    print(msg)
    return 0 if good else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
