#!/usr/bin/env python3
"""Downloads public satellite orbit elements (CelesTrak) and the planetary K index (NOAA SWPC)
and writes satdata.json, which the app loads from its own site (so the phone never contacts
those services and never sends a location anywhere).  Run by .github/workflows/satdata.yml."""
import json, os, re, sys, urllib.request
from datetime import datetime, timezone

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "satdata.json")
GROUPS = {
    "GPS": "https://celestrak.org/NORAD/elements/gp.php?GROUP=gps-ops&FORMAT=tle",
    "Galileo": "https://celestrak.org/NORAD/elements/gp.php?GROUP=galileo&FORMAT=tle",
    "BeiDou": "https://celestrak.org/NORAD/elements/gp.php?GROUP=beidou&FORMAT=tle",
}
KP_URL = "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json"


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "HaniaJam-satdata/1.0"})
    with urllib.request.urlopen(req, timeout=40) as r:
        return r.read().decode("utf-8", "replace")


def sat_id(name):
    """Satellite number used by receivers (PRN / slot), from the last bracket of the name.
    'GPS BIIR-2 (PRN 13)' -> 13, 'GSAT0206 (PRN E14)' -> 14, 'BEIDOU-3 M13 (C27)' -> 27.
    Names without a PRN (e.g. 'GALILEO 14') are skipped rather than guessed."""
    m = re.search(r"\(([^()]*)\)\s*$", name.strip())
    if not m:
        return None
    t = re.match(r"^(?:PRN\s*)?([EC])?\s*0*(\d{1,2})$", m.group(1).strip(), re.I)
    return int(t.group(2)) if t else None


def parse_tle(text):
    lines = [l.rstrip() for l in text.splitlines() if l.strip()]
    out = []
    for i in range(0, len(lines) - 2, 3):
        name, l1, l2 = lines[i], lines[i + 1], lines[i + 2]
        if not (l1.startswith("1 ") and l2.startswith("2 ")):
            continue
        sid = sat_id(name)
        if sid:
            out.append({"id": sid, "name": name.strip(), "l1": l1, "l2": l2})
    return out


def parse_kp(text):
    rows = json.loads(text)
    last = rows[-1]
    if isinstance(last, dict):  # newer NOAA format: [{"time_tag": ..., "Kp": ...}]
        return {"time": last.get("time_tag") or last.get("time"), "kp": float(last.get("Kp", last.get("kp")))}
    return {"time": last[0], "kp": float(last[1])}


def main():
    try:
        with open(OUT, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        data = {}
    data.setdefault("groups", {})
    ok = 0
    for name, url in GROUPS.items():
        try:
            sats = parse_tle(get(url))
            if sats:
                data["groups"][name] = sats
                ok += 1
                print(name, len(sats), "satellites")
        except Exception as e:  # keep the previous data for this group
            print("warning:", name, e, file=sys.stderr)
    try:
        data["kp"] = parse_kp(get(KP_URL))
        print("Kp", data["kp"])
    except Exception as e:
        print("warning: Kp", e, file=sys.stderr)
    if ok:
        data["updated"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    data.setdefault("updated", None)
    data.setdefault("kp", None)
    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(data, fh, separators=(",", ":"), ensure_ascii=False)
    print("written", OUT)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
