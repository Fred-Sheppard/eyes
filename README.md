# Eyes

Template for phone-camera vision projects. The phone opens a page served from this machine over Tailscale, streams
camera frames over a WebSocket, and a Python backend processes them. Agents working on a project should read
[AGENTS.md](AGENTS.md).

## Run

```sh
uv sync
./dev                        # PORT=8766 ./dev for another port
tailscale serve --bg 8765    # once per port
```

Open the `https://<machine>.ts.net/` URL on the phone and allow the camera. On the laptop, `http://localhost:8765/` redirects to `/view`, which
shows what the backend receives and lets you edit settings.

## Tips

- Lock the phone's rotation; frame orientation follows the device.
- The screen should be kept awake while the camera runs (Screen Wake Lock, iOS 16.4+).
