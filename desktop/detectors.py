"""GNSS interference detection logic.

Passive analysis only - nothing here transmits.  Two independent evidence
streams are analysed and cross-checked:

* GnssAnalyzer  - what the GNSS receiver reports (C/N0, fix, position/time jumps,
                  spoofing heuristics).
* BandMonitor   - what an SDR sees in the GNSS bands (wideband / CW emitters,
                  centre frequency, bandwidth, which constellations are hit).
* BearingEstimator / locate_source - direction of the interference source.
"""
from __future__ import annotations

import math
import statistics
import time
from collections import deque

SEV_SCORE = {"info": 5, "low": 20, "medium": 45, "high": 70, "critical": 90}
SEV_ORDER = ["info", "low", "medium", "high", "critical"]

# SDR scan windows (MHz)
BANDS = {
    "L5": dict(label="L5 / E5a", lo=1164.0, hi=1190.0, center=1176.45),
    "L2": dict(label="L2 / G2 / B3 / E6", lo=1215.0, hi=1290.0, center=1227.60),
    "L1": dict(label="L1 / E1 / B1 / G1", lo=1555.0, hi=1612.0, center=1575.42),
}

# (name, centre MHz, half-width MHz)
SIGNALS = [
    ("GPS L5 / Galileo E5a", 1176.45, 10.0),
    ("GPS L2", 1227.60, 10.0),
    ("GLONASS G2", 1246.00, 5.0),
    ("BeiDou B3I", 1268.52, 10.0),
    ("Galileo E6", 1278.75, 12.0),
    ("BeiDou B1I", 1561.098, 2.5),
    ("GPS L1 / Galileo E1", 1575.42, 12.0),
    ("GLONASS G1", 1602.00, 4.5),
]

COMPASS_HE = ["צפון", "צפון-מזרח", "מזרח", "דרום-מזרח", "דרום", "דרום-מערב", "מערב", "צפון-מערב"]


def compass_he(deg: float) -> str:
    return COMPASS_HE[int(((deg % 360) + 22.5) // 45) % 8]


def band_for(freq_mhz: float):
    for bid, b in BANDS.items():
        if b["lo"] <= freq_mhz <= b["hi"]:
            return bid
    return None


def affected_signals(lo: float, hi: float):
    return [n for n, c, hw in SIGNALS if lo <= c + hw and hi >= c - hw]


def haversine(lat1, lon1, lat2, lon2):
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def bearing_between(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def _median(v):
    s = sorted(v)
    return s[len(s) // 2] if s else 0.0


def _moving_avg(x, w):
    n = len(x)
    h = max(1, w) // 2
    ps = [0.0]
    for v in x:
        ps.append(ps[-1] + v)
    out = []
    for i in range(n):
        a, b = max(0, i - h), min(n, i + h + 1)
        out.append((ps[b] - ps[a]) / (b - a))
    return out


def _pearson(a, b):
    if len(a) < 3:
        return None
    ma, mb = sum(a) / len(a), sum(b) / len(b)
    num = sum((x - ma) * (y - mb) for x, y in zip(a, b))
    da = math.sqrt(sum((x - ma) ** 2 for x in a))
    db = math.sqrt(sum((y - mb) ** 2 for y in b))
    if da == 0 or db == 0:
        return None
    return num / (da * db)


def finding(key, category, ftype, severity, title, detail, **extra):
    d = dict(key=key, category=category, type=ftype, severity=severity,
             title=title, detail=detail, evidence={}, band=None, freq_mhz=None,
             bw_mhz=None, signals=[], source="gnss")
    d.update(extra)
    return d


# ---------------------------------------------------------------------------
# GNSS receiver based analysis
# ---------------------------------------------------------------------------
class GnssAnalyzer:
    """Looks for jamming symptoms and spoofing anomalies in receiver output."""

    WARMUP = 5

    def __init__(self):
        self.reset()

    def reset(self):
        self.base_cn0 = None
        self.base_n = None
        self._warm = []
        self.prev = None
        self.last_fix_ts = 0.0
        self.offsets = deque(maxlen=30)
        self.offset_ref = None

    def export(self):
        return dict(base_cn0=self.base_cn0, base_n=self.base_n) if self.base_cn0 else None

    def load(self, d):
        if d and d.get("base_cn0"):
            self.base_cn0, self.base_n = d["base_cn0"], d.get("base_n") or 8

    def analyze(self, snap):
        out = []
        sats = snap.get("sats") or []
        tracked = [s for s in sats if (s.get("cn0") or 0) > 0]
        used = [s for s in tracked if s.get("used")] or tracked
        cn = [s["cn0"] for s in used]
        fix = bool(snap.get("fix"))
        ts = snap.get("ts", time.time())
        mean_cn = statistics.fmean(cn) if cn else None
        std_cn = statistics.pstdev(cn) if len(cn) > 1 else None
        metrics = dict(
            fix=fix, n_view=len(sats), n_tracked=len(tracked),
            n_used=sum(1 for s in sats if s.get("used")),
            mean_cn0=round(mean_cn, 1) if mean_cn is not None else None,
            std_cn0=round(std_cn, 2) if std_cn is not None else None,
            max_cn0=max(cn) if cn else None, hdop=snap.get("hdop"),
            lat=snap.get("lat"), lon=snap.get("lon"), alt=snap.get("alt"),
            speed=snap.get("speed"), base_cn0=None,
        )

        # ---- baseline of "healthy" signal level --------------------------------
        if fix and mean_cn and (self.base_cn0 is not None or mean_cn >= 30):
            if self.base_cn0 is None:
                self._warm.append((mean_cn, len(tracked)))
                if len(self._warm) >= self.WARMUP:
                    self.base_cn0 = _median([w[0] for w in self._warm])
                    self.base_n = _median([w[1] for w in self._warm])
            elif mean_cn >= self.base_cn0 - 3:
                self.base_cn0 += 0.03 * (mean_cn - self.base_cn0)
                self.base_n += 0.03 * (len(tracked) - self.base_n)
        metrics["base_cn0"] = round(self.base_cn0, 1) if self.base_cn0 else None
        metrics["calibrating"] = self.base_cn0 is None

        if fix:
            self.last_fix_ts = ts

        # ---- jamming symptoms ---------------------------------------------------
        caveat = " (ייתכן גם מיסוך סביבתי - בניין/מנהרה/תקלה; יש לאמת מול סריקת RF)"
        if self.base_cn0 and mean_cn:
            drop = self.base_cn0 - mean_cn
            if drop >= 6:
                sev = "critical" if drop >= 15 else "high" if drop >= 10 else "medium"
                out.append(finding(
                    "gnss_cn0_drop", "jamming", "cn0_drop", sev,
                    "קריסת עוצמת אות GNSS",
                    f"עוצמת האות הממוצעת (C/N0) ירדה ב-{drop:.1f} dB מהרמה הרגילה "
                    f"({self.base_cn0:.0f} → {mean_cn:.0f} dB-Hz)" + caveat,
                    evidence=dict(baseline_cn0=round(self.base_cn0, 1), mean_cn0=round(mean_cn, 1),
                                  drop_db=round(drop, 1), tracked=len(tracked))))
        if mean_cn is not None and mean_cn < 28 and len(tracked) >= 3 and self.base_cn0 is None:
            out.append(finding(
                "gnss_cn0_low", "jamming", "cn0_low", "medium", "עוצמת אות GNSS נמוכה במיוחד",
                f"C/N0 ממוצע {mean_cn:.0f} dB-Hz (תקין: 35-45) ואין קו בסיס להשוואה" + caveat,
                evidence=dict(mean_cn0=round(mean_cn, 1), tracked=len(tracked))))
        if self.base_n and self.base_n >= 6 and len(tracked) <= 0.5 * self.base_n:
            out.append(finding(
                "gnss_sat_loss", "jamming", "sat_loss", "high",
                "אובדן לוויינים",
                f"מספר הלוויינים במעקב ירד מ-~{self.base_n:.0f} ל-{len(tracked)}" + caveat,
                evidence=dict(baseline=round(self.base_n, 1), tracked=len(tracked))))
        if not fix and self.last_fix_ts and 0 < ts - self.last_fix_ts < 180:
            sev = "critical" if not tracked else "high"
            out.append(finding(
                "gnss_fix_lost", "jamming", "fix_lost", sev,
                "אובדן נעילת מיקום",
                f"המקלט איבד נעילה לפני {ts - self.last_fix_ts:.0f} שניות; "
                f"{len(tracked)} לוויינים במעקב" + caveat,
                evidence=dict(seconds_since_fix=round(ts - self.last_fix_ts), tracked=len(tracked))))
        hdop = snap.get("hdop")
        if fix and hdop and hdop >= 5:
            out.append(finding(
                "gnss_hdop", "degradation", "hdop", "low" if hdop < 10 else "medium",
                "דיוק גיאומטרי נמוך (HDOP)", f"HDOP = {hdop:.1f}", evidence=dict(hdop=hdop)))

        # ---- spoofing heuristics ---------------------------------------------------
        prev = self.prev
        if fix and prev and prev.get("fix") and None not in (snap.get("lat"), prev.get("lat")):
            dt = max(0.2, ts - prev["ts"])
            d = haversine(prev["lat"], prev["lon"], snap["lat"], snap["lon"])
            v = d / dt
            rep = snap.get("speed") or 0.0
            if d > 500 and v > max(80.0, 5 * rep + 50):
                sev = "critical" if d > 5000 else "high"
                out.append(finding(
                    "spoof_pos_jump", "spoofing", "position_jump", sev,
                    "קפיצת מיקום חריגה",
                    f"המיקום זז {d / 1000:.2f} ק״מ תוך {dt:.1f} שניות (מהירות מרומזת {v:.0f} מ/ש) "
                    f"בעוד המהירות המדווחת {rep:.1f} מ/ש - אופייני להונאה (Spoofing)",
                    evidence=dict(distance_m=round(d), dt_s=round(dt, 1), implied_speed_ms=round(v))))
            alt, palt = snap.get("alt"), prev.get("alt")
            if alt is not None and palt is not None and abs(alt - palt) > 300 and dt < 10:
                out.append(finding(
                    "spoof_alt_jump", "spoofing", "altitude_jump", "medium",
                    "קפיצת גובה חריגה", f"שינוי גובה של {alt - palt:+.0f} מ׳ תוך {dt:.1f} שניות",
                    evidence=dict(delta_alt_m=round(alt - palt))))
        if fix:
            self.prev = dict(ts=ts, fix=True, lat=snap.get("lat"), lon=snap.get("lon"), alt=snap.get("alt"))
        elif prev:
            self.prev = dict(prev)

        gt = snap.get("gnss_time")
        if gt and fix:
            off = gt - ts
            self.offsets.append(off)
            if len(self.offsets) >= 8 and self.offset_ref is None:
                self.offset_ref = _median(list(self.offsets)[:8])
            if self.offset_ref is not None and abs(off - self.offset_ref) > 1.5:
                dev = off - self.offset_ref
                out.append(finding(
                    "spoof_time_jump", "spoofing", "time_jump", "high",
                    "קפיצת שעון GNSS",
                    f"שעון ה-GNSS סוטה ב-{dev:+.1f} שניות משעון המערכת מאז תחילת המדידה "
                    "(מניח ששעון המערכת מסונכרן ב-NTP)", evidence=dict(offset_delta_s=round(dev, 2))))

        n_used = [s for s in tracked if s.get("used")]
        if len(n_used) >= 6 and std_cn is not None:
            if std_cn < 1.3 and mean_cn >= 40:
                out.append(finding(
                    "spoof_uniform_cn0", "spoofing", "uniform_cn0", "medium",
                    "אחידות חשודה של עוצמות האותות",
                    f"{len(n_used)} לוויינים עם C/N0 כמעט זהה (סטיית תקן {std_cn:.1f} dB, ממוצע {mean_cn:.0f}). "
                    "אותות אמיתיים משתנים בהתאם לזווית הגובה - אופייני למשדר הונאה יחיד",
                    evidence=dict(std_cn0=round(std_cn, 2), mean_cn0=round(mean_cn, 1))))
            if (mean_cn >= 48) or max(cn) >= 55:
                out.append(finding(
                    "spoof_high_cn0", "spoofing", "high_cn0", "medium",
                    "עוצמת אות גבוהה באופן חריג",
                    f"C/N0 ממוצע {mean_cn:.0f}, מקסימום {max(cn):.0f} dB-Hz - מעל הטווח הפיזיקלי הצפוי לאותות לווייניים",
                    evidence=dict(mean_cn0=round(mean_cn, 1), max_cn0=max(cn))))
        pairs = [(s["elev"], s["cn0"]) for s in n_used if s.get("elev") is not None]
        if len(pairs) >= 8:
            r = _pearson([p[0] for p in pairs], [p[1] for p in pairs])
            if r is not None and r < 0.1 and mean_cn and mean_cn >= 38:
                out.append(finding(
                    "spoof_elev_corr", "spoofing", "elev_cn0_mismatch", "medium",
                    "חוסר קשר בין זווית גובה לעוצמה",
                    f"מתאם C/N0 מול זווית גובה = {r:.2f} (בשמיים אמיתיים בדרך כלל 0.4-0.8). "
                    "לוויינים נמוכים חזקים כמו גבוהים - חשד לאות מלאכותי", evidence=dict(correlation=round(r, 2))))
        if any((s.get("elev") is not None and s["elev"] < -2) for s in n_used):
            out.append(finding(
                "spoof_below_horizon", "spoofing", "below_horizon", "high",
                "לוויין 'מתחת לאופק' בשימוש",
                "המקלט משתמש בלוויין שזווית הגובה שלו שלילית - לא אפשרי פיזית", evidence={}))

        # ---- receiver hardware indicators (u-blox UBX-MON-HW / NAV-STATUS) -------
        hw = snap.get("hw") or {}
        if hw.get("jam_ind") is not None and hw["jam_ind"] >= 80:
            out.append(finding(
                "hw_jam_ind", "jamming", "hw_jam", "high" if hw["jam_ind"] < 160 else "critical",
                "מחוון שיבוש של המקלט", f"jamInd = {hw['jam_ind']}/255", evidence=dict(jam_ind=hw["jam_ind"])))
        if hw.get("spoof_state") in (2, 3):
            out.append(finding(
                "hw_spoof", "spoofing", "hw_spoof", "high",
                "מחוון הונאה של המקלט", f"spoofDetState = {hw['spoof_state']}", evidence=dict(state=hw["spoof_state"])))
        return metrics, out


# ---------------------------------------------------------------------------
# Spectrum analysis
# ---------------------------------------------------------------------------
class BandMonitor:
    """Tracks one SDR scan window; reports emitters above the learned baseline."""

    CAL_SWEEPS = 6
    WIDE_THR = 5.0   # dB over baseline (1 MHz smoothed)
    NB_THR = 9.0     # dB prominence
    IGNORE_MHZ: list = []   # known receiver spurs  [(centre, half_width)]

    def __init__(self, band_id):
        self.band_id = band_id
        self.reset()

    def reset(self):
        self.baseline = None
        self.n_cal = 0
        self.freqs = None
        self.last = None

    def export(self):
        if self.baseline is None or self.n_cal < self.CAL_SWEEPS:
            return None
        return dict(freqs=[round(x, 3) for x in self.freqs], baseline=[round(x, 2) for x in self.baseline])

    def load(self, freqs, baseline):
        self.freqs, self.baseline, self.n_cal = list(freqs), list(baseline), self.CAL_SWEEPS

    def feed(self, freqs, power):
        n = len(power)
        if n < 20:
            return None
        first = (self.baseline is None or len(self.baseline) != n
                 or (self.freqs and abs(self.freqs[0] - freqs[0]) > 0.5))
        if first:
            self.baseline, self.n_cal, self.freqs = list(power), 0, list(freqs)
        calibrating = self.n_cal < self.CAL_SWEEPS
        if calibrating:   # flat reference until a baseline has been learned
            med = _median(power)
            excess = [p - med for p in power]
        else:
            excess = [p - b for p, b in zip(power, self.baseline)]
        step = (freqs[-1] - freqs[0]) / (n - 1)
        emitters = []

        # --- wideband: smoothed excess above threshold over >=1.5 MHz ---------------
        thr = 8.0 if calibrating else self.WIDE_THR
        if True:
            w = max(3, int(round(1.0 / step)))
            sm = _moving_avg(excess, w)
            i = 0
            while i < n:
                if sm[i] > thr:
                    j = i
                    while j + 1 < n and sm[j + 1] > thr:
                        j += 1
                    if (j - i + 1) * step >= 1.5:
                        pk = max(sm[i:j + 1])
                        idx = [k for k in range(i, j + 1) if sm[k] >= pk - 6]
                        a, b = idx[0], idx[-1]
                        wsum = sum(max(sm[k], 0) for k in range(a, b + 1)) or 1.0
                        cf = sum(freqs[k] * max(sm[k], 0) for k in range(a, b + 1)) / wsum
                        emitters.append(dict(
                            kind="wideband", center_mhz=round(cf, 3), bw_mhz=round((b - a + 1) * step, 2),
                            f_lo=round(freqs[a], 3), f_hi=round(freqs[b], 3), over_db=round(pk, 1),
                            power_db=round(statistics.fmean(power[a:b + 1]), 1),
                            clipped=(i == 0 or j == n - 1)))
                    i = j + 1
                else:
                    i += 1

        # --- narrowband / CW: local peaks with prominence over both neighbours ---------
        g = max(1, int(round(0.8 / step)))
        W = max(g + 3, int(round(3.0 / step)))
        cands = []
        for i in range(1, n - 1):
            e = excess[i]
            if e >= self.NB_THR and e >= excess[i - 1] and e > excess[i + 1]:
                if any(abs(freqs[i] - c) <= hw for c, hw in self.IGNORE_MHZ):
                    continue
                refs = [_median(s) for s in (excess[max(0, i - W):max(0, i - g)], excess[i + g + 1:i + W + 1]) if len(s) >= 3]
                ref = max(refs) if refs else _median(excess)
                prom = e - ref
                if prom >= self.NB_THR:
                    cands.append((prom, i))
        picked = []
        for prom, i in sorted(cands, reverse=True):
            if all(abs(freqs[i] - freqs[j]) > 0.4 for _, j in picked):
                picked.append((prom, i))
        for prom, i in picked[:6]:
            cnt, a, b = 1, i, i
            while a > 0 and excess[a - 1] >= excess[i] - 3:
                a -= 1
            while b < n - 1 and excess[b + 1] >= excess[i] - 3:
                b += 1
            bw = (b - a + 1) * step
            if bw <= 1.5:
                emitters.append(dict(kind="narrowband", center_mhz=round(freqs[i], 3), bw_mhz=round(bw, 2),
                                     f_lo=round(freqs[i], 3), f_hi=round(freqs[i], 3),
                                     over_db=round(prom, 1), power_db=round(power[i], 1), clipped=False))

        if calibrating:
            if not emitters:     # never learn a jammed spectrum as "normal"
                k = self.n_cal
                self.baseline = list(power) if k == 0 else [b + (p - b) / (k + 1) for b, p in zip(self.baseline, power)]
                self.n_cal += 1
            else:
                self.n_cal = max(self.n_cal, 0)
        floor = _median(power)
        res = dict(
            band=self.band_id, calibrating=calibrating, n_cal=self.n_cal, cal_total=self.CAL_SWEEPS,
            floor_db=round(floor, 1), base_floor_db=round(_median(self.baseline), 1),
            delta_db=round(floor - _median(self.baseline), 1), peak_db=round(max(power), 1),
            emitters=emitters, freqs=list(freqs), power=list(power), baseline=list(self.baseline),
        )
        if not calibrating and not emitters:
            self.baseline = [b + 0.01 * (p - b) for b, p in zip(self.baseline, power)]
        self.last = res
        return res


# ---------------------------------------------------------------------------
# Direction finding
# ---------------------------------------------------------------------------
class BearingEstimator:
    """Bearing from a directional-antenna sweep: samples of (azimuth, power)."""

    BIN = 10
    TTL = 1800

    def __init__(self):
        self.bins = {}
        self.band = None

    def clear(self):
        self.bins.clear()

    def add(self, az, power, band="L1", ts=None):
        self.bins[int((az % 360) // self.BIN)] = (float(power), ts or time.time())
        self.band = band

    def samples(self):
        now = time.time()
        return [dict(az=b * self.BIN + self.BIN / 2, power=round(p, 1))
                for b, (p, t) in sorted(self.bins.items()) if now - t < self.TTL]

    def estimate(self):
        now = time.time()
        live = {b: p for b, (p, t) in self.bins.items() if now - t < self.TTL}
        nb = 360 // self.BIN
        coverage = len(live) * self.BIN
        base = dict(ok=False, n=len(live), coverage=coverage, band=self.band)
        if len(live) < 6:
            return {**base, "reason": "נדרשות לפחות 6 מדידות בכיוונים שונים (סובבו אנטנה כיוונית)"}
        if coverage < 180:
            return {**base, "reason": f"כיסוי זוויתי {coverage}° - נדרש לפחות 180°"}
        pk = max(live, key=live.get)
        a, b, c = live.get((pk - 1) % nb), live[pk], live.get((pk + 1) % nb)
        delta = 0.0
        if a is not None and c is not None and (a - 2 * b + c) < 0:
            delta = max(-0.5, min(0.5, 0.5 * (a - c) / (a - 2 * b + c)))
        bearing = ((pk + 0.5 + delta) * self.BIN) % 360
        vals = sorted(live.values())
        contrast = b - vals[len(vals) // 2]
        # -3 dB beamwidth
        width = 1
        for d in (1, -1):
            k = 1
            while (pk + d * k) % nb in live and live[(pk + d * k) % nb] >= b - 3 and k < nb:
                width += 1
                k += 1
        conf = min(1.0, contrast / 12.0) * min(1.0, coverage / 300.0)
        # secondary lobe -> ambiguity
        ambiguous = False
        for k, p in live.items():
            dist = min((k - pk) % nb, (pk - k) % nb)
            if dist * self.BIN > 60 and p >= b - 3:
                ambiguous = True
        if ambiguous:
            conf *= 0.5
        return dict(ok=True, bearing=round(bearing, 1), compass=compass_he(bearing),
                    contrast_db=round(contrast, 1), beamwidth=width * self.BIN, confidence=round(conf, 2),
                    n=len(live), coverage=coverage, ambiguous=ambiguous, band=self.band)


def locate_source(points):
    """Estimate source position from a mobile survey [(lat, lon, power_db)].

    Fits  P = P0 - 10 n log10(d)  over a grid of candidate source positions.
    """
    pts = points[-80:]
    if len(pts) < 5:
        return dict(ok=False, n=len(pts), reason="נדרשות לפחות 5 נקודות סקר")
    lat0 = statistics.fmean(p[0] for p in pts)
    lon0 = statistics.fmean(p[1] for p in pts)
    kx, ky = 111320.0 * math.cos(math.radians(lat0)), 110540.0
    xy = [((p[1] - lon0) * kx, (p[0] - lat0) * ky, p[2]) for p in pts]
    xs, ys, ps = [q[0] for q in xy], [q[1] for q in xy], [q[2] for q in xy]
    spread = max(max(xs) - min(xs), max(ys) - min(ys))
    if spread < 40:
        return dict(ok=False, n=len(pts), reason="הנקודות קרובות מדי זו לזו (<40 מ׳) - נדרש לנוע בשטח")
    if max(ps) - min(ps) < 3:
        return dict(ok=False, n=len(pts), reason="אין שינוי עוצמה מספיק לאורך המסלול")
    cx, cy = (max(xs) + min(xs)) / 2, (max(ys) + min(ys)) / 2
    half = max(600.0, 3 * spread)

    def sse(x, y):
        best = None
        for ne in (2.0, 2.5, 3.0):
            model = [-10 * ne * math.log10(max(math.hypot(px - x, py - y), 5.0)) for px, py, _ in xy]
            off = statistics.fmean(p - m for p, (_, _, _), m in zip(ps, xy, model))
            e = sum((p - m - off) ** 2 for p, m in zip(ps, model))
            if best is None or e < best[0]:
                best = (e, ne)
        return best

    best = None
    for stage, (h, n) in enumerate(((half, 41), (half / 8, 21))):
        ox, oy = (cx, cy) if best is None else (best[1], best[2])
        found = None
        for i in range(n):
            for j in range(n):
                x = ox - h + 2 * h * i / (n - 1)
                y = oy - h + 2 * h * j / (n - 1)
                e, ne = sse(x, y)
                if found is None or e < found[0]:
                    found = (e, x, y, ne)
        best = found
    e, x, y, ne = best
    rms = math.sqrt(e / len(xy))
    last = xy[-1]
    dist = math.hypot(x - last[0], y - last[1])
    brg = (math.degrees(math.atan2(x - last[0], y - last[1])) + 360) % 360
    spread_p = statistics.pstdev(ps) or 1.0
    conf = max(0.0, min(1.0, 1 - rms / (spread_p * 1.5)))
    return dict(ok=True, n=len(pts), lat=round(lat0 + y / ky, 6), lon=round(lon0 + x / kx, 6),
                bearing=round(brg, 1), compass=compass_he(brg), distance_m=round(dist),
                rms_db=round(rms, 1), confidence=round(conf, 2), exponent=ne)
