/* HaniaJam - phone app logic: sensors, analysis (HaniaION-style scoring), deep check, reports. */
(function () {
  "use strict";
  const APP_VERSION = "1.4.2"; // bump together with version.json when releasing a web update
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


  /* ==================================================== native (Android app) bridge */
  const Native = {
    available: typeof window.JamAndroid !== "undefined" && window.JamAndroid !== null,
    info: null,
    call(fn, ...a) { try { return window.JamAndroid[fn](...a); } catch (e) { return null; } },
    start() { return this.call("start"); },
    stop() { this.call("stop"); },
    loadInfo() { if (!this.available) return null; try { this.info = JSON.parse(this.call("info") || "null"); } catch (e) { this.info = null; } return this.info; },
    catchUp() {
      if (!this.available) return;
      const last = Sens.nat.length ? Sens.nat[Sens.nat.length - 1].t : 0;
      let items = []; try { items = JSON.parse(this.call("history", last) || "[]"); } catch (e) { }
      items.forEach((g) => Sens.onNative(g));
    },
    notify(title, text, style) {
      if (!this.available) return;
      if (typeof window.JamAndroid.notifyStyled === "function") this.call("notifyStyled", title, text, style || "classic");
      else this.call("notify", title, text);
    },
    has(fn) { return this.available && typeof window.JamAndroid[fn] === "function"; },
    shareText(title, text) { return this.has("shareText") ? (this.call("shareText", title, text), true) : false; },
    shareFile(name, mime, content) { return this.has("shareFile") ? this.call("shareFile", name, mime, content) === "ok" : false; },
    shareImage(name, b64) { return this.has("shareImage") ? this.call("shareImage", name, b64) === "ok" : false; },
    printPage(job) { return this.has("printPage") ? (this.call("printPage", job), true) : false; },
    speak(text) { if (this.available && typeof window.JamAndroid.speak === "function") this.call("speak", text); },
    keepAwake(on) { if (this.available) this.call("keepScreenOn", !!on); },
    watchService(on, text) { if (this.available) this.call("watchService", !!on, text || ""); },
  };
  window.__jamNative = (g) => Sens.onNative(g);
  window.__jamPermChanged = () => { Native.loadInfo(); Sens.emit("perm"); };
  if (Native.available) Native.loadInfo();


  /* ================================================================ updates */
  const Updates = {
    listeners: [],
    on(fn) { this.listeners.push(fn); },
    async check() {
      const out = { webNew: false, apkNew: false, webVer: null, apk: null, cur: null };
      const get = async (u) => { try { const r = await fetch(u + "?t=" + Date.now(), { cache: "no-store" }); return r.ok ? await r.json() : null; } catch (e) { return null; } };
      const w = await get("version.json");
      if (w && w.web) { out.webVer = w.web; out.webNew = w.web !== APP_VERSION; }
      if (Native.available) {
        out.cur = Native.info || Native.loadInfo();
        const a = await get("apk-version.json");
        if (a && a.versionCode && out.cur && out.cur.versionCode && a.versionCode > out.cur.versionCode) { out.apkNew = true; out.apk = a; }
        else if (a && a.versionCode >= 2 && out.cur && !out.cur.versionCode) { out.legacy = true; out.apk = a; } // first shell: cannot self-update
      }
      return out;
    },
    installApk(apk) { return Native.available ? Native.call("installUpdate", new URL(apk.url + "?v=" + apk.versionCode, location.href).href, apk.sha256 || "") : null; },
    // Reloading alone keeps serving the old files from the browser's HTTP cache (the host allows 10 minutes),
    // so refresh every file bypassing that cache first, then reload.
    async reloadFresh() {
      try { const regs = await navigator.serviceWorker.getRegistrations(); await Promise.all(regs.map((r) => r.unregister())); const ks = await caches.keys(); await Promise.all(ks.map((k) => caches.delete(k))); } catch (e) { }
      const files = [location.href.split("#")[0], "index.html", "jam-app.js", "jam-ui.js", "jam-report.css", "jam.webmanifest", "jam-sw.js"];
      await Promise.all(files.map((f) => fetch(f, { cache: "reload" }).catch(() => { })));
      try { sessionStorage.setItem("jam_reloaded", String(Date.now())); } catch (e) { }
      // navigate to a new URL of the page: its HTML is fetched fresh and points at the new versioned scripts
      const u = new URL(location.href); u.searchParams.set("r", Date.now()); location.replace(u.href);
    },
  };
  window.__jamUpdate = (st) => Updates.listeners.forEach((f) => f(st));

  /* ===================================================================== sensors */
  const Sens = {
    consumers: new Set(), samples: [], nets: [], errs: [], motion: [], nat: [], lastNetT: 0, watchId: null, motionOn: false, listeners: [], motionSupported: false,
    start(tag) {
      this.consumers.add(tag || "x");
      if (Native.available) Native.start();
      if (this.watchId != null) return;
      this.watchId = navigator.geolocation.watchPosition((p) => this.onPos(p), (e) => this.onErr(e), { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
      if (!this.motionOn) { window.addEventListener("devicemotion", this._m = (e) => this.onMotion(e)); this.motionOn = true; }
    },
    stop(tag) {
      this.consumers.delete(tag || "x");
      if (this.consumers.size) return;
      if (Native.available) Native.stop();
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
    onNative(g) {
      if (!g || !g.sats) return;
      g.t = g.t || Date.now();
      if (this.nat.length && this.nat[this.nat.length - 1].t >= g.t) return;
      this.nat.push(g);
      if (this.nat.length > 900) this.nat.shift();
      // real network fix from the OS (the browser can only return a blended one)
      if (g.net && g.net.time !== this.lastNetT) {
        this.lastNetT = g.net.time;
        this.nets.push({ t: g.t, lat: g.net.lat, lon: g.net.lon, acc: g.net.acc == null ? 1500 : g.net.acc, native: true });
        if (this.nets.length > 60) this.nets.shift();
      }
      this.emit("native");
    },
    getNet() {
      if (Native.available) return; // the native bridge delivers the real network fix
      navigator.geolocation.getCurrentPosition((p) => {
        const c = p.coords;
        this.nets.push({ t: Date.now(), lat: c.latitude, lon: c.longitude, acc: c.accuracy });
        if (this.nets.length > 60) this.nets.shift();
      }, () => {}, { enableHighAccuracy: false, maximumAge: 0, timeout: 9000 });
    },
    on(fn) { this.listeners.push(fn); },
    emit(t, e) { this.listeners.forEach((f) => f(t, e)); },
    window(sinceMs) {
      return { G: this.nat.filter((x) => x.t >= sinceMs), S: this.samples.filter((x) => x.t >= sinceMs), N: this.nets.filter((x) => x.t >= sinceMs), E: this.errs.filter((x) => x.t >= sinceMs),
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
    const { S, N, E, M } = win, G = win.G || [], secs = ctx.secs, n = S.length;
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
    const nat = Native.available && G.length >= 5 ? analyzeNative(G, ctx, add, row) : null;
    if (!nat) {
      row("spoof", "mock", "אפליקציית מיקום מדומה", "na", Native.available ? "אין עדיין נתוני לוויינים מהאפליקציה" : "דורש את אפליקציית האנדרואיד");
      row("spoof", "sky", "אחידות עוצמות, לוויינים נעלמים", "na", Native.available ? "אין עדיין נתוני לוויינים מהאפליקציה" : "דורש את אפליקציית האנדרואיד");
    }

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
    if (!nat) row("jam", "cn0", "ירידת עוצמת אות (C/N0) והגבר (AGC)", "na", Native.available ? "אין עדיין נתוני לוויינים מהאפליקציה" : "דורש את אפליקציית האנדרואיד");

    if (accMed > 20 && !reasons.some((r) => r.kind === "jam" || r.kind === "spoof"))
      reasons.push({ id: "indoor", kind: "info", pts: 0, sev: "info", share: 100, event: false, text: `הדיוק נמוך (${Math.round(accMed)} מ׳). כך זה נראה בתוך מבנה או ליד חלון, ולא בהכרח בשיבוש. לתוצאה בטוחה צאו למקום פתוח.` });

    // ================= verdict
    let jam = Math.min(100, reasons.filter((r) => r.kind === "jam").reduce((s, r) => s + r.pts, 0));
    const kp = window.JamSky ? window.JamSky.kp() : null;
    if (kp != null && kp >= 5 && jam > 0) { jam = Math.round(jam * 0.6); reasons.push({ id: "space", kind: "info", pts: 0, sev: "info", share: 100, event: false, text: `Kp ${kp}: יש עכשיו סערה גיאומגנטית. חלק מהירידה בקליטה עשוי לנבוע ממזג אוויר בחלל ולא משיבוש. ציון השיבוש הופחת.` }); }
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
    notes.push(nat ? "הניתוח משלב נתוני לוויינים מהאפליקציה ומיקום הטלפון: אינדיקציה ולא הוכחה. תדר וכיוון המקור אינם זמינים מהטלפון." : "זה ניתוח מהטלפון בלבד: הוא אינדיקציה ולא הוכחה. עוצמת לוויינים, תדר וכיוון המקור זמינים רק באפליקציית האנדרואיד.");
    const stats = { samples: n, acc_med: accMed, acc_p90: (() => { const a = S.map((s) => s.acc).sort((x, y) => x - y); return a[Math.floor(0.9 * (a.length - 1))]; })(), speed_med: speedMed, alt_med: med(S.map((s) => s.alt)), time_offset_s: off / 1000, net: { evaluated: netEval, bad: netBad, median_km: netMed, samples: N.length }, motion: M, errors: E.length, gaps_s: Math.round(dark), kp, sats: nat, series: S.filter((_, i) => i % Math.max(1, Math.floor(n / 60)) === 0).map((s) => [Math.round((s.t - S[0].t) / 1000), s.acc]) };
    reasons.sort((a, b) => (a.kind === "info") - (b.kind === "info") || b.pts - a.pts);
    return finish({ level, kind, title, jam, spoof, samples: n, reasons, rows, notes, stats });
  }

  /* HaniaION-style satellite checks, available only inside the Android app. */
  function analyzeNative(G, ctx, add, row) {
    const reasons_info = (text) => add("info_" + text.length, "info", 0, text, 100);
    const n = G.length, pearson = (xs, ys) => { const mx = mean(xs), my = mean(ys); let a = 0, b = 0, c = 0; for (let i = 0; i < xs.length; i++) { a += (xs[i] - mx) * (ys[i] - my); b += (xs[i] - mx) ** 2; c += (ys[i] - my) ** 2; } return b && c ? a / Math.sqrt(b * c) : 0; };
    const per = G.map((g) => {
      const live = g.sats.filter((x) => x.cn0 > 0), used = live.filter((x) => x.u);
      return { t: g.t, vis: g.vis, usedN: g.used, mean: live.length ? mean(live.map((x) => x.cn0)) : null, std: used.length > 1 ? sd(used.map((x) => x.cn0)) : null,
        umean: used.length ? mean(used.map((x) => x.cn0)) : null, un: used.length, el: used.map((x) => [x.el, x.cn0]),
        other: g.sats.filter((x) => ["Galileo", "GLONASS", "BeiDou"].includes(x.c)).length, gps: g.sats.filter((x) => x.c === "GPS" && x.u).length };
    });
    const means = per.map((p) => p.mean).filter((x) => x != null);
    const cn0Med = med(means);
    const early = med(per.slice(0, Math.max(1, Math.floor(n * 0.3))).map((p) => p.mean).filter((x) => x != null));
    const late = med(per.slice(-Math.max(1, Math.floor(n * 0.3))).map((p) => p.mean).filter((x) => x != null));
    const base = ctx.cn0Base || (early != null && early >= 25 ? early : null);

    let dropFired = false;
    // ---- jamming: all signals dropping together
    if (base && cn0Med != null && (ctx.cn0Base ? cn0Med < base - 8 : late != null && late < base - 8)) {
      const d = ctx.cn0Base ? base - cn0Med : base - late;
      dropFired = true;
      add("cn0drop", "jam", 35, `עוצמת האות של כל הלוויינים ירדה ב-${Math.round(d)} dB בבת אחת.`, 100);
      row("jam", "cn0", "ירידת עוצמת אות (C/N0)", "fail", `${f1(ctx.cn0Base ? cn0Med : late)} מול ${f1(base)} dB-Hz`);
    } else row("jam", "cn0", "ירידת עוצמת אות (C/N0)", base ? "pass" : "na", base ? `${f1(cn0Med)} dB-Hz, קו בסיס ${f1(base)}` : `${f1(cn0Med)} dB-Hz. עוד אין קו בסיס, הוא נלמד מבדיקות תקינות`);

    // ---- jamming: receiver gain (AGC)
    const ser = {};
    G.forEach((g) => (g.agc || []).forEach((a) => { (ser[a.c + " " + a.f] = ser[a.c + " " + a.f] || []).push(a.db); }));
    const keys = Object.keys(ser).filter((k) => ser[k].length >= 8);
    const agcSummary = keys.map((k) => ({ key: k, med: med(ser[k]), min: Math.min(...ser[k]), max: Math.max(...ser[k]) }));
    if (!keys.length) row("jam", "agc", "הגבר המקלט (AGC)", "na", "המכשיר לא מדווח AGC");
    else if (keys.every((k) => sd(ser[k]) < 0.05)) row("jam", "agc", "הגבר המקלט (AGC)", "na", `ערך קבוע (${f1(ser[keys[0]][0])} dB): המכשיר כנראה לא מדווח ערך אמיתי, לא ניתן להסתמך עליו`);
    else {
      let drop = null;
      for (const k of keys) { const a = ser[k], m1 = med(a.slice(0, Math.floor(a.length * 0.5))), m2 = med(a.slice(-Math.max(1, Math.floor(a.length * 0.25)))); if (m1 != null && m2 != null && m2 < m1 - 5) { drop = [k, m1 - m2]; break; } }
      if (drop) { add("agc", "jam", 40, `רמת ההגבר במקלט (${drop[0].split(" ")[0]}) ירדה ב-${Math.round(drop[1])} dB. זה סימן לרעש חזק בתדר הלוויינים.`, 100); row("jam", "agc", "הגבר המקלט (AGC)", "fail", `ירידה של ${f1(drop[1])} dB`); }
      else row("jam", "agc", "הגבר המקלט (AGC)", "pass", `יציב (${keys.length} ערוצים)`);
    }

    // ---- jamming: satellites in view but no fix
    const blind = per.filter((p) => p.vis >= 8 && p.usedN === 0).length;
    if (blind >= 20 && base) add("nofix", "jam", 25, `רואים לוויינים (עד ${Math.max(...per.map((p) => p.vis))}) אבל במשך ${blind} שניות אי אפשר לקבוע מיקום.`, (100 * blind) / n);

    // ---- spoofing: too-even signal strength, elevation mismatch, constellations vanishing, mock location
    const el1 = per.filter((p) => p.un >= 6 && p.std != null), bad1 = el1.filter((p) => p.std < 1.8 && p.umean >= 38).length;
    if (el1.length >= 5 && bad1 >= Math.max(3, el1.length * 0.2)) { add("uniform", "spoof", 25, `עוצמת האות כמעט זהה בכל הלוויינים (סטיית תקן ${f1(med(el1.map((p) => p.std)), 1)} dB בלבד). אות אמיתי משתנה לפי גובה הלוויין, כאן נראה כאילו כולם מגיעים ממשדר אחד.`, (100 * bad1) / el1.length); row("spoof", "uniform", "אחידות עוצמות האותות", "fail", `סטיית תקן ${f1(med(el1.map((p) => p.std)), 1)} dB`); }
    else row("spoof", "uniform", "אחידות עוצמות האותות", el1.length >= 5 ? "pass" : "na", el1.length >= 5 ? `סטיית תקן חציונית ${f1(med(el1.map((p) => p.std)), 1)} dB` : "מעט לוויינים בשימוש");
    const el2 = per.filter((p) => p.un >= 8), bad2 = el2.filter((p) => pearson(p.el.map((x) => x[0]), p.el.map((x) => x[1])) < -0.15).length;
    if (el2.length >= 5 && bad2 >= Math.max(3, el2.length * 0.2)) {
      if (cn0Med != null && cn0Med < 25) row("spoof", "elev", "קשר זווית גובה↔עוצמה", "warn", "לא חד-משמעי בתוך מבנה: האות נכנס דרך חלונות, ולכן לוויינים נמוכים יכולים להיות חזקים יותר. נקודות לא נוספו");
      else { add("elev", "spoof", 15, "לוויינים נמוכים באופק חזקים יותר מלוויינים גבוהים. בשמיים אמיתיים זה הפוך.", (100 * bad2) / el2.length); row("spoof", "elev", "קשר זווית גובה↔עוצמה", "fail", ""); }
    }
    else row("spoof", "elev", "קשר זווית גובה↔עוצמה", el2.length >= 5 ? "pass" : "na", el2.length >= 5 ? "תקין" : "מעט לוויינים בשימוש");
    const head = per.slice(0, Math.floor(n * 0.6)), tail = per.slice(-3);
    if (head.length && Math.max(...head.map((p) => p.other)) >= 4 && tail.length === 3 && tail.every((p) => p.other === 0 && p.gps >= 4)) { add("vanished", "spoof", 20, "Galileo, GLONASS ו-BeiDou נעלמו פתאום, ורק GPS נשאר. משדרי הטעיה משדרים בדרך כלל רק GPS.", 100); row("spoof", "vanished", "קבוצות לוויינים שנעלמות", "fail", ""); }
    else row("spoof", "vanished", "קבוצות לוויינים שנעלמות", "pass", "");
    if (G.some((g) => g.gps && g.gps.mock)) { add("mock", "spoof", 60, "במכשיר פעילה אפליקציה שמזייפת מיקום (מיקום מדומה). המיקום לא מגיע מהלוויינים.", 100, true); row("spoof", "mock", "אפליקציית מיקום מדומה", "fail", "זוהתה"); }
    else row("spoof", "mock", "אפליקציית מיקום מדומה", "pass", "");

    if (cn0Med != null && cn0Med < 22 && G[n - 1].vis >= 6 && !base) add("indoor", "info", 0, `האות חלש מכל הלוויינים מתחילת הבדיקה (${Math.round(cn0Med)} dB-Hz). כך זה נראה בתוך מבנה או ליד חלון ולא בשיבוש. לתוצאה בטוחה צאו למקום פתוח.`, 100);

    // ---- expected sky: are the reported satellites where the real ones are right now?
    const Sky = window.JamSky, lastG = G[n - 1];
    const ref = (lastG.net && lastG.net.lat != null ? lastG.net : lastG.gps) || null; // the network fix is not spoofable from the sky
    let expStats = null;
    const SKYROW = "לוויינים במקום הצפוי בשמיים";
    if (!Sky || !Sky.hasOrbits()) row("spoof", "sky", SKYROW, "na", "אין עדיין נתוני מסלולים (נטענים מהאתר כשיש אינטרנט)");
    else if (!ref) row("spoof", "sky", SKYROW, "na", "אין מיקום ייחוס");
    else if ((Sky.ageDays() == null ? 99 : Sky.ageDays()) > 14) row("spoof", "sky", SKYROW, "na", "נתוני המסלולים ישנים (" + Math.round(Sky.ageDays()) + " ימים)");
    else {
      const step = Math.max(1, Math.floor(n / 12)), alt = (lastG.gps && lastG.gps.alt) || 0;
      let evalN = 0, flagged = 0, chkT = 0, belowT = 0, offT = 0, matchT = 0;
      for (let i = 0; i < n; i += step) {
        const g = G[i], exp = Sky.expected(ref.lat, ref.lon, alt, new Date(g.t));
        let chk = 0, below = 0, off = 0, match = 0;
        for (const s of g.sats) {
          if (!(s.u && s.cn0 > 0 && s.el > 10)) continue;
          const e = exp[s.c] && exp[s.c][s.id]; if (!e) continue;
          chk++;
          if (e.el < -3) below++; else if (Math.abs(e.el - s.el) > 15 || (s.el > 25 && Sky.angDiff(e.az, s.az) > 30)) off++; else match++;
        }
        if (chk >= 4) { evalN++; chkT += chk; belowT += below; offT += off; matchT += match; if (below >= 2 || below + off >= 4) flagged++; }
      }
      // high satellites that should be visible but are not tracked at all (partial blocking)
      const seen = new Set(lastG.sats.filter((x) => x.cn0 > 0).map((x) => x.c + x.id)), expNow = Sky.expected(ref.lat, ref.lon, alt, new Date(lastG.t));
      const missing = []; for (const c of Object.keys(expNow)) for (const [id, e] of Object.entries(expNow[c])) if (e.el >= 35 && !seen.has(c + id)) missing.push(c + id);
      expStats = { evaluated: evalN, checked: chkT, match_pct: chkT ? Math.round((100 * matchT) / chkT) : null, below: belowT, off: offT, flagged, missing_high: missing.length, age_days: Math.round(Sky.ageDays() * 10) / 10 };
      if (evalN < 3) row("spoof", "sky", SKYROW, "na", "מעט לוויינים לבדיקה (נדרשים 4+ עם גובה מעל 10°)");
      else if (flagged >= Math.max(2, Math.ceil(evalN * 0.2))) {
        const avgOff = Math.round((belowT + offT) / evalN), avgBelow = Math.round(belowT / evalN);
        add("sky", "spoof", 35, `בממוצע ${avgOff} לוויינים בכל מדידה נראים במקום שבו הם לא נמצאים עכשיו${avgBelow ? ` (${avgBelow} מהם מתחת לאופק)` : ""}. המקלט "רואה" שמיים שלא קיימים.`, (100 * flagged) / evalN);
        row("spoof", "sky", SKYROW, "fail", `${expStats.match_pct}% תואמים (${chkT} בדיקות)`);
      } else row("spoof", "sky", SKYROW, "pass", `${expStats.match_pct}% מהלוויינים במקום הצפוי (${chkT} בדיקות)`);
      if (missing.length >= 4 && cn0Med != null) reasons_info(`${missing.length} לוויינים גבוהים (מעל 35°) אמורים להיראות עכשיו אבל לא נקלטים כלל. ייתכן חסימה חלקית של השמיים או הפרעה בכיוון מסוים.`);
    }

    // ---- geometry (DOP)
    const dops = [], stepD = Math.max(1, Math.floor(n / 10)); for (let i = 0; i < n; i += stepD) { const d = Sky && Sky.dop(G[i].sats); if (d) dops.push(d); }
    const dopS = dops.length ? { pdop: med(dops.map((d) => d.pdop)), hdop: med(dops.map((d) => d.hdop)) } : null;

    // ---- strength by direction in the sky
    const sec = Sky ? Sky.sectors(G) : null;
    if (!sec) row("jam", "sector", "עוצמה לפי כיוון בשמיים", "na", "מעט לוויינים לניתוח");
    else if (sec.worst) {
      const w = sec.worst, dir = Sky.compass(w.center);
      row("jam", "sector", "עוצמה לפי כיוון בשמיים", "warn", `חלשה ב-${f1(-w.resid, 0)} dB בכיוון ${dir}`);
      reasons_info(`העוצמה נמוכה ב-${f1(-w.resid, 0)} dB בלוויינים שבכיוון ${dir} (${w.n} לוויינים). ${w.kind === "interference" ? "גם לוויינים גבוהים מושפעים, וזה עשוי להצביע על מקור הפרעה בכיוון הזה" : "בעיקר לוויינים נמוכים באופק, וזה בדרך כלל חסימה של בניין או נוף"}. אינדיקציה בלבד.`);
    } else row("jam", "sector", "עוצמה לפי כיוון בשמיים", "pass", `אחידה בכל הכיוונים (סטיית שארית ${f1(sec.sd, 1)} dB)`);

    // ---- this place's usual strength
    const pl = lastG.net || lastG.gps; let place = null;
    if (pl && Sky && cn0Med != null) {
      const key = Sky.placeKey(pl.lat, pl.lon), pb = Sky.placeGet(key);
      place = { key, base: pb ? pb.cn0 : null, n: pb ? pb.n : 0 };
      if (pb && pb.n >= 2 && cn0Med < pb.cn0 - 8) {
        add("place", "jam", dropFired ? 10 : 30, `העוצמה נמוכה ב-${Math.round(pb.cn0 - cn0Med)} dB ממה שהיא בדרך כלל במקום הזה (${f1(pb.cn0)} dB-Hz, ${pb.n} בדיקות קודמות).`, 100);
        row("jam", "place", "עוצמה מול הרגיל במקום הזה", "fail", `${f1(cn0Med)} מול ${f1(pb.cn0)} dB-Hz`);
      } else row("jam", "place", "עוצמה מול הרגיל במקום הזה", pb && pb.n >= 2 ? "pass" : "na", pb && pb.n >= 2 ? `${f1(cn0Med)} מול ${f1(pb.cn0)} dB-Hz רגיל` : "מקום חדש: הרגיל שלו יילמד מבדיקות תקינות");
    } else row("jam", "place", "עוצמה מול הרגיל במקום הזה", "na", "אין מיקום");

    // ---- dual frequency: spoofers usually transmit L1 only
    const l5c = G.map((g) => g.sats.filter((x) => x.cn0 > 0 && x.f && x.f < 1300).length), l1u = G.map((g) => g.sats.filter((x) => x.cn0 > 0 && x.f && x.f > 1500 && x.u).length);
    const l5Max = Math.max(...l5c), early5 = Math.max(...l5c.slice(0, Math.max(1, Math.floor(n * 0.6)))), tail5 = l5c.slice(-3), tail1 = l1u.slice(-3);
    const l5S = { max: l5Max };
    if (l5Max < 3) row("spoof", "dual", "השוואת L1 מול L5", "na", "המכשיר לא מדווח L5 (או אין לוויינים עם L5 כרגע)");
    else if (early5 >= 3 && tail5.length === 3 && tail5.every((c) => c === 0) && tail1.every((c) => c >= 6)) {
      add("dual", "spoof", 20, "אותות L5 נעלמו פתאום בזמן ש-L1 ממשיך להיקלט. משדרי הטעיה בדרך כלל משדרים רק L1.", 100);
      row("spoof", "dual", "השוואת L1 מול L5", "fail", `L5 ירד מ-${early5} ל-0`);
    } else row("spoof", "dual", "השוואת L1 מול L5", "pass", `L5: עד ${l5Max} לוויינים, יציב`);

    // ---- barometer vs GPS altitude (a spoofer rarely fakes altitude consistently with real air pressure)
    const baroS = (() => {
      const B = G.filter((g) => g.baro != null && g.gps && g.gps.alt != null);
      if (B.length < 8) { row("spoof", "baro", "גובה GPS מול ברומטר", "na", G.some((g) => g.baro != null) ? "מעט מדי מדידות" : "אין ברומטר במכשיר"); return null; }
      const k = Math.max(2, Math.floor(B.length * 0.25)), m2 = (a) => med(a);
      const p0 = m2(B.slice(0, k).map((g) => g.baro)), p1 = m2(B.slice(-k).map((g) => g.baro));
      const bd = -(p1 - p0) * 8.43, gd = m2(B.slice(-k).map((g) => g.gps.alt)) - m2(B.slice(0, k).map((g) => g.gps.alt));
      const out = { hpa: m2(B.map((g) => g.baro)), baro_delta: bd, gps_delta: gd, samples: B.length };
      if (Math.abs(gd) >= 60 && Math.abs(bd) < 10) { add("baro", "spoof", 15, `הגובה לפי GPS השתנה ב-${Math.round(Math.abs(gd))} מ׳ אבל לחץ האוויר בטלפון כמעט לא זז (${f1(Math.abs(bd))} מ׳ שקול). בתנועה אמיתית השניים זזים יחד.`, 100); row("spoof", "baro", "גובה GPS מול ברומטר", "fail", `GPS ${Math.round(gd)} מ׳ · ברומטר ${f1(bd)} מ׳`); }
      else row("spoof", "baro", "גובה GPS מול ברומטר", "pass", `GPS ${gd >= 0 ? "+" : ""}${Math.round(gd)} מ׳ · ברומטר ${bd >= 0 ? "+" : ""}${f1(bd)} מ׳`);
      if (Math.abs(bd) >= 6) reasons_info(`לחץ האוויר מראה ${bd > 0 ? "עלייה" : "ירידה"} של כ-${Math.round(Math.abs(bd))} מ׳ (כמה קומות) במהלך הבדיקה. שינוי כזה מסביר ירידה בעוצמת האות.`);
      return out;
    })();

    // ---- statistics for the report
    const last = G[n - 1], cons = {};
    G.forEach((g) => { const by = {}; g.sats.forEach((x) => { (by[x.c] = by[x.c] || []).push(x.cn0); }); Object.entries(by).forEach(([c, v]) => { const live = v.filter((y) => y > 0); (cons[c] = cons[c] || []).push([live.length, live.length ? mean(live) : null]); }); });
    const bands = {}; last.sats.forEach((x) => { if (x.cn0 > 0 && x.f) { const b = x.f > 1500 ? "L1" : x.f > 1200 ? "L2" : "L5"; bands[b] = (bands[b] || 0) + 1; } });
    return {
      expected: expStats, baro: baroS, dop: dopS, sectors: sec, place, l5: l5S, samples: n, vis: med(per.map((p) => p.vis)), used: med(per.map((p) => p.usedN)), cn0_med: cn0Med, cn0_min: Math.min(...means), cn0_max: Math.max(...means), base, bands,
      std_med: med(per.map((p) => p.std).filter((x) => x != null)), agc: agcSummary, agc_info: keys.length ? (keys.every((k) => sd(ser[k]) < 0.05) ? "constant" : "ok") : "none",
      constellations: Object.entries(cons).map(([c, v]) => ({ name: c, tracked: mean(v.map((x) => x[0])), cn0: mean(v.map((x) => x[1]).filter((x) => x != null)) })).sort((a, b) => b.tracked - a.tracked),
      sky: last.sats.map((x) => ({ c: x.c, id: x.id, cn0: x.cn0, el: x.el, az: x.az, u: x.u })),
      series: per.filter((_, i) => i % Math.max(1, Math.floor(n / 60)) === 0).map((p) => [Math.round((p.t - per[0].t) / 1000), p.mean]),
    };
  }
  function finish(o) {
    const acc = o.stats && o.stats.acc_med;
    const q = acc == null ? 0 : Math.max(0, Math.min(100, Math.round(100 - (100 * Math.log10(Math.max(acc, 3) / 3)) / Math.log10(500 / 3))));
    o.quality = { score: q, label: q >= 85 ? "מצוינת" : q >= 65 ? "טובה" : q >= 40 ? "בינונית" : q > 0 ? "חלשה" : "אין", src: "acc" };
    const sa = o.stats && o.stats.sats;
    if (sa && sa.cn0_med != null) {
      // same scale as HaniaION: >=35 strong, >=25 good, >=18 weak (maybe indoors), below: very weak
      const c = sa.cn0_med, sc = Math.max(0, Math.min(100, Math.round(((c - 10) / 35) * 100)));
      o.quality = { score: sc, label: c >= 35 ? "חזקה" : c >= 25 ? "טובה" : c >= 18 ? "חלשה" : "חלשה מאוד", note: c >= 18 && c < 25 ? "אולי בתוך מבנה" : "", src: "cn0", cn0: c };
    }
    return o;
  }

  function summary(r) {
    const v = r;
    const p = [v.title + "."];
    p.push(...v.reasons.filter((x) => x.kind !== "info").slice(0, 3).map((x) => x.text));
    p.push(v.quality.src === "cn0" ? `עוצמת האות הממוצעת של הלוויינים: ${f1(v.quality.cn0)} dB-Hz, ${v.quality.label}${v.quality.note ? " (" + v.quality.note + ")" : ""}. ${v.stats.sats.used} לוויינים בשימוש.` : `איכות הקליטה (לפי דיוק המיקום): ${v.quality.label}${v.stats.acc_med != null ? `, ~${Math.round(v.stats.acc_med)} מ׳` : ""}.`);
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
  function startCheck(profile, hooks, opts) {
    if (check && check.silent && !(opts && opts.silent)) cancelCheck(); // a manual check takes over from a background guard check
    if (check) return false;
    const secs = profile === "quick" ? 20 : 60, tag = (opts && opts.tag) || "check";
    Sens.start(tag);
    const t0 = Date.now();
    check = { t0, secs, profile, hooks, timer: null, netTimers: [], silent: !!(opts && opts.silent), tag };
    const nets = profile === "quick" ? [2500, 11000] : [3000, 15000, 30000, 45000];
    nets.forEach((ms) => check.netTimers.push(setTimeout(() => Sens.getNet(), ms)));
    check.timer = setInterval(() => {
      const el = (Date.now() - t0) / 1000;
      const w = Sens.window(t0);
      hooks.progress({ fraction: Math.min(1, el / secs), elapsed: el, secs, samples: w.S.length, acc: w.S.length ? w.S[w.S.length - 1].acc : null, errors: w.E.length });
      if (el >= secs) finishCheck();
    }, 300);
    return true;
  }
  function cancelCheck() {
    if (!check) return;
    clearInterval(check.timer); check.netTimers.forEach(clearTimeout);
    const h = check.hooks, tg = check.tag; check = null; Sens.stop(tg); h.cancelled();
  }
  function finishCheck() {
    const c = check; clearInterval(c.timer); c.netTimers.forEach(clearTimeout); check = null;
    const w = Sens.window(c.t0), endT = Date.now();
    const res = analyze(w, { secs: c.secs, endT, accBase: LS.get("accBase", null), cn0Base: LS.get("cn0Base", null) });
    Sens.stop(c.tag);
    const prev = Reports.list()[0];
    const rep = Object.assign(res, { kind_src: "phone", ts_end: endT, duration_s: Math.round((endT - c.t0) / 1000), profile: c.profile, profile_label: c.profile === "quick" ? "בדיקה מהירה" : "בדיקה מעמיקה" });
    rep.summary = summary(rep); rep.recommendations = recommendations(rep);
    rep.compare = prev ? { id: prev.id, ts: prev.ts_end, title: prev.title, jam: prev.jam, spoof: prev.spoof, quality: prev.quality.score } : null;
    if (res.level === "ok" && res.stats.acc_med != null && res.stats.acc_med < 60) { const b = LS.get("accBase", null); LS.set("accBase", b ? Math.round((b * 0.7 + res.stats.acc_med * 0.3) * 10) / 10 : Math.round(res.stats.acc_med * 10) / 10); }
    const cn = res.stats.sats && res.stats.sats.cn0_med;
    if (res.level === "ok" && cn >= 25) { const b = LS.get("cn0Base", null); LS.set("cn0Base", b ? Math.round((b * 0.7 + cn * 0.3) * 10) / 10 : Math.round(cn * 10) / 10); }
    if (res.level === "ok" && res.stats.sats && res.stats.sats.place && cn != null && window.JamSky) window.JamSky.placeUpdate(res.stats.sats.place.key, cn);
    if (c.silent && ["ok", "weak", "note"].includes(res.level)) { c.hooks.done(null, rep); return; }
    const id = Reports.save(rep);
    c.hooks.done(id, rep);
  }

  /* ============================================================ continuous watch */
  const monitor = {
    on: false, timer: null, last: null, startedAt: 0, lastNet: 0, lastLogged: {},
    start(hooks) {
      if (this.on) return; this.on = true; this.startedAt = Date.now(); this.hooks = hooks;
      Sens.start("monitor"); Sens.getNet(); this.lastNet = Date.now();
      this.timer = setInterval(() => this.tick(), 4000);
      hooks.tick(null);
    },
    stop() { if (!this.on) return; this.on = false; clearInterval(this.timer); Sens.stop("monitor"); this.hooks.tick(null, true); },
    tick() {
      if (Date.now() - this.lastNet > 25000) { Sens.getNet(); this.lastNet = Date.now(); }
      const secs = 40, endT = Date.now(), w = Sens.window(endT - secs * 1000);
      const r = analyze(w, { secs, endT, accBase: LS.get("accBase", null), cn0Base: LS.get("cn0Base", null) });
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

  window.JamCore = { APP_VERSION, Updates, Native, Sens, analyze, startCheck, cancelCheck, monitor, Reports, LS, esc, f1, fD, fT, med, summary };
})();
