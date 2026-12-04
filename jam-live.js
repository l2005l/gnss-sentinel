/* HaniaJam - live satellites screen, walking survey, guard mode, share-card image, app actions. */
(function () {
  "use strict";
  const C = window.JamCore, UI = window.JamUI, Sky = window.JamSky;
  const { Native, Sens, LS, esc, f1, fD, fT } = C;
  const $ = (s) => document.querySelector(s), $$ = (s) => [...document.querySelectorAll(s)];
  const D2R = Math.PI / 180;
  const word = (c) => (c >= 35 ? ["חזקה", "ok"] : c >= 25 ? ["טובה", "ok"] : c >= 18 ? ["חלשה", "warn"] : ["חלשה מאוד", "bad"]);
  const latest = () => (Sens.nat.length ? Sens.nat[Sens.nat.length - 1] : null);
  const kpi = (l, v, w, cls) => `<div class="rp-kpi"><label>${l}</label><b>${v}</b>${w ? `<span class="lblw ${cls || ""}">${esc(w)}</span>` : ""}</div>`;

  /* =================================================================== live */
  const Live = { on: false, mode: "sky", cons: {} };

  function show() {
    const app = Native.available;
    $("#skyNA").style.display = app ? "none" : "";
    $("#skyApp").style.display = app ? "" : "none";
    if (app) render(latest());
  }
  function startLive() {
    Live.on = true; Sens.start("live"); Native.keepAwake(true);
    $("#liveBtn").textContent = "⏹ עצור צפייה"; $("#liveInfo").textContent = "צפייה חיה פעילה. מתעדכן פעם בשנייה.";
  }
  function stopLive() {
    Live.on = false; Sens.stop("live"); if (!Survey.on) Native.keepAwake(false);
    $("#liveBtn").textContent = "▶ התחל צפייה חיה"; $("#liveInfo").textContent = "הצפייה נעצרה.";
  }
  $("#liveBtn").onclick = () => (Live.on ? stopLive() : startLive());
  $$("#skySeg button").forEach((b) => (b.onclick = () => {
    Live.mode = b.dataset.m; $$("#skySeg button").forEach((x) => x.classList.toggle("on", x === b));
    $("#pane-sky").style.display = Live.mode === "sky" ? "" : "none"; $("#pane-list").style.display = Live.mode === "list" ? "" : "none"; $("#pane-survey").style.display = Live.mode === "survey" ? "" : "none";
    $("#liveBtn").style.display = Live.mode === "survey" ? "none" : "";
    if (Live.mode === "survey") { renderSaved(); drawMap(); } else render(latest());
  }));

  function render(g) {
    if (!Native.available || Live.mode === "survey") return;
    if (Live.mode === "sky") renderSky(g); else renderList(g);
  }
  let baro0 = null;
  function kpiBaro(g) {
    const inf = Native.info || Native.loadInfo();
    if (inf && inf.baro === false) return ""; // no pressure sensor on this phone: nothing to show
    if (g && g.baro == null) return kpi("לחץ אוויר", "—", inf && inf.baro === false ? "אין חיישן לחץ בטלפון" : inf && inf.baro === true ? "ממתין לקריאה…" : "דורש אפליקציה 1.4.1 ומעלה");
    if (!g) return "";
    if (!baro0 || !Live.on) baro0 = g.baro;
    const d = -(g.baro - baro0) * 8.43;
    return kpi("לחץ אוויר", f1(g.baro) + " hPa", Live.on && Math.abs(d) >= 1 ? `${d > 0 ? "עלייה" : "ירידה"} של ${f1(Math.abs(d), 0)} מ׳ מתחילת הצפייה` : "ברומטר פעיל");
  }
  function renderSky(g) {
    const sats = g ? g.sats : [], present = [...new Set(sats.map((s) => s.c))];
    const cons = {}; present.forEach((c) => (cons[c] = Live.cons[c] !== false));
    Sky.drawSky($("#liveSky"), sats, { letters: true, cons, pad: 22 });
    $("#liveChips").innerHTML = present.map((c) => `<button class="chipb ${cons[c] ? "on" : ""}" data-c="${esc(c)}">${Sky.LET[c] || "?"} ${esc(c)} · ${sats.filter((s) => s.c === c && s.cn0 > 0).length}</button>`).join("");
    $$("#liveChips .chipb").forEach((b) => (b.onclick = () => { Live.cons[b.dataset.c] = Live.cons[b.dataset.c] === false; renderSky(latest()); }));
    if (!g) { $("#liveKpis").innerHTML = '<div class="hint">ממתין לנתוני לוויינים. לחצו "התחל צפייה חיה".</div>'; return; }
    const live = sats.filter((s) => s.cn0 > 0), used = sats.filter((s) => s.u), mean = live.length ? live.reduce((a, s) => a + s.cn0, 0) / live.length : null;
    const [w, cls] = mean != null ? word(mean) : ["", ""], dop = Sky.dop(sats), m = Sky.matchSky(g), kp = Sky.kp();
    const bands = {}; live.forEach((s) => { if (s.f) { const b = s.f > 1500 ? "L1" : s.f > 1200 ? "L2" : "L5"; bands[b] = (bands[b] || 0) + 1; } });
    const agc = g.agc && g.agc.length ? g.agc.map((a) => f1(a.db)).join(" · ") + " dB" : "לא מדווח";
    $("#liveKpis").innerHTML =
      kpi("בשימוש / במעקב", `${used.length}/${live.length}`) + kpi("עוצמה ממוצעת", mean != null ? f1(mean) + " dB-Hz" : "—", mean != null ? w + (mean >= 18 && mean < 25 ? " · אולי בתוך מבנה" : "") : "", cls) +
      kpi("גיאומטריה (PDOP)", dop ? f1(dop.pdop) : "—", dop ? Sky.dopWord(dop.pdop) : "", dop ? (dop.pdop < 3 ? "ok" : dop.pdop < 5 ? "warn" : "bad") : "") +
      kpi("תדרים", Object.keys(bands).length ? Object.entries(bands).map(([b, n]) => b + "×" + n).join(" · ") : "—") + kpi("AGC", agc) +
      kpi("שמיים צפויים", m ? m.pct + "%" : "—", m ? `${m.checked} בדיקות` : "אין נתוני מסלולים", m ? (m.pct >= 85 ? "ok" : "bad") : "") + kpiBaro(g) + kpi("Kp (סערה)", kp != null ? String(kp) : "—", kp != null && kp >= 5 ? "סערה גיאומגנטית" : kp != null ? "שקט" : "", kp != null && kp >= 5 ? "bad" : "ok");
  }
  function renderList(g) {
    const box = $("#satList");
    if (!g) { box.innerHTML = '<div class="hint">ממתין לנתוני לוויינים.</div>'; return; }
    const rows = g.sats.slice().sort((a, b) => b.cn0 - a.cn0 || b.u - a.u);
    box.innerHTML = rows.map((s) => {
      const b = s.f ? (s.f > 1500 ? "L1" : s.f > 1200 ? "L2" : "L5") : "";
      return `<div class="sat ${s.cn0 > 0 ? "" : "un"}"><span class="nm">${Sky.LET[s.c] || "?"}${s.id}<small>${b}${s.u ? " ✓" : ""}</small></span><span class="bar"><i style="width:${Math.min(100, (s.cn0 / 55) * 100)}%;background:${Sky.cnCol(s.cn0)}"></i></span><span class="cv">${s.cn0 > 0 ? f1(s.cn0) : "—"}</span><span class="ex">${Math.round(s.el)}°</span></div>`;
    }).join("");
  }
  function renderMini(g) {
    const card = $("#homeSky"); if (!Native.available) { card.style.display = "none"; return; }
    card.style.display = "";
    const sats = g ? g.sats : []; Sky.drawSky($("#miniSky"), sats, { letters: true, pad: 20, dot: 8 });
    const live = sats.filter((s) => s.cn0 > 0);
    $("#miniTxt").textContent = g ? `${live.length} לוויינים נקלטים · ${sats.filter((s) => s.u).length} בשימוש` + (live.length ? " · " + word(live.reduce((a, s) => a + s.cn0, 0) / live.length)[0] : "") : "לחצו על 'צפייה חיה' במסך הלוויינים, או הריצו בדיקה";
  }
  $("#miniOpen").onclick = () => UI.tab("sky");

  /* ================================================================ survey */
  const Survey = { on: false, pts: [], last: 0, view: null };
  function surveyTick(g) {
    if (!Survey.on || !g || !g.gps || g.t - Survey.last < 3000) return;
    const live = g.sats.filter((s) => s.cn0 > 0); if (!live.length) return;
    Survey.last = g.t;
    Survey.pts.push({ t: g.t, lat: g.gps.lat, lon: g.gps.lon, cn0: Math.round((live.reduce((a, s) => a + s.cn0, 0) / live.length) * 10) / 10, used: g.used, acc: g.gps.acc });
    if (Live.mode === "survey") drawMap();
  }
  function drawMap() {
    const c = $("#svMap"), pts = Survey.view || Survey.pts; if (!c) return;
    const dpr = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight; if (!w) return; c.width = w * dpr; c.height = h * dpr;
    const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h);
    const P = Sky.toXY(pts);
    x.font = "11px monospace"; x.textAlign = "center"; x.textBaseline = "middle";
    if (!P.length) { x.fillStyle = "#8c8878"; x.fillText(Survey.on ? "ממתין לנקודות מיקום..." : "לחצו 'התחל סקר' ולכו", w / 2, h / 2); $("#svText").textContent = ""; return; }
    const minx = Math.min(...P.map((p) => p.x)), maxx = Math.max(...P.map((p) => p.x)), miny = Math.min(...P.map((p) => p.y)), maxy = Math.max(...P.map((p) => p.y));
    const spanX = Math.max(30, maxx - minx), spanY = Math.max(30, maxy - miny), pad = 34, sc = Math.min((w - 2 * pad) / spanX, (h - 2 * pad) / spanY);
    const ox = w / 2 - ((minx + maxx) / 2) * sc, oy = h / 2 + ((miny + maxy) / 2) * sc, X = (v) => ox + v * sc, Y = (v) => oy - v * sc;
    x.strokeStyle = "rgba(212,175,106,.35)"; x.lineWidth = 1.5; x.beginPath(); P.forEach((p, i) => (i ? x.lineTo(X(p.x), Y(p.y)) : x.moveTo(X(p.x), Y(p.y)))); x.stroke();
    P.forEach((p, i) => { x.beginPath(); x.arc(X(p.x), Y(p.y), 6, 0, 7); x.fillStyle = Sky.cnCol(p.v); x.fill(); x.strokeStyle = "#0b0d12"; x.lineWidth = 1.5; x.stroke(); if (i === 0) { x.fillStyle = "#ece8de"; x.fillText("S", X(p.x), Y(p.y) - 14); } });
    const last = P[P.length - 1]; x.beginPath(); x.arc(X(last.x), Y(last.y), 10, 0, 7); x.strokeStyle = "#f2d9a0"; x.lineWidth = 2; x.stroke();
    // scale bar
    const nice = [5, 10, 20, 50, 100, 200, 500].find((n) => n * sc >= 50) || 500; x.strokeStyle = "#8c8878"; x.lineWidth = 2; x.beginPath(); x.moveTo(14, h - 16); x.lineTo(14 + nice * sc, h - 16); x.stroke(); x.fillStyle = "#8c8878"; x.textAlign = "left"; x.fillText(nice + " מ׳", 14, h - 26);
    x.textAlign = "center"; x.fillText("N ↑", w - 24, 18);
    const g = Sky.gradient(pts);
    if (g.ok) {
      const cx = w / 2, cy = h / 2, a = g.upBearing * D2R, L = 46; x.strokeStyle = "#52d6a2"; x.lineWidth = 3; x.beginPath(); x.moveTo(cx, cy); x.lineTo(cx + L * Math.sin(a), cy - L * Math.cos(a)); x.stroke();
      x.beginPath(); x.arc(cx + L * Math.sin(a), cy - L * Math.cos(a), 5, 0, 7); x.fillStyle = "#52d6a2"; x.fill(); x.fillStyle = "#52d6a2"; x.fillText("חזק יותר", cx + (L + 28) * Math.sin(a), cy - (L + 28) * Math.cos(a));
      $("#svText").innerHTML = `${pts.length} נקודות · העוצמה גדלה לכיוון <b>${Sky.compass(g.upBearing)}</b> (${Math.round(g.upBearing)}°) ויורדת לכיוון <b>${Sky.compass(g.downBearing)}</b>, בערך ${f1(g.slope, 1)} dB ל-100 מ׳ (ביטחון ${Math.round(g.r2 * 100)}%). אינדיקציה בלבד.`;
    } else $("#svText").textContent = `${pts.length} נקודות · ${g.reason}.`;
  }
  $("#svBtn").onclick = () => {
    if (!Survey.on) {
      Survey.on = true; Survey.view = null; Survey.pts = []; Survey.last = 0; Sens.start("survey"); Native.keepAwake(true);
      $("#svBtn").textContent = "⏹ עצור ושמור"; drawMap();
    } else {
      Survey.on = false; Sens.stop("survey"); if (!Live.on) Native.keepAwake(false); $("#svBtn").textContent = "▶ התחל סקר";
      if (Survey.pts.length >= 3) {
        const step = Math.max(1, Math.ceil(Survey.pts.length / 500)), all = LS.get("surveys", []);
        all.unshift({ id: Date.now(), pts: Survey.pts.filter((_, i) => i % step === 0) }); LS.set("surveys", all.slice(0, 5)); UI.toast("הסקר נשמר");
      }
      renderSaved();
    }
  };
  function renderSaved() {
    const all = LS.get("surveys", []);
    $("#svSaved").innerHTML = all.length ? '<div class="hint" style="margin-bottom:6px">סקרים שמורים</div>' + all.map((s) => `<div class="svrow"><span>${fD(s.id)} · ${s.pts.length} נק׳ · ${f1(s.pts.reduce((a, p) => a + (p.cn0 || 0), 0) / s.pts.length)} dB-Hz</span><span><button data-a="open" data-id="${s.id}">פתח</button> <button data-a="gpx" data-id="${s.id}">GPX</button> <button data-a="kml" data-id="${s.id}">KML</button> <button data-a="del" data-id="${s.id}">✕</button></span></div>`).join("") : "";
    $$("#svSaved button").forEach((b) => (b.onclick = () => {
      const all2 = LS.get("surveys", []), s = all2.find((x) => String(x.id) === b.dataset.id); if (!s) return;
      if (b.dataset.a === "open") { Survey.view = s.pts; drawMap(); }
      else if (b.dataset.a === "gpx") UI.dl("haniajam-survey-" + s.id + ".gpx", Sky.gpx("HaniaJam survey " + fD(s.id), s.pts), "application/gpx+xml");
      else if (b.dataset.a === "kml") UI.dl("haniajam-survey-" + s.id + ".kml", Sky.kml("HaniaJam survey " + fD(s.id), s.pts), "application/vnd.google-earth.kml+xml");
      else { LS.set("surveys", all2.filter((x) => x !== s)); if (Survey.view === s.pts) Survey.view = null; renderSaved(); drawMap(); }
    }));
  }

  /* ================================================================= guard */
  const Guard = { on: false, timer: null, mins: 10, last: null, running: false };
  function paintGuard(msg) {
    $("#guardSw").classList.toggle("on", Guard.on);
    const l = Guard.last;
    $("#guardInfo").textContent = msg || (Guard.on ? (l ? `בדיקה אחרונה ${fT(l.t)}: ${l.title}. הבאה בעוד עד ${Guard.mins} דק׳.` : "מתחיל…") : "");
  }
  function guardRun() {
    if (Guard.running) return;
    Guard.running = true;
    const started = C.startCheck("quick", {
      progress: (p) => paintGuard("בודק… " + Math.round(p.fraction * 100) + "%"),
      done: (id, rep) => { Guard.running = false; guardResult(rep); },
      cancelled: () => { Guard.running = false; paintGuard(); },
    }, { silent: true, tag: "guard" });
    if (!started) Guard.running = false;
  }
  function guardResult(rep) {
    const prev = Guard.last, bad = rep.level === "warn" || rep.level === "high", wasBad = prev && (prev.level === "warn" || prev.level === "high");
    Guard.last = { level: rep.level, kind: rep.kind, t: Date.now(), title: rep.title };
    if (bad && (!wasBad || prev.kind !== rep.kind)) {
      const ev = LS.get("events", []); ev.unshift({ t: Date.now(), kind: rep.kind, level: rep.level, title: rep.title, reasons: rep.reasons.filter((x) => x.kind !== "info").map((x) => x.text), jam: rep.jam, spoof: rep.spoof }); LS.set("events", ev.slice(0, 100));
      UI.alarm(rep);
    } else if (!bad && wasBad) { Native.notify("HaniaJam · חזר לתקין", rep.title, "chime"); UI.toast("מצב שמירה: חזר לתקין"); }
    paintGuard();
  }
  function guardStart() {
    Guard.on = true; Guard.mins = Number($("#guardInt").value) || 10; LS.set("guard", { on: true, mins: Guard.mins });
    Native.watchService(true, "מצב שמירה פעיל · בדיקה כל " + Guard.mins + " דק׳");
    clearInterval(Guard.timer); Guard.timer = setInterval(guardRun, Guard.mins * 60000); guardRun(); paintGuard();
  }
  function guardStop() { Guard.on = false; clearInterval(Guard.timer); LS.set("guard", { on: false, mins: Guard.mins }); Native.watchService(false); paintGuard(); }
  $("#guardSw").onclick = () => (Guard.on ? guardStop() : guardStart());
  $("#guardInt").onchange = () => { if (Guard.on) guardStart(); else LS.set("guard", { on: false, mins: Number($("#guardInt").value) }); };
  { const g = LS.get("guard", null); if (g) { $("#guardInt").value = String(g.mins || 10); if (g.on) setTimeout(guardStart, 2500); } }

  /* ============================================================= share card */
  function wrap(x, text, maxW) {
    const words = String(text).split(/\s+/), lines = []; let cur = "";
    for (const wd of words) { const t = cur ? cur + " " + wd : wd; if (x.measureText(t).width > maxW && cur) { lines.push(cur); cur = wd; } else cur = t; }
    if (cur) lines.push(cur); return lines;
  }
  function makeCard(r) {
    const W = 1080, H = 1350, cv = document.createElement("canvas"); cv.width = W; cv.height = H; const x = cv.getContext("2d");
    const lvl = r.level === "ok" ? "#52d6a2" : r.level === "high" ? (r.kind === "spoof" ? "#b48cff" : "#ef5a50") : r.level === "warn" || r.level === "note" ? "#e8bb4c" : "#8c8878";
    const bg = x.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, "#10131a"); bg.addColorStop(1, "#06070a"); x.fillStyle = bg; x.fillRect(0, 0, W, H);
    const gl = x.createRadialGradient(W * 0.85, 0, 0, W * 0.85, 0, 700); gl.addColorStop(0, "rgba(212,175,106,.22)"); gl.addColorStop(1, "rgba(212,175,106,0)"); x.fillStyle = gl; x.fillRect(0, 0, W, H);
    x.strokeStyle = "rgba(212,175,106,.35)"; x.lineWidth = 2; x.strokeRect(30, 30, W - 60, H - 60);
    x.direction = "rtl"; x.textBaseline = "alphabetic";
    x.fillStyle = "#d4af6a"; x.font = "700 46px sans-serif"; x.textAlign = "right"; x.fillText("HANIAJAM", W - 80, 120);
    x.fillStyle = "#8c8878"; x.font = "30px sans-serif"; x.textAlign = "left"; x.fillText(fD(r.ts_end), 80, 120);
    x.textAlign = "right"; x.fillStyle = lvl; x.font = "800 66px sans-serif";
    wrap(x, r.title, W - 160).slice(0, 2).forEach((l, i) => x.fillText(l, W - 80, 230 + i * 78));
    const rings = [[r.jam, "ודאות שיבוש", r.jam >= 60 ? "#ef5a50" : r.jam >= 30 ? "#e8bb4c" : "#52d6a2"], [r.spoof, "ודאות הטעיה", r.spoof >= 30 ? "#b48cff" : "#52d6a2"], [r.quality.score, r.quality.src === "cn0" ? "עוצמת אות" : "איכות קליטה", r.quality.score >= 65 ? "#52d6a2" : r.quality.score >= 40 ? "#e8bb4c" : "#ef5a50"]];
    rings.forEach(([v, lab, col], i) => {
      const cx = 800 - i * 260, cy = 470, R = 100; x.lineWidth = 22; x.strokeStyle = "rgba(255,255,255,.08)"; x.beginPath(); x.arc(cx, cy, R, 0, 7); x.stroke();
      x.strokeStyle = col; x.lineCap = "round"; x.beginPath(); x.arc(cx, cy, R, -Math.PI / 2, -Math.PI / 2 + (v / 100) * 2 * Math.PI); x.stroke();
      x.textAlign = "center"; x.fillStyle = "#ece8de"; x.font = "300 56px monospace"; x.fillText(v + "%", cx, cy + 20); x.fillStyle = "#8c8878"; x.font = "28px sans-serif"; x.fillText(lab, cx, cy + R + 50);
      if (i === 2 && r.quality.src === "cn0") { x.fillStyle = col; x.font = "700 28px sans-serif"; x.fillText(`${f1(r.quality.cn0)} dB-Hz · ${r.quality.label}`, cx, cy + R + 84); }
    });
    x.textAlign = "right"; x.fillStyle = "#cfcabb"; x.font = "34px sans-serif";
    wrap(x, r.summary, W - 160).slice(0, 5).forEach((l, i) => x.fillText(l, W - 80, 720 + i * 48));
    const sats = r.stats && r.stats.sats;
    const topReasons = r.reasons.filter((q) => q.kind !== "info").slice(0, 2);
    if (sats && sats.sky && sats.sky.length) { x.direction = "ltr"; Sky.paintSky(x, 290, 1060, 165, sats.sky, { letters: true, dot: 15, font: 17 }); x.direction = "rtl"; }
    x.textAlign = "right"; x.fillStyle = "#ece8de"; x.font = "30px sans-serif";
    const tx = sats && sats.sky ? 1000 : W - 80, tw = sats && sats.sky ? 400 : W - 160;
    topReasons.forEach((q, i) => wrap(x, "• " + q.text, tw).slice(0, 4).forEach((l, j) => x.fillText(l, tx, 1010 + i * 170 + j * 40)));
    x.textAlign = "center"; x.fillStyle = "#8c8878"; x.font = "28px sans-serif"; x.fillText("jam.hania360.com · אינדיקציה בלבד", W / 2, H - 55);
    return cv;
  }
  async function shareCard(r) {
    const cv = makeCard(r), name = "haniajam-" + r.id + ".png";
    if (Native.available) { if (Native.shareImage(name, cv.toDataURL("image/png").split(",")[1])) return; UI.toast("עדכנו את האפליקציה לשיתוף תמונה"); return; }
    const blob = await new Promise((res) => cv.toBlob(res, "image/png")), file = new File([blob], name, { type: "image/png" });
    try { if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: "HaniaJam" }); return; } } catch (e) { if (e && e.name === "AbortError") return; }
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  }
  $("#sheetImg").onclick = () => { const r = UI.current(); if (r) shareCard(r); };

  /* ======================================================== wiring + actions */
  Sens.on((t) => {
    if (t !== "native") return;
    const g = latest(); renderMini(g); surveyTick(g);
    if ($("#v-sky").classList.contains("on")) render(g);
  });
  window.addEventListener("resize", () => { renderMini(latest()); if ($("#v-sky").classList.contains("on")) { render(latest()); if (Live.mode === "survey") drawMap(); } });
  window.__jamAction = (a) => { if (a === "quick" || a === "deep") { UI.tab("home"); UI.runCheck(a); } else if (a === "sky") UI.tab("sky"); };
  renderMini(null);
  window.JamLive = { show, Live, Survey, Guard, makeCard };
})();
