"""Earshot Anywhere: paid https address (https://<name>.<domain>) with no account and no setup.

The user pastes an access code in the portal (or runs `sudo earshot anywhere`). This server asks the
Earshot Anywhere relay for an address. The relay makes a Cloudflare Tunnel and gives back its token.
This server then runs cloudflared itself (as its own user, no root needed) with that token.

Only the address goes through the relay. Audio and transcripts go phone -> Cloudflare -> this server.

Files: <data>/anywhere.json (token and secret, 0600), <data>/bin/cloudflared (downloaded if missing).
"""

import json
import logging
import os
import platform
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from pathlib import Path

from . import config

log = logging.getLogger("earshot.anywhere")

RELAY = os.environ.get("EARSHOT_RELAY", "https://anywhere.earshot.app").rstrip("/")
DOMAIN = RELAY.split("://", 1)[-1].split("/")[0].split(".", 1)[-1]   # anywhere.earshot.app -> earshot.app
STATE_FILE = config.DATA / "anywhere.json"
BIN_DIR = config.DATA / "bin"
CHECK_EVERY_S = 6 * 3600
UA = "earshot-server"


class RelayError(Exception):
    """A plain-words message for the user."""


def _relay(method: str, path: str, body: dict | None = None, secret: str = "", timeout: float = 30) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(RELAY + path, data=data, method=method,
                                 headers={"Content-Type": "application/json", "User-Agent": UA})
    if secret:
        req.add_header("Authorization", f"Bearer {secret}")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read()).get("error")
        except ValueError:
            msg = None
        raise RelayError(msg or f"The Anywhere service answered {e.code}. Try again in a minute.") from None
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise RelayError(f"Can't reach the Anywhere service ({getattr(e, 'reason', e)}). "
                         "Check this computer's internet connection.") from None


def _read_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text())
    except (FileNotFoundError, ValueError):
        return {}


def _write_state(s: dict) -> None:
    config.ensure_dirs()
    tmp = STATE_FILE.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(s, f, indent=2)
    tmp.replace(STATE_FILE)


def cloudflared_path() -> Path:
    """cloudflared from the system, or our own copy in <data>/bin (downloaded once from Cloudflare's GitHub)."""
    override = os.environ.get("EARSHOT_CLOUDFLARED")
    if override:
        return Path(override)
    own = BIN_DIR / "cloudflared"
    if own.exists():
        return own
    sys_bin = shutil.which("cloudflared")
    if sys_bin:
        return Path(sys_bin)
    arch = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64",
            "armv7l": "arm", "armv6l": "arm", "i686": "386"}.get(platform.machine().lower())
    if not arch:
        raise RelayError(f"This computer type ({platform.machine()}) is not supported by cloudflared.")
    url = f"https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-{arch}"
    log.info("Downloading cloudflared from %s", url)
    BIN_DIR.mkdir(parents=True, exist_ok=True)
    tmp = own.with_suffix(".part")
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=120) as r, open(tmp, "wb") as f:
            shutil.copyfileobj(r, f)
        if tmp.stat().st_size < 5_000_000:
            raise OSError("download too small")
        tmp.chmod(0o755)
        tmp.replace(own)
    except OSError as e:
        tmp.unlink(missing_ok=True)
        raise RelayError(f"Could not download cloudflared ({e}). Check the internet connection and try again.") from None
    return own


class Anywhere:
    """Runs cloudflared for the paid address and keeps it running. One per server process."""

    def __init__(self):
        self._lock = threading.Lock()
        self._proc: subprocess.Popen | None = None
        self._want = False
        self._gen = 0
        self.state = "off"        # off | starting | on | ended | error
        self.message = ""
        self.log: deque[str] = deque(maxlen=20)
        self._last_check = 0.0

    # ---- public

    def start(self) -> None:
        """At server start: run the tunnel if Anywhere was turned on before."""
        s = _read_state()
        if s.get("ended"):
            self.state, self.message = "ended", "Your Anywhere subscription has ended."
        elif s.get("tunnel_token"):
            self._run(s["tunnel_token"])
        threading.Thread(target=self._check_loop, daemon=True, name="anywhere-check").start()

    def status(self) -> dict:
        s = _read_state()
        return {"state": self.state, "message": self.message, "url": s.get("url", ""), "name": s.get("name", ""),
                "buy_url": f"{RELAY}/buy", "relay": RELAY, "domain": DOMAIN, "log": list(self.log)[-6:]}

    def check_name(self, name: str) -> dict:
        from urllib.parse import quote
        try:
            return _relay("GET", f"/v1/check-name?name={quote(name.strip().lower())}", timeout=10)
        except RelayError as e:
            return {"ok": False, "error": str(e)}

    def connect(self, code: str, name: str) -> dict:
        """Claims the address, saves it, starts the tunnel and makes it the server's public address."""
        r = _relay("POST", "/v1/claim", {"code": code, "name": name, "port": config.PORT})
        if not r.get("ok"):
            raise RelayError(r.get("error") or "The Anywhere service said no.")
        before = config.load()["public_url"]
        old = _read_state()
        previous = old.get("previous", "") if before == old.get("url") else before
        _write_state({"url": r["url"], "name": r["name"], "tunnel_token": r["tunnel_token"],
                      "server_secret": r["server_secret"], "since": int(time.time()),
                      "previous": previous})   # Tailscale/own address from before: back to it if Anywhere stops
        config.save({"public_url": r["url"]})   # the phone, QR code and AI address use it from now on
        self._run(r["tunnel_token"])
        return self.status()

    def disconnect(self) -> dict:
        s = _read_state()
        if s.get("server_secret"):
            try:
                _relay("POST", "/v1/release", secret=s["server_secret"], timeout=15)
            except RelayError as e:
                log.warning("release: %s", e)   # the address ends anyway when the subscription ends
        self._stop()
        self._forget(s, ended=False)
        self.state, self.message = "off", ""
        return self.status()

    def wait_until_on(self, timeout: float = 25) -> None:
        end = time.monotonic() + timeout
        while time.monotonic() < end and self.state == "starting":
            time.sleep(0.25)

    # ---- tunnel process

    def _run(self, token: str) -> None:
        self._stop()
        with self._lock:
            self._want = True
            self._gen += 1
            gen = self._gen
        self.state, self.message = "starting", "Connecting to Cloudflare…"
        threading.Thread(target=self._loop, args=(token, gen), daemon=True, name="anywhere-tunnel").start()

    def _stop(self) -> None:
        with self._lock:
            self._want = False
            self._gen += 1
            p, self._proc = self._proc, None
        if p and p.poll() is None:
            p.terminate()
            try:
                p.wait(10)
            except subprocess.TimeoutExpired:
                p.kill()

    def _alive(self, gen: int) -> bool:
        with self._lock:
            return self._want and self._gen == gen

    def _loop(self, token: str, gen: int) -> None:
        delay = 2
        while self._alive(gen):
            try:
                exe = cloudflared_path()
            except RelayError as e:
                self.state, self.message = "error", str(e)
                time.sleep(min(delay, 300)); delay *= 2
                continue
            env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": str(config.DATA),
                   "TUNNEL_TOKEN": token}   # in the environment, not the command line: `ps` can't show it
            try:
                p = subprocess.Popen([str(exe), "tunnel", "--no-autoupdate", "run"],
                                     env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT, text=True, bufsize=1)
            except OSError as e:
                self.state, self.message = "error", f"Could not start cloudflared: {e}"
                time.sleep(min(delay, 300)); delay *= 2
                continue
            with self._lock:
                if not self._alive_locked(gen):
                    p.terminate()
                    return
                self._proc = p
            for line in p.stdout:
                line = line.rstrip()
                if token in line:
                    line = line.replace(token, "…")
                self.log.append(line[-300:])
                if "Registered tunnel connection" in line or "Connection registered" in line:
                    self.state, self.message, delay = "on", "", 2
                elif ("Unauthorized" in line or "Invalid tunnel secret" in line or "tunnel not found" in line.lower()) \
                        and self.state != "on":
                    self.state, self.message = "error", "Cloudflare did not accept this server's tunnel. " \
                                                       "Turn Anywhere access off and on again."
            p.wait()
            p.stdout.close()
            if not self._alive(gen):
                return
            if self.state == "on":
                self.state, self.message = "starting", "Connection lost. Connecting again…"
            time.sleep(min(delay, 300))
            delay *= 2

    def _alive_locked(self, gen: int) -> bool:
        return self._want and self._gen == gen

    # ---- subscription check

    def _check_loop(self) -> None:
        while True:
            time.sleep(60)
            if time.time() - self._last_check >= CHECK_EVERY_S:
                self.check_now()

    def check_now(self) -> None:
        self._last_check = time.time()
        s = _read_state()
        if not s.get("server_secret"):
            return
        try:
            r = _relay("GET", "/v1/me", secret=s["server_secret"], timeout=15)
        except RelayError:
            return   # offline: keep running, ask again later
        if r.get("active") is False:
            log.info("Anywhere access ended (%s)", r.get("reason"))
            self._stop()
            self._forget(s, ended=True)
            self.state = "ended"
            self.message = ("Your Anywhere subscription has ended." if r.get("reason") == "ended" else
                            "This address now belongs to another computer, or it was turned off.")

    def _forget(self, s: dict, ended: bool) -> None:
        if config.load()["public_url"] == s.get("url"):
            config.save({"public_url": s.get("previous", "")})   # the address from before, or home Wi-Fi
        if ended:
            _write_state({"ended": True, "name": s.get("name", ""), "url": s.get("url", "")})
        else:
            STATE_FILE.unlink(missing_ok=True)


anywhere = Anywhere()


# ---- command line: `sudo earshot anywhere [on|off|status]` (talks to the running service) ----

def _local(method: str, path: str, body: dict | None = None) -> dict:
    req = urllib.request.Request(f"http://127.0.0.1:{config.PORT}{path}", method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": f"Bearer {config.token()}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            raise RelayError(json.loads(e.read()).get("detail") or str(e)) from None
        except ValueError:
            raise RelayError(str(e)) from None
    except OSError as e:
        raise RelayError(f"Earshot is not running ({e}). Start it: sudo earshot restart") from None


def _cli(argv: list[str]) -> int:
    what = argv[0] if argv else "on"
    try:
        st = _local("GET", "/api/anywhere")
        if what == "status":
            print(f"  Anywhere access: {st['state']}" + (f"  {st['url']}" if st.get("url") else ""))
            if st.get("message"):
                print(f"  {st['message']}")
            return 0
        if what == "off":
            _local("DELETE", "/api/anywhere")
            print("  Anywhere access is off. The phone reaches this server on your home Wi-Fi.")
            return 0
        if st["state"] == "on":
            print(f"  Anywhere access is already on: {st['url']}")
            print("  To turn it off: sudo earshot anywhere off")
            return 0
        print(f"""
  Earshot Anywhere gives this server an address like https://your-name.{DOMAIN}
  so the phone reaches it from any place. No account, no router changes.
  No code yet? Get one here: {st['buy_url']}
""")
        code = input("  Paste your access code: ").strip()
        while True:
            name = input(f"  Pick a name for the address (https://<name>.{DOMAIN}): ").strip().lower()
            chk = _local("GET", f"/api/anywhere/name?name={urllib.parse.quote(name)}")
            if chk.get("ok"):
                break
            print(f"  {chk.get('error')}")
        print("  Turning on (up to 30 seconds)…")
        st = _local("POST", "/api/anywhere", {"code": code, "name": name})
        if st["state"] == "on":
            print(f"\n  Done. Your address: {st['url']}")
            print("  The phone moves to it by itself the next time it is on your home Wi-Fi.")
            print("  Or show a new QR code: sudo earshot pair\n")
        else:
            print(f"\n  The address is {st['url']}, but the connection is not up yet: {st['message']}")
            print("  Check again in a minute: sudo earshot anywhere status\n")
        return 0
    except RelayError as e:
        print(f"  {e}")
        return 1
    except (KeyboardInterrupt, EOFError):
        print()
        return 1


if __name__ == "__main__":
    import sys
    sys.exit(_cli(sys.argv[1:]))
