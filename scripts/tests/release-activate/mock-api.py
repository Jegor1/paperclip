import json, sys, time, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
mode, port, log = sys.argv[1], int(sys.argv[2]), sys.argv[3]
S = {"draining": False, "t": time.time()}
def L(m): open(log, "a").write(m + "\n")
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, obj):
        b = json.dumps(obj).encode(); self.send_response(code); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if mode == "postfail": return self.send(500, {})
        S["draining"] = True; S["t"] = time.time(); L("POST drain"); self.send(200, {})
    def do_DELETE(self): S["draining"] = False; L("DELETE drain"); self.send(200, {})
    def do_GET(self):
        if self.path.endswith("/health"): return self.send(200, {"status": "ok", "version": "x", "commit": "y"})
        if mode == "getfail": return self.send(500, {})
        busy = mode == "timeout" or (mode == "ok" and time.time() - S["t"] < 3)
        self.send(200, {"draining": S["draining"], "activeRuns": 2 if busy else 0, "pendingWakes": 0})
HTTPServer(("127.0.0.1", port), H).serve_forever()
