/* GNSS Sentinel - phone app UI */
(function () {
  "use strict";
  const C = window.JamCore, { Sens, monitor, Reports, LS, esc, f1, fD, fT } = C;
  const $ = (s) => document.querySelector(s), $$ = (s) => [...document.querySelectorAll(s)];
  const LVL = { ok: ["תקין", "ok"], weak: ["קליטה חלשה", "warn"], note: ["סימן קל", "warn"], warn: ["חשד", "warn"], high: ["ממצא חמור", "bad"], nodata: ["אין נתונים", "idle"] };
  let snd = LS.get("snd", false), wake = null, profile = "deep", curReport = null;

  /* ---------------------------------------------------------------- tabs */
  function tab(name) {
    $$(".view").forEach((v) => v.classList.toggle("on", v.id === "v-" + name));
    $$("nav button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
    if (name === "log") renderLog();
    window.scrollTo(0, 0);
  }
  $$("nav button").forEach((b) => (b.onclick = () => tab(b.dataset.tab)));

  /* -------------------------------------------------------- install prompt */
  let deferred = null;
  const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  function showInstall() {
    if (standalone() || LS.get("installDismissed", 0) > Date.now()) return;
    $("#install").classList.add("on");
    $("#installBtn").style.display = deferred ? "" : "none";
    $("#installTxt").textContent = deferred ? "התקינו את GNSS Sentinel כאפליקציה: פתיחה במסך מלא, התראות, והכול נשמר בטלפון." : isIOS ? "להתקנה: לחצו על כפתור השיתוף ואז 'הוסף למסך הבית'." : "להתקנה: בתפריט הדפדפן (⋮) בחרו 'התקן אפליקציה' או 'הוסף למסך הבית'.";
  }
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferred = e; showInstall(); });
  window.addEventListener("appinstalled", () => { $("#install").classList.remove("on"); deferred = null; });
  $("#installBtn").onclick = async () => { if (!deferred) return; deferred.prompt(); try { await deferred.userChoice; } catch (e) {} deferred = null; $("#install").classList.remove("on"); };
  $("#installX").onclick = () => { LS.set("installDismissed", Date.now() + 3 * 864e5); $("#install").classList.remove("on"); };
  setTimeout(showInstall, 1200);

  /* ------------------------------------------------------------- wake lock */
  async function setWake(on) { try { if (on && "wakeLock" in navigator) wake = await navigator.wakeLock.request("screen"); else if (wake) { await wake.release(); wake = null; } } catch (e) {} }
  document.addEventListener("visibilitychange", () => { if (!document.hidden && (monitor.on || checking)) setWake(true); });

  /* ---------------------------------------------------------------- alarm */
  let actx = null;
  function beep() {
    if (!snd) return;
    try { actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      [0, 0.28].forEach((d) => { const o = actx.createOscillator(), g = actx.createGain(); o.type = "square"; o.frequency.value = d ? 660 : 880; o.connect(g); g.connect(actx.destination); const t = actx.currentTime + d; g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.3, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.24); o.start(t); o.stop(t + 0.25); });
      if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (e) {}
  }
  function alarm(r) {
    $("#alarm").classList.add("on"); $("#alarmTxt").textContent = r.title; beep();
    try { if ("Notification" in window && Notification.permission === "granted") new Notification("⚠ " + r.title, { body: (r.reasons[0] || {}).text || "", icon: "jam-icon-192.png", tag: "jam" }); } catch (e) {}
  }
  $("#alarmX").onclick = () => $("#alarm").classList.remove("on");
  function paintSnd() { $("#sndBtn").classList.toggle("on", snd); $("#sndTxt").textContent = snd ? "צליל + רטט: פעיל" : "צליל + רטט: כבוי"; }
  $("#sndBtn").onclick = () => { snd = !snd; LS.set("snd", snd); paintSnd(); if (snd) beep(); };
  paintSnd();

  /* ------------------------------------------------------------ home: hero */
  let checking = false;
  function paintHero() {
    const last = Reports.list()[0], h = $("#hero");
    if (checking) return;
    h.className = "hero " + (last ? LVL[last.level][1] : "idle");
    $("#heroTitle").textContent = last ? last.title : "מוכן לבדיקה";
    $("#heroSub").textContent = last ? "הבדיקה האחרונה: " + fD(last.ts_end) + " · שיבוש " + last.jam + "% · הטעיה " + last.spoof + "%" : "בדיקה חד-פעמית של שיבוש והטעיית GPS, עם דוח מלא.";
    $("#ringPct").textContent = last ? last.quality.score : "—";
    $("#ringLbl").textContent = last ? "איכות קליטה" : "מוכן";
    setRing(last ? last.quality.score : 0, last ? (last.level === "ok" ? "#52d6a2" : last.level === "high" ? "#ef5a50" : "#e8bb4c") : "#8c8878");
    $("#openLast").style.display = last ? "" : "none";
  }
  function setRing(p, col) { const r = $("#mainRing"); r.style.setProperty("--p", p); r.style.setProperty("--c", col); }
  $$("#seg button").forEach((b) => (b.onclick = () => { profile = b.dataset.p; $$("#seg button").forEach((x) => x.classList.toggle("on", x === b)); }));

  $("#startBtn").onclick = async () => {
    if (checking) return;
    if (!navigator.geolocation) { alert("הדפדפן לא תומך במיקום."); return; }
    try { if (typeof DeviceMotionEvent !== "undefined" && DeviceMotionEvent.requestPermission) await DeviceMotionEvent.requestPermission(); } catch (e) {}
    try { if ("Notification" in window && Notification.permission === "default") Notification.requestPermission(); } catch (e) {}
    checking = true; setWake(true);
    $("#startBtn").style.display = "none"; $("#cancelBtn").style.display = ""; $("#seg").style.display = "none";
    $("#hero").className = "hero busy"; $("#heroTitle").textContent = "בודק…"; $("#heroSub").textContent = "השאירו את המסך דלוק, ועדיף להישאר במקום פתוח.";
    C.startCheck(profile, {
      progress: (p) => {
        setRing(Math.round(p.fraction * 100), "#d4af6a"); $("#ringPct").textContent = Math.round(p.fraction * 100) + "%"; $("#ringLbl").textContent = Math.max(0, Math.round(p.secs - p.elapsed)) + " שנ׳";
        $("#heroSub").textContent = "מדידות: " + p.samples + (p.acc != null ? " · דיוק נוכחי: " + Math.round(p.acc) + " מ׳" : " · ממתין למיקום…") + (p.errors ? " · שגיאות: " + p.errors : "");
      },
      done: (id, rep) => { endCheck(); paintHero(); openReport(id); },
      cancelled: () => { endCheck(); paintHero(); },
    });
  };
  $("#cancelBtn").onclick = () => C.cancelCheck();
  function endCheck() { checking = false; if (!monitor.on) setWake(false); $("#startBtn").style.display = ""; $("#cancelBtn").style.display = "none"; $("#seg").style.display = ""; }
  $("#openLast").onclick = () => { const l = Reports.list()[0]; if (l) openReport(l.id); };

  /* -------------------------------------------------------- home: monitor */
  $("#monSw").onclick = async () => {
    if (monitor.on) { monitor.stop(); setWake(false); return; }
    try { if (typeof DeviceMotionEvent !== "undefined" && DeviceMotionEvent.requestPermission) await DeviceMotionEvent.requestPermission(); } catch (e) {}
    try { if ("Notification" in window && Notification.permission === "default") Notification.requestPermission(); } catch (e) {}
    setWake(true);
    monitor.start({ tick: paintMon, alarm });
  };
  function paintMon(r, stopped) {
    $("#monSw").classList.toggle("on", monitor.on);
    $("#monBox").style.display = monitor.on ? "" : "none";
    if (!monitor.on) { $("#alarm").classList.remove("on"); return; }
    const s = Sens.samples[Sens.samples.length - 1];
    if (!r) { $("#monTitle").textContent = "מתחבר לנתוני מיקום…"; $("#monMeta").textContent = ""; return; }
    $("#monTitle").textContent = r.title; $("#monTitle").className = "mt " + LVL[r.level][1];
    $("#monMeta").textContent = `שיבוש ${r.jam}% · הטעיה ${r.spoof}% · דיוק ${r.stats.acc_med != null ? Math.round(r.stats.acc_med) : "—"} מ׳ · איכות ${r.quality.label}` + (s ? " · עדכון " + fT(s.t) : "");
    if (r.level !== "warn" && r.level !== "high") $("#alarm").classList.remove("on");
  }
  Sens.on((t) => { if (monitor.on && t === "pos" && !monitor.last) monitor.tick(); });

  /* ------------------------------------------------------------------- log */
  function renderLog() {
    const L = Reports.list();
    $("#repList").innerHTML = L.length ? L.map((r) => `<div class="row" data-id="${r.id}"><span class="pl ${LVL[r.level][1]}">${LVL[r.level][0]}</span><span class="rt">${esc(r.title)}<small>שיבוש ${r.jam}% · הטעיה ${r.spoof}% · איכות ${r.quality.score}</small></span><span class="rd">${fD(r.ts_end)}</span></div>`).join("") : '<div class="empty">עדיין אין דוחות. הריצו בדיקה מעמיקה.</div>';
    $$("#repList .row").forEach((e) => (e.onclick = () => openReport(e.dataset.id)));
    const ev = LS.get("events", []);
    $("#evList").innerHTML = ev.length ? ev.slice(0, 30).map((e) => `<div class="row ev"><span class="pl ${e.level === "high" ? "bad" : "warn"}">${e.kind === "spoof" ? "הטעיה" : e.kind === "jam" ? "שיבוש" : "שניהם"}</span><span class="rt">${esc(e.title)}<small>${esc(e.reasons[0] || "")}</small></span><span class="rd">${fD(e.t)}</span></div>`).join("") : '<div class="empty">אין אירועי מעקב רציף.</div>';
  }
  const dl = (name, text, type) => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); };
  $("#expCsv").onclick = () => {
    const q = (s) => '"' + String(s ?? "").replace(/"/g, '""') + '"', rows = [["time", "type", "level", "title", "jam", "spoof", "quality", "details"]];
    Reports.list().forEach((r) => rows.push([new Date(r.ts_end).toISOString(), "report", r.level, r.title, r.jam, r.spoof, r.quality.score, r.reasons.filter((x) => x.kind !== "info").map((x) => x.text).join(" | ")]));
    LS.get("events", []).forEach((e) => rows.push([new Date(e.t).toISOString(), "watch", e.level, e.title, e.jam, e.spoof, "", e.reasons.join(" | ")]));
    dl("gnss-sentinel-log.csv", "﻿" + rows.map((r) => r.map(q).join(",")).join("\n"), "text/csv");
  };
  $("#expJson").onclick = () => dl("gnss-sentinel-reports.json", JSON.stringify({ reports: Reports.list(), events: LS.get("events", []) }, null, 2), "application/json");
  $("#clrLog").onclick = () => { if (confirm("למחוק את כל הדוחות והאירועים מהטלפון?")) { LS.set("reports", []); LS.set("events", []); renderLog(); paintHero(); } };

  /* ---------------------------------------------------------------- report */
  const ring = (p, col, l, s) => `<div class="rp-g"><div class="ring" style="--p:${p};--c:${col}"><b>${p}%</b></div><label>${l}</label>${s ? `<small>${esc(s)}</small>` : ""}</div>`;
  const colJ = (p) => (p >= 60 ? "#ef5a50" : p >= 30 ? "#e8bb4c" : "#52d6a2");
  const ICON = { pass: "✓", warn: "!", fail: "✗", na: "–" };
  function renderReport(el, r) {
    const cls = r.level === "ok" ? "ok" : r.level === "high" ? (r.kind === "spoof" ? "spoof" : "bad") : r.level === "warn" || r.level === "note" ? "warn" : r.level === "weak" ? "weak" : "nodata";
    const s = r.stats || {};
    let h = `<div class="rp ${cls}"><div class="rp-head"><div style="flex:1;min-width:220px"><h1>${esc(r.title)}</h1><div class="rp-meta">דוח #${r.id} · ${fD(r.ts_end)} · ${esc(r.profile_label)} · ${r.duration_s} שניות · ${r.samples} מדידות מיקום</div></div></div>`;
    h += `<div class="rp-gauges">${ring(r.jam, colJ(r.jam), "ודאות שיבוש")}${ring(r.spoof, r.spoof >= 30 ? "#b48cff" : "#52d6a2", "ודאות הטעיה")}${ring(r.quality.score, r.quality.score >= 65 ? "#52d6a2" : r.quality.score >= 40 ? "#e8bb4c" : "#ef5a50", "איכות קליטה", r.quality.label)}</div>`;
    h += `<div class="rp-summary">${esc(r.summary)}</div><h3>מה זוהה ולמה</h3>`;
    h += r.reasons.length ? `<ul class="rp-reasons">` + r.reasons.map((x) => `<li class="${x.kind === "spoof" ? "spoof" : x.sev}"><span class="s"></span><span>${esc(x.text)}</span><span class="sh">${x.kind === "info" ? "הערה" : (x.event ? "אירוע" : "ב-" + x.share + "%") + " · " + x.pts + " נק׳"}</span></li>`).join("") + `</ul>` : `<div class="rp-empty">✓ כל הבדיקות שהיו זמינות עברו: לא נמצא אף סימן לשיבוש או להטעיה.</div>`;
    h += `<h3>מיקום וקליטה</h3><div class="rp-kpis">`;
    const k = (l, v) => (h += `<div class="rp-kpi"><label>${l}</label><b>${v}</b></div>`);
    k("דיוק חציוני", s.acc_med != null ? Math.round(s.acc_med) + " מ׳" : "—"); k("דיוק (90%)", s.acc_p90 != null ? Math.round(s.acc_p90) + " מ׳" : "—");
    k("מהירות", s.speed_med != null ? f1(s.speed_med * 3.6, 0) + " קמ״ש" : "—"); k("גובה", s.alt_med != null ? Math.round(s.alt_med) + " מ׳" : "—");
    k("סטיית שעה", s.time_offset_s != null ? f1(s.time_offset_s) + " ש׳" : "—"); k("פער מרשת", s.net && s.net.median_km != null ? f1(s.net.median_km) + " ק״מ" : "—");
    k("הטלפון נייח", s.motion && s.motion.supported ? Math.round(s.motion.stillShare * 100) + "%" : "—"); k("זמן בלי מיקום", (s.gaps_s || 0) + " שנ׳");
    h += `</div><canvas id="rpCanvas" style="margin-top:10px"></canvas>`;
    h += `<h3>רשימת הבדיקות (מה נבדק ומה לא)</h3><div class="rp-grid2">`;
    for (const g of [["jam", "שיבוש"], ["spoof", "הטעיה"]]) {
      h += `<div><div class="rp-meta" style="margin-bottom:4px"><b>${g[1]}</b></div>`;
      for (const c of r.rows.filter((x) => x.group === g[0])) h += `<div class="rp-check ${c.status}"><span class="i">${ICON[c.status]}</span><span>${esc(c.label)}</span><span class="d">${esc(c.detail)}</span></div>`;
      h += `</div>`;
    }
    h += `</div><h3>כיוון המקור</h3><div class="rp-meta">הטלפון לא יכול לקבוע כיוון של מקור הפרעה. לשם כך צריך RTL-SDR עם אנטנה כיוונית (דשבורד המחשב).</div>`;
    if (r.compare) { const dj = r.jam - r.compare.jam, ds = r.spoof - r.compare.spoof; h += `<h3>השוואה לבדיקה הקודמת</h3><div class="rp-cmp">דוח #${r.compare.id} (${fD(r.compare.ts)}): "${esc(r.compare.title)}" · ודאות שיבוש ${dj ? (dj > 0 ? "עלתה" : "ירדה") + " ב-" + Math.abs(dj) : "ללא שינוי"}, ודאות הטעיה ${ds ? (ds > 0 ? "עלתה" : "ירדה") + " ב-" + Math.abs(ds) : "ללא שינוי"}</div>`; }
    if (r.recommendations.length) h += `<h3>מה כדאי לעשות</h3><ul class="rp-list">` + r.recommendations.map((x) => `<li>${esc(x)}</li>`).join("") + `</ul>`;
    if (r.notes.length) h += `<h3>הערות על איכות הנתונים</h3><ul class="rp-list rp-notes">` + r.notes.map((x) => `<li>${esc(x)}</li>`).join("") + `</ul>`;
    h += `<div class="rp-foot">דוח אינדיקטיבי בלבד, מבוסס על חיישני הטלפון. אין להסתמך עליו כהוכחה.</div></div>`;
    el.innerHTML = h; drawAcc($("#rpCanvas"), s);
  }
  function drawAcc(c, s) {
    const ser = (s.series || []).filter((x) => x[1] != null); if (!c || ser.length < 2) { if (c) c.style.display = "none"; return; }
    const dpr = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight; c.width = w * dpr; c.height = h * dpr;
    const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.font = "10px monospace";
    const L = 32, R = 8, T = 12, B = 16, pw = w - L - R, ph = h - T - B, mx = Math.max(20, ...ser.map((a) => a[1])) * 1.1, t1 = ser[ser.length - 1][0] || 1;
    const X = (t) => L + (t / t1) * pw, Y = (v) => T + (1 - v / mx) * ph;
    x.strokeStyle = "rgba(128,128,128,.25)"; x.fillStyle = "#8c8878"; x.textAlign = "right";
    [0, 0.5, 1].forEach((f) => { const y = T + (1 - f) * ph; x.beginPath(); x.moveTo(L, y); x.lineTo(w - R, y); x.stroke(); x.fillText(Math.round(mx * f), L - 4, y + 3); });
    const base = LS.get("accBase", null); if (base) { x.strokeStyle = "rgba(82,214,162,.6)"; x.setLineDash([4, 3]); x.beginPath(); x.moveTo(L, Y(base)); x.lineTo(w - R, Y(base)); x.stroke(); x.setLineDash([]); }
    x.strokeStyle = "#d4af6a"; x.lineWidth = 1.6; x.beginPath(); ser.forEach((a, i) => (i ? x.lineTo(X(a[0]), Y(a[1])) : x.moveTo(X(a[0]), Y(a[1])))); x.stroke();
    x.fillStyle = "#8c8878"; x.textAlign = "left"; x.fillText("דיוק המיקום לאורך הבדיקה (מ׳, נמוך = טוב)", L + 4, T + 4);
  }
  function openReport(id) {
    const r = Reports.get(id); if (!r) return; curReport = r;
    $("#sheet").classList.add("on"); document.body.style.overflow = "hidden"; renderReport($("#sheetBody"), r); $("#sheet").scrollTop = 0;
  }
  function closeReport() { $("#sheet").classList.remove("on"); document.body.style.overflow = ""; }
  $("#sheetX").onclick = closeReport;
  $("#sheetPrint").onclick = () => window.print();
  $("#sheetJson").onclick = () => curReport && dl("gnss-report-" + curReport.id + ".json", JSON.stringify(curReport, null, 2), "application/json");
  $("#sheetShare").onclick = async () => { if (!curReport) return; const t = `GNSS Sentinel · ${curReport.title}\nשיבוש ${curReport.jam}% · הטעיה ${curReport.spoof}% · איכות ${curReport.quality.score}\n${curReport.summary}`; try { if (navigator.share) await navigator.share({ title: "דוח GNSS Sentinel", text: t }); else { await navigator.clipboard.writeText(t); alert("הדוח הועתק"); } } catch (e) {} };

  paintHero(); paintMon(null);
  if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("jam-sw.js").catch(() => {});
  if (!window.isSecureContext) { const n = $("#secNote"); n.style.display = "block"; n.textContent = "הדף לא מוגש ב-HTTPS: הדפדפן יחסום מיקום והתקנה."; }
  window.__jam = { analyze: C.analyze, tab };
})();
