// Draws backend shapes and the crop box over the video. Coordinates are [0, 1] fractions of the full camera frame.
export function createOverlay(ctx, canvas) {
  const video = ctx.video;
  const g = canvas.getContext('2d');
  let shapes = [], crop = null, raf = 0, expiry = null;

  const redraw = () => { if (!raf) raf = requestAnimationFrame(draw); };
  const ro = new ResizeObserver(redraw);
  ro.observe(video);
  ctx.cleanup(() => { ro.disconnect(); cancelAnimationFrame(raf); clearTimeout(expiry); });
  ctx.listen(video, 'resize', redraw);

  // Where the frame actually sits inside the object-fit: contain box
  function frameRect() {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return null;
    const s = Math.min(canvas.clientWidth / vw, canvas.clientHeight / vh);
    return { x: (canvas.clientWidth - vw * s) / 2, y: (canvas.clientHeight - vh * s) / 2, w: vw * s, h: vh * s };
  }

  function draw() {
    raf = 0;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(canvas.clientWidth * dpr);
    canvas.height = Math.round(canvas.clientHeight * dpr);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, canvas.width, canvas.height);
    const r = frameRect();
    if (!r) return;
    const small = r.w < 300;
    if (crop) drawCrop(r, crop);
    for (const s of shapes) {
      try { drawShape(r, s, small); } catch (e) { ctx.warn(`overlay shape ${JSON.stringify(s)}: ${e}`); }
    }
  }

  function drawCrop(r, [cx, cy, cw, ch]) {
    g.save();
    g.fillStyle = 'rgba(0,0,0,.55)';
    g.beginPath();
    g.rect(r.x, r.y, r.w, r.h);
    g.rect(r.x + cx * r.w, r.y + cy * r.h, cw * r.w, ch * r.h);
    g.fill('evenodd');
    g.setLineDash([8, 6]);
    g.strokeStyle = '#ffd60a';
    g.lineWidth = 2;
    g.strokeRect(r.x + cx * r.w, r.y + cy * r.h, cw * r.w, ch * r.h);
    g.restore();
  }

  function drawShape(r, s, small) {
    const P = (x, y) => [r.x + x * r.w, r.y + y * r.h];
    const color = s.color || '#30d158';
    g.save();
    g.strokeStyle = g.fillStyle = color;
    g.lineWidth = s.width ?? (small ? 1.5 : 3);
    g.lineJoin = 'round';
    let labelAt = null;
    if (s.type === 'rect') {
      const [x, y] = P(s.x, s.y);
      g.beginPath();
      g.rect(x, y, s.w * r.w, s.h * r.h);
      labelAt = [x, y - 6];
    } else if (s.type === 'circle') {
      const [x, y] = P(s.x, s.y);
      g.beginPath();
      g.arc(x, y, s.r * r.w, 0, Math.PI * 2);
      labelAt = [x - s.r * r.w, y - s.r * r.w - 6];
    } else if (s.type === 'line') {
      g.beginPath();
      s.points.forEach(([x, y], i) => g[i ? 'lineTo' : 'moveTo'](...P(x, y)));
      if (s.closed) g.closePath();
      labelAt = P(...s.points[0]).map((v, i) => v - (i ? 6 : 0));
    } else if (s.type === 'point') {
      const [x, y] = P(s.x, s.y);
      g.beginPath();
      g.arc(x, y, s.size ?? (small ? 3 : 6), 0, Math.PI * 2);
      g.fill();
      labelAt = [x + 8, y - 8];
    } else if (s.type === 'text') {
      labelAt = P(s.x, s.y);
    }
    if (s.type !== 'point' && s.type !== 'text') {
      if (s.fill) { g.globalAlpha = typeof s.fill === 'number' ? s.fill : 0.25; g.fill(); g.globalAlpha = 1; }
      g.stroke();
    }
    const text = s.type === 'text' ? s.text : s.label;
    if (text != null && labelAt) label(String(text), labelAt, color, s.size ?? (small ? 10 : 18));
    g.restore();
  }

  function label(text, [x, y], color, size) {
    g.font = `600 ${size}px -apple-system, system-ui, sans-serif`;
    g.textBaseline = 'bottom';
    g.lineWidth = Math.max(3, size / 4);
    g.strokeStyle = 'rgba(0,0,0,.8)';
    g.strokeText(text, x, y);
    g.fillStyle = color;
    g.fillText(text, x, y);
  }

  return {
    redraw,
    setCrop(c) { crop = c; redraw(); },
    setShapes(list, ttl) {
      shapes = list || [];
      clearTimeout(expiry);
      // ttl lets stale results disappear if the backend stops sending
      if (ttl) expiry = setTimeout(() => { shapes = []; redraw(); }, ttl * 1000);
      redraw();
    },
  };
}
