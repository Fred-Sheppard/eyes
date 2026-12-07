// Encodes video frames per the backend settings and uploads them with ack-based flow control,
// so a slow link drops frames instead of building up latency.
const MAX_INFLIGHT = 2;
const STALL_MS = 3000;

export function createCapture(ctx) {
  const video = ctx.video;
  const canvas = document.createElement('canvas');
  const g = canvas.getContext('2d');
  const sent = [];
  let unloading = false, settings = null, seq = 0, inflight = 0, lastProgress = 0, busy = false, timer = null, lastFrame = null;

  ctx.on('ack', m => {
    if (m.req) return;
    inflight = Math.max(0, inflight - 1);
    lastProgress = performance.now();
  });
  ctx.on('open', () => { inflight = 0; });
  ctx.on('capture', async m => {
    try { await sendFrame({ ...settings, ...m.opts }, m.id); }
    catch (e) { ctx.send({ type: 'capture_error', id: m.id, error: String(e?.message || e) }); }
  });
  ctx.cleanup(() => clearTimeout(timer));
  // A reload aborts the in-flight encode; stop first so that isn't reported as an error
  ctx.listen(window, 'pagehide', () => { clearTimeout(timer); unloading = true; });

  function tick() {
    if (!ctx.alive() || !running() || unloading) return;
    timer = setTimeout(tick, 1000 / settings.fps);
    if (busy || !ctx.connected() || !video.videoWidth) return;
    if (inflight >= MAX_INFLIGHT) {
      // An ack lost across a reconnect would otherwise stall the stream forever
      if (performance.now() - lastProgress < STALL_MS) return;
      inflight = 0;
    }
    busy = true;
    sendFrame(settings).catch(e => unloading || ctx.warn(`frame: ${e?.message || e}`)).finally(() => { busy = false; });
  }

  const running = () => settings && !settings.paused && settings.fps > 0;

  async function sendFrame(s, req = null) {
    if (!video.videoWidth) throw new Error('camera not running');
    const { blob, meta } = await encode(s);
    const head = new TextEncoder().encode(JSON.stringify({ ...meta, req }));
    const out = new Uint8Array(4 + head.length + blob.size);
    new DataView(out.buffer).setUint32(0, head.length);
    out.set(head, 4);
    out.set(new Uint8Array(await blob.arrayBuffer()), 4 + head.length);
    if (!ctx.sendBinary(out.buffer)) throw new Error('not connected');
    if (!req) {
      if (inflight++ === 0) lastProgress = performance.now();
      const now = performance.now();
      sent.push([now, out.length]);
      while (sent.length && now - sent[0][0] > 2000) sent.shift();
    }
    lastFrame = { w: meta.w, h: meta.h, bytes: blob.size, type: blob.type };
  }

  async function encode(s) {
    const W = video.videoWidth, H = video.videoHeight;
    const [cx, cy, cw, ch] = s.crop || [0, 0, 1, 1];
    const sx = Math.round(cx * W), sy = Math.round(cy * H);
    const sw = Math.max(1, Math.round(cw * W)), sh = Math.max(1, Math.round(ch * H));
    const scale = s.maxSize ? Math.min(1, s.maxSize / Math.max(sw, sh)) : 1;
    const dw = Math.max(1, Math.round(sw * scale)), dh = Math.max(1, Math.round(sh * scale));
    const rot = (((s.rotate || 0) % 360) + 360) % 360;
    const turned = rot === 90 || rot === 270;
    canvas.width = turned ? dh : dw;
    canvas.height = turned ? dw : dh;
    g.setTransform(1, 0, 0, 1, 0, 0);
    if (rot === 90) { g.translate(canvas.width, 0); g.rotate(Math.PI / 2); }
    else if (rot === 180) { g.translate(canvas.width, canvas.height); g.rotate(Math.PI); }
    else if (rot === 270) { g.translate(0, canvas.height); g.rotate(-Math.PI / 2); }
    g.drawImage(video, sx, sy, sw, sh, 0, 0, dw, dh);
    // Read the size before awaiting: the stream loop and capture requests share this canvas
    const w = canvas.width, h = canvas.height;
    const type = { webp: 'image/webp', png: 'image/png' }[s.format] || 'image/jpeg';
    const blob = await Promise.race([
      new Promise(r => canvas.toBlob(r, type, s.quality)),
      new Promise((_, rej) => setTimeout(() => rej(new Error('toBlob timed out')), 3000)),
    ]);
    if (!blob) throw new Error('toBlob returned nothing');
    return {
      blob,
      // crop is reported after rounding so the backend can map pixels back exactly
      meta: { seq: ++seq, ts: Date.now(), w, h, src: [W, H],
              crop: [sx / W, sy / H, sw / W, sh / H], rotate: rot, type: blob.type },
    };
  }

  return {
    update(s) {
      const was = settings;
      settings = s;
      if (!was || was.fps !== s.fps || was.paused !== s.paused) {
        clearTimeout(timer);
        if (running()) timer = setTimeout(tick, 0);
      }
    },
    stats() {
      const span = sent.length > 1 ? (sent[sent.length - 1][0] - sent[0][0]) / 1000 : 0;
      return {
        fps: span ? +((sent.length - 1) / span).toFixed(1) : 0,
        kbps: span ? Math.round(sent.reduce((a, [, b]) => a + b, 0) / 1024 / span) : 0,
        seq, inflight, last: lastFrame,
      };
    },
  };
}
