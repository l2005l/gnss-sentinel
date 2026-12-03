/* HaniaJam - phone app UI */
(function () {
  "use strict";
  const C = window.JamCore, { APP_VERSION, Updates, Native, Sens, monitor, Reports, LS, esc, f1, fD, fT } = C;
  const lblCls = (l) => (/מאוד/.test(l) ? "bad" : /חזקה|מצוינת|טובה/.test(l) ? "ok" : "warn");
  const $ = (s) => document.querySelector(s), $$ = (s) => [...document.querySelectorAll(s)];
  const LVL = { ok: ["תקין", "ok"], weak: ["קליטה חלשה", "warn"], note: ["סימן קל", "warn"], warn: ["חשד", "warn"], high: ["ממצא חמור", "bad"], nodata: ["אין נתונים", "idle"] };
  let snd = LS.get("snd", true), wake = null, profile = "deep", curReport = null;

  /* ---------------------------------------------------------------- tabs */
  function tab(name) {
    $$(".view").forEach((v) => v.classList.toggle("on", v.id === "v-" + name));
    $$("nav button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
    if (name === "log") renderLog();
    if (name === "sky" && window.JamLive) window.JamLive.show();
    window.scrollTo(0, 0);
  }
  $$("nav button").forEach((b) => (b.onclick = () => tab(b.dataset.tab)));

  /* -------------------------------------------------------- install prompt */
  let deferred = null;
  const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
  function showInstall() {
    if (standalone() || Native.available || LS.get("installDismissed", 0) > Date.now()) return;
    const android = /android/i.test(navigator.userAgent);
    $("#install").classList.add("on");
    $("#apkBtn").style.display = isIOS ? "none" : "";
    $("#apkBtn").textContent = android ? "⬇ הורדה לטלפון (APK)" : "⬇ הורדת האפליקציה לאנדרואיד (APK)";
    $("#installBtn").style.display = deferred ? "inline-block" : "none";
    $("#installTxt").textContent = isIOS ? "באייפון: לחצו על כפתור השיתוף ואז 'הוסף למסך הבית'."
      : "לחצו על הכפתור, ואחרי ההורדה פתחו את הקובץ והתירו התקנה. באפליקציה מקבלים גם עוצמת לוויינים והגבר המקלט (AGC).";
  }
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferred = e; showInstall(); });
  window.addEventListener("appinstalled", () => { $("#install").classList.remove("on"); deferred = null; });
  $("#installBtn").onclick = async () => { if (!deferred) return; deferred.prompt(); try { await deferred.userChoice; } catch (e) {} deferred = null; $("#install").classList.remove("on"); };
  $("#installX").onclick = () => { LS.set("installDismissed", Date.now() + 3 * 864e5); $("#install").classList.remove("on"); };
  setTimeout(showInstall, 1200);

  /* ------------------------------------------------------------- wake lock */
  async function setWake(on) { Native.keepAwake(on); try { if (on && "wakeLock" in navigator) wake = await navigator.wakeLock.request("screen"); else if (wake) { await wake.release(); wake = null; } } catch (e) {} }
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { if (monitor.on || checking) setWake(true); Native.catchUp(); } });

  /* ---------------------------------------------------------------- sound + alarm */
  let sndMode = LS.get("sndMode", "classic");
  if (!["classic", "chime", "voice"].includes(sndMode)) sndMode = "classic";
  let actx = null;
  const audio = () => { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === "suspended") actx.resume(); return actx; };
  function tone(f, t0, dur, type, vol) {
    const a = audio(), o = a.createOscillator(), g = a.createGain(); o.type = type; o.frequency.value = f; o.connect(g); g.connect(a.destination);
    const t = a.currentTime + t0; g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.015); g.gain.exponentialRampToValueAtTime(0.0001, t + dur); o.start(t); o.stop(t + dur + 0.05);
  }
  // the double beep of the first Sentinel app (880 / 660 Hz square), twice
  const classic = () => [0, 0.62].forEach((b) => { tone(880, b, 0.24, "square", 0.3); tone(660, b + 0.28, 0.24, "square", 0.3); });
  // soft rising jingle (E5 G#5 B5 E6), twice
  const chime = () => [0, 1.05].forEach((b, k) => [659.25, 830.61, 987.77, 1318.5].forEach((f, j) => { const v = k ? 0.16 : 0.22; tone(f, b + j * 0.14, 0.9, "sine", v); tone(f * 2, b + j * 0.14, 0.5, "sine", v * 0.35); }));
  function speakText(t) { if (Native.available) Native.speak(t); else try { speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(t); u.lang = "he-IL"; speechSynthesis.speak(u); } catch (e) {} }
  const SAY = { jam: "HaniaJam. חשד לשיבוש GPS", spoof: "HaniaJam. חשד להטעיית GPS", both: "HaniaJam. חשד לשיבוש והטעיית GPS" };
  function playAlert(kind, force) {
    if (!snd && !force) return;
    try {
      if (sndMode === "voice") speakText(SAY[kind] || SAY.jam); else if (sndMode === "chime") chime(); else classic();
      if (navigator.vibrate) navigator.vibrate([220, 120, 220, 120, 360]);
    } catch (e) {}
  }
  const playDone = () => { if (!snd) return; try { tone(784, 0, 0.35, "sine", 0.18); tone(1046.5, 0.16, 0.5, "sine", 0.18); } catch (e) {} }; // soft "check finished"
  function alarm(r) {
    const text = (r.reasons.find((x) => x.kind !== "info") || {}).text || "";
    $("#alarm").classList.add("on"); $("#alarmTxt").textContent = r.title;
    if (document.hidden) Native.notify("⚠ " + r.title, text, sndMode === "chime" ? "chime" : "classic"); // background: the notification carries the sound
    else playAlert(r.kind);
    try { if (!Native.available && "Notification" in window && Notification.permission === "granted") new Notification("⚠ " + r.title, { body: text, icon: "jam-icon-192.png", tag: "jam" }); } catch (e) {}
  }
  $("#alarmX").onclick = () => $("#alarm").classList.remove("on");
  function paintSnd() { $("#sndBtn").classList.toggle("on", snd); $("#sndTxt").textContent = snd ? "צליל + רטט: פעיל" : "צליל + רטט: כבוי"; }
  $("#sndBtn").onclick = () => { snd = !snd; LS.set("snd", snd); paintSnd(); if (snd) playAlert("jam"); };
  $("#sndMode").value = sndMode;
  $("#sndMode").onchange = (e) => { sndMode = e.target.value; LS.set("sndMode", sndMode); playAlert("jam", true); };
  $("#sndTest").onclick = () => playAlert("jam", true);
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
    $("#ringLbl").textContent = last ? last.quality.label : "מוכן";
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
    if (!C.startCheck(profile, {
      progress: (p) => {
        setRing(Math.round(p.fraction * 100), "#d4af6a"); $("#ringPct").textContent = Math.round(p.fraction * 100) + "%"; $("#ringLbl").textContent = Math.max(0, Math.round(p.secs - p.elapsed)) + " שנ׳";
        $("#heroSub").textContent = "מדידות: " + p.samples + (p.acc != null ? " · דיוק נוכחי: " + Math.round(p.acc) + " מ׳" : " · ממתין למיקום…") + (p.errors ? " · שגיאות: " + p.errors : "");
      },
      done: (id, rep) => { endCheck(); paintHero(); if (rep.level === "warn" || rep.level === "high") playAlert(rep.kind || "jam"); else playDone(); openReport(id); },
      cancelled: () => { endCheck(); paintHero(); },
    })) { endCheck(); paintHero(); toast("בדיקה כבר רצה"); }
  };
  $("#cancelBtn").onclick = () => C.cancelCheck();
  function endCheck() { checking = false; if (!monitor.on) setWake(false); $("#startBtn").style.display = ""; $("#cancelBtn").style.display = "none"; $("#seg").style.display = ""; }
  $("#openLast").onclick = () => { const l = Reports.list()[0]; if (l) openReport(l.id); };

  /* -------------------------------------------------------- home: monitor */
  $("#monSw").onclick = async () => {
    if (monitor.on) { monitor.stop(); Native.watchService(false); setWake(false); return; }
    try { if (typeof DeviceMotionEvent !== "undefined" && DeviceMotionEvent.requestPermission) await DeviceMotionEvent.requestPermission(); } catch (e) {}
    try { if ("Notification" in window && Notification.permission === "default") Notification.requestPermission(); } catch (e) {}
    setWake(true); Native.watchService(true, "מעקב שיבוש והטעיית GPS פעיל");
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
  function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.add("on"); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("on"), 3200); }
  // save/share a small file: in the Android app it opens the system share sheet (WhatsApp, Drive, mail...); in a browser it downloads
  async function dl(name, text, type) {
    if (Native.shareFile(name, type, text)) return;
    if (Native.available) { try { await navigator.clipboard.writeText(text); toast("הקובץ הועתק ללוח (עדכנו את האפליקציה לשיתוף קובץ)"); } catch (e) { toast("עדכנו את האפליקציה כדי לשתף קבצים"); } return; }
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  }
  $("#expCsv").onclick = () => {
    const q = (s) => '"' + String(s ?? "").replace(/"/g, '""') + '"', rows = [["time", "type", "level", "title", "jam", "spoof", "quality", "details"]];
    Reports.list().forEach((r) => rows.push([new Date(r.ts_end).toISOString(), "report", r.level, r.title, r.jam, r.spoof, r.quality.score, r.reasons.filter((x) => x.kind !== "info").map((x) => x.text).join(" | ")]));
    LS.get("events", []).forEach((e) => rows.push([new Date(e.t).toISOString(), "watch", e.level, e.title, e.jam, e.spoof, "", e.reasons.join(" | ")]));
    dl("haniajam-log.csv", "﻿" + rows.map((r) => r.map(q).join(",")).join("\n"), "text/csv");
  };
  $("#expJson").onclick = () => dl("haniajam-reports.json", JSON.stringify({ reports: Reports.list(), events: LS.get("events", []) }, null, 2), "application/json");
  $("#clrLog").onclick = () => { if (confirm("למחוק את כל הדוחות והאירועים מהטלפון?")) { LS.set("reports", []); LS.set("events", []); renderLog(); paintHero(); } };

  /* ---------------------------------------------------------------- report */
  const ring = (p, col, l, s, wl) => `<div class="rp-g"><div class="ring" style="--p:${p};--c:${col}"><b>${p}%</b></div><label>${l}</label>${wl ? `<small class="lbl ${lblCls(wl)}">${esc(wl)}${r_note ? " · " + esc(r_note) : ""}</small>` : ""}${s ? `<small>${esc(s)}</small>` : ""}</div>`;
  let r_note = "";
  const colJ = (p) => (p >= 60 ? "#ef5a50" : p >= 30 ? "#e8bb4c" : "#52d6a2");
  const ICON = { pass: "✓", warn: "!", fail: "✗", na: "–" };
  function renderReport(el, r) {
    const cls = r.level === "ok" ? "ok" : r.level === "high" ? (r.kind === "spoof" ? "spoof" : "bad") : r.level === "warn" || r.level === "note" ? "warn" : r.level === "weak" ? "weak" : "nodata";
    const s = r.stats || {};
    r_note = r.quality.note || "";
    let h = `<div class="rp ${cls}"><div class="rp-head"><div style="flex:1;min-width:220px"><h1>${esc(r.title)}</h1><div class="rp-meta">דוח #${r.id} · ${fD(r.ts_end)} · ${esc(r.profile_label)} · ${r.duration_s} שניות · ${r.samples} מדידות מיקום</div></div></div>`;
    h += `<div class="rp-gauges">${ring(r.jam, colJ(r.jam), "ודאות שיבוש")}${ring(r.spoof, r.spoof >= 30 ? "#b48cff" : "#52d6a2", "ודאות הטעיה")}${ring(r.quality.score, r.quality.score >= 65 ? "#52d6a2" : r.quality.score >= 40 ? "#e8bb4c" : "#ef5a50", r.quality.src === "cn0" ? "עוצמת אות (C/N0)" : "איכות קליטה", r.quality.src === "cn0" ? f1(r.quality.cn0) + " dB-Hz" : "", r.quality.label)}</div>`;
    h += `<div class="rp-summary">${esc(r.summary)}</div><h3>מה זוהה ולמה</h3>`;
    h += r.reasons.length ? `<ul class="rp-reasons">` + r.reasons.map((x) => `<li class="${x.kind === "spoof" ? "spoof" : x.sev}"><span class="s"></span><span>${esc(x.text)}</span><span class="sh">${x.kind === "info" ? "הערה" : (x.event ? "אירוע" : "ב-" + x.share + "%") + " · " + x.pts + " נק׳"}</span></li>`).join("") + `</ul>` : `<div class="rp-empty">✓ כל הבדיקות שהיו זמינות עברו: לא נמצא אף סימן לשיבוש או להטעיה.</div>`;
    h += `<h3>מיקום וקליטה</h3><div class="rp-kpis">`;
    const k = (l, v) => (h += `<div class="rp-kpi"><label>${l}</label><b>${v}</b></div>`);
    k("דיוק חציוני", s.acc_med != null ? Math.round(s.acc_med) + " מ׳" : "—"); k("דיוק (90%)", s.acc_p90 != null ? Math.round(s.acc_p90) + " מ׳" : "—");
    k("מהירות", s.speed_med != null ? f1(s.speed_med * 3.6, 0) + " קמ״ש" : "—"); k("גובה", s.alt_med != null ? Math.round(s.alt_med) + " מ׳" : "—");
    k("סטיית שעה", s.time_offset_s != null ? f1(s.time_offset_s) + " ש׳" : "—"); k("פער מרשת", s.net && s.net.median_km != null ? f1(s.net.median_km) + " ק״מ" : "—");
    k("הטלפון נייח", s.motion && s.motion.supported ? Math.round(s.motion.stillShare * 100) + "%" : "—"); k("זמן בלי מיקום", (s.gaps_s || 0) + " שנ׳");
    h += `</div><canvas id="rpCanvas" style="margin-top:10px"></canvas>`;
    if (s.sats) h += satSection(s.sats, r.quality);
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
    if (s.sats) { drawSky($("#rpSky"), s.sats.sky); drawSeries($("#rpCn0"), s.sats.series, s.sats.base); drawSectors($("#rpSec"), s.sats.sectors); }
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

  function satSection(a, q) {
    const k = (l, v) => `<div class="rp-kpi"><label>${l}</label><b>${v}</b></div>`;
    const agc = a.agc_info === "none" ? "לא מדווח" : a.agc_info === "constant" ? "קבוע (לא אמין)" : a.agc.map((x) => f1(x.med) + " dB").join(" · ");
    let h = `<h3>לוויינים ועוצמת אות (מהאפליקציה)</h3><div class="rp-kpis">` +
      k("לוויינים (בשימוש/נראים)", `${a.used ?? "—"}/${a.vis ?? "—"}`) + `<div class="rp-kpi"><label>C/N0 חציוני</label><b>${f1(a.cn0_med)} dB-Hz</b><span class="lblw ${lblCls(q.label)}">${esc(q.label)}${q.note ? " · " + esc(q.note) : ""}</span></div>` + k("טווח C/N0", f1(a.cn0_min) + "–" + f1(a.cn0_max)) +
      k("קו בסיס C/N0", a.base ? f1(a.base, 0) : "—") + k("סטיית תקן עוצמות", a.std_med != null ? f1(a.std_med) + " dB" : "—") +
      k("תדרים", Object.keys(a.bands).length ? Object.entries(a.bands).map(([b, n]) => b + "×" + n).join(" · ") : "—") + k("AGC", agc) +
      (a.dop ? `<div class="rp-kpi"><label>גיאומטריה (PDOP)</label><b>${f1(a.dop.pdop)}</b><span class="lblw ${a.dop.pdop < 3 ? "ok" : a.dop.pdop < 5 ? "warn" : "bad"}">${window.JamSky.dopWord(a.dop.pdop)}</span></div>` : "") +
      (a.expected && a.expected.match_pct != null ? `<div class="rp-kpi"><label>שמיים צפויים (תואם)</label><b>${a.expected.match_pct}%</b><span class="lblw ${a.expected.match_pct >= 85 ? "ok" : "bad"}">${a.expected.checked} בדיקות</span></div>` : "") +
      (a.baro ? `<div class="rp-kpi"><label>לחץ אוויר</label><b>${f1(a.baro.hpa)} hPa</b><span class="lblw">שינוי גובה: ברומטר ${a.baro.baro_delta >= 0 ? "+" : ""}${f1(a.baro.baro_delta)} מ׳ · GPS ${a.baro.gps_delta >= 0 ? "+" : ""}${Math.round(a.baro.gps_delta)} מ׳</span></div>` : "") +
      (a.place && a.place.base ? `<div class="rp-kpi"><label>הרגיל במקום הזה</label><b>${f1(a.place.base)} dB-Hz</b><span class="lblw">${a.place.n} בדיקות</span></div>` : "") + `</div>`;
    h += `<div class="tw"><table><tr><th>קבוצת לוויינים</th><th>במעקב (ממוצע)</th><th>C/N0 ממוצע</th></tr>` + a.constellations.map((c) => `<tr><td>${esc(c.name)}</td><td>${f1(c.tracked)}</td><td>${f1(c.cn0)}</td></tr>`).join("") + `</table></div>`;
    h += `<div class="rp-grid2" style="margin-top:12px"><div><div class="rp-meta">מפת שמיים (צבע = עוצמה)</div><canvas id="rpSky" style="height:230px"></canvas></div><div><div class="rp-meta">C/N0 ממוצע לאורך הבדיקה</div><canvas id="rpCn0" style="height:230px"></canvas></div></div>`;
    if (a.sectors) h += `<div class="rp-grid2" style="margin-top:12px"><div><div class="rp-meta">עוצמה לפי כיוון בשמיים (שארית מעבר לגובה)</div><canvas id="rpSec" style="height:230px"></canvas></div><div class="rp-meta" style="padding-top:18px">${a.sectors.worst ? `החלש ביותר: <b>${window.JamSky.compass(a.sectors.worst.center)}</b> (${f1(a.sectors.worst.resid, 0)} dB, ${a.sectors.worst.n} לוויינים). ${a.sectors.worst.kind === "interference" ? "משפיע גם על לוויינים גבוהים: אפשרי מקור הפרעה בכיוון הזה." : "בעיקר לוויינים נמוכים: כנראה חסימה של בניין או נוף."} אינדיקציה בלבד, לא מדידת כיוון.` : "העוצמה אחידה בכל הכיוונים: אין כיוון חריג."}</div></div>`;
    return h;
  }
  function drawSectors(c, sec) {
    if (!c || !sec) return; const dpr = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight; c.width = w * dpr; c.height = h * dpr;
    const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); const cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2 - 18, r0 = R * 0.38;
    x.font = "10px monospace"; x.textAlign = "center"; x.textBaseline = "middle";
    sec.sectors.forEach((s) => {
      const a0 = (s.center - 22.5 - 90) * Math.PI / 180, a1 = (s.center + 22.5 - 90) * Math.PI / 180, r = s.resid;
      const col = s.n < 2 || r == null ? "#3a3830" : r > -2 ? "#52d6a2" : r > -6 ? "#e8bb4c" : "#ef5a50";
      x.beginPath(); x.arc(cx, cy, R, a0, a1); x.arc(cx, cy, r0, a1, a0, true); x.closePath(); x.fillStyle = col + "55"; x.fill(); x.strokeStyle = col; x.lineWidth = 1.5; x.stroke();
      const am = s.center * Math.PI / 180, rm = (R + r0) / 2; x.fillStyle = "#ece8de"; x.fillText(s.n >= 2 && r != null ? (r > 0 ? "+" : "") + f1(r, 0) : "–", cx + rm * Math.sin(am), cy - rm * Math.cos(am));
      x.fillStyle = "#8c8878"; x.fillText(["N", "NE", "E", "SE", "S", "SW", "W", "NW"][s.idx], cx + (R + 10) * Math.sin(am), cy - (R + 10) * Math.cos(am));
    });
  }
  const cnCol = (v) => (v <= 0 ? "#4a4840" : v < 20 ? "#ef5a50" : v < 30 ? "#e8bb4c" : v < 40 ? "#52d6a2" : "#b48cff");
  function drawSky(c, sats) {
    if (!c) return; const dpr = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight; c.width = w * dpr; c.height = h * dpr;
    const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); const cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2 - 12;
    x.strokeStyle = "rgba(128,128,128,.3)"; [1, 0.667, 0.333].forEach((f) => { x.beginPath(); x.arc(cx, cy, R * f, 0, 7); x.stroke(); });
    x.beginPath(); x.moveTo(cx - R, cy); x.lineTo(cx + R, cy); x.moveTo(cx, cy - R); x.lineTo(cx, cy + R); x.stroke();
    x.font = "9px monospace"; x.textAlign = "center"; x.textBaseline = "middle"; x.fillStyle = "#8c8878"; x.fillText("N", cx, cy - R - 1);
    (sats || []).forEach((s) => { const r = (R * (90 - Math.max(0, s.el))) / 90, a = (s.az * Math.PI) / 180, px = cx + r * Math.sin(a), py = cy - r * Math.cos(a), col = cnCol(s.cn0);
      x.beginPath(); x.arc(px, py, s.u ? 8 : 6, 0, 7); x.fillStyle = col + "44"; x.fill(); x.strokeStyle = col; x.lineWidth = s.u ? 1.8 : 1; x.stroke(); x.fillStyle = "#ece8de"; x.fillText(s.id, px, py + 0.5); });
  }
  function drawSeries(c, ser, base) {
    const s = (ser || []).filter((a) => a[1] != null); if (!c || s.length < 2) { if (c) c.style.display = "none"; return; }
    const dpr = devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight; c.width = w * dpr; c.height = h * dpr;
    const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.font = "10px monospace";
    const L = 28, R = 6, T = 8, B = 14, pw = w - L - R, ph = h - T - B, mx = Math.max(45, ...s.map((a) => a[1])) + 2, t1 = s[s.length - 1][0] || 1;
    const X = (t) => L + (t / t1) * pw, Y = (v) => T + (1 - v / mx) * ph;
    x.strokeStyle = "rgba(128,128,128,.25)"; x.fillStyle = "#8c8878"; x.textAlign = "right";
    for (let v = 0; v <= mx; v += 10) { x.beginPath(); x.moveTo(L, Y(v)); x.lineTo(w - R, Y(v)); x.stroke(); x.fillText(v, L - 3, Y(v) + 3); }
    if (base) { x.strokeStyle = "rgba(82,214,162,.6)"; x.setLineDash([4, 3]); x.beginPath(); x.moveTo(L, Y(base)); x.lineTo(w - R, Y(base)); x.stroke(); x.setLineDash([]); }
    x.strokeStyle = "#d4af6a"; x.lineWidth = 1.6; x.beginPath(); s.forEach((a, i) => (i ? x.lineTo(X(a[0]), Y(a[1])) : x.moveTo(X(a[0]), Y(a[1])))); x.stroke();
  }
  function openReport(id) {
    const r = Reports.get(id); if (!r) return; curReport = r;
    $("#sheet").classList.add("on"); document.body.style.overflow = "hidden"; renderReport($("#sheetBody"), r); $("#sheet").scrollTop = 0;
  }
  function closeReport() { $("#sheet").classList.remove("on"); document.body.style.overflow = ""; }
  $("#sheetX").onclick = closeReport;
  $("#sheetPrint").onclick = () => { if (!curReport) return; if (!Native.printPage("HaniaJam-" + curReport.id)) { if (Native.available) toast("עדכנו את האפליקציה להדפסה / שמירה כ-PDF"); else window.print(); } };
  $("#sheetJson").onclick = () => curReport && dl("haniajam-report-" + curReport.id + ".json", JSON.stringify(curReport, null, 2), "application/json");
  function shareTextOf(r) {
    const top = r.reasons.filter((x) => x.kind !== "info").slice(0, 3).map((x) => "• " + x.text).join("\n");
    return `HaniaJam · ${r.title}\n${fD(r.ts_end)}\nשיבוש ${r.jam}% · הטעיה ${r.spoof}% · ` + (r.quality.src === "cn0" ? `עוצמת אות ${f1(r.quality.cn0)} dB-Hz (${r.quality.label})` : `איכות קליטה ${r.quality.label}`) + (top ? "\n" + top : "") + "\nhttps://jam.hania360.com";
  }
  $("#sheetShare").onclick = async () => {
    if (!curReport) return; const text = shareTextOf(curReport), title = "דוח HaniaJam";
    if (Native.shareText(title, text)) return;
    try { if (navigator.share) { await navigator.share({ title, text }); return; } } catch (e) { if (e && e.name === "AbortError") return; }
    try { await navigator.clipboard.writeText(text); toast(Native.available ? "הדוח הועתק. הדביקו אותו בוואטסאפ (עדכנו את האפליקציה לחלון שיתוף)" : "הדוח הועתק. הדביקו אותו באפליקציה שבחרתם"); } catch (e) { toast("לא ניתן לשתף"); }
  };

  function paintBadge() {
    const b = $("#natBadge"); if (!Native.available) { b.style.display = "none"; return; }
    const info = Native.info || Native.loadInfo(), ok = info && info.permission;
    b.style.display = ""; b.className = "badge " + (ok ? "ok" : "warn");
    b.textContent = ok ? "📡 מצב אפליקציה · נתוני לוויינים ו-AGC פעילים · ברומטר: " + (info.baro === true ? "קיים" : info.baro === false ? "אין בטלפון" : "לא ידוע (עדכנו אפליקציה)") : "📡 מצב אפליקציה · אשרו הרשאת מיקום מדויק כדי לקבל נתוני לוויינים";
  }
  Sens.on((t) => { if (t === "perm") paintBadge(); });
  paintBadge();

  /* ------------------------------------------------------------- updates */
  let pendingUpd = null, lastCheck = 0;
  function paintVer(u) {
    const cur = (u && u.cur) || (Native.available ? Native.info : null);
    const app = Native.available && cur && cur.versionName ? " · אפליקציה " + cur.versionName : "";
    const t = $("#verTop"); if (t) t.textContent = "גרסה " + APP_VERSION + app;
    const e = $("#verInfo"); if (e) e.textContent = "אתר " + APP_VERSION + (Native.available && cur && cur.versionName ? " · אפליקציה " + cur.versionName + (cur.versionCode ? " (" + cur.versionCode + ")" : "") : "");
  }
  paintVer(null);
  async function checkUpdates(force) {
    if (!force && Date.now() - lastCheck < 60000) return;
    lastCheck = Date.now();
    const u = await Updates.check(), box = $("#upd");
    paintVer(u);
    let justReloaded = false;
    try { justReloaded = Date.now() - Number(sessionStorage.getItem("jam_reloaded") || 0) < 90000; } catch (e) { }
    if (u.webNew) {
      pendingUpd = { type: "web", u };
      $("#updTitle").textContent = "🆕 עדכון זמין";
      $("#updTxt").textContent = justReloaded
        ? "העדכון עדיין לא נטען. סגרו את האפליקציה לגמרי ופתחו שוב (או: הגדרות ← אפליקציות ← HaniaJam ← אחסון ← ניקוי מטמון)."
        : "גרסה " + u.webVer + " (אצלך " + APP_VERSION + "). העדכון נטען מיד, בלי הורדה.";
      $("#updBtn").textContent = "עדכן עכשיו"; $("#updBtn").disabled = false; box.classList.add("on");
    } else if (u.legacy) {
      pendingUpd = { type: "legacy", u };
      $("#updTitle").textContent = "🆕 גרסה חדשה של האפליקציה: " + u.apk.versionName;
      $("#updTxt").textContent = "הגרסה החדשה יודעת להתעדכן מתוך האפליקציה. זו הפעם האחרונה שצריך להוריד ידנית: פתחו את הקישור ב-Chrome (העתקת הקישור למטה), הורידו והתקינו מעל הקיימת.";
      $("#updBtn").textContent = "העתקת קישור להורדה"; $("#updBtn").disabled = false; box.classList.add("on");
    } else if (u.apkNew) {
      pendingUpd = { type: "apk", u };
      $("#updTitle").textContent = "🆕 גרסה חדשה של האפליקציה: " + u.apk.versionName;
      $("#updTxt").textContent = "העדכון יורד ומותקן מתוך האפליקציה, בלי להוריד קובץ ידנית. תתבקשו לאשר פעם אחת.";
      $("#updBtn").textContent = "עדכן עכשיו"; $("#updBtn").disabled = false; box.classList.add("on");
    } else if (!$("#updBarBox").classList.contains("on")) { pendingUpd = null; box.classList.remove("on"); }
  }
  $("#updBtn").onclick = async () => {
    if (!pendingUpd) return;
    if (pendingUpd.type === "web") { Updates.reloadFresh(); return; }
    if (pendingUpd.type === "legacy") {
      const link = new URL("HaniaJam.apk", location.href).href;
      try { await navigator.clipboard.writeText(link); $("#updTxt").textContent = "הקישור הועתק: " + link + " . הדביקו אותו ב-Chrome."; } catch (e) { $("#updTxt").textContent = "הקישור להורדה: " + link; }
      return;
    }
    const r = Updates.installApk(pendingUpd.u.apk);
    if (r === "need-permission") $("#updTxt").textContent = "אשרו 'התקנת אפליקציות' להגדרות שנפתחו, חזרו לאפליקציה ולחצו שוב על 'עדכן'.";
    else if (r === "started") { $("#updBtn").disabled = true; $("#updBarBox").classList.add("on"); $("#updTxt").textContent = "מתחיל הורדה…"; }
    else if (r === "busy") $("#updTxt").textContent = "עדכון כבר רץ.";
    else $("#updTxt").textContent = "לא ניתן להתחיל עדכון (" + r + ").";
  };
  Updates.on((st) => {
    const bar = $("#updBar"), box = $("#updBarBox"); $("#upd").classList.add("on");
    if (st.state === "downloading") { box.classList.add("on"); bar.style.width = st.pct + "%"; $("#updTxt").textContent = "מוריד… " + st.pct + "%"; $("#updBtn").disabled = true; }
    else if (st.state === "installing") $("#updTxt").textContent = "מכין את ההתקנה…";
    else if (st.state === "confirm") { $("#updTxt").textContent = "אשרו את העדכון במסך ההתקנה של אנדרואיד. האפליקציה תיסגר ותיפתח מחדש."; $("#updBtn").disabled = true; }
    else if (st.state === "done") $("#updTxt").textContent = "העדכון הותקן. פתחו את האפליקציה מחדש.";
    else if (st.state === "error") { box.classList.remove("on"); $("#updBtn").disabled = false; $("#updTxt").textContent = "העדכון נכשל: " + st.msg; }
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) checkUpdates(); });
  setInterval(() => checkUpdates(), 30 * 60 * 1000);
  setTimeout(() => checkUpdates(true), 600);

  if (window.JamSky) { JamSky.load(); setInterval(() => JamSky.load(), 3600e3); }
  paintHero(); paintMon(null);
  if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("jam-sw.js").catch(() => {});
  if (!window.isSecureContext) { const n = $("#secNote"); n.style.display = "block"; n.textContent = "הדף לא מוגש ב-HTTPS: הדפדפן יחסום מיקום והתקנה."; }
  window.JamUI = { dl, toast, tab, playAlert, alarm, current: () => curReport, runCheck: (p) => { profile = p; $$("#seg button").forEach((x) => x.classList.toggle("on", x.dataset.p === p)); $("#startBtn").click(); } };
  window.__jam = { analyze: C.analyze, tab };
})();
