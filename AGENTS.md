# Phone camera vision template

A phone's browser streams camera frames over a WebSocket to a Python backend on this machine (reached through
`tailscale serve`). The backend processes frames and drives the phone: settings, banners, overlays, buttons.

## Starting a new project from this template

```sh
rsync -a --exclude .venv --exclude .camkit --exclude captures --exclude __pycache__ <template>/ <new-project>/
cd <new-project> && uv sync
```

Then rename the project in `pyproject.toml` and replace `main.py` with the project's logic. Pick a free port and
check it isn't already proxied by another project (`tailscale serve status`).

## Layout

| Path | What | Edit? |
|---|---|---|
| `main.py` | Project logic: frame handler, actions, default settings | Yes, this is the project |
| `camkit/server.py` | `Camera` and `Frame`, the WebSocket/HTTP server, settings, hot-swap watcher | Extend if needed |
| `web/app/*` | Phone UI and frame capture pipeline, **hot-swapped live** | Only for UI the user must touch |
| `web/shell.js`, `web/index.html` | Stable shell holding the camera stream and socket | **Avoid**: changes force a page reload |
| `web/view.html` | Laptop viewer at `/view`: live frames, settings editor, status | Optional |
| `.camkit/` | `overrides.json` (runtime settings), `server.log` | Generated |

## The rule that shapes everything: never make the user reload the phone

Reloading makes iOS ask for camera permission again, and the phone is usually mounted somewhere awkward.

- **Python changes**: `./dev` restarts the server; the phone reconnects within ~3s and keeps its camera.
- **`web/app/*` changes**: the server sees the change and the phone re-imports the app module in place. The camera stream
  survives, and the phone shows an "App updated" toast. If the new code fails to import (syntax error), the old version keeps
  running and the error appears in the server log as `[phone] app … failed to load`.
- **Shell changes** (`web/shell.js`, `web/index.html`): the phone reloads the page automatically, including a phone
  that reconnects later with an old shell. This is `Camera(auto_reload_shell=True)`, the default. Auto reloads are
  limited to one every 30s per tab, so a shell that won't update can't loop; the "Page shell changed / Reload" banner
  shows instead. With `auto_reload_shell=False` the banner always shows, and the reload is left to the user or to
  `POST /api/reload` (`await cam.reload()`). Reloads are only prompt-free when the browser is set to always allow the
  camera for the site; Safari supports this, but Firefox on iOS cannot. Turn auto reload off for users on such browsers.
  The shell has no fallback: if a shell edit breaks the page, the phone stays on "Connecting…" until someone reloads it
  by hand. So keep shell edits rare and small, and test them on localhost first.
- **Settings** (fps, crop, exposure…) never need code changes or reloads; see below.

### Writing hot-swappable app code (`web/app/`)

`main.js` exports `mount(ctx, carry)` and `unmount()`. Each version is a fresh module instance. Register everything
through `ctx` so the shell can tear it down before the next version mounts:
`ctx.on(type, fn)` (server messages and local events `open`, `close`, `camera`, `visibility`),
`ctx.listen(target, event, fn)`, `ctx.every(ms, fn)`, `ctx.after(ms, fn)`, `ctx.cleanup(fn)`.
Raw `setInterval`/`addEventListener` calls leak across swaps. Check `ctx.alive()` after awaits.
Use `ctx.root` for DOM (cleared on swap). Leave `ctx.video` (shell-owned `<video>`) in place and style it from CSS.
`ctx.camera.ensure(settings)` only calls `getUserMedia` again when the device changes.
Use relative URLs only, so the app also works when served under a tailscale path prefix.

## UI policy

The phone shows only what the person needs while setting up or resetting the camera: preview toggle (to position the
phone), pause, camera/lens choice, light, plus project buttons. Anything the code can decide belongs in the backend as
a setting, not as a phone control. Add project buttons from Python with `@cam.action`; no frontend change is needed. Buttons are icon + short caption:
give each action a one or two word `label` and an `icon` from `web/app/icons.js`. To add an icon, copy its SVG paths
from Lucide (lucide.dev) into that file.
Buttons are large tiles because the phone is often mounted at an awkward angle.

## Python API (`from camkit import Camera, Frame`)

```python
cam = Camera(settings={"fps": 4, "maxSize": 800, "crop": [0.2, 0.1, 0.6, 0.8]})   # code defaults
# Camera(..., auto_reload_shell=False) shows a reload banner instead of reloading on shell changes

@cam.on_frame                      # newest frame only; frames arriving while this runs are dropped
async def handle(frame: Frame):    # must be async: run heavy CV with `await asyncio.to_thread(fn, frame.bgr)`
    frame.bgr                      # BGR numpy array (decoded lazily, cached)
    frame.data, frame.meta         # encoded bytes; meta has w, h, src, crop, rotate, seq, ts
    u, v = frame.to_norm(x, y)     # pixel in this frame -> [0,1] full-frame coords for overlays

@cam.action("calibrate", label="Calibrate", icon="target")   # big button on the phone; icon names in web/app/icons.js
async def calibrate(): ...

@cam.on_connect
async def hello(): await cam.say("Point at the board", tone="info")

await cam.configure(fps=10, track={"zoom": 2})   # live; persisted to .camkit/overrides.json
await cam.reset_settings()                       # back to code defaults
await cam.say("Move closer", ttl=3, tone="warn") # banner: info | ok | warn | error; "" clears
await cam.overlay([{"type": "rect", "x": .1, "y": .1, "w": .3, "h": .2, "label": "card"}], ttl=1)
frame = await cam.capture(quality=0.95, maxSize=None, crop=None)  # one-off frame, works while paused / fps=0
frame = await cam.next_frame(timeout=5)
cam.latest                                       # most recent frame or None
cam.run()                                        # PORT env var, default 8765
```

Overlay shapes use full-frame `[0,1]` coordinates: `rect {x,y,w,h}`, `circle {x,y,r}` (r is a fraction of the frame
width), `line {points:[[x,y],…], closed}`, `point {x,y}`, `text {x,y,text}`. Optional: `color`, `width`, `label`,
`fill` (true or an alpha value), `size`. Give the overlay a `ttl` when it is driven by per-frame results, so it clears if
processing stops.

## Settings

| Key | Default | Notes |
|---|---|---|
| `fps` | 5 | Upload rate. `0` = nothing streamed; use `capture()` |
| `quality` | 0.7 | Encoder quality 0–1 |
| `format` | `jpeg` | `jpeg`, `png`, `webp` (iOS cannot encode webp and silently sends png; check `frame.meta["type"]`) |
| `maxSize` | None | Longest edge in px after crop. Smaller uploads mean less latency over the relay |
| `crop` | None | `[x, y, w, h]` fractions of the full frame. Shown on the phone preview as a dashed box |
| `rotate` | 0 | 0/90/180/270 clockwise, applied after crop |
| `paused` | False | The user can also toggle this |
| `width`, `height`, `frameRate` | 1920, 1080, 30 | Requested sensor mode (ideal, not exact) |
| `facingMode` / `deviceId` | `environment` / None | The user picks the lens on the phone; ids are in status `devices` |
| `track` | `{}` | Raw MediaStreamTrack constraints: `zoom`, `torch`, `exposureMode`, `exposureCompensation`, `exposureTime`, `iso`, `focusMode`, `focusDistance`, `whiteBalanceMode`, `colorTemperature`… |

Support for `track` constraints varies by device. After applying them, the phone reports each key in `/api/status` →
`clients[].status.track` as `ok`, `unsupported` or `got <actual value>`. `capabilities` lists the ranges. Removing a
`track` key returns it to the camera's value from when it was opened. Changing a setting in code while an override for
it exists has no effect until the override is reset. The server logs active overrides at startup.

**Verified on an iPhone (iOS 18, Safari):** `zoom` (0.5–10), `torch`, `whiteBalanceMode` (`manual`/`continuous`) and
`focusDistance` are exposed. **No exposure controls** (`exposureMode`, `exposureCompensation`, `exposureTime`, `iso`)
are available, so handle brightness in processing or with lighting/torch. Lenses show up as separate devices (Front, Back,
Back Ultra Wide, Back Dual Wide). The default `environment` camera is the Dual Wide virtual device, which switches
lenses on its own. Pin a specific lens with `deviceId` if that matters. Hot swaps, lens switches, server restarts,
lock/unlock and `POST /api/reload` all ran without a camera prompt. Only the user pressing Safari's reload button
prompts, and only while the site's camera permission is still "Ask".

On iOS the frame orientation follows the phone's orientation. Ask the user to lock rotation, or set `rotate`.

## Dev loop for agents

```sh
PORT=8766 ./dev                      # run in the background; restarts on .py changes
curl -s localhost:8766/api/status    # app/shell versions, rx_fps, settings, overrides, phone status (camera, caps, errors)
curl -s localhost:8766/latest.jpg -o /tmp/f.jpg      # then look at it
curl -s 'localhost:8766/api/capture?quality=0.95' -o /tmp/full.jpg   # fresh full-res frame (add maxSize=, crop=1)
curl -s -XPOST localhost:8766/api/config -d '{"fps": 2, "crop": [0.25,0.25,0.5,0.5]}'
curl -s -XPOST localhost:8766/api/config/reset
curl -s -XPOST localhost:8766/api/say -d '{"text": "Tilt the phone down", "ttl": 4}'
curl -s -XPOST localhost:8766/api/overlay -d '{"shapes": [...], "ttl": 2}'
curl -s -XPOST localhost:8766/api/action/snapshot     # press a phone button from here
curl -s -XPOST localhost:8766/api/reload              # hard reload; last resort
```

The phone's JS errors and `ctx.log/warn/error` output go to the server log with a `[phone]` prefix
(`.camkit/server.log`). The user can watch what the backend sees at `http://localhost:PORT/view`.

**Testing without the phone:** on this machine, `/` redirects to `/view`. `http://localhost:PORT/?camera` opens the
phone page in a laptop browser, using the laptop camera; it works because localhost counts as a secure
context. For automated tests, Playwright with installed Chrome
(`channel="chrome"`, opening `/?camera`, args `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`) provides a synthetic
camera. `window.camShell.bootedAt` only changes on a real page reload, and `window.camShell.appVersion` shows the
mounted app version. Use them to assert that a change was hot-swapped rather than reloaded.

**Phone:** `tailscale serve --bg PORT` then open the printed `https://…ts.net/` URL (the server prints it at startup if
serve is already set up). To run several projects at once, serve them on separate paths:
`tailscale serve --bg --set-path /myproj PORT` and open `…ts.net/myproj/`, keeping the trailing slash.
