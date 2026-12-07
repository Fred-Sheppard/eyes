// Stable shell: owns the camera stream and the socket so everything in app/ can be hot-swapped without a reload.
// Changing this file forces a page reload, which makes iOS ask for the camera again; put features in app/ instead.
(() => {
  'use strict';
  const SHELL = document.querySelector('meta[name="shell-version"]').content;
  const video = document.getElementById('video');
  const root = document.getElementById('app');
  const boot = document.getElementById('boot');

  const listeners = new Map();
  const last = {};
  const backlog = [];
  let ws = null, connectedAt = 0, lastRx = 0, serverShell = null;
  let mod = null, modVersion = null, scope = null, wantVersion = null, failedVersion = null, loading = false;
  let stream = null, track = null, cameraKey = null, cameraQueue = Promise.resolve();
  let wakeLock = null;

  // ---- events: server messages and local ones (open, close, camera, visibility) share one bus

  function emit(msg) {
    last[msg.type] = { ...msg, receivedAt: Date.now() };
    for (const fn of listeners.get(msg.type) || []) {
      try {
        const r = fn(msg);
        if (r?.catch) r.catch(e => report('error', `${msg.type} handler: ${e?.stack || e}`));
      } catch (e) { report('error', `${msg.type} handler: ${e?.stack || e}`); }
    }
  }

  function report(level, msg) {
    (level === 'error' ? console.error : console.log)(msg);
    if (!send({ type: 'log', level, msg })) backlog.push({ type: 'log', level, msg }) > 50 && backlog.shift();
  }

  window.addEventListener('error', e => {
    // Benign browser notice, not a bug
    if (!/ResizeObserver loop/.test(e.message)) report('error', `${e.message} at ${e.filename}:${e.lineno}`);
  });
  window.addEventListener('unhandledrejection', e => report('error', `unhandled: ${e.reason?.stack || e.reason}`));

  // ---- socket

  function connect() {
    try { ws?.close(); } catch {}
    const url = new URL('ws', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const sock = ws = new WebSocket(url);
    sock.binaryType = 'arraybuffer';
    connectedAt = Date.now();
    sock.onopen = () => {
      lastRx = Date.now();
      while (backlog.length) send(backlog.shift());
      emit({ type: 'open' });
    };
    sock.onclose = () => { if (sock === ws) emit({ type: 'close' }); };
    sock.onmessage = e => {
      lastRx = Date.now();
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      if (msg.type === 'reload') return location.reload();
      if (msg.type === 'hello' || msg.type === 'shell') serverShell = msg.shell ?? msg.version;
      if (msg.type === 'hello' || msg.type === 'code') load(msg.version);
      emit(msg);
      if (msg.type === 'hello') {
        emit({ type: 'settings', settings: msg.settings });
        emit({ type: 'actions', actions: msg.actions });
      }
    };
  }

  const isOpen = () => ws?.readyState === WebSocket.OPEN;
  function send(obj) {
    if (!isOpen()) return false;
    ws.send(JSON.stringify(obj));
    return true;
  }

  // Watchdog: iOS does not reliably fire onclose after sleep or network changes
  setInterval(() => {
    if (!ws || ws.readyState > 1 || (ws.readyState === 0 && Date.now() - connectedAt > 8000)) return connect();
    if (isOpen()) {
      send({ type: 'ping' });
      if (Date.now() - lastRx > 12000) connect();
    }
  }, 3000);

  // ---- app module hot swap

  async function load(version) {
    wantVersion = version;
    if (loading) return;
    loading = true;
    try {
      while (wantVersion !== modVersion && wantVersion !== failedVersion) {
        const v = wantVersion;
        try { await swap(v); failedVersion = null; }
        catch (e) {
          failedVersion = v;
          report('error', `app ${v} failed to load, keeping ${modVersion}: ${e?.stack || e}`);
          if (!mod) boot.textContent = `App failed to load: ${e?.message || e}`;
        }
      }
    } finally { loading = false; }
  }

  async function swap(v) {
    const base = new URL(`v/${v}/`, location.href);
    // Import before tearing down so a broken build leaves the running app in place
    const next = await import(new URL('main.js', base).href);
    await loadCss(new URL('style.css', base).href);
    let carry;
    if (mod) {
      try { carry = mod.unmount?.(); } catch (e) { report('error', `unmount: ${e?.stack || e}`); }
      scope.dispose();
    }
    root.replaceChildren();
    document.body.className = '';
    scope = makeScope();
    mod = next;
    modVersion = v;
    boot.hidden = true;
    await next.mount(makeCtx(scope, v), carry);
    report('info', `app ${v} ${carry === undefined ? 'mounted' : 'hot-swapped'}`);
  }

  function loadCss(href) {
    return new Promise(resolve => {
      const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href });
      link.dataset.app = '';
      link.onload = link.onerror = () => {
        document.querySelectorAll('link[data-app]').forEach(l => l !== link && l.remove());
        resolve();
      };
      document.head.append(link);
    });
  }

  function makeScope() {
    const cleanups = [];
    return {
      add(fn) { cleanups.push(fn); },
      dispose() {
        while (cleanups.length) {
          try { cleanups.pop()(); } catch (e) { report('error', `cleanup: ${e?.stack || e}`); }
        }
      },
    };
  }

  // Everything registered through ctx is torn down automatically when the app is swapped
  function makeCtx(s, version) {
    return {
      version, shellVersion: SHELL, video, root,
      alive: () => scope === s,
      shellStale: () => serverShell != null && serverShell !== SHELL,
      connected: isOpen,
      send,
      sendBinary: buf => isOpen() && (ws.send(buf), true),
      bufferedAmount: () => ws?.bufferedAmount ?? 0,
      last: type => last[type],
      log: msg => report('info', msg),
      warn: msg => report('warn', msg),
      error: msg => report('error', msg),
      on(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
        s.add(() => listeners.get(type).delete(fn));
      },
      listen(target, ev, fn, opts) {
        target.addEventListener(ev, fn, opts);
        s.add(() => target.removeEventListener(ev, fn, opts));
      },
      every(ms, fn) { const id = setInterval(fn, ms); s.add(() => clearInterval(id)); return id; },
      after(ms, fn) { const id = setTimeout(fn, ms); s.add(() => clearTimeout(id)); return id; },
      cleanup: fn => s.add(fn),
      camera: {
        get stream() { return stream; },
        get track() { return track; },
        ensure: ensureCamera,
        stop: stopCamera,
        devices: async () => (await navigator.mediaDevices.enumerateDevices())
          .filter(d => d.kind === 'videoinput').map(d => ({ deviceId: d.deviceId, label: d.label })),
      },
      reload: () => location.reload(),
    };
  }

  // ---- camera: only reopened when the device changes; resolution and track tuning are applied live by the app

  function ensureCamera(s) {
    const run = cameraQueue.then(() => openCamera(s));
    cameraQueue = run.catch(() => {});
    return run;
  }

  async function openCamera(s) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera needs HTTPS: open the tailscale https:// URL (or localhost)');
    const key = JSON.stringify([s.deviceId || null, s.deviceId ? null : s.facingMode || 'environment']);
    if (track?.readyState === 'live' && key === cameraKey) return track;
    stopCamera();
    const want = {};
    for (const k of ['width', 'height', 'frameRate']) if (s[k]) want[k] = { ideal: s[k] };
    const facing = { facingMode: { ideal: s.facingMode || 'environment' } };
    let st;
    try {
      st = await navigator.mediaDevices.getUserMedia({ video: { ...want, ...(s.deviceId ? { deviceId: { exact: s.deviceId } } : facing) }, audio: false });
    } catch (e) {
      if (!s.deviceId || !['OverconstrainedError', 'NotFoundError'].includes(e.name)) throw e;
      report('warn', `camera ${s.deviceId} unavailable, falling back to facingMode`);
      st = await navigator.mediaDevices.getUserMedia({ video: { ...want, ...facing }, audio: false });
    }
    stream = st;
    track = st.getVideoTracks()[0];
    cameraKey = key;
    const t = track;
    for (const ev of ['ended', 'mute', 'unmute']) t.addEventListener(ev, () => t === track && emit({ type: 'camera', state: ev }));
    video.srcObject = stream;
    await video.play().catch(() => {});
    keepAwake();
    emit({ type: 'camera', state: 'live' });
    return track;
  }

  function stopCamera() {
    stream?.getTracks().forEach(t => t.stop());
    stream = track = cameraKey = null;
  }

  async function keepAwake() {
    if (document.visibilityState !== 'visible' || (wakeLock && !wakeLock.released)) return;
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  }

  document.addEventListener('visibilitychange', () => {
    const visible = document.visibilityState === 'visible';
    if (visible) {
      if (!isOpen()) connect();
      if (track) keepAwake();
    }
    emit({ type: 'visibility', visible });
  });

  // Exposed for debugging and tests; bootedAt only changes on a real page load
  window.camShell = { shellVersion: SHELL, bootedAt: Date.now(), get appVersion() { return modVersion; } };

  setTimeout(() => { if (!mod) boot.textContent = 'Still connecting… is the server running?'; }, 5000);
  connect();
})();
