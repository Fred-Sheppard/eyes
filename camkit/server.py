"""Phone camera bridge: a phone browser streams frames over a WebSocket, the backend processes them and drives the phone."""

import asyncio
import hashlib
import json
import logging
import os
import struct
import subprocess
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from inspect import iscoroutinefunction
from pathlib import Path
from typing import Any, Awaitable, Callable

from aiohttp import WSMsgType, web
from watchfiles import awatch

log = logging.getLogger("camkit")

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
APP_DIR = WEB / "app"
SHELL_FILES = (WEB / "index.html", WEB / "shell.js")
STATE_DIR = ROOT / ".camkit"
OVERRIDES_FILE = STATE_DIR / "overrides.json"

DEFAULT_SETTINGS: dict[str, Any] = {
    # Camera choice; deviceId (from /api/status devices) wins over facingMode
    "facingMode": "environment",
    "deviceId": None,
    # Requested sensor resolution and rate; the phone picks the closest it supports
    "width": 1920,
    "height": 1080,
    "frameRate": 30,
    # Upload pipeline
    "fps": 5,  # frames per second sent to the backend; 0 = only on capture()
    "format": "jpeg",  # jpeg | webp | png (iOS Safari cannot encode webp and falls back to png)
    "quality": 0.7,
    "maxSize": None,  # longest edge in px after crop; None = native
    "crop": None,  # [x, y, w, h] as fractions of the full frame
    "rotate": 0,  # 0 | 90 | 180 | 270, clockwise, applied after crop
    "paused": False,
    # MediaStreamTrack constraints, e.g. zoom, torch, exposureMode, exposureCompensation, focusMode, whiteBalanceMode
    "track": {},
}
CAPTURE_KEYS = {"format", "quality", "maxSize", "crop", "rotate"}

Handler = Callable[..., Awaitable[Any]]


def _hash_files(paths) -> str:
    h = hashlib.sha1()
    for p in sorted(paths):
        h.update(str(p.relative_to(WEB)).encode())
        h.update(p.read_bytes())
    return h.hexdigest()[:10]


def app_version() -> str:
    # Editor temp files would otherwise trigger spurious hot swaps
    files = (p for p in APP_DIR.rglob("*") if p.is_file() and not p.name.startswith(".") and not p.name.endswith("~"))
    return _hash_files(files)


def shell_version() -> str:
    return _hash_files(p for p in SHELL_FILES if p.exists())


def tailscale_url(port: int) -> str | None:
    try:
        out = subprocess.run(["tailscale", "serve", "status", "--json"], capture_output=True, text=True, timeout=3).stdout
        for hostport, cfg in (json.loads(out or "{}").get("Web") or {}).items():
            for path, handler in (cfg.get("Handlers") or {}).items():
                if handler.get("Proxy", "").rstrip("/").endswith(f":{port}"):
                    return f"https://{hostport.removesuffix(':443')}{path}"
    except Exception:
        pass
    return None


@dataclass
class Frame:
    """One image from the phone. Pixel coordinates refer to this (cropped, scaled, rotated) image."""

    data: bytes
    meta: dict
    received: float = field(default_factory=time.time)
    _bgr: Any = field(default=None, repr=False)

    @property
    def width(self) -> int:
        return self.meta["w"]

    @property
    def height(self) -> int:
        return self.meta["h"]

    @property
    def seq(self) -> int:
        return self.meta.get("seq", 0)

    @property
    def age(self) -> float:
        return time.time() - self.received

    @property
    def content_type(self) -> str:
        return self.meta.get("type") or "image/jpeg"

    @property
    def bgr(self):
        """Decoded BGR numpy array, cached."""
        if self._bgr is None:
            import cv2
            import numpy as np

            self._bgr = cv2.imdecode(np.frombuffer(self.data, np.uint8), cv2.IMREAD_COLOR)
        return self._bgr

    def to_norm(self, x: float, y: float) -> tuple[float, float]:
        """Map a pixel in this image to [0, 1] coordinates of the full camera frame, which overlays use."""
        u, v = x / self.width, y / self.height
        rot = self.meta.get("rotate", 0)
        if rot == 90:
            u, v = v, 1 - u
        elif rot == 180:
            u, v = 1 - u, 1 - v
        elif rot == 270:
            u, v = 1 - v, u
        cx, cy, cw, ch = self.meta.get("crop") or (0, 0, 1, 1)
        return cx + u * cw, cy + v * ch

    def save(self, path: str | Path) -> Path:
        path = Path(path)
        if not path.suffix:
            path = path.with_suffix("." + self.content_type.split("/")[-1].replace("jpeg", "jpg"))
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(self.data)
        return path


class Camera:
    """Backend side of the phone camera. Register handlers with the decorators, then call run()."""

    def __init__(self, settings: dict | None = None, auto_reload_shell: bool = True):
        """auto_reload_shell: reload the phone page when web/shell.js or web/index.html changes, instead of showing a
        "Reload page" banner. Only reloads prompt for the camera, unless the browser is set to always allow it."""
        self._check(settings or {})
        self.auto_reload_shell = auto_reload_shell
        self.defaults = {**DEFAULT_SETTINGS, **(settings or {})}
        self.overrides: dict = self._load_overrides()
        self.clients: dict[web.WebSocketResponse, dict] = {}
        self.latest: Frame | None = None
        self.frames_received = 0
        self.app_version = app_version()
        self.shell_version = shell_version()
        self._frame_handler: Handler | None = None
        self._connect_handlers: list[Handler] = []
        self._actions: dict[str, dict] = {}
        self._pending: Frame | None = None
        self._frame_ready = asyncio.Event()
        self._frame_cond = asyncio.Condition()
        self._captures: dict[str, asyncio.Future] = {}
        self._rx_times: deque[float] = deque(maxlen=300)
        self._source: web.WebSocketResponse | None = None
        self._last_say: dict | None = None
        self._tasks: list[asyncio.Task] = []
        self._port = 0

    # ---- settings

    @property
    def settings(self) -> dict:
        merged = {**self.defaults, **self.overrides}
        merged["track"] = {**self.defaults.get("track", {}), **self.overrides.get("track", {})}
        return merged

    @staticmethod
    def _check(changes: dict) -> None:
        if bad := set(changes) - set(DEFAULT_SETTINGS):
            raise ValueError(f"unknown setting(s) {sorted(bad)}; valid: {sorted(DEFAULT_SETTINGS)}")
        if "track" in changes and not isinstance(changes["track"], dict):
            raise ValueError("track must be a dict of MediaStreamTrack constraints")

    def _load_overrides(self) -> dict:
        try:
            return json.loads(OVERRIDES_FILE.read_text())
        except (FileNotFoundError, json.JSONDecodeError):
            return {}

    def _save_overrides(self) -> None:
        STATE_DIR.mkdir(exist_ok=True)
        OVERRIDES_FILE.write_text(json.dumps(self.overrides, indent=2))

    async def configure(self, **changes) -> dict:
        """Change phone settings live. Kept as persisted overrides on top of the code defaults until reset_settings().

        track entries merge into the existing ones; a None track value drops that override.
        """
        self._check(changes)
        for key, value in changes.items():
            if key == "track":
                track = {**self.overrides.get("track", {}), **value}
                self.overrides["track"] = {k: v for k, v in track.items() if v is not None}
                if not self.overrides["track"]:
                    del self.overrides["track"]
            elif value == self.defaults.get(key):
                self.overrides.pop(key, None)
            else:
                self.overrides[key] = value
        self._save_overrides()
        await self._broadcast({"type": "settings", "settings": self.settings})
        return self.settings

    async def reset_settings(self, *keys: str) -> dict:
        """Drop runtime overrides (all, or just the given keys) so the code defaults apply again."""
        for key in keys or list(self.overrides):
            self.overrides.pop(key, None)
        self._save_overrides()
        await self._broadcast({"type": "settings", "settings": self.settings})
        return self.settings

    # ---- talking to the phone

    async def say(self, text: str, ttl: float | None = None, tone: str = "info") -> None:
        """Show a banner on the phone; tone is info | ok | warn | error. Empty text clears it."""
        msg = {"type": "say", "text": text, "ttl": ttl, "tone": tone}
        self._last_say = msg if text and ttl is None else None
        await self._broadcast(msg)

    async def overlay(self, shapes: list[dict], ttl: float | None = None) -> None:
        """Draw shapes over the phone preview, in [0, 1] full-frame coordinates (see Frame.to_norm).

        Shapes: rect {x,y,w,h}, circle {x,y,r (fraction of frame width)}, line {points, closed},
        point {x,y}, text {x,y,text}. All take optional color, width, label, fill, size.
        """
        await self._broadcast({"type": "overlay", "shapes": shapes, "ttl": ttl})

    async def capture(self, timeout: float = 5.0, **opts) -> Frame:
        """Ask the phone for one frame now, optionally overriding format/quality/maxSize/crop/rotate."""
        if bad := set(opts) - CAPTURE_KEYS:
            raise ValueError(f"capture() accepts {sorted(CAPTURE_KEYS)}, not {sorted(bad)}")
        ws = self._source if self._source in self.clients else next(reversed(self.clients), None)
        if ws is None:
            raise RuntimeError("no phone connected")
        rid = uuid.uuid4().hex[:8]
        fut = asyncio.get_running_loop().create_future()
        self._captures[rid] = fut
        try:
            await ws.send_str(json.dumps({"type": "capture", "id": rid, "opts": opts}))
            return await asyncio.wait_for(fut, timeout)
        finally:
            self._captures.pop(rid, None)

    async def next_frame(self, timeout: float | None = None) -> Frame:
        """Wait for the next streamed frame."""

        async def wait():
            async with self._frame_cond:
                await self._frame_cond.wait()
                return self.latest

        return await asyncio.wait_for(wait(), timeout)

    async def reload(self) -> int:
        """Hard-reload the phone page. Only needed after shell changes; iOS may ask for the camera again."""
        await self._broadcast({"type": "reload"})
        return len(self.clients)

    # ---- registration

    def on_frame(self, fn: Handler) -> Handler:
        """Register the frame handler. It gets the newest frame; frames that arrive while it runs are dropped."""
        if not iscoroutinefunction(fn):
            raise TypeError("on_frame handlers must be async; move heavy CV into asyncio.to_thread()")
        self._frame_handler = fn
        return fn

    def action(self, id: str, label: str | None = None, icon: str | None = None):
        """Register a button on the phone that calls the decorated async function when pressed.

        icon names one of the icons in web/app/icons.js (camera, target, crosshair, reset, check, save, trash, flag, zap).
        """

        def deco(fn: Handler) -> Handler:
            self._actions[id] = {"label": label or id.replace("_", " ").title(), "icon": icon, "fn": fn}
            return fn

        return deco

    def on_connect(self, fn: Handler) -> Handler:
        """Run an async function whenever a phone connects."""
        self._connect_handlers.append(fn)
        return fn

    # ---- internals

    def _hello(self) -> dict:
        return {
            "type": "hello",
            "version": self.app_version,
            "shell": self.shell_version,
            "autoReloadShell": self.auto_reload_shell,
            "settings": self.settings,
            "actions": [{"id": k, "label": v["label"], "icon": v["icon"]} for k, v in self._actions.items()],
        }

    async def _broadcast(self, msg: dict) -> None:
        data = json.dumps(msg)
        await asyncio.gather(*(ws.send_str(data) for ws in list(self.clients)), return_exceptions=True)

    async def _guarded(self, coro: Awaitable, what: str) -> None:
        try:
            await coro
        except Exception as e:
            log.exception("%s failed", what)
            await self.say(f"{what} failed: {e}", ttl=6, tone="error")

    async def _ingest(self, ws: web.WebSocketResponse, data: bytes) -> Frame:
        (hlen,) = struct.unpack_from(">I", data)
        frame = Frame(data[4 + hlen :], json.loads(data[4 : 4 + hlen]))
        self.latest = frame
        self.frames_received += 1
        self._source = ws
        if req := frame.meta.get("req"):
            if (fut := self._captures.get(req)) and not fut.done():
                fut.set_result(frame)
        else:
            self._rx_times.append(frame.received)
            self._pending = frame
            self._frame_ready.set()
        async with self._frame_cond:
            self._frame_cond.notify_all()
        return frame

    async def _process_loop(self) -> None:
        last_err, last_err_at = None, 0.0
        while True:
            await self._frame_ready.wait()
            self._frame_ready.clear()
            frame, self._pending = self._pending, None
            if frame is None or self._frame_handler is None:
                continue
            try:
                await self._frame_handler(frame)
            except Exception as e:
                # A broken handler fails on every frame; log each distinct error at most every 10s
                now = time.time()
                if repr(e) != last_err or now - last_err_at > 10:
                    log.exception("on_frame handler failed")
                    last_err, last_err_at = repr(e), now

    async def _on_message(self, ws: web.WebSocketResponse, msg: dict) -> None:
        kind = msg.get("type")
        if kind == "ping":
            await ws.send_str('{"type":"pong"}')
        elif kind == "status":
            self.clients[ws]["status"] = msg.get("status", {})
        elif kind == "log":
            level = {"error": logging.ERROR, "warn": logging.WARNING}.get(msg.get("level"), logging.INFO)
            log.log(level, "[phone] %s", msg.get("msg"))
        elif kind == "set":
            try:
                await self.configure(**msg.get("settings", {}))
                log.info("phone set %s", msg.get("settings"))
            except ValueError as e:
                log.warning("phone sent bad settings: %s", e)
        elif kind == "action":
            if action := self._actions.get(msg.get("id")):
                log.info("action %s", msg["id"])
                asyncio.create_task(self._guarded(action["fn"](), action["label"]))
            else:
                log.warning("unknown action %s", msg.get("id"))
        elif kind == "capture_error":
            if (fut := self._captures.get(msg.get("id"))) and not fut.done():
                fut.set_exception(RuntimeError(f"phone could not capture: {msg.get('error')}"))

    async def _ws(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(max_msg_size=32 * 1024 * 1024, heartbeat=10)
        await ws.prepare(request)
        remote = request.headers.get("X-Forwarded-For", request.remote)
        self.clients[ws] = {"remote": remote, "connected": time.time(), "status": {}}
        log.info("phone connected from %s (%d connected)", remote, len(self.clients))
        await ws.send_str(json.dumps(self._hello()))
        if self._last_say:
            await ws.send_str(json.dumps(self._last_say))
        for fn in self._connect_handlers:
            asyncio.create_task(self._guarded(fn(), "on_connect"))
        try:
            async for msg in ws:
                if msg.type == WSMsgType.BINARY:
                    try:
                        frame = await self._ingest(ws, msg.data)
                    except Exception:
                        log.exception("bad frame from phone")
                        continue
                    await ws.send_str(json.dumps({"type": "ack", "seq": frame.seq, "req": frame.meta.get("req")}))
                elif msg.type == WSMsgType.TEXT:
                    await self._on_message(ws, json.loads(msg.data))
        finally:
            self.clients.pop(ws, None)
            log.info("phone disconnected from %s (%d connected)", remote, len(self.clients))
        return ws

    async def _watch_web(self) -> None:
        async for _ in awatch(WEB):
            if (v := app_version()) != self.app_version:
                self.app_version = v
                log.info("web/app changed, hot-swapping phone UI to %s", v)
                await self._broadcast({"type": "code", "version": v})
            if (v := shell_version()) != self.shell_version:
                self.shell_version = v
                if self.auto_reload_shell:
                    log.warning("shell changed; reloading the phone page")
                else:
                    log.warning("shell changed; the phone shows a reload banner (or POST /api/reload)")
                await self._broadcast({"type": "shell", "version": v})

    def rx_fps(self, window: float = 3.0) -> float:
        now = time.time()
        t = [x for x in self._rx_times if now - x <= window]
        if len(t) < 2 or now - t[-1] > 2:
            return 0.0
        return round((len(t) - 1) / (t[-1] - t[0]), 2)

    def status(self) -> dict:
        f = self.latest
        return {
            "app_version": self.app_version,
            "shell_version": self.shell_version,
            "frames_received": self.frames_received,
            "rx_fps": self.rx_fps(),
            "latest": f and {"w": f.width, "h": f.height, "bytes": len(f.data), "seq": f.seq, "age_s": round(f.age, 2)},
            "settings": self.settings,
            "overrides": self.overrides,
            "actions": [{"id": k, "label": v["label"], "icon": v["icon"]} for k, v in self._actions.items()],
            "clients": [
                {"remote": c["remote"], "connected_s": round(time.time() - c["connected"]), "status": c["status"]}
                for c in self.clients.values()
            ],
        }

    # ---- HTTP

    def make_app(self) -> web.Application:
        app = web.Application()
        app.on_startup.append(self._on_startup)
        app.on_shutdown.append(self._on_shutdown)
        r = app.router
        r.add_get("/", self._index)
        r.add_get("/shell.js", _static(WEB / "shell.js"))
        r.add_get("/v/{version}/{path:.+}", self._app_file)
        r.add_get("/view", _static(WEB / "view.html"))
        r.add_get("/ws", self._ws)
        r.add_get("/latest.jpg", self._latest)
        r.add_get("/stream.mjpg", self._mjpeg)
        r.add_get("/api/status", self._api_status)
        r.add_get("/api/config", self._get_config)
        r.add_post("/api/config", self._post_config)
        r.add_post("/api/config/reset", self._reset_config)
        r.add_post("/api/say", self._api_say)
        r.add_post("/api/overlay", self._api_overlay)
        r.add_post("/api/reload", self._api_reload)
        r.add_get("/api/capture", self._api_capture)
        r.add_post("/api/action/{id}", self._api_action)
        return app

    async def _index(self, request: web.Request) -> web.Response:
        # tailscale serve always adds X-Forwarded-For, so its absence means a browser on this machine
        if "X-Forwarded-For" not in request.headers and "camera" not in request.query:
            raise web.HTTPFound("view")
        html = (WEB / "index.html").read_text().replace("%SHELL_VERSION%", self.shell_version)
        return _nostore(web.Response(text=html, content_type="text/html"))

    async def _app_file(self, request: web.Request) -> web.StreamResponse:
        # The version segment only busts the module cache; the current file is always served
        path = (APP_DIR / request.match_info["path"]).resolve()
        if not path.is_relative_to(APP_DIR) or not path.is_file():
            raise web.HTTPNotFound()
        return _nostore(web.FileResponse(path))

    async def _latest(self, _: web.Request) -> web.Response:
        if not self.latest:
            raise web.HTTPNotFound(text="no frame yet")
        return _nostore(web.Response(body=self.latest.data, content_type=self.latest.content_type))

    async def _mjpeg(self, request: web.Request) -> web.StreamResponse:
        resp = web.StreamResponse(headers={"Content-Type": "multipart/x-mixed-replace; boundary=frame", "Cache-Control": "no-store"})
        await resp.prepare(request)
        try:
            while True:
                f = await self.next_frame()
                head = f"--frame\r\nContent-Type: {f.content_type}\r\nContent-Length: {len(f.data)}\r\n\r\n"
                await resp.write(head.encode() + f.data + b"\r\n")
        except (ConnectionResetError, asyncio.CancelledError):
            pass
        return resp

    async def _api_status(self, _: web.Request) -> web.Response:
        return web.json_response(self.status())

    async def _get_config(self, _: web.Request) -> web.Response:
        return web.json_response({"settings": self.settings, "overrides": self.overrides, "defaults": self.defaults})

    async def _post_config(self, request: web.Request) -> web.Response:
        try:
            return web.json_response(await self.configure(**await request.json()))
        except (ValueError, TypeError) as e:
            return web.json_response({"error": str(e)}, status=400)

    async def _reset_config(self, request: web.Request) -> web.Response:
        keys = await request.json() if request.can_read_body else []
        return web.json_response(await self.reset_settings(*keys))

    async def _api_say(self, request: web.Request) -> web.Response:
        body = await request.text()
        try:
            msg = json.loads(body)
        except json.JSONDecodeError:
            msg = {"text": body.strip()}
        await self.say(msg.get("text", ""), msg.get("ttl"), msg.get("tone", "info"))
        return web.json_response({"sent_to": len(self.clients)})

    async def _api_overlay(self, request: web.Request) -> web.Response:
        body = await request.json()
        shapes, ttl = (body, None) if isinstance(body, list) else (body.get("shapes", []), body.get("ttl"))
        await self.overlay(shapes, ttl)
        return web.json_response({"sent_to": len(self.clients)})

    async def _api_reload(self, _: web.Request) -> web.Response:
        return web.json_response({"sent_to": await self.reload()})

    async def _api_capture(self, request: web.Request) -> web.Response:
        q = request.query
        opts: dict[str, Any] = {"quality": float(q.get("quality", 0.92)), "maxSize": None, "crop": None}
        if "maxSize" in q:
            opts["maxSize"] = int(q["maxSize"])
        if "format" in q:
            opts["format"] = q["format"]
        if q.get("crop") == "1":
            del opts["crop"]
        try:
            f = await self.capture(**opts)
        except (RuntimeError, asyncio.TimeoutError) as e:
            return web.json_response({"error": str(e) or "timed out"}, status=503)
        return _nostore(web.Response(body=f.data, content_type=f.content_type, headers={"X-Frame-Meta": json.dumps(f.meta)}))

    async def _api_action(self, request: web.Request) -> web.Response:
        id = request.match_info["id"]
        if id not in self._actions:
            return web.json_response({"error": f"unknown action {id}", "actions": list(self._actions)}, status=404)
        await self._guarded(self._actions[id]["fn"](), self._actions[id]["label"])
        return web.json_response({"ok": True})

    # ---- lifecycle

    async def _on_startup(self, _: web.Application) -> None:
        self._tasks = [asyncio.create_task(self._process_loop()), asyncio.create_task(self._watch_web())]
        log.info("viewer: http://localhost:%d/view (laptop camera: http://localhost:%d/?camera)", self._port, self._port)
        if self.overrides:
            log.info("runtime overrides active (POST /api/config/reset to drop): %s", json.dumps(self.overrides))
        if url := await asyncio.to_thread(tailscale_url, self._port):
            log.info("phone: %s", url)
        else:
            log.info("phone: run `tailscale serve --bg %d` and open the https URL it prints", self._port)

    async def _on_shutdown(self, _: web.Application) -> None:
        for t in self._tasks:
            t.cancel()
        # Open sockets would otherwise hold up a dev restart until the shutdown timeout
        await asyncio.gather(*(ws.close(code=1001) for ws in list(self.clients)), return_exceptions=True)

    def run(self, host: str = "127.0.0.1", port: int | None = None) -> None:
        STATE_DIR.mkdir(exist_ok=True)
        logging.basicConfig(
            level=logging.INFO,
            format="%(asctime)s %(levelname)-7s %(message)s",
            datefmt="%H:%M:%S",
            handlers=[logging.StreamHandler(), logging.FileHandler(STATE_DIR / "server.log")],
        )
        self._port = port or int(os.environ.get("PORT", 8765))
        web.run_app(self.make_app(), host=host, port=self._port, print=None, access_log=None, shutdown_timeout=2)


def _nostore(resp: web.StreamResponse) -> web.StreamResponse:
    resp.headers["Cache-Control"] = "no-store"
    return resp


def _static(path: Path):
    async def handler(_: web.Request) -> web.StreamResponse:
        return _nostore(web.FileResponse(path))

    return handler
