"""One-shot deep check.

Collects evidence for a short while (RF sweeps + receiver readings), then builds a structured
report in the spirit of HaniaION: two independent certainty scores (jamming / spoofing), the
plain-language reasons behind them (with the share of readings in which each one appeared), a
full checklist of what was and was not tested, interference strength, affected systems,
direction, data-quality notes and recommendations.
"""
from __future__ import annotations

import math
import statistics
import time

from detectors import BANDS, SEV_ORDER, affected_signals, compass_he, haversine

PROFILES = {
    "quick": dict(label="בדיקה מהירה", gnss=20, sweeps=dict(L1=6, L2=3, L5=3), max_s=60,
                  rtl=dict(sweeps=dict(L1=2, L2=1, L5=1), max_s=240)),
    "deep": dict(label="בדיקה מעמיקה", gnss=40, sweeps=dict(L1=12, L2=5, L5=5), max_s=120,
                 rtl=dict(sweeps=dict(L1=4, L2=2, L5=2), max_s=480)),
}
SEV_PTS = {"info": 5, "low": 10, "medium": 25, "high": 40, "critical": 55}
SEV_UI = {"info": "info", "low": "low", "medium": "mid", "high": "high", "critical": "high"}
EVENT_KEYS = {"spoof_pos_jump", "spoof_alt_jump", "gnss_fix_lost"}

CLS_WIDE_BIG = "חירוק (Chirp) רחב, אופייני למשבשי GNSS ניידים/פרטיים"
CLS_WIDE_NARROW = "רחב-פס ממוקד: רעש או חירוק צר"
CLS_CW = "אות נושא רציף (CW): משבש חד-תדר או ציוד תקול קרוב"


def _vals(xs):
    return [x for x in xs if x is not None]


def _med(xs, nd=1):
    v = _vals(xs)
    return round(statistics.median(v), nd) if v else None


def _mean(xs, nd=1):
    v = _vals(xs)
    return round(statistics.fmean(v), nd) if v else None


def strength(over):
    if over < 6:
        return dict(level="weak", label="חלשה", impact="לרוב אין השפעה מורגשת על מקלט תקין.")
    if over < 12:
        return dict(level="moderate", label="בינונית",
                    impact="צפויה ירידה בעוצמת האותות; מקלט רגיל לרוב שומר נעילה.")
    if over < 20:
        return dict(level="strong", label="חזקה",
                    impact="סיכון גבוה לאובדן נעילה או לדיוק ירוד במקלטים רגילים.")
    return dict(level="severe", label="חזקה מאוד", impact="צפוי אובדן נעילה מלא בקרבת המשבש.")


class DeepCheck:
    def __init__(self, profile, have_gnss, have_sdr, real_sdr, simulated):
        self.profile = profile if profile in PROFILES else "deep"
        prof = PROFILES[self.profile]
        self.label = prof["label"]
        sw = prof["rtl"] if (real_sdr and have_sdr) else prof
        self.targets = dict(gnss=prof["gnss"] if have_gnss else 0)
        for b in BANDS:
            self.targets[b] = sw["sweeps"][b] if have_sdr else 0
        self.max_s = sw["max_s"]
        self.have_gnss, self.have_sdr, self.simulated = have_gnss, have_sdr, simulated
        self.t0 = time.time()
        self.gnss, self.gnss_missing = [], 0
        self.agg = {}
        self.cons = {}
        self.last_sats = []
        self.sweeps = {b: [] for b in BANDS}
        self.spec = {}
        self.finished = False
        self.cancelled = False
        self.report_id = None

    # ---------------------------------------------------------------- collection
    def add_gnss(self, gm, findings, snap, now):
        if gm is None:
            self.gnss_missing += 1
            return
        off = snap["gnss_time"] - snap["ts"] if snap.get("gnss_time") else None
        s = dict(t=round(now - self.t0, 1), fix=bool(gm["fix"]), view=gm["n_view"], tracked=gm["n_tracked"],
                 used=gm["n_used"], cn0=gm["mean_cn0"], std=gm["std_cn0"], max=gm["max_cn0"], hdop=gm["hdop"],
                 base=gm["base_cn0"], lat=gm["lat"], lon=gm["lon"], alt=gm["alt"], off=off)
        self.gnss.append(s)
        sats = snap.get("sats") or []
        self.last_sats = [dict(const=x["const"], prn=x.get("prn"), cn0=x["cn0"], used=bool(x.get("used")),
                               elev=x.get("elev"), az=x.get("az")) for x in sats]
        by = {}
        for x in sats:
            by.setdefault(x["const"], []).append(x["cn0"] or 0)
        for c, v in by.items():
            live = [y for y in v if y > 0]
            self.cons.setdefault(c, []).append((len(live), statistics.fmean(live) if live else None))
        for f in findings:
            a = self.agg.get(f["key"])
            if a is None:
                a = self.agg[f["key"]] = dict(hits=0, sev="info", cat=f["category"], title=f["title"],
                                              detail=f["detail"], evidence=f.get("evidence", {}), first=s["t"])
            a["hits"] += 1
            if SEV_ORDER.index(f["severity"]) >= SEV_ORDER.index(a["sev"]):
                a.update(sev=f["severity"], detail=f["detail"], evidence=f.get("evidence", {}))

    def add_sweep(self, band, res, sw):
        self.sweeps[band].append(dict(
            calibrating=res["calibrating"], floor=res["floor_db"], base_floor=res["base_floor_db"],
            delta=res["delta_db"], peak=res["peak_db"], emitters=[dict(e) for e in res["emitters"]]))
        sp = self.spec.get(band)
        if sp is None or len(sp["sum"]) != len(sw["power"]):
            sp = self.spec[band] = dict(freqs=list(sw["freqs"]), sum=[0.0] * len(sw["power"]), n=0, base=None)
        sp["sum"] = [a + b for a, b in zip(sp["sum"], sw["power"])]
        sp["n"] += 1
        sp["base"] = list(res["baseline"])

    def progress(self):
        now = time.time()
        parts, counts = [], {}
        if self.targets["gnss"]:
            counts["gnss"] = [len(self.gnss), self.targets["gnss"]]
            parts.append(min(1.0, len(self.gnss) / self.targets["gnss"]))
        for b in BANDS:
            if self.targets[b]:
                counts[b] = [len(self.sweeps[b]), self.targets[b]]
                parts.append(min(1.0, len(self.sweeps[b]) / self.targets[b]))
        frac = statistics.fmean(parts) if parts else 1.0
        elapsed = now - self.t0
        timeout = elapsed >= self.max_s
        return dict(fraction=round(frac, 3), elapsed=round(elapsed, 1), max_s=self.max_s, counts=counts,
                    done=frac >= 1.0 or timeout, timeout=timeout and frac < 1.0)

    # --------------------------------------------------------------------- build
    def _gnss_stats(self):
        g = self.gnss
        if not g:
            return None
        fixed = [s for s in g if s["fix"]]
        st = dict(samples=len(g), missing=self.gnss_missing, fix_pct=round(100 * len(fixed) / len(g)),
                  view=_med([s["view"] for s in g], 0), tracked=_med([s["tracked"] for s in g], 0),
                  used=_med([s["used"] for s in g], 0), cn0_med=_med([s["cn0"] for s in g]),
                  cn0_min=min(_vals([s["cn0"] for s in g]), default=None),
                  cn0_max=max(_vals([s["cn0"] for s in g]), default=None),
                  cn0_std_med=_med([s["std"] for s in g], 2), cn0_top=_med([s["max"] for s in g]),
                  hdop=_med([s["hdop"] for s in g]), base=next((s["base"] for s in reversed(g) if s["base"]), None))
        st["drop"] = round(st["base"] - st["cn0_med"], 1) if st["base"] and st["cn0_med"] is not None else None
        pos = [(s["lat"], s["lon"]) for s in fixed if s["lat"] is not None]
        if pos:
            la, lo = statistics.median(p[0] for p in pos), statistics.median(p[1] for p in pos)
            d = sorted(haversine(la, lo, p[0], p[1]) for p in pos)
            st["pos"] = dict(lat=round(la, 5), lon=round(lo, 5), spread_m=round(d[int(0.95 * (len(d) - 1))], 1))
        offs = _vals([s["off"] for s in g])
        if offs:
            st["time_offset"] = dict(median=round(statistics.median(offs), 2), span=round(max(offs) - min(offs), 2))
        cons = []
        for c, v in sorted(self.cons.items()):
            cons.append(dict(name=c, tracked=_mean([x[0] for x in v]), cn0=_mean([x[1] for x in v])))
        st["constellations"] = cons
        step = max(1, len(g) // 60)
        st["series"] = [[s["t"], s["cn0"], s["used"]] for s in g[::step]]
        return st

    def _clusters(self, band):
        sw = self.sweeps[band]
        N = len(sw)
        cl = []
        for idx, s in enumerate(sw):
            for em in s["emitters"]:
                tol = 5.0 if em["kind"] == "wideband" else 0.4
                tgt = next((c for c in cl if c["kind"] == em["kind"] and abs(statistics.fmean(c["centers"]) - em["center_mhz"]) < tol), None)
                if tgt is None:
                    tgt = dict(kind=em["kind"], centers=[], bws=[], overs=[], powers=[], los=[], his=[], idx=set())
                    cl.append(tgt)
                tgt["centers"].append(em["center_mhz"])
                tgt["bws"].append(em["bw_mhz"])
                tgt["overs"].append(em["over_db"])
                tgt["powers"].append(em["power_db"])
                tgt["los"].append(em["f_lo"])
                tgt["his"].append(em["f_hi"])
                tgt["idx"].add(idx)
        out = []
        for c in cl:
            hits = len(c["idx"])
            persist = hits / N if N else 0
            if not ((N <= 2 and hits >= 1) or (hits >= 2 and persist >= 0.2)):
                continue
            over_med, over_max = statistics.median(c["overs"]), max(c["overs"])
            lo, hi = statistics.median(c["los"]), statistics.median(c["his"])
            wide = c["kind"] == "wideband"
            bw = statistics.median(c["bws"])
            cls = (CLS_WIDE_BIG if bw >= 8 else CLS_WIDE_NARROW) if wide else CLS_CW
            st = strength(over_max)
            out.append(dict(
                kind=c["kind"], band=band, center=round(statistics.median(c["centers"]), 3), bw=round(bw, 2),
                f_lo=round(lo, 3), f_hi=round(hi, 3), over_med=round(over_med, 1), over_max=round(over_max, 1),
                power=round(statistics.median(c["powers"]), 1), hits=hits, sweeps=N, persist=round(100 * persist),
                continuous=persist >= 0.8, cls=cls, strength=st,
                signals=affected_signals(lo, hi) if wide else affected_signals(c["centers"][0], c["centers"][0])))
        out.sort(key=lambda e: -e["over_max"])
        return out

    def build(self, ctx):
        n = len(self.gnss)
        stats = self._gnss_stats()
        reasons, notes = [], []
        rf = {}
        bands_scanned = [b for b in BANDS if self.sweeps[b]]

        # ---------------- RF evidence
        wide_bands = set()
        for b in BANDS:
            sw = self.sweeps[b]
            if not sw:
                rf[b] = dict(label=BANDS[b]["label"], status="not_scanned", sweeps=0, emitters=[])
                continue
            cl = self._clusters(b)
            mon = ctx["monitors"].get(b, {})
            rf[b] = dict(label=BANDS[b]["label"], status="jammed" if cl else "clear", sweeps=len(sw),
                         calibrated=mon.get("calibrated", False), floor=_med([s["floor"] for s in sw]),
                         base_floor=_med([s["base_floor"] for s in sw]), delta_med=_med([s["delta"] for s in sw]),
                         delta_max=max(s["delta"] for s in sw), emitters=cl)
            if not mon.get("calibrated", False):
                notes.append(f"{b}: אין קו בסיס שמור, ההשוואה מול רצפה שטוחה (רגישות מופחתת). כיילו באזור נקי.")
            sp = self.spec.get(b)
            if sp and sp["n"]:
                step = max(1, len(sp["freqs"]) // 240)
                rf[b]["spectrum"] = dict(freqs=sp["freqs"][::step], power=[round(x / sp["n"], 2) for x in sp["sum"][::step]],
                                         baseline=[round(x, 2) for x in (sp["base"] or [])[::step]])
            for e in cl:
                if e["kind"] == "wideband":
                    wide_bands.add(b)
                    pts = 55 if e["over_med"] >= 20 else 45 if e["over_med"] >= 12 else 35 if e["over_med"] >= 7 else 20
                    text = (f"שיבוש רחב-פס ב-{BANDS[b]['label']}: מרכז {e['center']:.2f} MHz, רוחב ~{e['bw']:.1f} MHz, "
                            f"חזק ב-{e['over_med']:.0f} dB מעל קו הבסיס (שיא {e['over_max']:.0f}), נמצא ב-{e['persist']}% מהסריקות. {e['cls']}.")
                else:
                    pts = 50 if e["over_med"] >= 25 else 40 if e["over_med"] >= 16 else 30
                    text = (f"אות צר (CW) ב-{e['center']:.3f} MHz בפס {BANDS[b]['label']}, בולט ב-{e['over_med']:.0f} dB "
                            f"(שיא {e['over_max']:.0f}), נמצא ב-{e['persist']}% מהסריקות. {e['cls']}.")
                if e["persist"] < 50:
                    pts = round(pts * 0.7)
                    text += " הופיע לסירוגין."
                if e["signals"]:
                    text += " משפיע על: " + ", ".join(e["signals"]) + "."
                sev = "high" if pts >= 40 else "mid" if pts >= 20 else "low"
                reasons.append(dict(id=f"rf_{e['kind']}_{b}_{e['center']:.0f}", kind="jam", source="rf", pts=pts, sev=sev,
                                    text=text, share=e["persist"], hits=e["hits"], event=False, band=b))
        if len(wide_bands) >= 2:
            reasons.append(dict(id="rf_multiband", kind="jam", source="rf", pts=10, sev="mid",
                                text="השיבוש מופיע ביותר מפס אחד (" + " + ".join(sorted(wide_bands)) + "): אופייני למשבש רב-פסי.",
                                share=100, hits=len(wide_bands), event=False))

        # ---------------- GNSS evidence
        need = max(3, math.ceil(n / 5)) if n >= 3 else 1
        kept_keys = {}
        for key, a in self.agg.items():
            event = key in EVENT_KEYS
            if a["hits"] >= need or (event and a["hits"] >= 1):
                kept_keys[key] = a
                kind = "spoof" if a["cat"] == "spoofing" else "jam"
                text = a["detail"] + (" (אירוע חד-פעמי)" if event and a["hits"] < need else "")
                reasons.append(dict(id=key, kind=kind, source="gnss", pts=SEV_PTS[a["sev"]], sev=SEV_UI[a["sev"]], text=text,
                                    share=round(100 * a["hits"] / n) if n else 0, hits=a["hits"], event=event))
        if stats and stats["cn0_med"] is not None and stats["cn0_med"] < 22 and (stats["view"] or 0) >= 6 \
                and not any(r["kind"] == "jam" for r in reasons):
            reasons.append(dict(id="indoor", kind="info", source="gnss", pts=0, sev="info", share=100, hits=n, event=False,
                                text=f"האות חלש מכל הלוויינים ({stats['cn0_med']:.0f} dB-Hz). כך זה נראה בתוך מבנה או ליד חלון ולא בשיבוש. לתוצאה בטוחה צאו למקום פתוח."))

        jam = min(100, sum(r["pts"] for r in reasons if r["kind"] == "jam"))
        spoof = min(100, sum(r["pts"] for r in reasons if r["kind"] == "spoof"))

        # ---------------- cross-checks between the two evidence streams
        rf_jam = any(r["source"] == "rf" and r["kind"] == "jam" for r in reasons)
        gnss_jam = any(r["source"] == "gnss" and r["kind"] == "jam" for r in reasons)
        rf_trusted = bands_scanned and any(rf[b].get("calibrated") for b in bands_scanned)
        if rf_jam and gnss_jam:
            jam = min(100, jam + 10)
            reasons.append(dict(id="x_confirm", kind="info", source="x", pts=0, sev="info", share=100, hits=n, event=False,
                                text="אישור הדדי: גם סריקת ה-RF וגם המקלט מראים פגיעה. הערכת השיבוש אמינה יותר."))
        elif rf_jam and stats and not gnss_jam and stats["fix_pct"] >= 90:
            reasons.append(dict(id="x_rf_only", kind="info", source="x", pts=0, sev="info", share=100, hits=n, event=False,
                                text="יש הפרעה ב-RF אבל המקלט עדיין שומר נעילה: ההפרעה חלשה/רחוקה או מחוץ לפס שבו הוא משתמש."))
        elif gnss_jam and not rf_jam and rf_trusted:
            jam = round(jam * 0.6)
            reasons.append(dict(id="x_gnss_only", kind="info", source="x", pts=0, sev="info", share=100, hits=n, event=False,
                                text="ירידה בקליטה בלי הפרעת RF בפסים שנסרקו: סביר שמדובר במיסוך (בניין, מנהרה) או בתקלה ולא במשבש. ציון השיבוש הופחת."))
        if spoof and not rf_jam and bands_scanned:
            reasons.append(dict(id="x_spoof_rf", kind="info", source="x", pts=0, sev="info", share=100, hits=n, event=False,
                                text="לא נראית הפרעה ב-RF: משדרי הונאה הם בדרך כלל חלשים וקשים לזיהוי בספקטרום, ולכן זה לא שולל הונאה."))

        # ---------------- verdict (same thresholds as HaniaION)
        no_data = not stats and not bands_scanned
        used_med = stats["used"] if stats else None
        level, kind, title = "ok", None, "לא זוהו שיבוש או הטעיה"
        if no_data:
            level, title = "nodata", "לא התקבלו נתונים מהמקלט או מה-SDR"
        elif spoof >= 35 and jam >= 35:
            level, kind, title = ("high" if max(spoof, jam) >= 50 else "warn"), "both", "חשד לשיבוש ולהטעיה גם יחד"
        elif spoof >= 60:
            level, kind, title = "high", "spoof", "הטעיית מיקום, כמעט בוודאות"
        elif jam >= 50:
            level, kind, title = "high", "jam", "חשד חזק לשיבוש GPS"
        elif spoof >= 35:
            level, kind, title = "warn", "spoof", "חשד להטעיית מיקום"
        elif jam >= 30:
            level, kind, title = "warn", "jam", "חשד לשיבוש GPS"
        elif used_med is not None and used_med < 4 and not bands_scanned:
            level, title = "weak", "אין מספיק לוויינים לקביעת מיקום"

        # ---------------- intensity
        all_cl = [e for b in BANDS for e in rf[b]["emitters"]]
        inten = dict(score=0, source=None, label="אין", impact="לא נמדדה הפרעה.", rf_max=None, bands=[])
        if all_cl:
            top = max(all_cl, key=lambda e: e["over_max"])
            st = strength(top["over_max"])
            inten.update(score=round(min(100, top["over_max"] * 3.3)), source="rf", label=st["label"], impact=st["impact"],
                         rf_max=top["over_max"], top=dict(band=top["band"], center=top["center"], bw=top["bw"]),
                         bands=sorted({e["band"] for e in all_cl}))
        elif stats and stats["drop"] and stats["drop"] >= 6:
            inten.update(score=round(min(100, stats["drop"] * 5)), source="gnss",
                         label="חזקה" if stats["drop"] >= 15 else "בינונית", impact=f"עוצמת האותות ירדה ב-{stats['drop']:.0f} dB מהרגיל.")
        elif stats and not rf_jam and not gnss_jam and jam == 0:
            inten.update(label="אין", impact="לא נמדדה הפרעה.")
        inten["spoof_confidence"] = spoof

        # ---------------- direction
        brg = ctx.get("bearing") or {}
        survey = ctx.get("survey") or {}
        direction = dict(bearing=brg, survey=survey)
        if (rf_jam or gnss_jam) and not brg.get("ok") and not survey.get("ok"):
            notes.append("כיוון: לא נקבע. נדרשת אנטנה כיוונית וסריקה (כפתור 'דגום עוצמה') או סקר בתנועה עם מקלט GNSS.")

        # ---------------- checklist
        checklist = self._checklist(stats, kept_keys, rf, n)

        # ---------------- data-quality notes
        prog = self.progress()
        if self.simulated:
            notes.insert(0, "נתוני הדגמה: אלה נתונים מדומים ואינם משקפים את האזור שלך.")
        if not self.have_gnss:
            notes.append("אין מקלט GNSS מחובר: לא ניתן לבדוק הונאה, נעילה ועוצמת לוויינים.")
        if not self.have_sdr:
            notes.append("אין SDR מחובר: לא ניתן למדוד תדר, רוחב פס ועוצמת הפרעה.")
        if prog["timeout"]:
            got = ", ".join(f"{k} {v[0]}/{v[1]}" for k, v in prog["counts"].items())
            notes.append(f"הבדיקה הסתיימה בגלל זמן לפני שנאספו כל המדידות ({got}). התוצאה חלקית.")
        if n and n < 10:
            notes.append("מעט מדידות מהמקלט: הסף לסימנים הוא לפי חלק מהמדידות, כדאי לחזור על הבדיקה.")
        if stats and stats["cn0_med"] is not None and stats["cn0_med"] < 22:
            notes.append("הקליטה חלשה גם בלי שיבוש (כנראה בתוך מבנה). לבדיקה אמינה עדיף מקום פתוח.")
        notes.append("בדיקות 'מיקום לפי רשת', 'מסלולי לוויינים צפויים' ו'מיקום מדומה' אינן זמינות כאן: הן דורשות טלפון או אינטרנט.")

        reasons.sort(key=lambda r: (r["kind"] == "info", -r["pts"]))
        rep = dict(
            id=None, ts_start=self.t0, ts_end=time.time(), duration_s=round(time.time() - self.t0, 1),
            profile=self.profile, profile_label=self.label, simulated=self.simulated, sources=ctx["sources"],
            scenario=ctx.get("scenario"),
            verdict=dict(level=level, kind=kind, title=title, jam=jam, spoof=spoof, samples=n),
            intensity=inten, reasons=reasons, rf=rf, gnss=stats, direction=direction, checklist=checklist, notes=notes,
            coverage=ctx.get("coverage", []), progress=prog)
        rep["summary"] = self._summary(rep)
        rep["recommendations"] = self._recommendations(rep)
        rep["compare"] = self._compare(rep, ctx.get("prev"))
        return rep

    # ------------------------------------------------------------------ checklist
    def _checklist(self, stats, kept, rf, n):
        rows = []

        def row(group, cid, label, status, detail):
            rows.append(dict(group=group, id=cid, label=label, status=status, detail=detail))

        def st_of(key):
            a = kept.get(key)
            if not a:
                return "pass"
            return "fail" if a["sev"] in ("high", "critical") else "warn"

        for b in BANDS:
            r = rf[b]
            if r["status"] == "not_scanned":
                row("jam", f"rf_{b}", f"רעש/אות מפריע ב-{b}", "na", "הפס לא נסרק")
                continue
            ems = r["emitters"]
            if ems:
                e = ems[0]
                row("jam", f"rf_{b}", f"רעש/אות מפריע ב-{b}", "fail" if e["over_max"] >= 12 else "warn",
                    f"{len(ems)} מקור/ות, החזק: {e['center']:.2f} MHz, +{e['over_max']:.0f} dB")
            else:
                row("jam", f"rf_{b}", f"רעש/אות מפריע ב-{b}", "pass",
                    f"נסרק {r['sweeps']} פעמים, רצפת הרעש {r['delta_med']:+.1f} dB מהרגיל")
        if not stats:
            for cid, lab in (("gnss_cn0_drop", "צניחת עוצמת אות (C/N0)"), ("gnss_sat_loss", "אובדן לוויינים"),
                             ("gnss_fix_lost", "אובדן נעילת מיקום"), ("gnss_hdop", "דיוק גיאומטרי (HDOP)")):
                row("jam", cid, lab, "na", "אין נתוני מקלט GNSS")
        else:
            if stats["base"] is None and "gnss_cn0_drop" not in kept:
                row("jam", "gnss_cn0_drop", "צניחת עוצמת אות (C/N0)", "na", "אין עדיין קו בסיס לעוצמה")
            else:
                row("jam", "gnss_cn0_drop", "צניחת עוצמת אות (C/N0)", st_of("gnss_cn0_drop"),
                    f"חציון {stats['cn0_med']} dB-Hz" + (f", קו בסיס {stats['base']:.0f}" if stats["base"] else ""))
            row("jam", "gnss_sat_loss", "אובדן לוויינים", st_of("gnss_sat_loss"), f"{stats['tracked']} במעקב (חציון)")
            row("jam", "gnss_fix_lost", "אובדן נעילת מיקום", st_of("gnss_fix_lost"), f"נעילה ב-{stats['fix_pct']}% מהמדידות")
            row("jam", "gnss_hdop", "דיוק גיאומטרי (HDOP)", st_of("gnss_hdop"), f"HDOP חציוני {stats['hdop']}" if stats["hdop"] else "")
        if not stats:
            for cid, lab in (("spoof_pos_jump", "קפיצת מיקום חריגה"), ("spoof_alt_jump", "קפיצת גובה חריגה"),
                             ("spoof_time_jump", "סטיית שעת GNSS"), ("spoof_uniform_cn0", "אחידות עוצמות האותות"),
                             ("spoof_high_cn0", "עוצמה גבוהה חריגה"), ("spoof_elev_corr", "קשר זווית גובה↔עוצמה"),
                             ("spoof_below_horizon", "לוויין מתחת לאופק")):
                row("spoof", cid, lab, "na", "אין נתוני מקלט GNSS")
        else:
            row("spoof", "spoof_pos_jump", "קפיצת מיקום חריגה", st_of("spoof_pos_jump"),
                f"פיזור המיקום (95%): {stats['pos']['spread_m']} מ׳" if stats.get("pos") else "אין מיקום")
            row("spoof", "spoof_alt_jump", "קפיצת גובה חריגה", st_of("spoof_alt_jump"), "")
            if stats.get("time_offset"):
                row("spoof", "spoof_time_jump", "סטיית שעת GNSS", st_of("spoof_time_jump"),
                    f"הפרש חציוני מהשעון {stats['time_offset']['median']:+.1f} ש׳, תנודה {stats['time_offset']['span']:.1f} ש׳")
            else:
                row("spoof", "spoof_time_jump", "סטיית שעת GNSS", "na", "המקלט לא מספק שעה")
            few = (stats["used"] or 0) < 6
            row("spoof", "spoof_uniform_cn0", "אחידות עוצמות האותות", "na" if few and "spoof_uniform_cn0" not in kept else st_of("spoof_uniform_cn0"),
                "מעט לוויינים לבדיקה" if few and "spoof_uniform_cn0" not in kept else f"סטיית תקן חציונית {stats['cn0_std_med']} dB (חשד מתחת ל-1.3)")
            row("spoof", "spoof_high_cn0", "עוצמה גבוהה חריגה", st_of("spoof_high_cn0"),
                f"שיא {stats['cn0_top']} dB-Hz" if stats["cn0_top"] else "")
            row("spoof", "spoof_elev_corr", "קשר זווית גובה↔עוצמה", "na" if (stats["used"] or 0) < 8 and "spoof_elev_corr" not in kept else st_of("spoof_elev_corr"),
                "מעט לוויינים לבדיקה" if (stats["used"] or 0) < 8 and "spoof_elev_corr" not in kept else "")
            row("spoof", "spoof_below_horizon", "לוויין מתחת לאופק", st_of("spoof_below_horizon"), "")
        row("spoof", "network_vs_gnss", "מיקום לוויינים מול מיקום לפי רשת", "na", "דורש טלפון (אפליקציית HaniaION)")
        row("spoof", "expected_sky", "לוויינים במקום הצפוי בשמיים", "na", "דורש מסלולי לוויינים מהאינטרנט")
        row("spoof", "mock_location", "אפליקציית מיקום מדומה", "na", "רלוונטי רק בטלפון")
        return rows

    # ------------------------------------------------------------ text generation
    def _summary(self, rep):
        v = rep["verdict"]
        parts = [v["title"] + "."]
        rfs = [r for r in rep["reasons"] if r["source"] == "rf" and r["id"] != "rf_multiband"][:2]
        parts += [r["text"] for r in rfs]
        gj = [r for r in rep["reasons"] if r["source"] == "gnss" and r["kind"] == "jam"][:2]
        parts += [r["text"] for r in gj]
        sp = [r for r in rep["reasons"] if r["kind"] == "spoof"][:3]
        if sp:
            parts.append("אינדיקציות להטעיה: " + "; ".join(r["text"].split(" (")[0] for r in sp))
        i = rep["intensity"]
        if i["source"]:
            parts.append(f"עוצמת ההפרעה: {i['label']} ({i['score']}/100). {i['impact']}")
        b = rep["direction"]["bearing"]
        if b.get("ok") and b.get("confidence", 0) >= 0.3:
            parts.append(f"כיוון משוער למקור: {b['bearing']:.0f}° ({b['compass']}), ביטחון {int(b['confidence'] * 100)}%.")
        if v["level"] == "ok":
            parts.append("כל הבדיקות שהיו זמינות עברו.")
        return " ".join(parts)

    def _recommendations(self, rep):
        v, out = rep["verdict"], []
        kind, level = v["kind"], v["level"]
        if kind in ("jam", "both"):
            out.append("אל תסתמכו על GPS לניווט או לסנכרון זמן כל עוד ההפרעה נמשכת; השתמשו באמצעי ניווט חלופיים.")
            out.append("כדי להעריך כיוון: הזיזו את נקודת המדידה (כ-100–500 מ׳) ובדקו אם העוצמה משתנה, או סרקו עם אנטנה כיוונית.")
            out.append("חזרו על הבדיקה בעוד כמה דקות: משבשים ניידים נעים, ושיבוש לסירוגין נפוץ.")
            out.append("אם מדובר בשימוש מקצועי (תעופה, ים, תשתית), דווחו לגורם המוסמך. אל תנסו לשבש בחזרה, זה אסור בחוק.")
        if kind in ("spoof", "both"):
            out.append("אל תסמכו על המיקום או על השעה מה-GPS. השוו למיקום לפי רשת, מפה או אמצעי ניווט נוסף.")
            out.append("בדקו שאין סטיית שעה ביומן וחזרו על הבדיקה ממקום אחר כדי לראות אם הקפיצה עקבית.")
        if level == "ok":
            out.append("לא נמצא חשד. חזרו על הבדיקה אם החשד נמשך, ועדיף לכייל קו בסיס באזור נקי.")
        if level == "weak":
            out.append("חזרו על הבדיקה במקום פתוח עם נוף לשמיים.")
        if level == "nodata":
            out.append("חברו מקלט GNSS ו/או RTL-SDR (ראו README) והפעילו את הבדיקה שוב.")
        if any("אין קו בסיס" in n for n in rep["notes"]):
            out.append("כיילו קו בסיס באזור נקי ('כיול מחדש') כדי לשפר את הרגישות לשיבוש חלש.")
        return out

    def _compare(self, rep, prev):
        if not prev:
            return None
        dj = rep["verdict"]["jam"] - prev["jam"]
        ds = rep["verdict"]["spoof"] - prev["spoof"]
        di = rep["intensity"]["score"] - (prev["intensity"]["score"] if isinstance(prev["intensity"], dict) else prev["intensity"])

        def w(x, name):
            return f"{name} {'עלתה' if x > 0 else 'ירדה'} ב-{abs(x)}" if x else f"{name} ללא שינוי"
        return dict(id=prev["id"], ts=prev["ts"], title=prev["title"], jam=prev["jam"], spoof=prev["spoof"],
                    intensity=prev["intensity"], text=", ".join([w(dj, "ודאות שיבוש"), w(ds, "ודאות הטעיה"), w(di, "עוצמת הפרעה")]))
