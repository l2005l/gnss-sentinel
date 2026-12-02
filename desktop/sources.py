"""Data sources: simulation, NMEA (serial/TCP/file), gpsd, rtl_power (RTL-SDR)."""
from __future__ import annotations

import json
import math
import random
import shutil
import socket
import subprocess
import threading
import time
from datetime import datetime, timezone

from detectors import BANDS

# ===========================================================================
# Simulation
# ===========================================================================
SCENARIOS = {
    "demo": "הדגמה אוטומטית (מחזור תרחישים)",
    "clean": "שמיים נקיים",
    "wide": "שיבוש רחב-פס (Chirp)",
    "cw": "שיבוש צר-פס (CW)",
    "spoof": "הונאה (Spoofing)",
    "combined": "שיבוש + הונאה",
}
DEMO_CYCLE = [("clean", 24), ("wide", 55), ("clean", 18), ("cw", 50), ("clean", 18), ("spoof", 55), ("clean", 14)]
TRUE_BEARING = 312.0


class SimWorld:
    """Synthetic but physically plausible GNSS + spectrum data."""

    BASE = (32.0853, 34.7818)
    FAKE_OFFSET = (0.031, 0.026)   # ~4.4 km jump when spoofed
    # (const, prn, az, el)
    SATS = [("GPS", 2, 40, 62), ("GPS", 5, 110, 38), ("GPS", 12, 190, 71), ("GPS", 15, 250, 25),
            ("GPS", 21, 300, 48), ("GPS", 25, 335, 14), ("GPS", 29, 75, 9), ("GLONASS", 3, 155, 55),
            ("GLONASS", 12, 215, 33), ("GLONASS", 20, 280, 66), ("Galileo", 4, 20, 44),
            ("Galileo", 11, 130, 29), ("Galileo", 19, 235, 58), ("BeiDou", 7, 95, 17)]

    def __init__(self, scenario="demo"):
        self.scenario = scenario
        self.t0 = time.time()
        self.lvl = dict(wide=0.0, cw=0.0, spoof=0.0)
        self.rng = random.Random(7)
        self.step_n = 0
        self.phase = "clean"
        self.sweeps_new = {}
        self.snap = None
        self.ripple = {b: [self.rng.uniform(-0.9, 0.9) for _ in range(900)] for b in BANDS}

    def set_scenario(self, s):
        if s in SCENARIOS:
            self.scenario = s
            self.t0 = time.time()

    def _phase(self):
        if self.scenario != "demo":
            return self.scenario
        t = (time.time() - self.t0) % sum(d for _, d in DEMO_CYCLE)
        for name, d in DEMO_CYCLE:
            if t < d:
                return name
            t -= d
        return "clean"

    def advance(self):
        self.step_n += 1
        self.phase = self._phase()
        tgt = dict(wide=0, cw=0, spoof=0)
        if self.phase in ("wide", "combined"):
            tgt["wide"] = 1
        if self.phase == "cw":
            tgt["cw"] = 1
        if self.phase in ("spoof", "combined"):
            tgt["spoof"] = 1
        for k in self.lvl:
            self.lvl[k] += (tgt[k] - self.lvl[k]) * 0.45
            if abs(self.lvl[k] - tgt[k]) < 0.02:
                self.lvl[k] = float(tgt[k])
        self.snap = self._gnss()
        self.sweeps_new = {"L1": self._sweep("L1")}
        if self.step_n % 3 == 0:
            self.sweeps_new["L2"] = self._sweep("L2")
        if self.step_n % 5 == 0:
            self.sweeps_new["L5"] = self._sweep("L5")

    # --- GNSS ---------------------------------------------------------------
    def _gnss(self):
        r = self.rng
        jam = max(self.lvl["wide"], self.lvl["cw"] * 0.85)
        sp = self.lvl["spoof"]
        sats = []
        for const, prn, az, el in self.SATS:
            az = (az + self.step_n * 0.02) % 360
            nat = 25.5 + 18.5 * (math.sin(math.radians(el)) ** 0.7) + r.gauss(0, 1.3)
            cn = nat - jam * (13 + 0.25 * max(0, nat - 30)) + r.gauss(0, 1.5 * jam)
            if sp > 0.5:
                cn = 47.0 + r.gauss(0, 0.35)
            if cn < 17 + 6 * r.random() and jam > 0.35:
                cn = 0.0
            sats.append(dict(const=const, prn=prn, az=round(az, 1), elev=el,
                             cn0=round(max(cn, 0.0), 1), used=cn >= 22))
        n_used = sum(1 for s in sats if s["used"])
        fix = not (jam > 0.9 and n_used < 4) and n_used >= 4
        spoofed = sp > 0.5
        lat = self.BASE[0] + (self.FAKE_OFFSET[0] if spoofed else 0) + r.gauss(0, 1.2e-5)
        lon = self.BASE[1] + (self.FAKE_OFFSET[1] if spoofed else 0) + r.gauss(0, 1.2e-5)
        now = time.time()
        return dict(ts=now, gnss_time=now + (4.2 if spoofed else 0.0) + r.gauss(0, 0.05), fix=fix,
                    lat=lat, lon=lon, alt=24 + r.gauss(0, 1.5), speed=abs(r.gauss(0.1, 0.05)),
                    hdop=round((0.9 + 0.1 * r.random()) + jam * 4.5 * r.random(), 1), sats=sats)

    # --- spectrum --------------------------------------------------------------
    def _sweep(self, band):
        b = BANDS[band]
        r = self.rng
        step = 0.1
        n = int((b["hi"] - b["lo"]) / step) + 1
        freqs = [round(b["lo"] + i * step, 3) for i in range(n)]
        pw = []
        for i, f in enumerate(freqs):
            v = -61.0 + self.ripple[band][i % 900] + r.gauss(0, 0.8)
            if band == "L1":
                if self.lvl["wide"] > 0:
                    edge = 1 / (1 + math.exp((abs(f - 1575.8) - 7.6) / 0.9))
                    v += 23 * self.lvl["wide"] * edge + r.gauss(0, 1.6) * edge * self.lvl["wide"]
                    edge2 = 1 / (1 + math.exp((abs(f - 1602.0) - 4.0) / 0.7))
                    v += 11 * self.lvl["wide"] * edge2
                if self.lvl["cw"] > 0:
                    v += 29 * self.lvl["cw"] * math.exp(-((f - 1575.77) / 0.07) ** 2)
                if self.lvl["spoof"] > 0:
                    v += 1.4 * self.lvl["spoof"] * math.exp(-((f - 1575.42) / 4.0) ** 2)
            elif band == "L2" and self.lvl["wide"] > 0:
                edge = 1 / (1 + math.exp((abs(f - 1227.6) - 5.0) / 0.8))
                v += 15 * self.lvl["wide"] * edge + r.gauss(0, 1.2) * edge * self.lvl["wide"]
            pw.append(round(v, 2))
        return dict(band=band, freqs=freqs, power=pw, ts=time.time())

    def bearing_sweep(self):
        """Simulated rotating directional-antenna sweep (when a source is active)."""
        lvl = max(self.lvl["wide"], self.lvl["cw"])
        if lvl < 0.5:
            return None
        out = []
        for az in range(5, 360, 10):
            d = math.radians(az - TRUE_BEARING)
            out.append((az, -40 + 4 * lvl - 15 * (1 - math.cos(d)) + self.rng.gauss(0, 0.8)))
        return out


class SimGnssFeed:
    kind = "sim"
    label = "סימולציה"

    def __init__(self, world):
        self.world = world

    def latest(self):
        return self.world.snap

    def start(self):
        pass


class SimSdrFeed:
    kind = "sim"
    label = "סימולציה"

    def __init__(self, world):
        self.world = world

    def pop_new(self):
        out, self.world.sweeps_new = self.world.sweeps_new, {}
        return out

    def start(self):
        pass


# ===========================================================================
# NMEA
# ===========================================================================
TALKER = {"GP": "GPS", "GL": "GLONASS", "GA": "Galileo", "GB": "BeiDou", "BD": "BeiDou", "GQ": "QZSS", "GN": "GNSS"}
SYSID = {"1": "GPS", "2": "GLONASS", "3": "Galileo", "4": "BeiDou", "5": "QZSS"}


def _nmea_ok(line):
    if not line.startswith("$"):
        return None
    body, _, chk = line[1:].partition("*")
    if chk:
        x = 0
        for ch in body:
            x ^= ord(ch)
        try:
            if x != int(chk[:2], 16):
                return None
        except ValueError:
            return None
    return body


def _deg(v, hemi):
    if not v:
        return None
    dot = v.index(".")
    d = float(v[:dot - 2]) + float(v[dot - 2:]) / 60.0
    return -d if hemi in ("S", "W") else d


class NmeaParser:
    def __init__(self):
        self.sats = {}
        self.used = set()
        self.hdop = None
        self.date = None
        self.rmc_speed = None
        self.gsa_new = True

    def feed(self, line):
        body = _nmea_ok(line.strip())
        if not body:
            return None
        f = body.split(",")
        tag, talker = f[0][2:], f[0][:2]
        const = TALKER.get(talker, talker)
        try:
            if tag == "GSV":
                for i in range(4, len(f) - 3, 4):
                    if not f[i]:
                        continue
                    key = (const, int(f[i]))
                    self.sats[key] = dict(const=const, prn=int(f[i]),
                                          elev=float(f[i + 1]) if f[i + 1] else None,
                                          az=float(f[i + 2]) if f[i + 2] else None,
                                          cn0=float(f[i + 3]) if f[i + 3] else 0.0, ts=time.time())
            elif tag == "GSA":
                if self.gsa_new:
                    self.used = set()
                    self.gsa_new = False
                sysid = SYSID.get(f[18].split("*")[0]) if len(f) > 18 else None
                for p in f[3:15]:
                    if p:
                        self.used.add((sysid or const, int(p)))
                if len(f) > 16 and f[16]:
                    self.hdop = float(f[16])
            elif tag == "RMC":
                if f[9]:
                    self.date = f[9]
                    self.rmc_speed = float(f[7]) * 0.5144 if f[7] else None
            elif tag == "GGA":
                self.gsa_new = True
                now = time.time()
                q = int(f[6] or 0)
                sats = []
                for k, s in list(self.sats.items()):
                    if now - s["ts"] > 6:
                        del self.sats[k]
                        continue
                    sats.append(dict(const=s["const"], prn=s["prn"], az=s["az"], elev=s["elev"], cn0=s["cn0"],
                                     used=(s["const"], s["prn"]) in self.used or any(
                                         u[1] == s["prn"] and u[0] in ("GNSS",) for u in self.used)))
                gt = None
                if f[1] and self.date:
                    try:
                        gt = datetime.strptime(self.date + f[1][:6], "%d%m%y%H%M%S").replace(tzinfo=timezone.utc).timestamp()
                        if "." in f[1]:
                            gt += float("0." + f[1].split(".")[1])
                    except ValueError:
                        gt = None
                return dict(ts=now, gnss_time=gt, fix=q > 0, lat=_deg(f[2], f[3]), lon=_deg(f[4], f[5]),
                            alt=float(f[9]) if f[9] else None, speed=self.rmc_speed,
                            hdop=float(f[8]) if f[8] else self.hdop, sats=sats)
        except (ValueError, IndexError):
            return None
        return None


class NmeaGnssFeed(threading.Thread):
    """kind: serial:/dev/ttyUSB0[@baud] | tcp:host:port | file:path"""

    def __init__(self, spec):
        super().__init__(daemon=True)
        self.spec = spec
        self.kind = "nmea"
        self.label = f"NMEA {spec}"
        self.parser = NmeaParser()
        self.snap = None
        self.error = None

    def latest(self):
        return self.snap

    def _lines(self):
        typ, _, rest = self.spec.partition(":")
        if typ == "serial":
            import serial  # pyserial
            port, _, baud = rest.partition("@")
            with serial.Serial(port, int(baud or 9600), timeout=2) as s:
                while True:
                    yield s.readline().decode("ascii", "ignore")
        elif typ == "tcp":
            host, _, port = rest.rpartition(":")
            with socket.create_connection((host, int(port)), timeout=10) as sk:
                fh = sk.makefile("r", errors="ignore")
                for ln in fh:
                    yield ln
        elif typ == "file":
            while True:
                with open(rest, errors="ignore") as fh:
                    for ln in fh:
                        yield ln
                        if ln.startswith("$") and "GGA" in ln[:8]:
                            time.sleep(1.0)
        else:
            raise ValueError("unknown NMEA spec " + self.spec)

    def run(self):
        while True:
            try:
                for ln in self._lines():
                    s = self.parser.feed(ln)
                    if s:
                        self.snap = s
                        self.error = None
            except Exception as e:  # reconnect loop
                self.error = str(e)
                time.sleep(3)


class GpsdFeed(threading.Thread):
    def __init__(self, hostport="127.0.0.1:2947"):
        super().__init__(daemon=True)
        self.hostport = hostport
        self.kind = "gpsd"
        self.label = f"gpsd {hostport}"
        self.snap = None
        self.error = None
        self.tpv = {}

    def latest(self):
        return self.snap

    def run(self):
        host, _, port = self.hostport.partition(":")
        while True:
            try:
                with socket.create_connection((host or "127.0.0.1", int(port or 2947)), timeout=10) as sk:
                    sk.sendall(b'?WATCH={"enable":true,"json":true}\n')
                    for ln in sk.makefile("r", errors="ignore"):
                        try:
                            m = json.loads(ln)
                        except ValueError:
                            continue
                        if m.get("class") == "TPV":
                            self.tpv = m
                        elif m.get("class") == "SKY":
                            self._sky(m)
            except Exception as e:
                self.error = str(e)
                time.sleep(3)

    def _sky(self, m):
        t = self.tpv
        gt = None
        if t.get("time"):
            try:
                gt = datetime.fromisoformat(t["time"].replace("Z", "+00:00")).timestamp()
            except ValueError:
                pass
        names = {0: "GPS", 1: "SBAS", 2: "Galileo", 3: "BeiDou", 5: "QZSS", 6: "GLONASS"}
        sats = [dict(const=names.get(s.get("gnssid"), "GNSS"), prn=s.get("PRN"), az=s.get("az"), elev=s.get("el"),
                     cn0=float(s.get("ss") or 0), used=bool(s.get("used"))) for s in m.get("satellites", [])]
        self.snap = dict(ts=time.time(), gnss_time=gt, fix=(t.get("mode", 0) >= 2), lat=t.get("lat"), lon=t.get("lon"),
                         alt=t.get("altHAE", t.get("alt")), speed=t.get("speed"), hdop=m.get("hdop"), sats=sats)


# ===========================================================================
# RTL-SDR via rtl_power
# ===========================================================================
class RtlPowerFeed(threading.Thread):
    """Scans the GNSS windows with `rtl_power` (RTL-SDR).  Powers are relative dB."""

    def __init__(self, bands=("L1", "L2", "L5"), gain=40, step_khz=100, integ=2, device=0):
        super().__init__(daemon=True)
        self.kind = "rtl"
        self.label = "RTL-SDR (rtl_power)"
        self.bands, self.gain, self.step, self.integ, self.device = bands, gain, step_khz, integ, device
        self.new = {}
        self.error = None
        self.enabled = True
        self.lock = threading.Lock()
        if not shutil.which("rtl_power"):
            self.error = "rtl_power לא נמצא - התקינו rtl-sdr (apt install rtl-sdr)"

    def pop_new(self):
        with self.lock:
            out, self.new = self.new, {}
        return out

    def scan(self, band):
        b = BANDS[band]
        cmd = ["rtl_power", "-f", f"{b['lo']}M:{b['hi']}M:{self.step}k", "-i", f"{self.integ}", "-1",
               "-g", str(self.gain), "-c", "20%", "-d", str(self.device)]
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=90)
        grid = {}
        for ln in p.stdout.splitlines():
            c = ln.split(",")
            if len(c) < 7:
                continue
            lo, step = float(c[2]), float(c[4])
            for i, v in enumerate(c[6:]):
                try:
                    grid[round((lo + i * step) / 1e3 / self.step)] = float(v)
                except ValueError:
                    pass
        if len(grid) < 20:
            raise RuntimeError(p.stderr.strip()[-200:] or "rtl_power returned no data")
        k0, k1 = min(grid), max(grid)
        freqs, power, last = [], [], None
        for k in range(k0, k1 + 1):
            v = grid.get(k, last)
            if v is None:
                continue
            last = v
            freqs.append(round(k * self.step / 1e3, 3))
            power.append(round(v, 2))
        return dict(band=band, freqs=freqs, power=power, ts=time.time())

    def run(self):
        while True:
            if not shutil.which("rtl_power") or not self.enabled:
                time.sleep(0.5 if shutil.which("rtl_power") else 5)
                continue
            for b in self.bands:
                if not self.enabled:
                    break
                try:
                    sw = self.scan(b)
                    with self.lock:
                        self.new[b] = sw
                    self.error = None
                except Exception as e:
                    self.error = str(e)
                    time.sleep(3)
