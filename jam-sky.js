/* HaniaJam - sky helpers: expected satellite positions (SGP4 from public orbit data that the site
 * serves itself), DOP, sky-sector analysis, per-place baseline, space weather (Kp), sky-plot
 * drawing and walking-survey geometry.  Nothing here sends data anywhere. */
(function (root) {
  "use strict";
  const D2R = Math.PI / 180, R2D = 180 / Math.PI;
  const COMP = ["צפון", "צפון-מזרח", "מזרח", "דרום-מזרח", "דרום", "דרום-מערב", "מערב", "צפון-מערב"];
  const compass = (d) => COMP[Math.floor((((d % 360) + 360) % 360 + 22.5) / 45) % 8];
  const angDiff = (a, b) => Math.abs((((a - b) % 360) + 540) % 360 - 180);
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  const LET = { GPS: "G", Galileo: "E", GLONASS: "R", BeiDou: "C", QZSS: "J", SBAS: "S", NavIC: "I" };

  const Sky = { data: null, recs: {}, compass, angDiff, LET };

  /* ------------------------------------------------------------ orbit data */
  Sky.setData = function (j) {
    Sky.data = j || null;
    Sky.recs = {};
    if (!j || !root.satellite) return;
    for (const [c, list] of Object.entries(j.groups || {})) {
      Sky.recs[c] = [];
      for (const e of list) {
        try { const rec = root.satellite.twoline2satrec(e.l1, e.l2); if (!rec.error) Sky.recs[c].push({ id: e.id, rec }); } catch (err) { /* skip bad element set */ }
      }
    }
  };
  Sky.load = async function () {
    try {
      const r = await fetch("satdata.json?t=" + Math.floor(Date.now() / 3600000), { cache: "no-store" });
      if (r.ok) Sky.setData(await r.json());
    } catch (e) { /* offline: the checks that need orbits are reported as unavailable */ }
    return Sky.data;
  };
  Sky.hasOrbits = () => Object.values(Sky.recs).some((a) => a.length);
  Sky.ageDays = () => (Sky.data && Sky.data.updated ? (Date.now() - Date.parse(Sky.data.updated)) / 864e5 : null);
  Sky.kp = function () {
    const k = Sky.data && Sky.data.kp;
    if (!k || !k.time) return null;
    const t = Date.parse(String(k.time).replace(" ", "T").replace(/\.\d+$/, "") + "Z");
    return Date.now() - t < 12 * 3600e3 ? k.kp : null;
  };

  /** Where every known satellite is in the sky now: { GPS: { 13: {el, az}, ... }, Galileo: {...}, ... } */
  Sky.expected = function (lat, lon, altM, date) {
    const sat = root.satellite, out = {};
    if (!sat) return out;
    const gmst = sat.gstime(date), obs = { longitude: lon * D2R, latitude: lat * D2R, height: (altM || 0) / 1000 };
    for (const [c, list] of Object.entries(Sky.recs)) {
      out[c] = {};
      for (const e of list) {
        const pv = sat.propagate(e.rec, date);
        if (!pv || !pv.position) continue;
        const look = sat.ecfToLookAngles(obs, sat.eciToEcf(pv.position, gmst));
        out[c][e.id] = { el: look.elevation * R2D, az: ((look.azimuth * R2D) % 360 + 360) % 360 };
      }
    }
    return out;
  };

  /** How many of the satellites used in the fix are where they should be right now. */
  Sky.matchSky = function (g) {
    const ref = (g.net && g.net.lat != null ? g.net : g.gps);
    if (!Sky.hasOrbits() || !ref || (Sky.ageDays() == null ? 99 : Sky.ageDays()) > 14) return null;
    const exp = Sky.expected(ref.lat, ref.lon, (g.gps && g.gps.alt) || 0, new Date(g.t));
    let chk = 0, match = 0, below = 0;
    for (const s of g.sats) {
      if (!(s.u && s.cn0 > 0 && s.el > 10)) continue;
      const e = exp[s.c] && exp[s.c][s.id]; if (!e) continue;
      chk++; if (e.el < -3) below++; else if (!(Math.abs(e.el - s.el) > 15 || (s.el > 25 && angDiff(e.az, s.az) > 30))) match++;
    }
    return chk >= 4 ? { checked: chk, match, below, pct: Math.round((100 * match) / chk) } : null;
  };

  /* ------------------------------------------------------------------- DOP */
  function inv4(M) {
    const n = 4, A = M.map((r, i) => r.concat([0, 1, 2, 3].map((j) => (i === j ? 1 : 0))));
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      if (Math.abs(A[p][c]) < 1e-12) return null;
      [A[c], A[p]] = [A[p], A[c]];
      const d = A[c][c]; for (let j = 0; j < 2 * n; j++) A[c][j] /= d;
      for (let r = 0; r < n; r++) if (r !== c) { const f = A[r][c]; for (let j = 0; j < 2 * n; j++) A[r][j] -= f * A[c][j]; }
    }
    return A.map((r) => r.slice(n));
  }
  /** Dilution of precision from the satellites used in the fix. */
  Sky.dop = function (sats) {
    const used = (sats || []).filter((s) => s.u && s.cn0 > 0 && s.el != null && s.az != null);
    if (used.length < 4) return null;
    const G = used.map((s) => { const e = s.el * D2R, a = s.az * D2R; return [Math.cos(e) * Math.sin(a), Math.cos(e) * Math.cos(a), Math.sin(e), 1]; });
    const N = [0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j) => G.reduce((s, r) => s + r[i] * r[j], 0)));
    const Q = inv4(N); if (!Q) return null;
    return { pdop: Math.sqrt(Q[0][0] + Q[1][1] + Q[2][2]), hdop: Math.sqrt(Q[0][0] + Q[1][1]), vdop: Math.sqrt(Q[2][2]), n: used.length };
  };
  Sky.dopWord = (p) => (p == null ? "" : p < 2 ? "מצוינת" : p < 3 ? "טובה" : p < 5 ? "בינונית" : "חלשה");

  /* ---------------------------------------------------------- sky sectors */
  /** Signal strength by direction in the sky (8 sectors), corrected for elevation. */
  Sky.sectors = function (G) {
    const agg = {};
    for (const g of G) for (const s of g.sats) {
      if (!(s.cn0 > 0) || s.el == null || s.el < 15) continue;
      const k = s.c + s.id, a = agg[k] || (agg[k] = { c: s.c, id: s.id, n: 0, sum: 0, el: 0, az: 0 });
      a.n++; a.sum += s.cn0; a.el = s.el; a.az = s.az;
    }
    const sats = Object.values(agg).map((a) => ({ ...a, cn0: a.sum / a.n }));
    if (sats.length < 6) return null;
    const xs = sats.map((s) => Math.sin(s.el * D2R)), ys = sats.map((s) => s.cn0), mx = mean(xs), my = mean(ys);
    let sxy = 0, sxx = 0; for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; }
    const b = sxx ? sxy / sxx : 0, a0 = my - b * mx;
    sats.forEach((s, i) => { s.resid = s.cn0 - (a0 + b * xs[i]); });
    const secs = [];
    for (let k = 0; k < 8; k++) {
      const m = sats.filter((s) => Math.floor((((s.az + 22.5) % 360) + 360) % 360 / 45) === k);
      secs.push({ idx: k, center: k * 45, n: m.length, cn0: mean(m.map((s) => s.cn0)), resid: mean(m.map((s) => s.resid)), maxEl: m.length ? Math.max(...m.map((s) => s.el)) : null });
    }
    const cand = secs.filter((s) => s.n >= 2 && s.resid != null).sort((x, y) => x.resid - y.resid)[0] || null;
    let worst = null;
    if (cand && cand.resid <= -6 && cand.n >= 2) {
      const high = sats.some((s) => s.resid <= -5 && s.el >= 45 && Math.floor((((s.az + 22.5) % 360) + 360) % 360 / 45) === cand.idx);
      worst = { ...cand, conf: Math.min(1, (-cand.resid - 4) / 8) * Math.min(1, cand.n / 4), kind: high ? "interference" : "obstruction" };
    }
    return { sectors: secs, worst, fit: { a: a0, b }, n: sats.length, sd: Math.sqrt(mean(sats.map((s) => s.resid ** 2))) };
  };

  /* ------------------------------------------------------- place baseline */
  const LSget = (k, d) => { try { const v = localStorage.getItem("jam_" + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } };
  const LSset = (k, v) => { try { localStorage.setItem("jam_" + k, JSON.stringify(v)); } catch (e) { /* storage full */ } };
  Sky.placeKey = (lat, lon) => Math.round(lat * 1000) + "," + Math.round(lon * 1000); // ~100 m cell
  Sky.placeGet = (key) => (LSget("places", {})[key] || null);
  Sky.placeUpdate = function (key, cn0) {
    const all = LSget("places", {}), p = all[key];
    all[key] = p ? { n: p.n + 1, cn0: Math.round((p.cn0 * 0.7 + cn0 * 0.3) * 10) / 10, t: Date.now() } : { n: 1, cn0: Math.round(cn0 * 10) / 10, t: Date.now() };
    const keys = Object.keys(all); if (keys.length > 60) { keys.sort((a, b) => all[a].t - all[b].t).slice(0, keys.length - 60).forEach((k) => delete all[k]); }
    LSset("places", all);
  };

  /* --------------------------------------------------------------- drawing */
  const cnCol = (v) => (v <= 0 ? "#4a4840" : v < 18 ? "#ef5a50" : v < 25 ? "#e8bb4c" : v < 35 ? "#52d6a2" : "#b48cff");
  Sky.cnCol = cnCol;
  /** Sky plot: zenith in the centre, horizon on the rim, dot colour = signal strength. */
  Sky.paintSky = function (x, cx, cy, R, sats, opt) {
    opt = opt || {}; const rs = opt.small ? 5 : (opt.dot || 9), fs = opt.font || 10;
    x.strokeStyle = "rgba(128,128,128,.3)"; x.lineWidth = 1;
    [1, 0.667, 0.333].forEach((f) => { x.beginPath(); x.arc(cx, cy, R * f, 0, 7); x.stroke(); });
    x.beginPath(); x.moveTo(cx - R, cy); x.lineTo(cx + R, cy); x.moveTo(cx, cy - R); x.lineTo(cx, cy + R); x.stroke();
    x.font = fs + "px monospace"; x.textAlign = "center"; x.textBaseline = "middle"; x.fillStyle = "#8c8878";
    [["N", 0], ["E", 90], ["S", 180], ["W", 270]].forEach(([t, a]) => x.fillText(t, cx + (R + fs) * Math.sin(a * D2R), cy - (R + fs) * Math.cos(a * D2R)));
    if (opt.sector) { const s = opt.sector; x.fillStyle = "rgba(239,90,80,.16)"; x.beginPath(); x.moveTo(cx, cy); x.arc(cx, cy, R, (s.center - 22.5 - 90) * D2R, (s.center + 22.5 - 90) * D2R); x.closePath(); x.fill(); }
    (sats || []).forEach((s) => {
      if (s.az == null || s.el == null || (opt.cons && !opt.cons[s.c])) return;
      const r = (R * (90 - Math.max(0, s.el))) / 90, a = s.az * D2R, px = cx + r * Math.sin(a), py = cy - r * Math.cos(a), col = cnCol(s.cn0);
      x.beginPath(); x.arc(px, py, s.u ? rs : rs - 2, 0, 7); x.fillStyle = col + "44"; x.fill(); x.strokeStyle = col; x.lineWidth = s.u ? 2 : 1; x.stroke();
      if (!opt.small) { x.fillStyle = s.cn0 > 0 ? "#ece8de" : "#8c8878"; x.font = (fs - 1) + "px monospace"; x.fillText((opt.letters ? (LET[s.c] || "?") : "") + s.id, px, py + 0.5); }
    });
  };
  Sky.drawSky = function (c, sats, opt) {
    if (!c) return;
    opt = opt || {};
    const dpr = root.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight; if (!w || !h) return;
    c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h);
    Sky.paintSky(x, w / 2, h / 2, Math.min(w, h) / 2 - (opt.pad == null ? 16 : opt.pad), sats, opt);
  };

  /* ------------------------------------------------------ survey geometry */
  /** Local metres east/north of the first point. */
  Sky.toXY = function (pts) {
    if (!pts.length) return [];
    const lat0 = pts[0].lat, lon0 = pts[0].lon, kx = 111320 * Math.cos(lat0 * D2R), ky = 110540;
    return pts.map((p) => ({ x: (p.lon - lon0) * kx, y: (p.lat - lat0) * ky, v: p.cn0, t: p.t }));
  };
  /** Direction in which the signal gets weaker/stronger: plane fit cn0 = a + b*x + c*y. */
  Sky.gradient = function (pts) {
    const P = Sky.toXY(pts).filter((p) => p.v != null);
    if (P.length < 8) return { ok: false, reason: "נדרשות לפחות 8 נקודות" };
    const spread = Math.max(Math.max(...P.map((p) => p.x)) - Math.min(...P.map((p) => p.x)), Math.max(...P.map((p) => p.y)) - Math.min(...P.map((p) => p.y)));
    if (spread < 15) return { ok: false, reason: "נדרש לנוע לפחות 15 מטר" };
    const mx = mean(P.map((p) => p.x)), my = mean(P.map((p) => p.y)), mv = mean(P.map((p) => p.v));
    let sxx = 0, syy = 0, sxy = 0, sxv = 0, syv = 0, svv = 0;
    for (const p of P) { const dx = p.x - mx, dy = p.y - my, dv = p.v - mv; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; sxv += dx * dv; syv += dy * dv; svv += dv * dv; }
    if (svv < 1e-9) return { ok: false, reason: "אין שינוי עוצמה לאורך המסלול" };
    const det = sxx * syy - sxy * sxy, tr = sxx + syy, lamMax = tr / 2 + Math.sqrt(Math.max(0, tr * tr / 4 - det)), lamMin = tr - lamMax;
    let upBearing, slope, r2;
    if (lamMin < 1e-3 * lamMax) { // an (almost) straight walk: fit along the path only
      const ux0 = Math.abs(sxy) > 1e-12 ? lamMax - syy : (sxx >= syy ? 1 : 0), uy0 = Math.abs(sxy) > 1e-12 ? sxy : (sxx >= syy ? 0 : 1), nrm = Math.hypot(ux0, uy0), ux = ux0 / nrm, uy = uy0 / nrm;
      let spp = 0, spv = 0; for (const p of P) { const q = (p.x - mx) * ux + (p.y - my) * uy; spp += q * q; spv += q * (p.v - mv); }
      const beta = spv / spp, sgn = beta >= 0 ? 1 : -1;
      upBearing = (Math.atan2(sgn * ux, sgn * uy) * R2D + 360) % 360; slope = Math.abs(beta) * 100; r2 = Math.max(0, Math.min(1, (beta * spv) / svv));
    } else {
      const b = (sxv * syy - syv * sxy) / det, c = (syv * sxx - sxv * sxy) / det;
      r2 = Math.max(0, Math.min(1, (b * sxv + c * syv) / svv)); upBearing = (Math.atan2(b, c) * R2D + 360) % 360; slope = Math.hypot(b, c) * 100;
    }
    return { ok: true, n: P.length, upBearing, downBearing: (upBearing + 180) % 360, slope, r2, spread };
  };
  Sky.gpx = function (name, pts) {
    const esc = (s) => String(s).replace(/[<>&"]/g, "");
    return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="HaniaJam" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>${esc(name)}</name><trkseg>\n` +
      pts.map((p) => `<trkpt lat="${p.lat}" lon="${p.lon}"><time>${new Date(p.t).toISOString()}</time><name>C/N0 ${p.cn0 == null ? "" : p.cn0.toFixed(1)}</name><desc>cn0=${p.cn0 == null ? "" : p.cn0.toFixed(1)} used=${p.used ?? ""} acc=${p.acc ?? ""}</desc></trkpt>`).join("\n") + `\n</trkseg></trk></gpx>\n`;
  };
  Sky.kml = function (name, pts) {
    const kc = (v) => (v == null ? "ff888888" : v < 18 ? "ff5a5aef" : v < 25 ? "ff4cbbe8" : v < 35 ? "ffa2d652" : "fffa8cb4"); // aabbggrr
    const esc = (s) => String(s).replace(/[<>&"]/g, "");
    return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${esc(name)}</name>\n` +
      pts.map((p) => `<Placemark><name>${p.cn0 == null ? "" : p.cn0.toFixed(1)} dB-Hz</name><Style><IconStyle><color>${kc(p.cn0)}</color><scale>0.7</scale></IconStyle></Style><Point><coordinates>${p.lon},${p.lat},0</coordinates></Point></Placemark>`).join("\n") + `\n</Document></kml>\n`;
  };

  root.JamSky = Sky;
})(typeof window !== "undefined" ? window : globalThis);
