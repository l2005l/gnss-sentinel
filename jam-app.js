/* GNSS Sentinel - phone app logic: sensors, analysis (HaniaION-style scoring), deep check, reports. */
(function () {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const LS = {
    get(k, d) { try { const v = localStorage.getItem("jam_" + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem("jam_" + k, JSON.stringify(v)); } catch (e) {} },
  };
  const med = (a) => { const s = a.filter((x) => x != null && !isNaN(x)).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  const sd = (a) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
  const f1 = (x, n = 1) => (x == null ? "—" : Number(x).toFixed(n));
  const fD = (t) => new Date(t).toLocaleString("he-IL", { hour12: false, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const fT = (t) => new Date(t).toLocaleTimeString("he-IL", { hour12: false });
  const dist = (a, b, c, d) => { const r = Math.PI / 180, x = Math.sin(((c - a) * r) / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(((d - b) * r) / 2) ** 2; return 12742000 * Math.asin(Math.sqrt(x)); };
  const SEV_PTS = (p) => (p >= 40 ? "high" : p >= 20 ? "mid" : "low");
  const LANDINGS = [
    ["נמל התעופה של ביירות", 33.8209, 35.4884], ["נמל התעופה של קהיר", 30.1219, 31.4056],
    ["נמל התעופה של עמאן", 31.7226, 35.9932], ["נמל התעופה של דמשק", 33.4114, 36.5156],
  ];

  /* ===================================================================== sensors */
  const Sens = {
    samples: [], nets: [], errs: [], motion: [], watchId: null, motionOn: false, listeners: [], motionSupported: false,
    start() {
      if (this.watchId != null) return;
      this.watchId = navigator.geolocation.watchPosition((p) => this.onPos(p), (e) => this.onErr(e), { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
      if (!this.motionOn) { window.addEventListener("devicemotion", this._m = (e) => this.onMotion(e)); this.motionOn = true; }
    },
    stop() {
      if (this.watchId != null) navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
      if (this.motionOn) { window.removeEventListener("devicemotion", this._m); this.motionOn = false; }
    },
    onPos(p) {
      const c = p.coords;
      this.samples.push({ t: Date.now(), lat: c.latitude, lon: c.longitude, acc: c.accuracy, speed: c.speed, hdg: c.heading, alt: c.altitude, ts: p.timestamp });
      if (this.samples.length > 900) this.samples.shift();
      this.emit("pos");
    },
    onErr(e) { this.errs.push({ t: Date.now(), code: e.code }); if (this.errs.length > 200) this.errs.shift(); this.emit("err", e); },
    onMotion(e) {
      const a = e.accelerationIncludingGravity || e.acceleration;
      if (!a || a.x == null) return;
      this.motionSupported = true;
      this.motion.push({ t: Date.now(), m: Math.hypot(a.x, a.y, a.z) });
      if (this.motion.length > 6000) this.motion.splice(0, 1500);
    },
    getNet() {
      navigator.geolocation.getCurrentPosition((p) => {
        const c = p.coords;
        this.nets.push({ t: Date.now(), lat: c.latitude, lon: c.longitude, acc: c.accuracy });
        if (this.nets.length > 60) this.nets.shift();
      }, () => {}, { enableHighAccuracy: false, maximumAge: 0, timeout: 9000 });
    },
    on(fn) { this.listeners.push(fn); },
    emit(t, e) { this.listeners.forEach((f) => f(t, e)); },
    window(sinceMs) {
      return { S: this.samples.filter((x) => x.t >= sinceMs), N: this.nets.filter((x) => x.t >= sinceMs), E: this.errs.filter((x) => x.t >= sinceMs),
        M: motionStats(this.motion.filter((x) => x.t >= sinceMs), this.motionSupported) };
    },
  };
  function motionStats(buf, supported) {
    if (!supported || buf.length < 20) return { supported: false, windows: 0, stillShare: null };
    const by = {};
    for (const b of buf) (by[Math.floor(b.t / 1000)] = by[Math.floor(b.t / 1000)] || []).push(b.m);
    const wins = Object.values(by).filter((v) => v.length >= 5).map(sd);
    if (wins.length < 4) return { supported: false, windows: wins.length, stillShare: null };
    return { supported: true, windows: wins.length, stillShare: wins.filter((x) => x < 0.15).length / wins.length };
  }

  /* ==================================================================== analysis */
  function analyze(win, ctx) {
    const { S, N, E, M } = win, secs = ctx.secs, n = S.length;
    const reasons = [], rows = [];
    const add = (id, kind, pts, text, share, event) => reasons.push({ id, kind, pts, sev: kind === "spoof" && pts >= 40 ? "high" : SEV_PTS(pts), text, share: share == null ? 100 : Math.round(share), event: !!event });
    const row = (group, id, label, status, detail) => rows.push({ group, id, label, status, detail: detail || "" });
    const notes = [];
    const accMed = med(S.map((s) => s.acc)), speedMed = med(S.map((s) => s.speed));
    const spoofIds = new Set(), jamIds = new Set();
    const mark = (set, id) => set.add(id);

    // ---- no data at all
    if (n < 3) {
      const denied = E.some((e) => e.code === 1);
      return finish({ level: denied ? "nodata" : "weak", kind: null, title: denied ? "ההרשאה למיקום נדחתה" : "לא התקבלו מספיק מדידות מיקום", jam: 0, spoof: 0, samples: n, reasons: [], rows: [], notes: [denied ? "אפשרו מיקום לאתר בהגדרות הדפדפן." : "צאו למקום פתוח ונסו שוב. ייתכן שהמיקום לא זמין (שיבוש חזק או מבנה)."], stats: { samples: n, acc_med: accMed } });
    }

    // ================= spoofing
    // 1. satellite fix vs network fix
    let netDist = null, netEval = 0, netBad = 0, netMed = null;
    if (N.length) {
      const ds = [];
      for (const q of N) {
        const near = S.reduce((b, s) => (Math.abs(s.t - q.t) < Math.abs(b.t - q.t) ? s : b), S[0]);
        if (!near || Math.abs(near.t - q.t) > 10000) continue;
        if (q.acc < 60) continue; // too exact: the browser probably returned the satellite fix
        const d = dist(near.lat, near.lon, q.lat, q.lon) / 1000;
        netEval++; ds.push(d);
        const allow = Math.max(3, ((q.acc || 1500) + (near.acc || 20)) / 1000 * 3);
        if (d > allow) netBad++;
      }
      if (ds.length) { netMed = med(ds); netDist = netMed; }
    }
    if (netEval === 0) {
      row("spoof", "network_vs_gnss", "מיקום לוויינים מול מיקום לפי רשת", "na", N.length ? "המכשיר החזיר מיקום מדויק מדי (כנראה משולב עם GPS), אין השוואה אמינה" : "לא התקבל מיקום רשת");
    } else if (netBad >= Math.max(1, Math.ceil(netEval / 2))) {
      const pts = netMed > 50 ? 65 : netMed > 10 ? 45 : 30;
      add("network", "spoof", pts, `המיקום מהלוויינים רחוק ${netMed >= 10 ? Math.round(netMed) : f1(netMed)} ק״מ מהמיקום לפי הרשת הסלולרית וה-WiFi.`, (100 * netBad) / netEval);
      row("spoof", "network_vs_gnss", "מיקום לוויינים מול מיקום לפי רשת", "fail", `פער ${f1(netMed)} ק״מ (${netBad}/${netEval} השוואות)`);
    } else row("spoof", "network_vs_gnss", "מיקום לוויינים מול מיקום לפי רשת", "pass", `פער ${f1(netMed)} ק״מ, בטווח התקין (${netEval} השוואות)`);

    // 2. "landing" at a known spoofing spot
    const lat = med(S.map((s) => s.lat)), lon = med(S.map((s) => s.lon));
    const land = LANDINGS.find((L) => dist(lat, lon, L[1], L[2]) <= 15000);
    if (land && (netDist == null || netDist > 30)) {
      add("landing", "spoof", netDist == null ? 35 : 20, `המיקום "נחת" ב${land[0]}, נקודה מוכרת של הטעיות GPS באזור.`);
      row("spoof", "landing", "נחיתה בנקודות הטעיה מוכרות", "fail", land[0]);
    } else row("spoof", "landing", "נחיתה בנקודות הטעיה מוכרות", "pass", "");

    // 3. jumps
    let jumps = 0, altJumps = 0, maxJump = 0, fastest = 0;
    for (let i = 1; i < S.length; i++) {
      const a = S[i - 1], b = S[i], dt = (b.t - a.t) / 1000;
      if (dt < 0.2 || dt > 15) continue;
      const d = dist(a.lat, a.lon, b.lat, b.lon), v = d / dt;
      if (a.acc <= 100 && b.acc <= 100 && d > 150 && v > 120) { jumps++; maxJump = Math.max(maxJump, d); fastest = Math.max(fastest, v); }
      if (a.alt != null && b.alt != null && Math.abs(b.alt - a.alt) > 300 && dt < 10) altJumps++;
    }
    const still = M.supported && M.stillShare > 0.8;
    if (jumps) {
      const dd = maxJump >= 1000 ? f1(maxJump / 1000) + " ק״מ" : Math.round(maxJump) + " מ׳";
      add("jump", "spoof", 30 + (still ? 10 : 0), `המיקום קפץ ${dd} תוך שניות ספורות, מהר יותר ממטוס${still ? ", בזמן שהטלפון כמעט לא זז" : ""}.`, (100 * jumps) / n, true);
      row("spoof", "jump", "קפיצת מיקום חריגה", "fail", `${jumps} קפיצות, עד ${dd}`);
    } else row("spoof", "jump", "קפיצת מיקום חריגה", "pass", "");
    if (altJumps) { add("alt", "spoof", 20, "הגובה קפץ יותר מ-300 מ׳ תוך שניות ספורות.", (100 * altJumps) / n, true); row("spoof", "alt", "קפיצת גובה חריגה", "fail", `${altJumps} קפיצות`); }
    else row("spoof", "alt", "קפיצת גובה חריגה", S.some((s) => s.alt != null) ? "pass" : "na", S.some((s) => s.alt != null) ? "" : "המכשיר לא מדווח גובה");

    // 4. clock
    const offs = S.map((s) => s.ts - s.t);
    const off = med(offs);
    if (Math.abs(off) > 10000) { add("time", "spoof", 15, `השעה שמגיעה עם המיקום רחוקה ${Math.round(Math.abs(off) / 1000)} שניות משעון הטלפון.`); row("spoof", "time", "שעת GPS מול שעון הטלפון", "fail", `${f1(off / 1000)} שנ׳`); }
    else row("spoof", "time", "שעת GPS מול שעון הטלפון", "pass", `הפרש ${f1(off / 1000)} שנ׳`);

    // 5. motion sensors vs position
    if (M.supported && M.windows >= 8) {
      const wander = (() => { const d = S.map((s) => dist(lat, lon, s.lat, s.lon)).sort((a, b) => a - b); return d[Math.floor(0.95 * (d.length - 1))]; })();
      if (M.stillShare > 0.9 && speedMed != null && speedMed > 3) {
        add("motion", "spoof", 15, `המיקום מדווח על תנועה (${f1(speedMed * 3.6, 0)} קמ״ש) אבל חיישני הטלפון לא מרגישים תנועה. בנסיעה חלקה זה יכול להיות תקין.`);
        row("spoof", "motion", "תנועה לפי GPS מול חיישני הטלפון", "warn", `מהירות ${f1(speedMed * 3.6, 0)} קמ״ש מול טלפון נייח`);
      } else if (!jumps && M.stillShare > 0.9 && (speedMed == null || speedMed < 1) && wander > Math.max(60, 4 * (accMed || 10))) {
        add("wander", "spoof", 25, `המיקום נודד כ-${Math.round(wander)} מ׳ בזמן שהטלפון נייח.`);
        row("spoof", "motion", "תנועה לפי GPS מול חיישני הטלפון", "fail", `נדידה ${Math.round(wander)} מ׳ בנייחות`);
      } else row("spoof", "motion", "תנועה לפי GPS מול חיישני הטלפון", "pass", `הטלפון נייח ב-${Math.round(M.stillShare * 100)}% מהזמן, המיקום עקבי`);
    } else row("spoof", "motion", "תנועה לפי GPS מול חיישני הטלפון", "na", "חיישני התנועה לא זמינים");
    row("spoof", "mock", "אפליקציית מיקום מדומה", "na", "הדפדפן לא יכול לדעת. נבדק באפליקציית HaniaION");
    row("spoof", "sky", "לוויינים במקום הצפוי + אחידות עוצמות", "na", "דורש נתוני לוויינים (אפליקציית HaniaION)");

    // ================= jamming (indirect, from position quality)
    const gaps = []; let lastT = S[0].t;
    for (let i = 1; i < S.length; i++) { const g = (S[i].t - lastT) / 1000; if (g > 5) gaps.push(g); lastT = S[i].t; }
    const tail = (ctx.endT - S[S.length - 1].t) / 1000; if (tail > 5) gaps.push(tail);
    const dark = gaps.reduce((s, g) => s + g, 0), errCount = E.filter((e) => e.code !== 1).length;
    if (dark > 12 || errCount >= 3) {
      const share = Math.min(100, (100 * dark) / secs);
      add("nofix", "jam", share > 50 ? 40 : 25, `בחלק מהבדיקה (${Math.round(dark)} שניות) לא התקבל מיקום תקין${errCount ? ` (${errCount} שגיאות מיקום)` : ""}. ייתכן שיבוש, מבנה או מנהרה.`, share);
      row("jam", "nofix", "רציפות המיקום (אובדן נעילה)", "fail", `${Math.round(dark)} שניות בלי מיקום`);
    } else row("jam", "nofix", "רציפות המיקום (אובדן נעילה)", "pass", n ? `${n} מדידות בלי פערים` : "");
    const base = ctx.accBase;
    if (base && accMed > Math.max(3 * base, 60)) {
      add("acc", "jam", accMed > 300 ? 35 : 25, `הדיוק ירד ל-${Math.round(accMed)} מ׳ (בדרך כלל אצלך ~${Math.round(base)} מ׳).`);
      row("jam", "acc", "דיוק המיקום מול הרגיל שלך", "fail", `${Math.round(accMed)} מ׳ מול ${Math.round(base)} מ׳`);
    } else row("jam", "acc", "דיוק המיקום מול הרגיל שלך", base ? "pass" : "na", base ? `${Math.round(accMed)} מ׳ מול ${Math.round(base)} מ׳ רגיל` : "עוד אין קו בסיס. הוא נלמד מבדיקות תקינות");
    if (n >= 12) {
      const k = Math.floor(n * 0.3), e1 = med(S.slice(0, k).map((s) => s.acc)), e2 = med(S.slice(-k).map((s) => s.acc));
      if (e2 > 40 && e2 > 3 * e1) { add("trend", "jam", 20, `הדיוק הידרדר במהלך הבדיקה (מ-${Math.round(e1)} ל-${Math.round(e2)} מ׳).`); row("jam", "trend", "מגמת הדיוק במהלך הבדיקה", "fail", `${Math.round(e1)} ← ${Math.round(e2)} מ׳`); }
      else row("jam", "trend", "מגמת הדיוק במהלך הבדיקה", "pass", `${Math.round(e1)} ← ${Math.round(e2)} מ׳`);
    } else row("jam", "trend", "מגמת הדיוק במהלך הבדיקה", "na", "מעט מדידות");
    row("jam", "cn0", "ירידת עוצמת אות (C/N0) והגבר (AGC)", "na", "הדפדפן לא חושף עוצמת לוויינים. נבדק באפליקציית HaniaION");

    if (accMed > 20 && !reasons.some((r) => r.kind === "jam" || r.kind === "spoof"))
      reasons.push({ id: "indoor", kind: "info", pts: 0, sev: "info", share: 100, event: false, text: `הדיוק נמוך (${Math.round(accMed)} מ׳). כך זה נראה בתוך מבנה או ליד חלון, ולא בהכרח בשיבוש. לתוצאה בטוחה צאו למקום פתוח.` });

    // ================= verdict
    const jam = Math.min(100, reasons.filter((r) => r.kind === "jam").reduce((s, r) => s + r.pts, 0));
    const spoof = Math.min(100, reasons.filter((r) => r.kind === "spoof").reduce((s, r) => s + r.pts, 0));
    let level = "ok", kind = null, title = "לא זוהו שיבוש או הטעיה";
    if (spoof >= 35 && jam >= 35) { level = Math.max(spoof, jam) >= 50 ? "high" : "warn"; kind = "both"; title = "חשד לשיבוש ולהטעיה גם יחד"; }
    else if (spoof >= 60) { level = "high"; kind = "spoof"; title = "הטעיית מיקום, כמעט בוודאות"; }
    else if (jam >= 50) { level = "high"; kind = "jam"; title = "חשד חזק לשיבוש GPS"; }
    else if (spoof >= 35) { level = "warn"; kind = "spoof"; title = "חשד להטעיית מיקום"; }
    else if (jam >= 30) { level = "warn"; kind = "jam"; title = "חשד לשיבוש GPS"; }
    else if (accMed > 100) { level = "weak"; title = "הקליטה חלשה מדי לתוצאה בטוחה"; }
    else if (reasons.some((r) => r.kind !== "info")) { level = "note"; title = "אין חשד ברור, אך נמצא סימן חריג"; }
    if (n < 8) notes.push("מעט מדידות (" + n + "). כדאי לחזור על הבדיקה במקום פתוח.");
    notes.push("זה ניתוח מהטלפון בלבד: הוא אינדיקציה ולא הוכחה. עוצמת לוויינים, תדר וכיוון המקור אינם זמינים בדפדפן.");
    const stats = { samples: n, acc_med: accMed, acc_p90: (() => { const a = S.map((s) => s.acc).sort((x, y) => x - y); return a[Math.floor(0.9 * (a.length - 1))]; })(), speed_med: speedMed, alt_med: med(S.map((s) => s.alt)), time_offset_s: off / 1000, net: { evaluated: netEval, bad: netBad, median_km: netMed, samples: N.length }, motion: M, errors: E.length, gaps_s: Math.round(dark), series: S.filter((_, i) => i % Math.max(1, Math.floor(n / 60)) === 0).map((s) => [Math.round((s.t - S[0].t) / 1000), s.acc]) };
    reasons.sort((a, b) => (a.kind === "info") - (b.kind === "info") || b.pts - a.pts);
    return finish({ level, kind, title, jam, spoof, samples: n, reasons, rows, notes, stats });
  }
  function finish(o) {
    const acc = o.stats && o.stats.acc_med;
    const q = acc == null ? 0 : Math.max(0, Math.min(100, Math.round(100 - (100 * Math.log10(Math.max(acc, 3) / 3)) / Math.log10(500 / 3))));
    o.quality = { score: q, label: q >= 85 ? "מצוינת" : q >= 65 ? "טובה" : q >= 40 ? "בינונית" : q > 0 ? "חלשה" : "אין" };
    return o;
  }

  function summary(r) {
    const v = r;
    const p = [v.title + "."];
    p.push(...v.reasons.filter((x) => x.kind !== "info").slice(0, 3).map((x) => x.text));
    p.push(`איכות הקליטה (לפי דיוק המיקום): ${v.quality.label}${v.stats.acc_med != null ? `, ~${Math.round(v.stats.acc_med)} מ׳` : ""}.`);
    if (v.level === "ok") p.push("כל הבדיקות שהיו זמינות מהטלפון עברו.");
    return p.join(" ");
  }
  function recommendations(r) {
    const o = [];
    if (r.kind === "jam" || r.kind === "both") { o.push("אל תסתמכו על GPS לניווט כל עוד הקליטה לקויה; השתמשו באמצעי ניווט חלופי."); o.push("עברו למקום פתוח (או הזיזו את הטלפון עשרות עד מאות מטרים) וחזרו על הבדיקה כדי לראות אם זה משתנה."); o.push("לעוצמת לוויינים ולזיהוי חזק יותר: בדקו עם אפליקציית HaniaION, ועם דשבורד ה-RTL-SDR למידע על תדר וכיוון."); }
    if (r.kind === "spoof" || r.kind === "both") { o.push("אל תסמכו על המיקום או על השעה מה-GPS. השוו למפה, לרשת הסלולרית או לאמצעי נוסף."); o.push("חזרו על הבדיקה ממקום אחר כדי לראות אם הפער עקבי."); }
    if (r.level === "ok") o.push("לא נמצא חשד. אפשר לחזור על הבדיקה אם משהו נראה חריג במיקום.");
    if (r.level === "weak" || r.level === "nodata") o.push("חזרו על הבדיקה במקום פתוח עם נוף לשמיים, ואשרו הרשאת מיקום מדויק.");
    return o;
  }

  /* ================================================================ deep check */
  let check = null;
  const Reports = {
    list() { return LS.get("reports", []); },
    save(rep) { const l = this.list(); rep.id = (l[0] ? l[0].id : 0) + 1; l.unshift(rep); LS.set("reports", l.slice(0, 30)); return rep.id; },
    get(id) { return this.list().find((r) => String(r.id) === String(id)); },
  };
  function startCheck(profile, hooks) {
    if (check) return;
    const secs = profile === "quick" ? 20 : 60;
    Sens.start();
    const t0 = Date.now();
    check = { t0, secs, profile, hooks, timer: null, netTimers: [] };
    const nets = profile === "quick" ? [2500, 11000] : [3000, 15000, 30000, 45000];
    nets.forEach((ms) => check.netTimers.push(setTimeout(() => Sens.getNet(), ms)));
    check.timer = setInterval(() => {
      const el = (Date.now() - t0) / 1000;
      const w = Sens.window(t0);
      hooks.progress({ fraction: Math.min(1, el / secs), elapsed: el, secs, samples: w.S.length, acc: w.S.length ? w.S[w.S.length - 1].acc : null, errors: w.E.length });
      if (el >= secs) finishCheck();
    }, 300);
  }
  function cancelCheck() {
    if (!check) return;
    clearInterval(check.timer); check.netTimers.forEach(clearTimeout);
    const h = check.hooks; check = null; if (!monitor.on) Sens.stop(); h.cancelled();
  }
  function finishCheck() {
    const c = check; clearInterval(c.timer); c.netTimers.forEach(clearTimeout); check = null;
    const w = Sens.window(c.t0), endT = Date.now();
    const res = analyze(w, { secs: c.secs, endT, accBase: LS.get("accBase", null) });
    if (!monitor.on) Sens.stop();
    const prev = Reports.list()[0];
    const rep = Object.assign(res, { kind_src: "phone", ts_end: endT, duration_s: Math.round((endT - c.t0) / 1000), profile: c.profile, profile_label: c.profile === "quick" ? "בדיקה מהירה" : "בדיקה מעמיקה" });
    rep.summary = summary(rep); rep.recommendations = recommendations(rep);
    rep.compare = prev ? { id: prev.id, ts: prev.ts_end, title: prev.title, jam: prev.jam, spoof: prev.spoof, quality: prev.quality.score } : null;
    if (res.level === "ok" && res.stats.acc_med != null && res.stats.acc_med < 60) { const b = LS.get("accBase", null); LS.set("accBase", b ? Math.round((b * 0.7 + res.stats.acc_med * 0.3) * 10) / 10 : Math.round(res.stats.acc_med * 10) / 10); }
    const id = Reports.save(rep);
    c.hooks.done(id, rep);
  }

  /* ============================================================ continuous watch */
  const monitor = {
    on: false, timer: null, last: null, startedAt: 0, lastNet: 0, lastLogged: {},
    start(hooks) {
      if (this.on) return; this.on = true; this.startedAt = Date.now(); this.hooks = hooks;
      Sens.start(); Sens.getNet(); this.lastNet = Date.now();
      this.timer = setInterval(() => this.tick(), 4000);
      hooks.tick(null);
    },
    stop() { if (!this.on) return; this.on = false; clearInterval(this.timer); if (!check) Sens.stop(); this.hooks.tick(null, true); },
    tick() {
      if (Date.now() - this.lastNet > 25000) { Sens.getNet(); this.lastNet = Date.now(); }
      const secs = 40, endT = Date.now(), w = Sens.window(endT - secs * 1000);
      const r = analyze(w, { secs, endT, accBase: LS.get("accBase", null) });
      this.last = r;
      if ((r.level === "warn" || r.level === "high") && r.kind) {
        const key = r.kind, now = Date.now();
        if (!this.lastLogged[key] || now - this.lastLogged[key] > 5 * 60 * 1000) {
          this.lastLogged[key] = now;
          const ev = LS.get("events", []);
          ev.unshift({ t: now, kind: r.kind, level: r.level, title: r.title, reasons: r.reasons.filter((x) => x.kind !== "info").map((x) => x.text), jam: r.jam, spoof: r.spoof });
          LS.set("events", ev.slice(0, 100));
          this.hooks.alarm(r);
        }
      }
      this.hooks.tick(r);
    },
  };

  window.JamCore = { Sens, analyze, startCheck, cancelCheck, monitor, Reports, LS, esc, f1, fD, fT, med, summary };
})();
