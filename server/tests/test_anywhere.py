"""Earshot Anywhere on the server side, with a fake relay and a fake cloudflared.

  cd server && python -m unittest tests.test_anywhere
"""

import json
import os
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

TMP = tempfile.mkdtemp()
os.environ["EARSHOT_DATA"] = TMP

FAKE = Path(TMP) / "fake-cloudflared"
FAKE.write_text("#!/bin/sh\necho \"starting with token $TUNNEL_TOKEN\"\n"
                "echo 'INF Registered tunnel connection connIndex=0'\nexec sleep 300\n")
FAKE.chmod(0o755)
os.environ["EARSHOT_CLOUDFLARED"] = str(FAKE)


class Relay(BaseHTTPRequestHandler):
    active = True
    released = 0

    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        if self.path.startswith("/v1/check-name"):
            return self._send(200, {"ok": "taken" not in self.path, "error": "That name is taken."})
        if self.path == "/v1/me":
            ok = self.headers.get("Authorization") == "Bearer s3cret"
            return self._send(200, {"ok": True, "active": ok and Relay.active, "reason": "ended"})
        self._send(404, {})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        if self.path == "/v1/claim":
            if body["code"] != "GOOD":
                return self._send(403, {"ok": False, "error": "That code is not right. Check it and try again."})
            return self._send(200, {"ok": True, "url": f"https://{body['name']}.earshot.test", "name": body["name"],
                                    "tunnel_token": "eyJsecret-token", "server_secret": "s3cret"})
        if self.path == "/v1/release":
            Relay.released += 1
            return self._send(200, {"ok": True})
        self._send(404, {})


srv = ThreadingHTTPServer(("127.0.0.1", 0), Relay)
threading.Thread(target=srv.serve_forever, daemon=True).start()
os.environ["EARSHOT_RELAY"] = f"http://127.0.0.1:{srv.server_port}"

from earshot import anywhere as aw, config  # noqa: E402  (after the environment is set)


class AnywhereTest(unittest.TestCase):
    def setUp(self):
        aw.STATE_FILE.unlink(missing_ok=True)
        config.save({"public_url": "https://earshot.tail1.ts.net"})   # a Tailscale address from before
        Relay.active = True
        self.a = aw.Anywhere()

    def tearDown(self):
        self.a._stop()

    def test_wrong_code(self):
        with self.assertRaisesRegex(aw.RelayError, "not right"):
            self.a.connect("BAD", "dillon")
        self.assertEqual(config.load()["public_url"], "https://earshot.tail1.ts.net")

    def test_on_off(self):
        self.a.connect("GOOD", "dillon")
        self.a.wait_until_on(5)
        st = self.a.status()
        self.assertEqual(st["state"], "on")
        self.assertEqual(st["url"], "https://dillon.earshot.test")
        self.assertEqual(config.load()["public_url"], "https://dillon.earshot.test")
        self.assertEqual(oct(aw.STATE_FILE.stat().st_mode & 0o777), "0o600")
        self.assertFalse(any("eyJsecret-token" in ln for ln in self.a.log), "token must not reach the log")
        self.a.disconnect()
        self.assertEqual(self.a.status()["state"], "off")
        self.assertEqual(Relay.released, 1)
        self.assertFalse(aw.STATE_FILE.exists())
        self.assertEqual(config.load()["public_url"], "https://earshot.tail1.ts.net")   # back to Tailscale

    def test_restarts_and_ends(self):
        self.a.connect("GOOD", "dillon")
        self.a.wait_until_on(5)
        # a new server process picks it up again
        self.a._stop()
        b = aw.Anywhere()
        b.start()
        b.wait_until_on(5)
        self.assertEqual(b.state, "on")
        # the subscription ends
        Relay.active = False
        b.check_now()
        self.assertEqual(b.state, "ended")
        self.assertIn("ended", b.message)
        self.assertEqual(config.load()["public_url"], "https://earshot.tail1.ts.net")
        self.assertIsNone(b._proc)
        c = aw.Anywhere()
        c.start()
        self.assertEqual(c.state, "ended")
        b._stop()

    def test_cloudflared_crash_restarts(self):
        self.a.connect("GOOD", "dillon")
        self.a.wait_until_on(5)
        p = self.a._proc
        p.kill()
        time.sleep(3.5)
        self.assertIsNotNone(self.a._proc)
        self.assertIsNot(self.a._proc, p)
        self.assertEqual(self.a.state, "on")

    def test_name_check(self):
        self.assertTrue(self.a.check_name("dillon")["ok"])
        self.assertFalse(self.a.check_name("taken")["ok"])


if __name__ == "__main__":
    unittest.main()
