// SPDX-License-Identifier: MIT
'use strict';

const defaultCrypto = require('node:crypto');
const defaultFs = require('node:fs');
const defaultOs = require('node:os');
const defaultPath = require('node:path');
const {execFile: defaultExecFile} = require('node:child_process');
const defaultZlib = require('node:zlib');

// --- Linux Wayland Screen & Window Capture (xdg-desktop-portal + PipeWire) ---

const WINDOW_THUMBNAIL_SIZE = {width: 320, height: 200};
const WINDOW_CAPTURE_MAX_EDGE = 2560;
const WINDOW_CAPTURE_FALLBACK_SIZE = {width: 1920, height: 1080};
const WINDOW_CAPTURE_MAX_SOURCES = 50;
const WAYLAND_CAPTURE_CACHE_MS = 15_000;
const WAYLAND_FRESH_PREVIEW_MS = 3_000;
const WAYLAND_LIST_CACHE_MS = 2_500;
const WAYLAND_PREVIEW_GC_DELAY_MS = 10_000;
const WAYLAND_PORTAL_CANCEL_COOLDOWN_MS = 4_000;
const CAPTURE_REGISTRY_MAX_ENTRIES = 64;

const STABLE_SYNTHETIC_SOURCE_IDS = {
  'spectacle-fullscreen': 'window:900001:0',
  'spectacle-monitor': 'window:900002:0',
  'spectacle-region': 'window:900003:0',
  'grim-fullscreen': 'window:900004:0',
};

const CAPTURE_KIND_LABELS = {
  en: {screen: 'Screen', window: 'Window'},
  zh_CN: {screen: '屏幕', window: '窗口'},
  zh_TW: {screen: '螢幕', window: '視窗'},
  ja: {screen: '画面', window: 'ウィンドウ'},
  ko: {screen: '화면', window: '창'},
};

const DEFAULT_CAPTURE_MESSAGES = {
  linux_capture_entire_screen: 'Entire screen (live)',
  linux_capture_current_monitor: 'Current display (live)',
  linux_capture_region: 'Select region (Spectacle)',
  linux_capture_shared_source: 'Shared screen or window',
};

// Pure-Node RGBA -> PNG encoder for clean zero-dependency Wayland action card thumbnails.
const PNG_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = PNG_CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeRgbaToPngDataUrl(width, height, rgba, zlib = defaultZlib) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const dst = y * (width * 4 + 1);
    raw[dst] = 0;
    rgba.copy(raw, dst + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const compressed = zlib.deflateSync(raw, {level: 6});
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function findExecutableOnPath(name, fs = defaultFs, path = defaultPath) {
  const candidates = [`/usr/bin/${name}`, `/usr/local/bin/${name}`];
  const pathEnv = String(process.env.PATH || '');
  for (const dir of pathEnv.split(':')) {
    if (dir) candidates.push(path.join(dir, name));
  }
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return '';
}

function defaultIsTruthyEnv(name) {
  const v = String(process.env[name] || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function createCaptureManager(deps = {}) {
  const {
    desktopCapturer,
    nativeImage,
    screen,
    resolveLocale = () => 'en',
    LINUX_SETTINGS_MESSAGES = null,
    getCaptureMessages = null,
    isTruthyEnv = defaultIsTruthyEnv,
    fs = defaultFs,
    os = defaultOs,
    path = defaultPath,
    crypto = defaultCrypto,
    execFile = defaultExecFile,
    zlib = defaultZlib,
    createPortalCapture = null,
  } = deps;

  const findExecutable = typeof deps.findExecutableOnPath === 'function'
    ? deps.findExecutableOnPath
    : name => findExecutableOnPath(name, fs, path);

  const captureSourceRegistry = new Map();
  const rawCaptureSourceIds = new Map();
  let nextSyntheticSourceId = 900100;
  let windowCaptureInProgress = false;
  let listSourcesInFlight = null;
  let listSourcesCache = {ts: 0, items: null};
  let portalCancelUntilMs = 0;
  let capturePreviewGcTimer = null;
  const previewGcDelayMs = Number.isFinite(deps.previewGcDelayMs) && deps.previewGcDelayMs >= 0
    ? deps.previewGcDelayMs
    : WAYLAND_PREVIEW_GC_DELAY_MS;
  const listCacheTtlMs = Number.isFinite(deps.listCacheTtlMs) && deps.listCacheTtlMs >= 0
    ? deps.listCacheTtlMs
    : WAYLAND_LIST_CACHE_MS;
  const freshPreviewTtlMs = Number.isFinite(deps.freshPreviewTtlMs) && deps.freshPreviewTtlMs >= 0
    ? deps.freshPreviewTtlMs
    : WAYLAND_FRESH_PREVIEW_MS;

  let spectaclePathCache = null;
  let grimPathCache = null;
  const actionCardPngCache = new Map();

  function getSpectaclePath() {
    if (spectaclePathCache === null) {
      spectaclePathCache = findExecutable('spectacle');
    }
    return spectaclePathCache;
  }

  function getGrimPath() {
    if (grimPathCache === null) {
      grimPathCache = findExecutable('grim');
    }
    return grimPathCache;
  }

  function execFilePromise(file, args, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      execFile(file, args, {timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024}, (err, stdout, stderr) => {
        if (err) {
          err.stderr = stderr;
          reject(err);
        } else {
          resolve({stdout, stderr});
        }
      });
    });
  }

  function computeCaptureSize() {
    let maxW = 0;
    let maxH = 0;
    try {
      for (const display of screen.getAllDisplays()) {
        const scale = display.scaleFactor > 0 ? display.scaleFactor : 1;
        maxW = Math.max(maxW, Math.round(display.size.width * scale));
        maxH = Math.max(maxH, Math.round(display.size.height * scale));
      }
    } catch {}
    if (!(maxW > 0 && maxH > 0)) return {...WINDOW_CAPTURE_FALLBACK_SIZE};
    const maxEdge = Math.max(maxW, maxH);
    if (maxEdge <= WINDOW_CAPTURE_MAX_EDGE) return {width: maxW, height: maxH};
    const ratio = WINDOW_CAPTURE_MAX_EDGE / maxEdge;
    return {
      width: Math.max(1, Math.round(maxW * ratio)),
      height: Math.max(1, Math.round(maxH * ratio)),
    };
  }

  function nativeImageToDataUrl(img) {
    if (!img) return '';
    try {
      if (img.isEmpty()) return '';
      const size = img.getSize();
      if (!size || size.width <= 0 || size.height <= 0) return '';
      return img.toDataURL();
    } catch {
      return '';
    }
  }

  function nativeImageToThumbnailDataUrl(img, maxW = WINDOW_THUMBNAIL_SIZE.width, maxH = WINDOW_THUMBNAIL_SIZE.height) {
    if (!img) return '';
    try {
      if (img.isEmpty()) return '';
      const size = img.getSize();
      if (!size || size.width <= 0 || size.height <= 0) return '';
      if (size.width <= maxW && size.height <= maxH) {
        return img.toDataURL();
      }
      const scale = Math.min(maxW / size.width, maxH / size.height);
      const width = Math.max(1, Math.round(size.width * scale));
      const height = Math.max(1, Math.round(size.height * scale));
      return img.resize({width, height}).toDataURL();
    } catch {
      return '';
    }
  }

  function pngBufferToCapturePair(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 64) return null;
    let img;
    try {
      img = nativeImage.createFromBuffer(buf);
    } catch {
      return null;
    }
    if (!img || img.isEmpty()) return null;
    const size = img.getSize();
    if (!size || size.width <= 0 || size.height <= 0) return null;
    const maxEdge = Math.max(size.width, size.height);
    let fullImg = img;
    if (maxEdge > WINDOW_CAPTURE_MAX_EDGE) {
      const ratio = WINDOW_CAPTURE_MAX_EDGE / maxEdge;
      fullImg = img.resize({
        width: Math.max(1, Math.round(size.width * ratio)),
        height: Math.max(1, Math.round(size.height * ratio)),
      });
    }
    const fullDataUrl = maxEdge > WINDOW_CAPTURE_MAX_EDGE
      ? nativeImageToDataUrl(fullImg)
      : `data:image/png;base64,${buf.toString('base64')}`;
    const thumbnailDataUrl = nativeImageToThumbnailDataUrl(fullImg, WINDOW_THUMBNAIL_SIZE.width, WINDOW_THUMBNAIL_SIZE.height);
    if (!fullDataUrl || !thumbnailDataUrl) return null;
    return {fullDataUrl, thumbnailDataUrl};
  }

  function createActionCardPng(kind) {
    if (actionCardPngCache.has(kind)) return actionCardPngCache.get(kind);
    const W = 320;
    const H = 180;
    const buf = Buffer.alloc(W * H * 4);
    const setPx = (x, y, r, g, b, a = 255) => {
      if (x < 0 || x >= W || y < 0 || y >= H) return;
      const i = (y * W + x) * 4;
      buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
    };
    const fillRect = (x0, y0, w, h, r, g, b) => {
      for (let y = y0; y < y0 + h; y++) {
        for (let x = x0; x < x0 + w; x++) setPx(x, y, r, g, b);
      }
    };
    const strokeRect = (x0, y0, w, h, t, r, g, b) => {
      fillRect(x0, y0, w, t, r, g, b);
      fillRect(x0, y0 + h - t, w, t, r, g, b);
      fillRect(x0, y0, t, h, r, g, b);
      fillRect(x0 + w - t, y0, t, h, r, g, b);
    };

    // Subtle dark gradient background matching Gemini dark surface
    for (let y = 0; y < H; y++) {
      const shade = Math.round(24 + (y / H) * 8);
      for (let x = 0; x < W; x++) setPx(x, y, shade, shade + 2, shade + 6);
    }
    strokeRect(2, 2, W - 4, H - 4, 2, 54, 58, 66);

    if (kind === 'region') {
      // Dashed selection frame + bright corner brackets + center crosshair
      const rx = 86, ry = 38, rw = 148, rh = 104;
      fillRect(rx, ry, rw, rh, 34, 42, 58);
      for (let x = rx; x < rx + rw; x += 12) {
        fillRect(x, ry, Math.min(7, rx + rw - x), 2, 138, 180, 248);
        fillRect(x, ry + rh - 2, Math.min(7, rx + rw - x), 2, 138, 180, 248);
      }
      for (let y = ry; y < ry + rh; y += 12) {
        fillRect(rx, y, 2, Math.min(7, ry + rh - y), 138, 180, 248);
        fillRect(rx + rw - 2, y, 2, Math.min(7, ry + rh - y), 138, 180, 248);
      }
      // Corner handles
      const c = 18;
      fillRect(rx - 3, ry - 3, c, 4, 168, 199, 250);
      fillRect(rx - 3, ry - 3, 4, c, 168, 199, 250);
      fillRect(rx + rw - c + 3, ry - 3, c, 4, 168, 199, 250);
      fillRect(rx + rw - 1, ry - 3, 4, c, 168, 199, 250);
      fillRect(rx - 3, ry + rh - 1, c, 4, 168, 199, 250);
      fillRect(rx - 3, ry + rh - c + 3, 4, c, 168, 199, 250);
      fillRect(rx + rw - c + 3, ry + rh - 1, c, 4, 168, 199, 250);
      fillRect(rx + rw - 1, ry + rh - c + 3, 4, c, 168, 199, 250);
      // Center crosshair
      fillRect(159, 76, 2, 28, 138, 180, 248);
      fillRect(146, 89, 28, 2, 138, 180, 248);
    } else {
      // Layered desktop windows icon with live status accent
      fillRect(72, 34, 128, 86, 40, 44, 52);
      strokeRect(72, 34, 128, 86, 2, 86, 92, 104);
      fillRect(74, 36, 124, 16, 52, 57, 68);

      fillRect(114, 58, 136, 90, 32, 37, 46);
      strokeRect(114, 58, 136, 90, 3, 138, 180, 248);
      fillRect(117, 61, 130, 18, 46, 58, 78);
      // Window control dots
      fillRect(124, 68, 6, 6, 129, 201, 149);
      fillRect(135, 68, 6, 6, 253, 214, 99);
      fillRect(146, 68, 6, 6, 242, 139, 130);
      // Inner content bars
      fillRect(130, 92, 96, 8, 92, 108, 134);
      fillRect(130, 108, 72, 8, 70, 82, 104);
      fillRect(130, 124, 52, 8, 70, 82, 104);
    }

    const dataUrl = encodeRgbaToPngDataUrl(W, H, buf, zlib);
    actionCardPngCache.set(kind, dataUrl);
    return dataUrl;
  }

  async function captureWithSpectacle(mode) {
    const bin = getSpectaclePath();
    if (!bin) throw new Error('Spectacle is not installed.');
    const tmpFile = path.join(os.tmpdir(), `gemini-spectacle-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`);
    const flag = mode === 'region' ? '-r' : mode === 'current-monitor' ? '-m' : '-f';
    const timeoutMs = mode === 'region' ? 120_000 : 8_000;
    try {
      await execFilePromise(bin, ['-b', '-n', flag, '-o', tmpFile], timeoutMs);
      const buf = fs.readFileSync(tmpFile);
      const pair = pngBufferToCapturePair(buf);
      if (!pair) throw new Error('Spectacle returned an empty image.');
      return pair;
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  }

  async function captureWithGrim() {
    const bin = getGrimPath();
    if (!bin) throw new Error('grim is not installed.');
    const tmpFile = path.join(os.tmpdir(), `gemini-grim-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`);
    try {
      await execFilePromise(bin, [tmpFile], 8_000);
      const buf = fs.readFileSync(tmpFile);
      const pair = pngBufferToCapturePair(buf);
      if (!pair) throw new Error('grim returned an empty image.');
      return pair;
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  }

  function captureMessages() {
    if (typeof getCaptureMessages === 'function') {
      return getCaptureMessages() || DEFAULT_CAPTURE_MESSAGES;
    }
    if (LINUX_SETTINGS_MESSAGES) {
      return LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en || DEFAULT_CAPTURE_MESSAGES;
    }
    return DEFAULT_CAPTURE_MESSAGES;
  }

  function defaultCaptureName(rawId, index) {
    const dict = captureMessages();
    if (String(rawId || '').startsWith('screen:')) {
      return `${dict.linux_capture_entire_screen}${index > 0 ? ` ${index + 1}` : ''}`;
    }
    return dict.linux_capture_shared_source;
  }

  function pruneCaptureRegistry(keepIds) {
    const keep = keepIds instanceof Set ? keepIds : new Set();
    for (const [id, entry] of captureSourceRegistry) {
      if (!keep.has(id)) {
        entry.fullDataUrl = '';
      }
    }
    while (captureSourceRegistry.size > CAPTURE_REGISTRY_MAX_ENTRIES) {
      const oldestKey = captureSourceRegistry.keys().next().value;
      if (oldestKey === undefined) break;
      if (keep.has(oldestKey) && captureSourceRegistry.size <= keep.size) break;
      const evicted = captureSourceRegistry.get(oldestKey);
      if (evicted) evicted.fullDataUrl = '';
      captureSourceRegistry.delete(oldestKey);
      if (evicted?.rawId && rawCaptureSourceIds.get(evicted.rawId) === oldestKey) {
        rawCaptureSourceIds.delete(evicted.rawId);
      }
    }
    for (const [rawId, exposedId] of rawCaptureSourceIds) {
      if (!captureSourceRegistry.has(exposedId)) {
        rawCaptureSourceIds.delete(rawId);
      }
    }
    while (rawCaptureSourceIds.size > CAPTURE_REGISTRY_MAX_ENTRIES) {
      const oldestRawId = rawCaptureSourceIds.keys().next().value;
      if (oldestRawId === undefined) break;
      const mappedId = rawCaptureSourceIds.get(oldestRawId);
      if (keep.has(mappedId) && rawCaptureSourceIds.size <= keep.size) break;
      rawCaptureSourceIds.delete(oldestRawId);
    }
  }

  function registerSyntheticSource(entry, name, thumbnailDataUrl, appIconDataUrl = '') {
    let exposedId = STABLE_SYNTHETIC_SOURCE_IDS[entry?.kind] || '';
    if (!exposedId && entry?.rawId) {
      exposedId = rawCaptureSourceIds.get(entry.rawId) || '';
      if (exposedId) {
        rawCaptureSourceIds.delete(entry.rawId);
        rawCaptureSourceIds.set(entry.rawId, exposedId);
      }
    }
    if (!exposedId) {
      exposedId = `window:${++nextSyntheticSourceId}:0`;
      if (entry?.rawId) {
        rawCaptureSourceIds.set(entry.rawId, exposedId);
        while (rawCaptureSourceIds.size > CAPTURE_REGISTRY_MAX_ENTRIES) {
          const oldestRawId = rawCaptureSourceIds.keys().next().value;
          if (oldestRawId === undefined || oldestRawId === entry.rawId) break;
          rawCaptureSourceIds.delete(oldestRawId);
        }
      }
    }
    captureSourceRegistry.delete(exposedId);
    captureSourceRegistry.set(exposedId, entry);
    return {
      id: exposedId,
      name,
      thumbnailDataUrl,
      ...(appIconDataUrl ? {appIconDataUrl} : {}),
    };
  }

  async function legacyListWindowSources() {
    if (Date.now() < portalCancelUntilMs) {
      return [];
    }
    const result = [];
    let sources;
    try {
      sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: computeCaptureSize(),
        fetchWindowIcons: false,
      });
    } catch (err) {
      portalCancelUntilMs = Date.now() + WAYLAND_PORTAL_CANCEL_COOLDOWN_MS;
      console.warn('[linux] window_capture: Wayland getSources failed:', err?.message || err);
      return [];
    }
    if (!Array.isArray(sources) || sources.length === 0) {
      portalCancelUntilMs = Date.now() + WAYLAND_PORTAL_CANCEL_COOLDOWN_MS;
      return [];
    }

    for (const src of sources) {
      const fullDataUrl = nativeImageToDataUrl(src.thumbnail);
      if (!fullDataUrl) continue;
      const thumbnailDataUrl = nativeImageToThumbnailDataUrl(src.thumbnail, WINDOW_THUMBNAIL_SIZE.width, WINDOW_THUMBNAIL_SIZE.height);
      if (!thumbnailDataUrl) continue;

      const name = (typeof src.name === 'string' ? src.name.trim() : '') || defaultCaptureName(src.id, result.length);
      const appIconDataUrl = nativeImageToDataUrl(src.appIcon);
      result.push(registerSyntheticSource({
        kind: 'desktop-capturer',
        rawId: src.id,
        fullDataUrl,
        capturedAtMs: Date.now(),
        consumed: false,
      }, name, thumbnailDataUrl, appIconDataUrl));
      if (result.length >= WINDOW_CAPTURE_MAX_SOURCES) break;
    }

    if (result.length > 0) {
      pruneCaptureRegistry(new Set(result.map(item => item.id)));
      scheduleCapturePreviewGc();
    }
    return result;
  }

  async function legacyCaptureWindowSource(exposedId) {
    if (typeof exposedId !== 'string') throw new Error('Invalid window source.');
    const entry = captureSourceRegistry.get(exposedId);
    if (!entry) throw new Error('Invalid window source.');

    if (windowCaptureInProgress) {
      throw new Error('A window capture is already in progress.');
    }
    windowCaptureInProgress = true;
    try {
      if (entry.kind === 'spectacle-fullscreen' || entry.kind === 'spectacle-monitor') {
        if (entry.fullDataUrl && !entry.consumed && Date.now() - entry.capturedAtMs < WAYLAND_FRESH_PREVIEW_MS) {
          const payload = entry.fullDataUrl;
          entry.fullDataUrl = '';
          entry.consumed = true;
          return payload;
        }
        const mode = entry.kind === 'spectacle-monitor' ? 'current-monitor' : 'fullscreen';
        const pair = await captureWithSpectacle(mode);
        entry.fullDataUrl = '';
        entry.capturedAtMs = Date.now();
        entry.consumed = true;
        return pair.fullDataUrl;
      }

      if (entry.kind === 'spectacle-region') {
        const pair = await captureWithSpectacle('region');
        entry.fullDataUrl = '';
        entry.capturedAtMs = Date.now();
        entry.consumed = true;
        return pair.fullDataUrl;
      }

      if (entry.kind === 'grim-fullscreen') {
        if (entry.fullDataUrl && !entry.consumed && Date.now() - entry.capturedAtMs < WAYLAND_FRESH_PREVIEW_MS) {
          const payload = entry.fullDataUrl;
          entry.fullDataUrl = '';
          entry.consumed = true;
          return payload;
        }
        const pair = await captureWithGrim();
        entry.fullDataUrl = '';
        entry.capturedAtMs = Date.now();
        entry.consumed = true;
        return pair.fullDataUrl;
      }

      if (entry.fullDataUrl && !entry.consumed) {
        const payload = entry.fullDataUrl;
        entry.fullDataUrl = '';
        entry.consumed = true;
        return payload;
      }
      if (Date.now() < portalCancelUntilMs) {
        throw new Error('Screen sharing was canceled.');
      }
      let sources;
      try {
        sources = await desktopCapturer.getSources({
          types: ['screen', 'window'],
          thumbnailSize: computeCaptureSize(),
          fetchWindowIcons: false,
        });
      } catch (err) {
        portalCancelUntilMs = Date.now() + WAYLAND_PORTAL_CANCEL_COOLDOWN_MS;
        console.warn('[linux] window_capture: Wayland capture failed:', err?.message || err);
        throw new Error('Failed to capture window.');
      }
      const matched =
        sources.find(s => s.id === entry.rawId && nativeImageToDataUrl(s.thumbnail)) ||
        sources.find(s => nativeImageToDataUrl(s.thumbnail));
      const png = nativeImageToDataUrl(matched?.thumbnail);
      if (!png) {
        portalCancelUntilMs = Date.now() + WAYLAND_PORTAL_CANCEL_COOLDOWN_MS;
        throw new Error('Window is no longer available.');
      }
      entry.fullDataUrl = '';
      entry.capturedAtMs = Date.now();
      entry.consumed = true;
      return png;
    } finally {
      windowCaptureInProgress = false;
    }
  }

  const portalCaptureFactory = typeof createPortalCapture === 'function'
    ? createPortalCapture
    : require('./linux-capture.cjs').createCapture;

  const portalCapture = portalCaptureFactory(
    kind => {
      const dict = CAPTURE_KIND_LABELS[resolveLocale()] || CAPTURE_KIND_LABELS.en;
      return kind === 1 ? dict.screen : dict.window;
    },
    undefined,
    {
      fallback: {
        listWindowSources: () => legacyListWindowSources(),
        captureWindowSource: (_frame, exposedId) => legacyCaptureWindowSource(exposedId),
      },
      onFallback(missingDep) {
        console.warn(
          `[linux] window_capture: Wayland PipeWire capture helper unavailable (missing ${missingDep.dependency}: ${missingDep.reason}). ` +
          `Install optional dependency ${missingDep.hint} for persistent PipeWire stream reuse; ` +
          'falling back to Electron desktopCapturer.'
        );
      },
    }
  );

  function clearCapturePreviewGcTimer() {
    if (capturePreviewGcTimer !== null) {
      clearTimeout(capturePreviewGcTimer);
      capturePreviewGcTimer = null;
    }
  }

  function sweepCapturePreviewBuffers(now = Date.now()) {
    if (windowCaptureInProgress) {
      scheduleCapturePreviewGc(Math.max(100, previewGcDelayMs));
      return false;
    }
    let hasPending = false;
    if (listSourcesCache.items) {
      if (now - listSourcesCache.ts >= listCacheTtlMs) {
        listSourcesCache = {ts: 0, items: null};
      } else {
        hasPending = true;
      }
    }
    for (const entry of captureSourceRegistry.values()) {
      if (!entry || !entry.fullDataUrl) continue;
      if (now - (entry.capturedAtMs || 0) >= freshPreviewTtlMs) {
        entry.fullDataUrl = '';
      } else {
        hasPending = true;
      }
    }
    if (hasPending) {
      scheduleCapturePreviewGc(Math.max(50, previewGcDelayMs));
    }
    return true;
  }

  function scheduleCapturePreviewGc(delayMs = previewGcDelayMs) {
    clearCapturePreviewGcTimer();
    let hasBuffered = Boolean(listSourcesCache.items);
    if (!hasBuffered) {
      for (const entry of captureSourceRegistry.values()) {
        if (entry?.fullDataUrl) {
          hasBuffered = true;
          break;
        }
      }
    }
    if (!hasBuffered) return;
    capturePreviewGcTimer = setTimeout(() => {
      capturePreviewGcTimer = null;
      sweepCapturePreviewBuffers(Date.now());
    }, Math.max(0, delayMs));
    capturePreviewGcTimer.unref?.();
  }

  function stopPortalDaemon() {
    clearCapturePreviewGcTimer();
    listSourcesCache = {ts: 0, items: null};
    for (const entry of captureSourceRegistry.values()) {
      entry.fullDataUrl = '';
    }
    portalCapture.stopAll();
  }

  async function listSpectacleWindowSources() {
    const dict = captureMessages();
    const result = [];
    try {
      const fullPair = await captureWithSpectacle('fullscreen');
      result.push(registerSyntheticSource({
        kind: 'spectacle-fullscreen',
        fullDataUrl: fullPair.fullDataUrl,
        capturedAtMs: Date.now(),
        consumed: false,
      }, dict.linux_capture_entire_screen, fullPair.thumbnailDataUrl));
    } catch (err) {
      console.warn('[linux] window_capture: spectacle fullscreen preview failed:', err?.message || err);
    }

    let displayCount = 1;
    try { displayCount = screen.getAllDisplays().length; } catch {}
    if (displayCount > 1) {
      try {
        const monPair = await captureWithSpectacle('current-monitor');
        result.push(registerSyntheticSource({
          kind: 'spectacle-monitor',
          fullDataUrl: monPair.fullDataUrl,
          capturedAtMs: Date.now(),
          consumed: false,
        }, dict.linux_capture_current_monitor, monPair.thumbnailDataUrl));
      } catch (err) {
        console.warn('[linux] window_capture: spectacle monitor preview failed:', err?.message || err);
      }
    }

    result.push(registerSyntheticSource({
      kind: 'spectacle-region',
      fullDataUrl: '',
      capturedAtMs: 0,
      consumed: true,
    }, dict.linux_capture_region, createActionCardPng('region')));

    if (result.length > 0) {
      pruneCaptureRegistry(new Set(result.map(item => item.id)));
      scheduleCapturePreviewGc();
    }
    return result;
  }

  async function listWindowSources(frame) {
    // Prefer zero-popup KDE Spectacle capture when available unless Portal capture is explicitly forced.
    if (!isTruthyEnv('GEMINI_USE_PORTAL_CAPTURE') && Boolean(getSpectaclePath())) {
      if (listSourcesCache.items && (windowCaptureInProgress || Date.now() - listSourcesCache.ts < listCacheTtlMs)) {
        return listSourcesCache.items;
      }
      if (listSourcesInFlight) return listSourcesInFlight;
      listSourcesInFlight = listSpectacleWindowSources()
        .then(items => {
          if (Array.isArray(items) && items.length > 0) {
            listSourcesCache = {ts: Date.now(), items};
            scheduleCapturePreviewGc();
          }
          return items;
        })
        .finally(() => {
          listSourcesInFlight = null;
        });
      return listSourcesInFlight;
    }

    if (frame) {
      return portalCapture.listWindowSources(frame);
    }

    if (Boolean(getGrimPath())) {
      try {
        const dict = captureMessages();
        const fullPair = await captureWithGrim();
        const items = [registerSyntheticSource({
          kind: 'grim-fullscreen',
          fullDataUrl: fullPair.fullDataUrl,
          capturedAtMs: Date.now(),
          consumed: false,
        }, dict.linux_capture_entire_screen, fullPair.thumbnailDataUrl)];
        pruneCaptureRegistry(new Set(items.map(item => item.id)));
        scheduleCapturePreviewGc();
        return items;
      } catch (err) {
        console.warn('[linux] window_capture: grim fullscreen preview failed:', err?.message || err);
      }
    }

    return legacyListWindowSources();
  }

  async function captureWindowSource(frameOrId, maybeId) {
    const hasFrame = maybeId !== undefined;
    const frame = hasFrame ? frameOrId : null;
    const exposedId = hasFrame ? maybeId : frameOrId;
    if (typeof exposedId === 'string' && captureSourceRegistry.has(exposedId)) {
      return legacyCaptureWindowSource(exposedId);
    }
    return portalCapture.captureWindowSource(frame, exposedId);
  }

  return {
    listWindowSources,
    captureWindowSource,
    stopPortalDaemon,
    findExecutableOnPath: findExecutable,
    _createActionCardPng: createActionCardPng,
    _captureSourceRegistry: captureSourceRegistry,
    _rawCaptureSourceIds: rawCaptureSourceIds,
    _CAPTURE_REGISTRY_MAX_ENTRIES: CAPTURE_REGISTRY_MAX_ENTRIES,
    _legacyListWindowSources: legacyListWindowSources,
    _legacyCaptureWindowSource: legacyCaptureWindowSource,
    _pruneCaptureRegistry: pruneCaptureRegistry,
    _registerSyntheticSource: registerSyntheticSource,
    _sweepCapturePreviewBuffers: sweepCapturePreviewBuffers,
    _getListSourcesCache: () => listSourcesCache,
  };
}

module.exports = {
  createCaptureManager,
  findExecutableOnPath,
};
