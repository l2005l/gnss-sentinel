"""Scan engine: fuses GNSS + RF evidence, tracks findings, persists everything."""
from __future__ import annotations

import csv
import io
import json
import os
import sqlite3
import shutil
import subprocess
import statistics
import threading
import time
from collections import deque

from deepcheck import DeepCheck
from detectors import (BANDS, SEV_ORDER, SEV_SCORE, SIGNALS, BandMonitor, BearingEstimator, GnssAnalyzer,
                       affected_signals, band_for, compass_he, haversine, locate_source)

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")

CATEGORY_HE = {"jamming": "שיבוש", "spoofing": "הונאה", "degradation": "הפרעה/ירידה באיכות"}
SEV_HE = {"info": "מידע", "low": "נמוכה", "medium": "בינונית", "high": "גבוהה", "critical": "קריטית"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS findings(
  id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, category TEXT, type TEXT, severity TEXT, title TEXT, detail TEXT,
  source TEXT, band TEXT, freq_mhz REAL, bw_mhz REAL, signals TEXT, bearing REAL, bearing_conf REAL, evidence TEXT,
  first_seen REAL, last_seen REAL, ended REAL, hits INTEGER, simulated INTEGER);
CREATE TABLE IF NOT EXISTS scans(ts REAL, score REAL, verdict TEXT, n_findings INTEGER, simulated INTEGER);
CREATE TABLE IF NOT EXISTS reports(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL, simulated INTEGER, level TEXT, title TEXT, jam INTEGER, spoof INTEGER,
  intensity INTEGER, profile TEXT, json TEXT);
"""


class Store:
    def __init__(self, path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        self.lock = threading.Lock()
        self.jsonl = os.path.join(os.path.dirname(path), "findings.jsonl")

    def insert(self, f, simulated):
        with self.lock:
            cur = self.db.execute(
                "INSERT INTO findings(key,category,type,severity,title,detail,source,band,freq_mhz,bw_mhz,signals,bearing,"
                "bearing_conf,evidence,first_seen,last_seen,hits,simulated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (f["key"], f["category"], f["type"], f["severity"], f["title"], f["detail"], f["source"], f["band"],
                 f["freq_mhz"], f["bw_mhz"], json.dumps(f["signals"], ensure_ascii=False), f.get("bearing"),
                 f.get("bearing_conf"), json.dumps(f["evidence"], ensure_ascii=False), f["first_seen"],
                 f["last_seen"], f["hits"], int(simulated)))
            self.db.commit()
            return cur.lastrowid

    def update(self, f, ended=None):
        with self.lock:
            self.db.execute(
                "UPDATE findings SET severity=?,detail=?,freq_mhz=?,bw_mhz=?,signals=?,bearing=?,bearing_conf=?,"
                "evidence=?,last_seen=?,hits=?,ended=? WHERE id=?",
                (f["severity"], f["detail"], f["freq_mhz"], f["bw_mhz"], json.dumps(f["signals"], ensure_ascii=False),
                 f.get("bearing"), f.get("bearing_conf"), json.dumps(f["evidence"], ensure_ascii=False),
                 f["last_seen"], f["hits"], ended, f["id"]))
            self.db.commit()

    def log(self, event, f, simulated):
        rec = dict(event=event, simulated=simulated, **{k: f.get(k) for k in (
            "id", "key", "category", "severity", "title", "detail", "band", "freq_mhz", "bw_mhz", "signals",
            "bearing", "bearing_conf", "evidence", "first_seen", "last_seen", "hits")})
        with open(self.jsonl, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")

    def scan(self, ts, score, verdict, n, simulated):
        with self.lock:
            self.db.execute("INSERT INTO scans VALUES(?,?,?,?,?)", (ts, score, verdict, n, int(simulated)))
            self.db.commit()

    def events(self, limit=200):
        with self.lock:
            rows = self.db.execute("SELECT * FROM findings ORDER BY first_seen DESC LIMIT ?", (limit,)).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["signals"] = json.loads(d["signals"] or "[]")
            d["evidence"] = json.loads(d["evidence"] or "{}")
            out.append(d)
        return out

    def count(self):
        with self.lock:
            return self.db.execute("SELECT COUNT(*) FROM findings").fetchone()[0]

    def save_report(self, rep):
        v = rep["verdict"]
        with self.lock:
            cur = self.db.execute(
                "INSERT INTO reports(ts,simulated,level,title,jam,spoof,intensity,profile,json) VALUES(?,?,?,?,?,?,?,?,?)",
                (rep["ts_end"], int(rep["simulated"]), v["level"], v["title"], v["jam"], v["spoof"],
                 rep["intensity"]["score"], rep["profile"], "{}"))
            rid = cur.lastrowid
            rep["id"] = rid
            self.db.execute("UPDATE reports SET json=? WHERE id=?", (json.dumps(rep, ensure_ascii=False), rid))
            self.db.commit()
        return rid

    def reports(self, limit=50):
        with self.lock:
            rows = self.db.execute(
                "SELECT id,ts,simulated,level,title,jam,spoof,intensity,profile FROM reports ORDER BY ts DESC LIMIT ?",
                (limit,)).fetchall()
        return [dict(r) for r in rows]

    def report(self, rid=None):
        with self.lock:
            row = (self.db.execute("SELECT json FROM reports WHERE id=?", (rid,)).fetchone() if rid
                   else self.db.execute("SELECT json FROM reports ORDER BY ts DESC LIMIT 1").fetchone())
        return json.loads(row[0]) if row else None

    def prev_report(self, simulated):
        with self.lock:
            r = self.db.execute("SELECT id,ts,title,jam,spoof,intensity FROM reports WHERE simulated=? ORDER BY ts DESC LIMIT 1",
                                (int(simulated),)).fetchone()
        return dict(id=r[0], ts=r[1], title=r[2], jam=r[3], spoof=r[4], intensity=dict(score=r[5])) if r else None

    def close_open(self):
        with self.lock:
            self.db.execute("UPDATE findings SET ended=last_seen WHERE ended IS NULL")
            self.db.commit()


def _thin(arr, maxn=420):
    if len(arr) <= maxn:
        return arr
    k = len(arr) / maxn
    return [arr[int(i * k)] for i in range(maxn)]


class Engine:
    MISS_LIMIT = 3

    def __init__(self, gnss_feed, sdr_feed, store, world=None, interval=1.5, alert_cmd=None, monitoring=True):
        self.alert_cmd = alert_cmd
        self.monitoring = monitoring
        self.check = None
        self.snap = None
        self._persisted = set()
        self._cal_path = os.path.join(DATA_DIR, "baseline-sim.json" if world else "baseline.json")
        self.gnss_feed, self.sdr_feed, self.store, self.world, self.interval = gnss_feed, sdr_feed, store, world, interval
        self.simulated = world is not None
        self.ga = GnssAnalyzer()
        self.monitors = {b: BandMonitor(b) for b in BANDS}
        self.bearing = BearingEstimator()
        self.survey = []
        self.survey_est = None
        self.lock = threading.RLock()
        self.active = {}
        self.timeline = deque(maxlen=600)
        self.scans = 0
        self.t0 = time.time()
        self.gm = None
        self.gnss_age = None
        self.sweeps = {}
        self.last_scan_db = 0
        self.verdict = dict(code="clear", label="תקין", score=0, summary="מכייל...")
        self._sweep_n = 0
        self.store.close_open()
        self._load_baseline()
        self._set_feeds(monitoring)

    # ------------------------------------------------------------ baseline persistence
    def _load_baseline(self):
        try:
            with open(self._cal_path, encoding="utf-8") as fh:
                d = json.load(fh)
        except (OSError, ValueError):
            return
        for b, m in self.monitors.items():
            e = (d.get("bands") or {}).get(b)
            if e and e.get("baseline"):
                m.load(e["freqs"], e["baseline"])
                self._persisted.add(b)
        self.ga.load(d.get("gnss"))

    def _save_baseline(self):
        d = dict(bands={b: m.export() for b, m in self.monitors.items() if m.export()}, gnss=self.ga.export())
        try:
            with open(self._cal_path, "w", encoding="utf-8") as fh:
                json.dump(d, fh)
        except OSError:
            pass

    def _set_feeds(self, on):
        if self.sdr_feed is not None and hasattr(self.sdr_feed, "enabled"):
            self.sdr_feed.enabled = bool(on)

    # ------------------------------------------------------------------ control
    def set_monitoring(self, on):
        with self.lock:
            self.monitoring = bool(on)
            self._set_feeds(self.monitoring or (self.check is not None and not self.check.finished))

    def start_check(self, profile="deep"):
        with self.lock:
            if self.check and not self.check.finished:
                raise ValueError("בדיקה כבר רצה")
            real = getattr(self.sdr_feed, "kind", None) == "rtl"
            self.check = DeepCheck(profile, bool(self.gnss_feed), bool(self.sdr_feed), real, self.simulated)
            self._set_feeds(True)

    def cancel_check(self):
        with self.lock:
            if self.check and not self.check.finished:
                self.check.finished = self.check.cancelled = True
                self._set_feeds(self.monitoring)

    def check_status(self):
        c = self.check
        if not c:
            return dict(active=False)
        p = c.progress()
        return dict(active=not c.finished, cancelled=c.cancelled, label=c.label, report_id=c.report_id, **p)

    def _finish_check(self):
        c = self.check
        mons = {b: dict(calibrated=m.n_cal >= m.CAL_SWEEPS and m.baseline is not None, n_cal=m.n_cal) for b, m in self.monitors.items()}
        from sources import SCENARIOS
        ctx = dict(
            simulated=self.simulated, monitors=mons, bearing=self.bearing.estimate(), survey=self.survey_est or {},
            sources=dict(gnss=getattr(self.gnss_feed, "label", None), sdr=getattr(self.sdr_feed, "label", None)),
            scenario=SCENARIOS.get(self.world.scenario) if self.world else None, coverage=self._signals_status(),
            prev=self.store.prev_report(self.simulated))
        rep = c.build(ctx)
        rid = self.store.save_report(rep)
        c.finished, c.report_id = True, rid
        if rep["verdict"]["level"] in ("high", "warn") and rep["verdict"]["kind"]:
            self._alert(dict(category="jamming" if rep["verdict"]["kind"] != "spoof" else "spoofing", severity="high",
                             title="בדיקה מעמיקה: " + rep["verdict"]["title"], freq_mhz=None, detail=rep["summary"][:300]))
        self._save_baseline()
        self._set_feeds(self.monitoring)

    def calibrate(self):
        with self.lock:
            for m in self.monitors.values():
                m.reset()
            self.ga.reset()
            self._persisted.clear()
            try:
                os.remove(self._cal_path)
            except OSError:
                pass

    def clear_bearing(self):
        with self.lock:
            self.bearing.clear()

    def add_bearing(self, az, power=None, band="L1"):
        with self.lock:
            if power is None:
                sw = self.sweeps.get(band) or next(iter(self.sweeps.values()), None)
                if not sw:
                    raise ValueError("אין סריקת RF זמינה למדידת עוצמה")
                p = sorted(sw["power"])
                top = p[-max(3, len(p) // 20):]
                power = statistics.fmean(top)
            self.bearing.add(az, power, band)
            return power

    def add_survey(self, lat, lon, power):
        with self.lock:
            self.survey.append((lat, lon, power))
            self.survey = self.survey[-200:]
            self.survey_est = locate_source(self.survey)

    def clear_survey(self):
        with self.lock:
            self.survey, self.survey_est = [], None

    # --------------------------------------------------------------------- loop
    def run_forever(self):
        while True:
            t = time.time()
            try:
                self.step()
            except Exception as e:  # keep scanning no matter what
                print("scan error:", repr(e))
            time.sleep(max(0.05, self.interval - (time.time() - t)))

    def step(self):
        with self.lock:
            chk = self.check if (self.check and not self.check.finished) else None
            if not self.monitoring and not chk:
                return
            now = time.time()
            if self.world:
                self.world.advance()
                self._sim_bearing()
            snap = self.gnss_feed.latest() if self.gnss_feed else None
            findings = []
            self.gm = None
            gf = []
            if snap:
                self.gnss_age = now - snap["ts"]
                if self.gnss_age < 15:
                    self.gm, gf = self.ga.analyze(snap)
                    findings += gf
                    self.snap = snap
                else:
                    self.gm = None
            if chk and self.gnss_feed:
                chk.add_gnss(self.gm, gf, snap, now)
            new = self.sdr_feed.pop_new() if self.sdr_feed else {}
            for band, sw in new.items():
                res = self.monitors[band].feed(sw["freqs"], sw["power"])
                if res:
                    self.sweeps[band] = sw
                    if chk:
                        chk.add_sweep(band, res, sw)
                    if not res["calibrating"] and band not in self._persisted:
                        self._persisted.add(band)
                        self._save_baseline()
            rf_emitters = False
            for band, mon in self.monitors.items():
                res = mon.last
                if res:
                    for em in res["emitters"]:
                        findings.append(self._rf_finding(band, em))
                        rf_emitters = True
            self._auto_survey(rf_emitters)
            brg = self.bearing.estimate()
            for f in findings:
                if brg.get("ok") and brg["confidence"] >= 0.3 and f["category"] in ("jamming", "degradation"):
                    f["bearing"], f["bearing_conf"] = brg["bearing"], brg["confidence"]
            self._merge(findings, now)
            self.verdict = self._verdict()
            self.timeline.append((now, self.verdict["score"], self.verdict["code"]))
            self.scans += 1
            if now - self.last_scan_db > 10:
                self.store.scan(now, self.verdict["score"], self.verdict["code"], len(self.active), self.simulated)
                self.last_scan_db = now
            if chk and chk.progress()["done"]:
                self._finish_check()

    def _sim_bearing(self):
        if self.world.step_n % 8 == 1:
            sw = self.world.bearing_sweep()
            if sw:
                for az, p in sw:
                    self.bearing.add(az, p, "L1")
            elif self.world.step_n % 8 == 1 and max(self.world.lvl["wide"], self.world.lvl["cw"]) == 0:
                self.bearing.clear()

    def _auto_survey(self, rf):
        if not (rf and self.gm and self.gm.get("fix") and self.gm.get("lat") is not None):
            return
        em = max((e for m in self.monitors.values() if m.last for e in m.last["emitters"]),
                 key=lambda e: e["over_db"], default=None)
        if not em:
            return
        if self.survey and haversine(self.survey[-1][0], self.survey[-1][1], self.gm["lat"], self.gm["lon"]) < 15:
            return
        self.add_survey(self.gm["lat"], self.gm["lon"], em["power_db"])

    # ------------------------------------------------------------------ findings
    def _rf_finding(self, band, em):
        lo, hi = (em["f_lo"], em["f_hi"]) if em["kind"] == "wideband" else (em["center_mhz"], em["center_mhz"])
        sigs = affected_signals(lo, hi)
        over = em["over_db"]
        if em["kind"] == "wideband":
            sev = "critical" if over >= 20 else "high" if over >= 12 else "medium" if over >= 7 else "low"
            kind = ("אופייני למשבש חירוק (Chirp) נייד/פרטי" if em["bw_mhz"] >= 8
                    else "משבש רחב-פס ממוקד (רעש/חירוק צר)")
            title = "שיבוש רחב-פס ב-" + BANDS[band]["label"]
            detail = (f"רצועה של ~{em['bw_mhz']:.1f} MHz סביב {em['center_mhz']:.2f} MHz "
                      f"({em['f_lo']:.1f}–{em['f_hi']:.1f}) גבוהה ב-{over:.0f} dB מקו הבסיס. {kind}.")
            if em.get("clipped"):
                detail += " הרצועה חורגת מחלון הסריקה - ייתכן שהיא רחבה יותר."
            key = next((k for k, a in self.active.items() if a["type"] == "jamming_wideband" and a["band"] == band
                        and abs(a["freq_mhz"] - em["center_mhz"]) < 5), f"rf_wide_{band}_{em['center_mhz']:.0f}")
            ftype = "jamming_wideband"
        else:
            sev = "critical" if over >= 25 else "high" if over >= 16 else "medium"
            title = "שיבוש צר-פס (CW) ב-" + BANDS[band]["label"]
            detail = (f"אות נושא רציף ב-{em['center_mhz']:.3f} MHz (רוחב ~{em['bw_mhz'] * 1000:.0f} kHz), "
                      f"בולט ב-{over:.0f} dB מעל הרקע. אופייני למשבש CW/חד-תדר או לליקוי ציוד קרוב.")
            key = f"rf_cw_{band}_{round(em['center_mhz'] * 2) / 2}"
            ftype = "jamming_narrowband"
        return dict(key=key, category="jamming", type=ftype, severity=sev, title=title, detail=detail,
                    source="rf", band=band, freq_mhz=em["center_mhz"],
                    bw_mhz=em["bw_mhz"], signals=sigs,
                    evidence=dict(over_db=over, power_db=em["power_db"], f_lo=em["f_lo"], f_hi=em["f_hi"],
                                  kind=em["kind"]))

    def _merge(self, findings, now):
        seen = set()
        rf_ok = any(m.last and not m.last["calibrating"] and not m.last["emitters"] for m in self.monitors.values())
        for f in findings:
            seen.add(f["key"])
            if f["source"] == "gnss" and f["category"] == "jamming" and rf_ok and not any(
                    a["source"] == "rf" for a in self.active.values()):
                f["detail"] += " | סריקת RF לא מצאה משבש פעיל בתחומי GNSS"
            cur = self.active.get(f["key"])
            if cur:
                cur.update({k: f[k] for k in ("detail", "freq_mhz", "bw_mhz", "signals", "evidence")})
                cur["bearing"], cur["bearing_conf"] = f.get("bearing"), f.get("bearing_conf")
                if SEV_ORDER.index(f["severity"]) > SEV_ORDER.index(cur["severity"]):
                    cur["severity"] = f["severity"]
                cur["last_seen"], cur["hits"], cur["miss"] = now, cur["hits"] + 1, 0
                self.store.update(cur)
            else:
                f.update(first_seen=now, last_seen=now, hits=1, miss=0)
                f["id"] = self.store.insert(f, self.simulated)
                self.active[f["key"]] = f
                self.store.log("start", f, self.simulated)
                self._alert(f)
        for key in list(self.active):
            if key not in seen:
                a = self.active[key]
                a["miss"] += 1
                if a["miss"] >= self.MISS_LIMIT:
                    self.store.update(a, ended=a["last_seen"])
                    self.store.log("end", a, self.simulated)
                    del self.active[key]

    def _alert(self, f):
        """Log + optionally run a user command for new medium+ jamming/spoofing findings."""
        if f["category"] not in ("jamming", "spoofing") or SEV_ORDER.index(f["severity"]) < 2:
            return
        line = (time.strftime("%Y-%m-%d %H:%M:%S") + f" [{f['severity']}] {f['title']} | "
                f"{f.get('freq_mhz') or ''} MHz | {f['detail']}" + (" [SIM]" if self.simulated else ""))
        try:
            with open(os.path.join(DATA_DIR, "alerts.log"), "a", encoding="utf-8") as fh:
                fh.write(line + "\n")
        except OSError:
            pass
        if self.alert_cmd and not self.simulated:
            env = dict(os.environ, GNSS_ALERT_TITLE=f["title"], GNSS_ALERT_SEVERITY=f["severity"],
                       GNSS_ALERT_CATEGORY=f["category"], GNSS_ALERT_FREQ_MHZ=str(f.get("freq_mhz") or ""),
                       GNSS_ALERT_DETAIL=f["detail"])
            try:
                subprocess.Popen(self.alert_cmd, shell=True, env=env)
            except OSError as e:
                print("alert cmd failed:", e)

    def _verdict(self):
        act = list(self.active.values())
        if not act:
            cal = any(m.last and m.last["calibrating"] for m in self.monitors.values()) or (self.gm or {}).get("calibrating")
            if self.gnss_feed and not self.gm and not self.monitors["L1"].last:
                return dict(code="nodata", label="ממתין לנתונים", score=0, summary="אין עדיין נתונים מהמקלט/ה-SDR.")
            return dict(code="clear", label="תקין", score=0,
                        summary=("מכייל קו בסיס לסביבה הנוכחית..." if cal else
                                 "לא זוהו סימני שיבוש או הונאה בתחומי ה-GNSS שנסרקו."))
        scores = sorted((SEV_SCORE[a["severity"]] for a in act), reverse=True)
        score = min(100, scores[0] + 0.2 * sum(scores[1:]))
        jam = [a for a in act if a["category"] == "jamming" and SEV_ORDER.index(a["severity"]) >= 2]
        spoof = [a for a in act if a["category"] == "spoofing" and SEV_ORDER.index(a["severity"]) >= 2]
        if jam and spoof:
            code, label = "both", "שיבוש והונאה"
        elif jam:
            code, label = "jamming", "שיבוש זוהה"
        elif spoof:
            code, label = "spoofing", "חשד להונאה"
        else:
            code, label = "degraded", "ירידה באיכות / חשד קל"
        return dict(code=code, label=label, score=round(score), summary=self._summary(act, jam, spoof))

    def _summary(self, act, jam, spoof):
        parts = []
        rf = [a for a in act if a["source"] == "rf"]
        for a in sorted(rf, key=lambda x: -SEV_ORDER.index(x["severity"]))[:3]:
            s = (f"{'שיבוש רחב-פס' if a['type'] == 'jamming_wideband' else 'שיבוש צר-פס (CW)'} ב-{a['freq_mhz']:.2f} MHz "
                 f"(רוחב ~{a['bw_mhz']:.1f} MHz, +{a['evidence']['over_db']:.0f} dB)")
            if a["signals"]:
                s += " - משפיע על: " + ", ".join(a["signals"])
            parts.append(s)
        gj = [a for a in act if a["source"] == "gnss" and a["category"] == "jamming"]
        if gj and not rf:
            parts.append("סימפטומים של שיבוש במקלט (" + ", ".join(a["title"] for a in gj[:3]) + ") - ללא אימות RF")
        sp = [a for a in act if a["category"] == "spoofing"]
        if sp:
            parts.append("אינדיקציות להונאה: " + ", ".join(a["title"] for a in sp[:4]))
        b = self.bearing.estimate()
        if b.get("ok") and b["confidence"] >= 0.3 and (rf or gj):
            parts.append(f"כיוון משוער למקור: {b['bearing']:.0f}° ({b['compass']}), ביטחון {int(b['confidence'] * 100)}%")
        elif rf or gj:
            parts.append("כיוון: לא נקבע - נדרשת סריקה עם אנטנה כיוונית")
        return ". ".join(parts) + "."

    # -------------------------------------------------------------------- state
    def _signals_status(self):
        out = []
        covered = {b: m.last for b, m in self.monitors.items() if m.last}
        for name, c, hw in SIGNALS:
            b = band_for(c)
            st, over = "unmonitored", None
            if b in covered:
                st = "calibrating" if covered[b]["calibrating"] else "ok"
                for a in self.active.values():
                    if a["source"] == "rf" and name in a["signals"]:
                        st, over = "affected", a["evidence"]["over_db"]
                        break
            out.append(dict(name=name, center=c, status=st, over_db=over))
        return out

    def state(self):
        with self.lock:
            spectra = {}
            for b, m in self.monitors.items():
                r = m.last
                if not r:
                    continue
                spectra[b] = dict(
                    label=BANDS[b]["label"], center=BANDS[b]["center"], calibrating=r["calibrating"],
                    n_cal=r["n_cal"], cal_total=r["cal_total"], floor_db=r["floor_db"], delta_db=r["delta_db"],
                    peak_db=r["peak_db"], emitters=r["emitters"], freqs=_thin(r["freqs"]), power=_thin(r["power"]),
                    baseline=_thin([round(x, 2) for x in r["baseline"]]))
            act = []
            for a in self.active.values():
                d = {k: a.get(k) for k in ("id", "key", "category", "type", "severity", "title", "detail", "source",
                                          "band", "freq_mhz", "bw_mhz", "signals", "bearing", "bearing_conf",
                                          "evidence", "first_seen", "last_seen", "hits")}
                act.append(d)
            act.sort(key=lambda x: -SEV_ORDER.index(x["severity"]))
            g = None
            if self.gm is not None:
                g = dict(self.gm)
                g["sats"] = [dict(const=s["const"], prn=s["prn"], az=s.get("az"), elev=s.get("elev"), cn0=s["cn0"],
                                  used=bool(s.get("used"))) for s in (getattr(self, "snap", None) or {}).get("sats", [])]
            mode = dict(
                simulated=self.simulated, gnss=getattr(self.gnss_feed, "label", None),
                sdr=getattr(self.sdr_feed, "label", None),
                gnss_error=getattr(self.gnss_feed, "error", None), sdr_error=getattr(self.sdr_feed, "error", None),
                rtl_power=shutil.which("rtl_power"), sdr_kind=getattr(self.sdr_feed, "kind", None))
            if self.world:
                from sources import SCENARIOS
                mode.update(scenario=self.world.scenario, scenarios=SCENARIOS, phase=self.world.phase)
            return dict(
                ts=time.time(), mode=mode, monitoring=self.monitoring, check=self.check_status(),
                verdict=self.verdict, gnss=g, gnss_age=self.gnss_age, spectra=spectra,
                signals=self._signals_status(), active=act, bearing=self.bearing.estimate(),
                bearing_samples=self.bearing.samples(), survey=dict(est=self.survey_est, n=len(self.survey)),
                timeline=[(round(t, 1), s, c) for t, s, c in self.timeline],
                stats=dict(scans=self.scans, uptime=time.time() - self.t0, total_findings=self.store.count()))

    # ------------------------------------------------------------------- export
    def export_csv(self):
        rows = self.store.events(5000)
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["id", "start", "end", "category", "severity", "title", "detail", "band", "freq_mhz", "bw_mhz",
                    "affected_signals", "bearing_deg", "bearing_conf", "hits", "simulated"])
        iso = lambda t: time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(t)) if t else ""
        for r in rows:
            w.writerow([r["id"], iso(r["first_seen"]), iso(r["ended"] or r["last_seen"]), r["category"], r["severity"],
                        r["title"], r["detail"], r["band"] or "", r["freq_mhz"] or "", r["bw_mhz"] or "",
                        "; ".join(r["signals"]), r["bearing"] or "", r["bearing_conf"] or "", r["hits"], r["simulated"]])
        return "﻿" + buf.getvalue()
