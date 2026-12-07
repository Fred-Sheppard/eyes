// Phone UI. The shell hot-swaps this module whenever a file in web/app changes: mount() builds everything
// from scratch and anything registered through ctx is torn down before the next version mounts.
// Only controls the person must touch while setting up the camera belong here; everything else is backend settings.
import { createCapture } from './capture.js';
import { createOverlay } from './overlay.js';

const PREFS_KEY = 'camkit.prefs';
const TRACK_MEMORY = Symbol.for('camkit.trackMemory');

export async function mount(ctx, carry) {
  const body = document.body;
  const prefs = { preview: true, ...readPrefs(), ...carry?.prefs };
  handoff = { prefs };
  let settings = null, actions = [], cameraError = null, trackKey = null, trackReport = {}, devices = [], lastControls = '';

  ctx.root.innerHTML = `
    <canvas class="overlay"></canvas>
    <header class="bar"><span class="dot"></span><span class="status-text"></span><span class="ver"></span></header>
    <div class="say" hidden></div>
    <div class="stale" hidden><span>Page shell changed</span><button data-do="reload">Reload page</button></div>
    <main class="controls"></main>
    <div class="tap" hidden><div><b>Tap to start camera</b><small></small></div></div>
    <div class="sheet" hidden></div>
    <div class="toast" hidden></div>`;
  const $ = sel => ctx.root.querySelector(sel);
  const controls = $('.controls'), sheet = $('.sheet'), tap = $('.tap'), sayEl = $('.say');

  const capture = createCapture(ctx);
  const overlay = createOverlay(ctx, $('.overlay'));
  $('.ver').textContent = ctx.version.slice(0, 6);

  // ---- backend messages

  ctx.on('settings', m => apply(m.settings));
  ctx.on('actions', m => { actions = m.actions || []; render(); });
  ctx.on('say', showSay);
  ctx.on('overlay', m => overlay.setShapes(m.shapes, m.ttl));
  ctx.on('hello', () => updateStale());
  ctx.on('shell', () => updateStale());
  ctx.on('open', () => report());
  ctx.on('camera', m => {
    if (m.state === 'ended') ctx.after(500, startCamera);
    render();
    report();
  });
  ctx.on('visibility', m => {
    if (m.visible && ctx.camera.track?.readyState !== 'live') startCamera();
    report();
  });

  // ---- input

  ctx.listen(controls, 'click', e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    flash(btn);
    const id = btn.dataset.id, s = settings || {};
    if (id === 'preview') { prefs.preview = !prefs.preview; savePrefs(prefs); render(); }
    else if (id === 'pause') set({ paused: !s.paused });
    else if (id === 'lens') openLens();
    else if (id === 'torch') set({ track: { torch: !s.track?.torch } });
    else if (id.startsWith('action:')) {
      if (!ctx.send({ type: 'action', id: id.slice(7) })) toast('Server offline');
    }
  });
  ctx.listen(tap, 'click', () => startCamera());
  ctx.listen($('.stale'), 'click', e => e.target.closest('[data-do=reload]') && ctx.reload());
  ctx.listen(sheet, 'click', e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if ('dev' in btn.dataset) set({ deviceId: btn.dataset.dev || null });
    sheet.hidden = true;
  });
  ctx.listen(window, 'resize', placeVideo);
  // Deferred so resizing the video from inside an observer callback doesn't trip the ResizeObserver loop limit
  const ro = new ResizeObserver(() => requestAnimationFrame(placeVideo));
  ro.observe(controls);
  ctx.cleanup(() => { ro.disconnect(); body.removeAttribute('style'); });

  function set(changes) {
    if (!ctx.send({ type: 'set', settings: changes })) toast('Server offline');
  }

  // ---- camera

  async function apply(s) {
    settings = s;
    capture.update(s);
    overlay.setCrop(s.crop);
    await startCamera();
  }

  async function startCamera() {
    if (!settings || !ctx.alive()) return;
    try {
      await ctx.camera.ensure(settings);
      cameraError = null;
      await tuneTrack();
      devices = await ctx.camera.devices();
    } catch (e) {
      cameraError = `${e.name || 'Error'}: ${e.message || e}`;
      ctx.warn(`camera: ${cameraError}`);
    }
    if (!ctx.alive()) return;
    render();
    report();
  }

  // Resolution and track constraints go in one call because applyConstraints replaces the whole set
  async function tuneTrack() {
    const t = ctx.camera.track, s = settings, want = s.track || {};
    if (!t) return;
    const key = JSON.stringify([t.id, want, s.width, s.height, s.frameRate]);
    if (key === trackKey) return;
    trackKey = key;
    const caps = t.getCapabilities?.() || {};
    // Stored on the track so it survives hot swaps; lets keys dropped from settings return to the camera's own value
    const mem = t[TRACK_MEMORY] ??= { baseline: t.getSettings(), touched: new Set() };
    const restore = [...mem.touched].filter(k => !(k in want) && k in mem.baseline).map(k => [k, mem.baseline[k]]);
    // Safari ignores advanced entries, so supported keys also go in at top level (bare values act as ideal)
    const supported = [...restore, ...Object.entries(want).filter(([k]) => k in caps)];
    supported.forEach(([k]) => mem.touched.add(k));
    const constraints = { ...Object.fromEntries(supported), advanced: supported.map(([k, v]) => ({ [k]: v })) };
    for (const k of ['width', 'height', 'frameRate']) if (s[k]) constraints[k] = { ideal: s[k] };
    try { await t.applyConstraints(constraints); }
    catch (e) { ctx.warn(`applyConstraints: ${e.name}: ${e.message}`); }
    const got = t.getSettings();
    trackReport = Object.fromEntries(Object.entries(want).map(([k, v]) => [k,
      !(k in caps) ? 'unsupported' : JSON.stringify(got[k]) === JSON.stringify(v) ? 'ok' : `got ${JSON.stringify(got[k])}`]));
  }

  async function openLens() {
    devices = await ctx.camera.devices();
    const current = ctx.camera.track?.getSettings().deviceId;
    sheet.innerHTML = `<h2>Camera</h2>
      <button data-dev="" class="${settings?.deviceId ? '' : 'on'}">Automatic (${esc(settings?.facingMode || 'environment')})</button>
      ${devices.map(d => `<button data-dev="${esc(d.deviceId)}" class="${settings?.deviceId && d.deviceId === current ? 'on' : ''}">${esc(lensName(d.label))}</button>`).join('')}
      <button class="cancel">Cancel</button>`;
    sheet.hidden = false;
  }

  // ---- rendering

  function render() {
    if (!ctx.alive()) return;
    body.classList.add('app');
    body.classList.toggle('preview', prefs.preview);
    const s = settings || {}, t = ctx.camera.track;
    const caps = t?.getCapabilities?.() || {};
    const torch = !!s.track?.torch;
    const buttons = [
      { id: 'preview', label: prefs.preview ? 'Done' : 'Position camera', sub: prefs.preview ? 'hide preview' : 'tap to show preview' },
      { id: 'pause', label: s.paused ? 'Resume' : 'Pause', cls: s.paused ? 'warn' : '' },
      { id: 'lens', label: lensName(t?.label), sub: 'switch camera' },
      'torch' in caps && { id: 'torch', label: torch ? 'Light on' : 'Light off', cls: torch ? 'on' : '' },
      ...actions.map(a => ({ id: `action:${a.id}`, label: a.label, cls: 'action' })),
    ].filter(Boolean);
    // Rebuilding mid-tap would swallow the click, so only touch the DOM when something changed
    const html = buttons.map(b => `<button data-id="${esc(b.id)}" class="${b.cls || ''}"><span>${esc(b.label)}</span>${b.sub ? `<small>${esc(b.sub)}</small>` : ''}</button>`).join('');
    if (html !== lastControls) { controls.innerHTML = html; lastControls = html; }
    const live = t?.readyState === 'live';
    tap.hidden = live;
    $('.tap small').textContent = cameraError || '';
    updateStale();
    placeVideo();
    overlay.redraw();
  }

  // Outside preview mode the live video sits inside the "Position camera" tile
  function placeVideo() {
    const tile = controls.querySelector('[data-id=preview]');
    if (prefs.preview || !tile) return;
    const r = tile.getBoundingClientRect();
    for (const [k, v] of Object.entries({ x: r.left, y: r.top, w: r.width, h: r.height })) body.style.setProperty(`--pv-${k}`, `${v}px`);
  }

  function updateStatus() {
    const st = capture.stats(), t = ctx.camera.track, s = settings || {};
    let text, state = 'ok';
    if (!ctx.connected()) [text, state] = ['Server offline, reconnecting…', 'bad'];
    else if (t?.readyState !== 'live') [text, state] = ['Camera off', 'warn'];
    else if (t.muted) [text, state] = ['Camera interrupted', 'warn'];
    else if (s.paused) [text, state] = ['Paused', 'warn'];
    else if (!(s.fps > 0)) text = 'Waiting for backend';
    else {
      text = `${st.fps} fps` + (st.last ? ` · ${st.last.w}×${st.last.h} · ${Math.round(st.last.bytes / 1024)} KB` : '');
      if (!st.fps) state = 'warn';
    }
    $('.status-text').textContent = text;
    $('.dot').className = `dot ${state}`;
  }

  function updateStale() {
    const stale = ctx.shellStale();
    if (stale && ctx.last('hello')?.autoReloadShell && autoReloadAllowed()) return ctx.reload();
    $('.stale').hidden = !stale;
  }

  let sayTimer = null;
  function showSay(m) {
    clearTimeout(sayTimer);
    sayEl.textContent = m.text || '';
    sayEl.className = `say ${m.tone || 'info'}`;
    sayEl.hidden = !m.text;
    if (m.text && m.ttl) sayTimer = setTimeout(() => { sayEl.hidden = true; }, m.ttl * 1000);
  }
  ctx.cleanup(() => clearTimeout(sayTimer));

  function toast(text) {
    const el = $('.toast');
    el.textContent = text;
    el.hidden = false;
    ctx.after(3000, () => { el.hidden = true; });
  }

  function flash(el) {
    el.classList.add('pressed');
    setTimeout(() => el.classList.remove('pressed'), 200);
  }

  // ---- reporting

  function report() {
    const t = ctx.camera.track, v = ctx.video;
    ctx.send({ type: 'status', status: {
      app: ctx.version, shell: ctx.shellVersion,
      camera: t ? t.readyState + (t.muted ? ' (muted)' : '') : 'none', cameraError,
      label: t?.label, video: [v.videoWidth, v.videoHeight],
      trackSettings: t?.getSettings?.(), capabilities: t?.getCapabilities?.(), track: trackReport, devices,
      upload: capture.stats(), preview: prefs.preview, visible: document.visibilityState,
      orientation: screen.orientation?.type, ua: navigator.userAgent,
    } });
  }
  ctx.every(2000, report);
  ctx.every(500, updateStatus);

  // ---- catch up on state that arrived before this version mounted

  const now = Date.now();
  const fresh = m => m && (!m.ttl || now - m.receivedAt < m.ttl * 1000);
  const lastSay = ctx.last('say'), lastOverlay = ctx.last('overlay');
  if (fresh(lastSay)) showSay({ ...lastSay, ttl: lastSay.ttl && lastSay.ttl - (now - lastSay.receivedAt) / 1000 });
  if (fresh(lastOverlay)) overlay.setShapes(lastOverlay.shapes, lastOverlay.ttl && lastOverlay.ttl - (now - lastOverlay.receivedAt) / 1000);
  actions = ctx.last('actions')?.actions || [];
  render();
  updateStatus();
  if (carry) toast('App updated');
  const s = ctx.last('settings')?.settings;
  if (s) apply(s);
}

// State handed to the next version on a hot swap
let handoff;
export function unmount() {
  return handoff;
}

function lensName(label) {
  if (!label) return 'Camera';
  return label.replace(/\s*camera\s*/i, ' ').trim().replace(/^Back (?=.)/, '') || 'Camera';
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

// Caps auto reloads so a shell that keeps failing to update can't loop; the banner shows instead
function autoReloadAllowed() {
  try {
    const last = +sessionStorage.getItem('camkit.autoReloadAt') || 0;
    if (Date.now() - last < 30000) return false;
    sessionStorage.setItem('camkit.autoReloadAt', Date.now());
  } catch {}
  return true;
}

function readPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { return {}; }
}

function savePrefs(p) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch {}
}
