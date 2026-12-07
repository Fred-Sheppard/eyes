# taispeaint

Template for phone-camera vision projects. The phone opens a page served from this machine over Tailscale, streams
camera frames over a WebSocket, and a Python backend processes them. Agents working on a project should read
[AGENTS.md](AGENTS.md).

## Run

```sh
uv sync
./dev                        # PORT=8766 ./dev for another port
tailscale serve --bg 8765    # once per port
```

Open the `https://<machine>.ts.net/` URL on the phone and allow the camera. `http://localhost:8765/view` on the laptop
shows what the backend receives and lets you edit settings.

## Phone UI

- **Position camera / Done**: toggles the full-screen preview for aiming the phone. The dashed box is the crop region
  that gets sent. When the preview is hidden, the live view shrinks into this tile and the rest of the screen is big buttons.
- **Pause / Resume**, **camera picker** (lens), **Light** (only when the camera has a torch).
- Blue buttons are project actions defined in `main.py`.
- The status pill shows the connection dot, upload fps, frame size and app version.

## Avoiding camera re-prompts

Code changes do not reload the page:

- Python changes restart the server, and the phone reconnects on its own.
- Changes under `web/app/` are swapped into the running page, and an "App updated" toast confirms it.

Only changes to `web/shell.js` / `web/index.html` need a reload. The phone reloads itself for those. If you use a
browser that can't always allow the camera (e.g. Firefox on iOS), use `Camera(auto_reload_shell=False)` so it shows a
"Reload page" banner instead.

Tested on iOS 18: hot swaps, server restarts, lens switches, lock/unlock and backend reloads all happen without a camera
prompt. Pressing Safari's own reload button does prompt, unless the site is set to always allow the camera: in Safari
tap **aA → Website Settings → Camera → Allow**.

## Tips

- Lock the phone's rotation; frame orientation follows the device.
- The screen is kept awake while the camera runs (Screen Wake Lock, iOS 16.4+).
