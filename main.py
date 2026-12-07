"""Example project: tracks the brightest spot in view and draws it on the phone. Replace with your own logic."""

import asyncio
import time
from pathlib import Path

import cv2

from camkit import Camera, Frame

cam = Camera(
    settings={
        "fps": 8,
        "maxSize": 640,
        "quality": 0.6,
    }
)


def brightest(img) -> tuple[int, int, float]:
    gray = cv2.GaussianBlur(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), (21, 21), 0)
    _, value, _, (x, y) = cv2.minMaxLoc(gray)
    return x, y, value


@cam.on_frame
async def track(frame: Frame) -> None:
    x, y, value = await asyncio.to_thread(brightest, frame.bgr)
    u, v = frame.to_norm(x, y)
    await cam.overlay([{"type": "circle", "x": u, "y": v, "r": 0.04, "color": "#ffd60a", "label": f"{value:.0f}"}], ttl=1)


@cam.action("snapshot", label="Snapshot", icon="camera")
async def snapshot() -> None:
    frame = await cam.capture(quality=0.95, maxSize=None, crop=None)
    path = frame.save(Path("captures") / time.strftime("%Y%m%d-%H%M%S"))
    await cam.say(f"Saved {path.name} ({frame.width}×{frame.height})", ttl=3, tone="ok")


@cam.on_connect
async def greet() -> None:
    await cam.say("Connected", ttl=2, tone="ok")


if __name__ == "__main__":
    cam.run()
