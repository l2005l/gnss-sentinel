/* Renders a deep-check report (JSON from /api/report) into an element. */
(function (root) {
  "use strict";
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const f1 = (x, n = 1) => (x == null ? "—" : Number(x).toFixed(n));
  const fT = (t) => new Date(t * 1000).toLocaleString("he-IL", { hour12: false, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const dur = (s) => (s < 90 ? Math.round(s) + " שניות" : Math.round(s / 60) + " דקות");
  const COMP = ["צפון", "צפון-מזרח", "מזרח", "דרום-מזרח", "דרום", "דרום-מערב", "מערב", "צפון-מערב"];
  const SIG_T = { ok: "תקין", affected: "מושפע / חסום", unmonitored: "לא נסרק", calibrating: "ללא בסיס" };
  const ICON = { pass: "✓", warn: "!", fail: "✗", na: "–" };
  const ring = (pct, color, label, sub) =>
    `<div class="rp-g"><div class="ring" style="--p:${pct};--c:${color}"><b>${pct}%</b></div><label>${label}</label>${sub ? `<small>${esc(sub)}</small>` : ""}</div>`;
  const col = (p) => (p >= 60 ? "#ef5a50" : p >= 30 ? "#e8bb4c" : "#52d6a2");

  function render(el, r) {
    const v = r.verdict, lv = v.level, kind = v.kind;
    const cls = lv === "ok" ? "ok" : lv === "high" ? (kind === "spoof" ? "spoof" : "bad") : lv === "warn" ? "warn" : lv === "weak" ? "weak" : "nodata";
    const src = [r.sources.gnss && "GNSS: " + r.sources.gnss, r.sources.sdr && "SDR: " + r.sources.sdr].filter(Boolean).join(" · ") || "ללא מקורות";
    const inten = r.intensity;
    let h = `<div class="rp ${cls}">`;
    h += `<div class="rp-head"><div style="flex:1;min-width:230px"><h1>${esc(v.title)}${r.simulated ? '<span class="rp-tag">הדגמה</span>' : ""}</h1>
      <div class="rp-meta">דוח בדיקה #${r.id ?? ""} · ${fT(r.ts_end)} · ${esc(r.profile_label)} · נמשך ${dur(r.duration_s)} · ${v.samples} מדידות מקלט${r.scenario ? " · תרחיש: " + esc(r.scenario) : ""}<br>${esc(src)}</div></div></div>`;
    h += `<div class="rp-gauges">${ring(v.jam, col(v.jam), "ודאות שיבוש")}${ring(v.spoof, v.spoof >= 30 ? "#b48cff" : "#52d6a2", "ודאות הטעיה")}${ring(inten.score, col(inten.score), "עוצמת הפרעה", inten.source ? inten.label : "לא נמדדה")}</div>`;
    h += `<div class="rp-summary">${esc(r.summary)}</div>`;
    if (inten.source) h += `<div class="rp-meta" style="margin-top:6px">מקור המדידה: ${inten.source === "rf" ? "סריקת RF (חזק ביותר: +" + f1(inten.rf_max, 0) + " dB מעל קו הבסיס, פס " + inten.top.band + ")" : "ירידת עוצמה במקלט"} · ${esc(inten.impact)} (הערכה גסה)</div>`;

    // reasons
    h += `<h3>מה זוהה ולמה</h3>`;
    const rs = r.reasons;
    h += rs.length ? `<ul class="rp-reasons">` + rs.map((x) => `<li class="${x.kind === "spoof" ? "spoof" : x.sev}"><span class="s"></span><span>${esc(x.text)}</span><span class="sh">${x.kind === "info" ? "הערה" : (x.event ? "אירוע" : "ב-" + x.share + "% מהמדידות") + " · " + x.pts + " נק׳"}</span></li>`).join("") + `</ul>`
      : `<div class="rp-empty">✓ כל הבדיקות שהיו זמינות עברו: לא נמצא אף סימן לשיבוש או להטעיה.</div>`;

    // RF
    h += `<h3>ספקטרום RF בתחומי GNSS</h3>`;
    for (const [b, x] of Object.entries(r.rf)) {
      const chip = x.status === "jammed" ? '<span class="chip bad">הפרעה</span>' : x.status === "clear" ? '<span class="chip ok">תקין</span>' : '<span class="chip na">לא נסרק</span>';
      h += `<div class="rp-band"><h4>${esc(x.label)} ${chip}${x.sweeps ? `<span class="rp-meta" style="margin:0">${x.sweeps} סריקות · רצפת רעש ${f1(x.floor)} dB (בסיס ${f1(x.base_floor)}, Δ ${x.delta_med >= 0 ? "+" : ""}${f1(x.delta_med)})${x.calibrated ? "" : " · ללא קו בסיס שמור"}</span>` : ""}</h4>`;
      if (x.spectrum) h += `<canvas data-band="${b}"></canvas>`;
      if (x.emitters && x.emitters.length) {
        h += `<div class="tw"><table><tr><th>סוג</th><th>מרכז</th><th>רוחב</th><th>עוצמה מעל הבסיס</th><th>נוכחות</th><th>משפיע על</th><th>השפעה צפויה</th></tr>`;
        for (const e of x.emitters)
          h += `<tr><td>${e.kind === "wideband" ? "רחב-פס" : "צר (CW)"}<br><small class="rp-meta">${esc(e.cls)}</small></td><td><span class="num">${e.center.toFixed(e.kind === "wideband" ? 2 : 3)} MHz</span></td>
            <td><span class="num">${e.bw >= 1 ? f1(e.bw) + " MHz" : Math.round(e.bw * 1000) + " kHz"}</span></td><td><span class="num">+${f1(e.over_med, 0)} (שיא ${f1(e.over_max, 0)}) dB</span><br><small class="rp-meta">${esc(e.strength.label)}</small></td>
            <td>${e.persist}%${e.continuous ? " · רציף" : " · לסירוגין"}</td><td>${esc((e.signals || []).join(", ") || "—")}</td><td>${esc(e.strength.impact)}</td></tr>`;
        h += `</table></div>`;
      }
      h += `</div>`;
    }
    if (r.coverage && r.coverage.length) h += `<div class="rp-cov">` + r.coverage.map((s) => `<div class="${s.status}"><span>${esc(s.name)}</span><span>${SIG_T[s.status] || ""}${s.over_db ? " · +" + Math.round(s.over_db) + "dB" : ""}</span></div>`).join("") + `</div>`;

    // GNSS
    const g = r.gnss;
    h += `<h3>מקלט GNSS</h3>`;
    if (!g) h += `<div class="rp-meta">אין נתוני מקלט GNSS.</div>`;
    else {
      const k = (l, v) => `<div class="rp-kpi"><label>${l}</label><b>${v}</b></div>`;
      h += `<div class="rp-kpis">${k("נעילת מיקום", g.fix_pct + "%")}${k("לוויינים (חציון)", `${g.used}/${g.tracked}/${g.view}`)}${k("C/N0 חציוני", f1(g.cn0_med) + " dB-Hz")}${k("טווח C/N0", f1(g.cn0_min) + "–" + f1(g.cn0_max))}${k("קו בסיס C/N0", g.base ? f1(g.base, 0) + (g.drop ? ` (Δ ${f1(-g.drop)})` : "") : "—")}${k("HDOP", f1(g.hdop))}${k("פיזור מיקום 95%", g.pos ? g.pos.spread_m + " מ׳" : "—")}${k("סטיית שעה", g.time_offset ? (g.time_offset.median >= 0 ? "+" : "") + g.time_offset.median + " ש׳" : "—")}</div>`;
      if (g.constellations && g.constellations.length) {
        h += `<div class="tw"><table><tr><th>קבוצת לוויינים</th><th>במעקב (ממוצע)</th><th>C/N0 ממוצע</th></tr>` + g.constellations.map((c) => `<tr><td>${esc(c.name)}</td><td>${f1(c.tracked)}</td><td>${f1(c.cn0)}</td></tr>`).join("") + `</table></div>`;
      }
      h += `<canvas data-cn0="1" style="margin-top:10px"></canvas>`;
    }

    // checklist
    h += `<h3>רשימת הבדיקות (מה נבדק ומה לא)</h3><div class="rp-grid2">`;
    for (const grp of [["jam", "שיבוש"], ["spoof", "הטעיה"]]) {
      h += `<div><div class="rp-meta" style="margin-bottom:4px"><b>${grp[1]}</b></div>`;
      for (const c of r.checklist.filter((x) => x.group === grp[0])) h += `<div class="rp-check ${c.status}"><span class="i">${ICON[c.status]}</span><span>${esc(c.label)}</span><span class="d">${esc(c.detail)}</span></div>`;
      h += `</div>`;
    }
    h += `</div>`;

    // direction
    const d = r.direction || {}, b = d.bearing || {}, sv = d.survey || {};
    h += `<h3>כיוון המקור</h3>`;
    if (b.ok) h += `<div class="rp-dir"><span class="big">${Math.round(b.bearing)}°</span><b>${COMP[Math.floor(((b.bearing % 360) + 22.5) / 45) % 8]}</b><span class="rp-meta">ביטחון ${Math.round(b.confidence * 100)}% · ניגודיות ${b.contrast_db} dB · רוחב אלומה ~${b.beamwidth}°${b.ambiguous ? " · יש אונה נוספת (אי-ודאות)" : ""}</span></div>`;
    else h += `<div class="rp-meta">לא נקבע כיוון. ${esc(b.reason || "")} לקביעת כיוון: אנטנה כיוונית וסריקה, או סקר בתנועה.</div>`;
    if (sv.ok) h += `<div class="rp-meta" style="margin-top:6px">סקר נייד (${sv.n} נקודות): מקור משוער בכיוון ${Math.round(sv.bearing)}° (${esc(sv.compass)}), ~${sv.distance_m} מ׳</div>`;

    // compare
    if (r.compare) h += `<h3>השוואה לבדיקה הקודמת</h3><div class="rp-cmp">בדיקה #${r.compare.id} (${fT(r.compare.ts)}): "${esc(r.compare.title)}" · ${esc(r.compare.text)}</div>`;

    // recs + notes
    if (r.recommendations.length) h += `<h3>מה כדאי לעשות</h3><ul class="rp-list">` + r.recommendations.map((x) => `<li>${esc(x)}</li>`).join("") + `</ul>`;
    if (r.notes.length) h += `<h3>הערות על איכות הנתונים</h3><ul class="rp-list rp-notes">` + r.notes.map((x) => `<li>${esc(x)}</li>`).join("") + `</ul>`;
    h += `<div class="rp-foot">דוח אינדיקטיבי בלבד. העוצמות ב-SDR הן יחסיות (לא dBm מכויל), וההערכות הן היוריסטיות. אין להסתמך עליו כהוכחה.</div></div>`;
    el.innerHTML = h;

    el.querySelectorAll("canvas[data-band]").forEach((c) => drawSpec(c, r.rf[c.dataset.band]));
    const cv = el.querySelector("canvas[data-cn0]");
    if (cv && g) drawCn0(cv, g);
  }

  function ctx(c) {
    const dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.font = "10px ui-monospace,monospace";
    return [x, w, h];
  }
  const css = (n, d) => d;
  function drawSpec(c, band) {
    const sp = band.spectrum; if (!sp) return;
    const [x, w, h] = ctx(c), L = 36, R = 8, T = 10, B = 18, pw = w - L - R, ph = h - T - B;
    const f = sp.freqs, p = sp.power, bs = sp.baseline && sp.baseline.length === p.length ? sp.baseline : null;
    const f0 = f[0], f1_ = f[f.length - 1];
    let mn = Math.min(...p, ...(bs || [])) - 2, mx = Math.max(...p) + 3; mn = Math.floor(mn / 5) * 5; mx = Math.ceil(mx / 5) * 5;
    const X = (v) => L + ((v - f0) / (f1_ - f0)) * pw, Y = (v) => T + (1 - (v - mn) / (mx - mn)) * ph;
    x.strokeStyle = "rgba(128,128,128,.25)"; x.fillStyle = "#8c8878"; x.textAlign = "right";
    for (let v = mn; v <= mx; v += 5) { x.beginPath(); x.moveTo(L, Y(v)); x.lineTo(w - R, Y(v)); x.stroke(); x.fillText(v, L - 4, Y(v) + 3); }
    const st = f1_ - f0 > 40 ? 10 : f1_ - f0 > 20 ? 5 : 2; x.textAlign = "center";
    for (let v = Math.ceil(f0 / st) * st; v <= f1_; v += st) x.fillText(v, X(v), h - 4);
    (band.emitters || []).forEach((e) => { const a = X(e.f_lo) - (e.kind === "narrowband" ? 3 : 0), bw = Math.max(5, X(e.f_hi) - X(e.f_lo) + (e.kind === "narrowband" ? 6 : 0)); x.fillStyle = "rgba(239,90,80,.22)"; x.fillRect(a, T, bw, ph); });
    if (bs) { x.strokeStyle = "rgba(140,136,120,.8)"; x.setLineDash([4, 3]); x.beginPath(); bs.forEach((v, i) => (i ? x.lineTo(X(f[i]), Y(v)) : x.moveTo(X(f[i]), Y(v)))); x.stroke(); x.setLineDash([]); }
    x.strokeStyle = "#d4af6a"; x.lineWidth = 1.5; x.beginPath(); p.forEach((v, i) => (i ? x.lineTo(X(f[i]), Y(v)) : x.moveTo(X(f[i]), Y(v)))); x.stroke();
  }
  function drawCn0(c, g) {
    const s = (g.series || []).filter((r) => r[1] != null); if (s.length < 2) return;
    const [x, w, h] = ctx(c), L = 30, R = 8, T = 10, B = 18, pw = w - L - R, ph = h - T - B;
    const mx = Math.max(45, ...s.map((r) => r[1])) + 2, t1 = s[s.length - 1][0] || 1;
    const X = (t) => L + (t / t1) * pw, Y = (v) => T + (1 - v / mx) * ph;
    x.strokeStyle = "rgba(128,128,128,.25)"; x.fillStyle = "#8c8878"; x.textAlign = "right";
    for (let v = 0; v <= mx; v += 10) { x.beginPath(); x.moveTo(L, Y(v)); x.lineTo(w - R, Y(v)); x.stroke(); x.fillText(v, L - 4, Y(v) + 3); }
    if (g.base) { x.strokeStyle = "rgba(82,214,162,.6)"; x.setLineDash([4, 3]); x.beginPath(); x.moveTo(L, Y(g.base)); x.lineTo(w - R, Y(g.base)); x.stroke(); x.setLineDash([]); }
    x.strokeStyle = "#d4af6a"; x.lineWidth = 1.6; x.beginPath(); s.forEach((r, i) => (i ? x.lineTo(X(r[0]), Y(r[1])) : x.moveTo(X(r[0]), Y(r[1])))); x.stroke();
    x.fillStyle = "#8c8878"; x.textAlign = "left"; x.fillText("C/N0 ממוצע לאורך הבדיקה (dB-Hz)", L + 4, T + 8);
  }
  root.renderReport = render;
})(window);
