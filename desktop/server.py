#!/usr/bin/env python3
"""GNSS Sentinel - local web server + scan engine.

Examples:
  python3 server.py                                   # demo (simulation)
  python3 server.py --gnss gpsd --sdr rtl             # gpsd receiver + RTL-SDR
  python3 server.py --gnss serial:/dev/ttyACM0@9600 --sdr rtl
  python3 server.py --gnss tcp:192.168.1.20:10110 --sdr none
"""
import argparse
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from engine import DATA_DIR, Engine, Store
from sources import (GpsdFeed, NmeaGnssFeed, RtlPowerFeed, SimGnssFeed, SimSdrFeed, SimWorld)

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE: Engine = None


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8", extra=None):
        data = body if isinstance(body, bytes) else body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False))

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        if u.path in ("/", "/index.html"):
            with open(os.path.join(HERE, "static", "index.html"), "rb") as fh:
                return self._send(200, fh.read(), "text/html; charset=utf-8")
        if u.path == "/report":
            with open(os.path.join(HERE, "static", "report.html"), "rb") as fh:
                return self._send(200, fh.read(), "text/html; charset=utf-8")
        if u.path.startswith("/static/"):
            name = os.path.basename(u.path)
            ctype = {".js": "application/javascript", ".css": "text/css"}.get(os.path.splitext(name)[1])
            fp = os.path.join(HERE, "static", name)
            if ctype and os.path.isfile(fp):
                with open(fp, "rb") as fh:
                    return self._send(200, fh.read(), ctype + "; charset=utf-8")
            return self._send(404, "not found", "text/plain")
        if u.path == "/api/reports":
            return self._json(ENGINE.store.reports(int(q.get("limit", ["50"])[0])))
        if u.path == "/api/report":
            rid = q.get("id", [""])[0]
            rep = ENGINE.store.report(int(rid) if rid.isdigit() else None)
            return self._json(rep) if rep else self._json(dict(error="not found"), 404)
        if u.path == "/api/state":
            return self._json(ENGINE.state())
        if u.path == "/api/events":
            return self._json(ENGINE.store.events(int(q.get("limit", ["200"])[0])))
        if u.path == "/api/export":
            fmt = q.get("format", ["csv"])[0]
            stamp = time.strftime("%Y%m%d-%H%M%S")
            if fmt == "json":
                body = json.dumps(dict(generated=time.time(), simulated=ENGINE.simulated,
                                       findings=ENGINE.store.events(5000)), ensure_ascii=False, indent=2)
                return self._send(200, body, extra={"Content-Disposition": f"attachment; filename=gnss-report-{stamp}.json"})
            return self._send(200, ENGINE.export_csv(), "text/csv; charset=utf-8",
                              {"Content-Disposition": f"attachment; filename=gnss-report-{stamp}.csv"})
        self._send(404, "not found", "text/plain")

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return self._json(dict(error="bad json"), 400)
        p = urlparse(self.path).path
        try:
            if p == "/api/scenario" and ENGINE.world:
                ENGINE.world.set_scenario(body.get("name", "demo"))
                ENGINE.bearing.clear()
            elif p == "/api/check/start":
                ENGINE.start_check(body.get("profile", "deep"))
            elif p == "/api/check/cancel":
                ENGINE.cancel_check()
            elif p == "/api/monitoring":
                ENGINE.set_monitoring(bool(body.get("enabled")))
            elif p == "/api/calibrate":
                ENGINE.calibrate()
            elif p == "/api/bearing":
                pw = ENGINE.add_bearing(float(body["azimuth"]), body.get("power"), body.get("band", "L1"))
                return self._json(dict(ok=True, power=pw))
            elif p == "/api/bearing/clear":
                ENGINE.clear_bearing()
            elif p == "/api/survey":
                ENGINE.add_survey(float(body["lat"]), float(body["lon"]), float(body["power"]))
            elif p == "/api/survey/clear":
                ENGINE.clear_survey()
            else:
                return self._json(dict(error="unknown"), 404)
        except (KeyError, ValueError) as e:
            return self._json(dict(error=str(e)), 400)
        self._json(dict(ok=True))


def build(args):
    world = None
    gnss = sdr = None
    if args.gnss == "sim" or args.sdr == "sim":
        world = SimWorld(args.scenario)
    if args.gnss == "sim":
        gnss = SimGnssFeed(world)
    elif args.gnss == "gpsd" or args.gnss.startswith("gpsd:"):
        gnss = GpsdFeed(args.gnss.partition(":")[2] or "127.0.0.1:2947")
    elif args.gnss != "none":
        gnss = NmeaGnssFeed(args.gnss)
    if args.sdr == "sim":
        sdr = SimSdrFeed(world)
    elif args.sdr == "rtl":
        sdr = RtlPowerFeed(gain=args.gain, device=args.rtl_device)
    for f in (gnss, sdr):
        if f and hasattr(f, "start"):
            f.start()
    # simulation only for the parts that are simulated
    eng = Engine(gnss, sdr, Store(os.path.join(DATA_DIR, "sim.db" if world else "gnss.db")),
                 world=world, interval=args.interval, alert_cmd=args.alert_cmd, monitoring=(args.mode == "monitor"))
    if world and (args.gnss != "sim" or args.sdr != "sim"):
        print("! מצב מעורב: חלק מהמקורות מדומים - הנתונים מסומנים כסימולציה")
    return eng


def main():
    global ENGINE
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--gnss", default="sim", help="sim | gpsd[:host:port] | serial:/dev/ttyX[@baud] | tcp:host:port | file:log.nmea | none")
    ap.add_argument("--sdr", default="sim", help="sim | rtl | none")
    ap.add_argument("--scenario", default="demo", help="sim scenario: demo|clean|wide|cw|spoof|combined")
    ap.add_argument("--gain", type=int, default=40, help="RTL-SDR gain (dB)")
    ap.add_argument("--rtl-device", type=int, default=0)
    ap.add_argument("--alert-cmd", default=None, help="shell command run on each new jamming/spoofing alert (env: GNSS_ALERT_TITLE, _SEVERITY, _FREQ_MHZ, _DETAIL)")
    ap.add_argument("--mode", default="monitor", choices=["monitor", "ondemand"], help="monitor = continuous; ondemand = idle until the deep-check button is pressed")
    ap.add_argument("--interval", type=float, default=1.5)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    args = ap.parse_args()
    ENGINE = build(args)
    threading.Thread(target=ENGINE.run_forever, daemon=True).start()
    srv = ThreadingHTTPServer((args.host, args.port), Handler)
    mode = "הדגמה (נתונים מדומים)" if ENGINE.simulated else "חומרה אמיתית"
    print(f"GNSS Sentinel · {mode}\n→ http://{args.host}:{args.port}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
