// @name Inline MCP Image Preview
// @name:zh-CN MCP 工具图片原生预览
// @name:zh-TW MCP 工具圖片原生預覽
// @description Automatically render images returned by local MCP tools (MATLAB, plotting, screenshots, CAD) inline inside Gemini chat responses with lightbox zoom, copy, and save support.
// @description:zh-CN 自动在 Gemini 对话回复中原生渲染本地 MCP 工具（如 MATLAB、绘图、截图、CAD 等）返回的图片，支持全屏灯箱缩放、复制与另存为。
// @description:zh-TW 自動在 Gemini 對話回覆中原生渲染本地 MCP 工具（如 MATLAB、繪圖、截圖、CAD 等）回傳的圖片，支援全螢幕燈箱縮放、複製與另存新檔。
// @target main

const STYLE_ID = 'gdu-mcp-img-style';
const LIGHTBOX_ID = 'gdu-mcp-img-lightbox';
const GALLERY_ATTR = 'data-gdu-mcp-img-gallery';
const BINDINGS_STORAGE_KEY = 'gemini-userscript:mcp-images:bindings:v1';
const IMAGE_NAME_RE = /\bmcp_img_[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif)\b/g;
const SVG_NS = 'http://www.w3.org/2000/svg';
const GEN_POLL_INTERVAL_MS = 1500;
const MAX_CACHED_BLOBS = 24;
const MAX_CACHED_BLOB_BYTES = 24 * 1024 * 1024;
const MAX_STORED_CHATS = 40;

const I18N = {
  zh_CN: {
    zoom: '放大预览',
    copy: '复制图片',
    copied: '已复制',
    copy_failed: '复制失败',
    save: '另存为',
    saved: '已保存',
    close: '关闭 (Esc)',
    reset_zoom: '重置缩放',
    loading: '正在加载本地图片…',
    load_failed: '图片加载失败',
    source_fallback: 'MCP 工具输出',
  },
  zh_TW: {
    zoom: '放大預覽',
    copy: '複製圖片',
    copied: '已複製',
    copy_failed: '複製失敗',
    save: '另存新檔',
    saved: '已儲存',
    close: '關閉 (Esc)',
    reset_zoom: '重設縮放',
    loading: '正在載入本機圖片…',
    load_failed: '圖片載入失敗',
    source_fallback: 'MCP 工具輸出',
  },
  en: {
    zoom: 'Zoom preview',
    copy: 'Copy image',
    copied: 'Copied',
    copy_failed: 'Copy failed',
    save: 'Save as…',
    saved: 'Saved',
    close: 'Close (Esc)',
    reset_zoom: 'Reset zoom',
    loading: 'Loading local image…',
    load_failed: 'Failed to load image',
    source_fallback: 'MCP tool output',
  },
};

function resolveLocaleKey() {
  const raw = document.documentElement?.lang
    || (typeof geminiUserscript !== 'undefined' && geminiUserscript.locale)
    || navigator.language
    || 'en';
  const norm = String(raw).toLowerCase().replace(/-/g, '_');
  if (norm === 'zh' || norm === 'zh_cn' || norm === 'zh_sg' || norm.startsWith('zh_hans')) return 'zh_CN';
  if (norm === 'zh_tw' || norm === 'zh_hk' || norm === 'zh_mo' || norm.startsWith('zh_hant')) return 'zh_TW';
  return 'en';
}

function tr(key) {
  const dict = I18N[resolveLocaleKey()] || I18N.en;
  return dict[key] || I18N.en[key] || key;
}

function extractChatIdFromLocation() {
  const parts = (window.location.pathname || '').split('/').filter(Boolean);
  let idx = 0;
  if (parts[0] === 'u' && /^\d+$/.test(parts[1] || '')) idx = 2;
  const seg = parts[idx] || '';
  if (seg === 'app' && parts[idx + 1]) return parts[idx + 1].trim();
  if (seg === 'gem' && parts[idx + 2]) return parts[idx + 2].trim();
  return '';
}

function getConversationKey() {
  return extractChatIdFromLocation() || (window.location.pathname || '/');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function createSvgIcon(pathD, size = 16) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 -960 960 960');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', pathD);
  svg.appendChild(p);
  return svg;
}

const ICON_ZOOM = 'M120-120v-240h80v104l124-124 56 56-124 124h104v80H120Zm516-460-56-56 124-124H600v-80h240v240h-80v-104L636-580Z';
const ICON_COPY = 'M360-240q-33 0-56.5-23.5T280-320v-480q0-33 23.5-56.5T360-880h360q33 0 56.5 23.5T800-800v480q0 33-23.5 56.5T720-240H360Zm0-80h360v-480H360v480ZM200-80q-33 0-56.5-23.5T120-160v-560h80v560h440v80H200Zm160-240v-480 480Z';
const ICON_SAVE = 'M480-320 280-520l56-58 104 104v-326h80v326l104-104 56 58-200 200ZM240-160q-33 0-56.5-23.5T160-240v-120h80v120h480v-120h80v120q0 33-23.5 56.5T720-160H240Z';
const ICON_CLOSE = 'm256-200-56-56 224-224-224-224 56-56 224 224 224-224 56 56-224 224 224 224-56 56-224-224-224 224Z';
const ICON_ZOOM_IN = 'M440-440H200v-80h240v-240h80v240h240v80H520v240h-80v-240Z';
const ICON_ZOOM_OUT = 'M200-440v-80h560v80H200Z';

const CSS = `
.gdu-mcp-img-gallery {
  box-sizing: border-box;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  justify-content: center;
  gap: 12px;
  width: 100%;
  max-width: min(100%, 760px);
  margin: 14px auto 10px;
  font-family: "Google Sans Flex", "Google Sans", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
}
.gdu-mcp-img-gallery.single {
  grid-template-columns: minmax(0, 680px);
  justify-content: center;
}
.gdu-mcp-img-gallery * {
  box-sizing: border-box;
}
.gdu-mcp-img-card {
  position: relative;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 16px;
  background: var(--lumi-sys-color--surface-container-low, var(--gem-sys-color--surface-container, rgba(255, 255, 255, 0.04)));
  border: 1px solid var(--lumi-sys-color--on-surface-low, var(--gem-sys-color--outline-variant, rgba(255, 255, 255, 0.12)));
  transition: border-color 160ms ease, box-shadow 160ms ease;
}
.gdu-mcp-img-card:hover {
  border-color: color-mix(in srgb, var(--gem-sys-color--primary, #8ab4f8) 42%, transparent);
  box-shadow: 0 4px 18px rgba(0, 0, 0, 0.18);
}
.gdu-mcp-img-stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 160px;
  max-height: 480px;
  padding: 8px;
  background: color-mix(in srgb, var(--gem-sys-color--surface-container-high, #1a1b1d) 55%, transparent);
  cursor: zoom-in;
  overflow: hidden;
}
.gdu-mcp-img-stage img,
.gdu-mcp-img-stage canvas {
  display: block;
  max-width: 100%;
  max-height: 464px;
  width: auto;
  height: auto;
  border-radius: 10px;
  object-fit: contain;
}
.gdu-mcp-img-placeholder {
  font-size: 12px;
  color: var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--on-surface-variant, rgba(227, 227, 227, 0.65)));
  padding: 28px 16px;
}
.gdu-mcp-img-actions {
  position: absolute;
  top: 10px;
  right: 10px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: 9999px;
  background: rgba(19, 19, 20, 0.72);
  backdrop-filter: blur(8px);
  border: 1px solid rgba(255, 255, 255, 0.14);
  opacity: 0;
  transform: translateY(-2px);
  transition: opacity 150ms ease, transform 150ms ease;
}
.gdu-mcp-img-card:hover .gdu-mcp-img-actions,
.gdu-mcp-img-card:focus-within .gdu-mcp-img-actions {
  opacity: 1;
  transform: none;
}
.gdu-mcp-img-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: 28px;
  height: 28px;
  padding: 0 7px;
  border: none;
  border-radius: 9999px;
  background: transparent;
  color: #e8eaed;
  font-family: inherit;
  font-size: 11.5px;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}
.gdu-mcp-img-btn:hover {
  background: rgba(255, 255, 255, 0.16);
  color: #ffffff;
}
.gdu-mcp-img-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 12px;
  font-size: 11.5px;
  line-height: 1.3;
  color: var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--on-surface-variant, rgba(227, 227, 227, 0.68)));
  border-top: 1px solid var(--lumi-sys-color--on-surface-low, color-mix(in srgb, currentColor 9%, transparent));
}
.gdu-mcp-img-source {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gdu-mcp-img-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 9999px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  background: rgba(138, 180, 248, 0.16);
  color: #a8c7fa;
  border: 1px solid rgba(168, 199, 250, 0.28);
  flex-shrink: 0;
}
body.light-theme .gdu-mcp-img-pill {
  background: rgba(11, 87, 208, 0.1);
  color: #0b57d0;
  border-color: rgba(11, 87, 208, 0.24);
}
@media (prefers-color-scheme: light) {
  body:not(.dark-theme) .gdu-mcp-img-pill {
    background: rgba(11, 87, 208, 0.1);
    color: #0b57d0;
    border-color: rgba(11, 87, 208, 0.24);
  }
}
.gdu-mcp-img-meta {
  font-variant-numeric: tabular-nums;
  opacity: 0.72;
  white-space: nowrap;
  flex-shrink: 0;
}

#${LIGHTBOX_ID} {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  flex-direction: column;
  background: rgba(10, 11, 13, 0.88);
  backdrop-filter: blur(10px);
  font-family: "Google Sans Flex", "Google Sans", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
  animation: gdu-mcp-lb-in 140ms ease;
}
#${LIGHTBOX_ID} * {
  box-sizing: border-box;
}
.gdu-mcp-lb-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 18px;
  color: #e8eaed;
  background: linear-gradient(180deg, rgba(0, 0, 0, 0.55), transparent);
}
.gdu-mcp-lb-title {
  font-size: 13px;
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gdu-mcp-lb-controls {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.gdu-mcp-lb-zoom-label {
  min-width: 44px;
  text-align: center;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: #bdc1c6;
}
.gdu-mcp-lb-viewport {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: auto;
  padding: 16px 24px 28px;
}
.gdu-mcp-lb-viewport img,
.gdu-mcp-lb-viewport canvas {
  display: block;
  max-width: 92vw;
  max-height: 82vh;
  border-radius: 12px;
  box-shadow: 0 12px 42px rgba(0, 0, 0, 0.45);
  transform-origin: center center;
  transition: transform 120ms ease;
}
@keyframes gdu-mcp-lb-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
`;

let disposed = false;
let currentChatId = extractChatIdFromLocation();
let currentConversationKey = getConversationKey();
let pollTimer = null;
let syncTimer = null;
let observerTimer = null;
let wasGenerating = false;
let syncInFlight = false;
let pendingResync = false;
let activeLightbox = null;
let lightboxKeyHandler = null;

// Cache: fileName -> { blob, objectUrl, mimeType, conversationKey }
const blobCache = new Map();
// Track rendered image sets per model-response element to avoid redundant DOM rebuilds.
const renderedByResponse = new WeakMap();
// Track model-response elements already synced (with non-empty text) so SPA late hydration always triggers a sync.
const seenResponses = new WeakSet();

function ensureStyle() {
  let style = document.getElementById(STYLE_ID);
  if (!style) {
    style = document.createElement('style');
    style.id = STYLE_ID;
    (document.head || document.documentElement).appendChild(style);
  }
  style.textContent = CSS;
}

function loadBindingsStore() {
  try {
    const raw = localStorage.getItem(BINDINGS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveBindingsStore(store) {
  try {
    const keys = Object.keys(store);
    if (keys.length > MAX_STORED_CHATS) {
      for (const oldKey of keys.slice(0, keys.length - MAX_STORED_CHATS)) {
        delete store[oldKey];
      }
    }
    localStorage.setItem(BINDINGS_STORAGE_KEY, JSON.stringify(store));
  } catch {}
}

function getChatBindings(chatId) {
  if (!chatId) return {};
  const store = loadBindingsStore();
  const entry = store[chatId];
  return entry && typeof entry === 'object' ? entry : {};
}

function setChatBinding(chatId, fileName, anchorKey) {
  if (!chatId || !fileName || !anchorKey) return;
  const store = loadBindingsStore();
  if (!store[chatId] || typeof store[chatId] !== 'object') {
    store[chatId] = {};
  }
  if (store[chatId][fileName] === anchorKey) return;
  store[chatId][fileName] = anchorKey;
  saveBindingsStore(store);
}

function getModelResponses() {
  return Array.from(document.querySelectorAll('chat-window model-response, model-response'));
}

function getResponseAnchorKey(respEl, index) {
  const panel = respEl.querySelector('.markdown-main-panel[id]');
  if (panel?.id) return `panel:${panel.id}`;
  const msgEl = respEl.closest('[data-message-id]') || respEl.querySelector('[data-message-id]');
  const msgId = msgEl?.getAttribute?.('data-message-id');
  if (msgId) return `msg:${msgId}`;
  if (respEl.id) return `id:${respEl.id}`;
  return `turn:${index}`;
}

function findResponseMountPoint(respEl) {
  return (
    respEl.querySelector('model-response-content') ||
    respEl.querySelector('.response-container-content') ||
    respEl.querySelector('message-content') ||
    respEl
  );
}

function detectGeneratingState() {
  const stopBtn = document.querySelector('button[aria-label*="Stop" i], button[aria-label*="停止"], .stop-icon, mat-icon[fonticon="stop"]');
  if (stopBtn && stopBtn.offsetParent !== null) return true;
  const busy = document.querySelector('model-response .markdown-main-panel[aria-busy="true"]');
  return Boolean(busy);
}

function revokeEntry(entry) {
  if (!entry) return;
  if (entry.objectUrl) {
    try { URL.revokeObjectURL(entry.objectUrl); } catch {}
    entry.objectUrl = '';
  }
  entry.blob = null;
}

function clearBlobCache() {
  for (const entry of blobCache.values()) {
    revokeEntry(entry);
  }
  blobCache.clear();
}

function getConnectedImageFileNames() {
  const active = new Set();
  const cards = document.querySelectorAll('.gdu-mcp-img-card[data-file-name]');
  for (const card of cards) {
    if (!card.isConnected) continue;
    const img = card.querySelector('img');
    if (img && img.isConnected) {
      const name = card.getAttribute('data-file-name');
      if (name) active.add(name);
    }
  }
  if (activeLightbox && activeLightbox.isConnected) {
    const lbName = activeLightbox.getAttribute('data-file-name');
    if (lbName) active.add(lbName);
  }
  return active;
}

function handleConversationSwitch(nextKey) {
  if (nextKey === currentConversationKey) return false;
  currentConversationKey = nextKey;
  currentChatId = extractChatIdFromLocation();
  closeLightbox();
  for (const [fileName, entry] of Array.from(blobCache.entries())) {
    if (entry?.conversationKey !== nextKey) {
      revokeEntry(entry);
      blobCache.delete(fileName);
    }
  }
  return true;
}

function getTotalCachedBlobBytes() {
  let total = 0;
  for (const entry of blobCache.values()) {
    const sz = typeof entry?.size === 'number' && entry.size > 0
      ? entry.size
      : (typeof entry?.blob?.size === 'number' ? entry.blob.size : 0);
    total += sz;
  }
  return total;
}

function evictOldBlobsIfNeeded(protectedFileName = '') {
  const exceedsLimit = () => blobCache.size > MAX_CACHED_BLOBS || getTotalCachedBlobBytes() > MAX_CACHED_BLOB_BYTES;
  if (!exceedsLimit()) return;

  // 1. Always evict entries from previous conversations first.
  for (const [key, entry] of Array.from(blobCache.entries())) {
    if (entry?.conversationKey !== currentConversationKey) {
      revokeEntry(entry);
      blobCache.delete(key);
    }
  }
  if (!exceedsLimit()) return;

  // 2. Prefer evicting entries whose <img> is no longer connected to the DOM.
  const connectedNames = getConnectedImageFileNames();
  for (const key of Array.from(blobCache.keys())) {
    if (!exceedsLimit()) break;
    if (key === protectedFileName || connectedNames.has(key)) continue;
    revokeEntry(blobCache.get(key));
    blobCache.delete(key);
  }

  // 3. Enforce strict count & byte bounds even if many/large images are connected at once.
  for (const key of Array.from(blobCache.keys())) {
    if (!exceedsLimit()) break;
    if (key === protectedFileName) continue;
    revokeEntry(blobCache.get(key));
    blobCache.delete(key);
  }
}

async function loadImageBlob(fileName) {
  const convKey = getConversationKey();
  if (convKey !== currentConversationKey) {
    handleConversationSwitch(convKey);
  }
  const cached = blobCache.get(fileName);
  if (cached && cached.conversationKey === currentConversationKey && cached.objectUrl && cached.blob) {
    // Refresh insertion order (LRU) so recently used entries stay cached.
    blobCache.delete(fileName);
    blobCache.set(fileName, cached);
    return cached;
  }
  if (cached) {
    revokeEntry(cached);
    blobCache.delete(fileName);
  }
  const bridge = window.geminiLinuxMcpImages;
  if (!bridge || typeof bridge.read !== 'function') {
    return null;
  }
  const requestConvKey = currentConversationKey;
  const res = await bridge.read(fileName);
  if (disposed || requestConvKey !== currentConversationKey) {
    return null;
  }
  if (!res || !res.ok || !res.bytes) {
    return null;
  }
  const existing = blobCache.get(fileName);
  if (existing && existing.conversationKey === currentConversationKey && existing.objectUrl && existing.blob) {
    return existing;
  }
  if (existing) {
    revokeEntry(existing);
    blobCache.delete(fileName);
  }
  const bytes = res.bytes instanceof Uint8Array ? res.bytes : new Uint8Array(res.bytes);
  const mimeType = res.mimeType || 'image/png';
  const blob = new Blob([bytes], {type: mimeType});
  const objectUrl = URL.createObjectURL(blob);
  const entry = {blob, objectUrl, mimeType, size: bytes.byteLength, conversationKey: currentConversationKey};
  blobCache.set(fileName, entry);
  evictOldBlobsIfNeeded(fileName);
  return entry;
}

async function drawBlobToCanvas(blob) {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  if (ctx) ctx.drawImage(bitmap, 0, 0);
  if (typeof bitmap.close === 'function') bitmap.close();
  return canvas;
}

function mountVisualIntoStage(stageEl, entry, altText, fileName, allowRefetch = true) {
  stageEl.textContent = '';
  const img = document.createElement('img');
  img.alt = altText;
  img.decoding = 'async';
  img.loading = 'lazy';
  const initialUrl = entry.objectUrl;
  img.src = initialUrl;
  img.addEventListener('error', async () => {
    if (disposed || !stageEl.isConnected) return;
    // If the ObjectURL was evicted/revoked, re-fetch a fresh URL instead of allocating an RGBA canvas.
    if (allowRefetch && fileName) {
      const cached = blobCache.get(fileName);
      if (!cached || cached.objectUrl !== initialUrl) {
        const refreshed = await loadImageBlob(fileName).catch(() => null);
        if (disposed || !stageEl.isConnected) return;
        if (refreshed && refreshed.objectUrl && refreshed.objectUrl !== initialUrl) {
          mountVisualIntoStage(stageEl, refreshed, altText, fileName, false);
          return;
        }
      }
    }
    // Seamless CSP fallback: if blob: img-src is genuinely blocked, render via canvas.
    const currentEntry = (fileName && blobCache.get(fileName))
      || (fileName ? await loadImageBlob(fileName).catch(() => null) : null);
    if (disposed || !stageEl.isConnected || !currentEntry?.blob) {
      if (!disposed && stageEl.isConnected) {
        stageEl.textContent = '';
        const errEl = document.createElement('div');
        errEl.className = 'gdu-mcp-img-placeholder';
        errEl.textContent = tr('load_failed');
        stageEl.appendChild(errEl);
      }
      return;
    }
    drawBlobToCanvas(currentEntry.blob).then(canvas => {
      if (disposed || !stageEl.isConnected) return;
      canvas.setAttribute('aria-label', altText);
      stageEl.textContent = '';
      stageEl.appendChild(canvas);
    }).catch(() => {
      if (disposed || !stageEl.isConnected) return;
      stageEl.textContent = '';
      const errEl = document.createElement('div');
      errEl.className = 'gdu-mcp-img-placeholder';
      errEl.textContent = tr('load_failed');
      stageEl.appendChild(errEl);
    });
  }, {once: true});
  stageEl.appendChild(img);
}

async function copyImageBlobToClipboard(entry) {
  if (!navigator.clipboard || typeof navigator.clipboard.write !== 'function' || typeof ClipboardItem !== 'function') {
    return false;
  }
  let pngBlob = entry.blob;
  if (entry.mimeType !== 'image/png') {
    const canvas = await drawBlobToCanvas(entry.blob);
    pngBlob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!pngBlob) return false;
  }
  await navigator.clipboard.write([new ClipboardItem({'image/png': pngBlob})]);
  return true;
}

function flashButtonLabel(btn, originalIcon, text) {
  btn.textContent = text;
  setTimeout(() => {
    if (!btn.isConnected) return;
    btn.textContent = '';
    btn.appendChild(originalIcon.cloneNode(true));
  }, 1500);
}

function closeLightbox() {
  if (activeLightbox) {
    activeLightbox.remove();
    activeLightbox = null;
  }
  if (lightboxKeyHandler) {
    window.removeEventListener('keydown', lightboxKeyHandler);
    lightboxKeyHandler = null;
  }
}

async function openLightbox(rec) {
  closeLightbox();
  const root = document.body || document.documentElement;
  if (!root || !rec?.fileName) return;

  let scale = 1;
  const lb = document.createElement('div');
  lb.id = LIGHTBOX_ID;
  lb.setAttribute('role', 'dialog');
  lb.setAttribute('aria-modal', 'true');
  lb.setAttribute('data-file-name', rec.fileName);

  const bar = document.createElement('div');
  bar.className = 'gdu-mcp-lb-bar';
  const title = document.createElement('div');
  title.className = 'gdu-mcp-lb-title';
  const sourceLabel = [rec.server, rec.tool].filter(Boolean).join(' · ') || tr('source_fallback');
  title.textContent = `${sourceLabel} — ${rec.fileName}`;

  const controls = document.createElement('div');
  controls.className = 'gdu-mcp-lb-controls';

  const zoomLabel = document.createElement('span');
  zoomLabel.className = 'gdu-mcp-lb-zoom-label';
  zoomLabel.textContent = '100%';

  const viewport = document.createElement('div');
  viewport.className = 'gdu-mcp-lb-viewport';
  const loadingEl = document.createElement('div');
  loadingEl.className = 'gdu-mcp-img-placeholder';
  loadingEl.textContent = tr('loading');
  viewport.appendChild(loadingEl);

  const applyScale = next => {
    scale = Math.max(0.25, Math.min(5, next));
    zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    const visual = viewport.firstElementChild;
    if (visual) {
      visual.style.transform = scale === 1 ? '' : `scale(${scale})`;
    }
  };

  const makeBarBtn = (iconD, tip, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'gdu-mcp-img-btn';
    b.title = tip;
    b.setAttribute('aria-label', tip);
    const icon = createSvgIcon(iconD, 17);
    b.appendChild(icon);
    b.addEventListener('click', ev => {
      ev.stopPropagation();
      onClick(b, icon);
    });
    return b;
  };

  controls.appendChild(makeBarBtn(ICON_ZOOM_OUT, '-', () => applyScale(scale - 0.25)));
  controls.appendChild(zoomLabel);
  controls.appendChild(makeBarBtn(ICON_ZOOM_IN, '+', () => applyScale(scale + 0.25)));
  controls.appendChild(makeBarBtn(ICON_COPY, tr('copy'), async (b, icon) => {
    try {
      const freshEntry = await loadImageBlob(rec.fileName);
      if (!freshEntry) {
        flashButtonLabel(b, icon, tr('copy_failed'));
        return;
      }
      const ok = await copyImageBlobToClipboard(freshEntry);
      flashButtonLabel(b, icon, ok ? tr('copied') : tr('copy_failed'));
    } catch {
      flashButtonLabel(b, icon, tr('copy_failed'));
    }
  }));
  controls.appendChild(makeBarBtn(ICON_SAVE, tr('save'), async (b, icon) => {
    try {
      const res = await window.geminiLinuxMcpImages?.save?.(rec.fileName);
      if (res?.ok) flashButtonLabel(b, icon, tr('saved'));
    } catch {}
  }));
  controls.appendChild(makeBarBtn(ICON_CLOSE, tr('close'), () => closeLightbox()));

  bar.appendChild(title);
  bar.appendChild(controls);
  lb.appendChild(bar);

  viewport.addEventListener('click', ev => {
    if (ev.target === viewport) closeLightbox();
  });
  viewport.addEventListener('wheel', ev => {
    if (ev.ctrlKey || ev.metaKey || scale !== 1) {
      ev.preventDefault();
      applyScale(scale + (ev.deltaY < 0 ? 0.15 : -0.15));
    }
  }, {passive: false});
  viewport.addEventListener('dblclick', ev => {
    ev.stopPropagation();
    applyScale(scale === 1 ? 1.75 : 1);
  });

  lb.appendChild(viewport);
  root.appendChild(lb);
  activeLightbox = lb;

  lightboxKeyHandler = ev => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      closeLightbox();
    } else if (ev.key === '+' || ev.key === '=') {
      applyScale(scale + 0.25);
    } else if (ev.key === '-') {
      applyScale(scale - 0.25);
    } else if (ev.key === '0') {
      applyScale(1);
    }
  };
  window.addEventListener('keydown', lightboxKeyHandler);

  try {
    const entry = await loadImageBlob(rec.fileName);
    if (disposed || activeLightbox !== lb || !lb.isConnected) return;
    if (!entry) {
      viewport.textContent = '';
      const errEl = document.createElement('div');
      errEl.className = 'gdu-mcp-img-placeholder';
      errEl.textContent = tr('load_failed');
      viewport.appendChild(errEl);
      return;
    }
    mountVisualIntoStage(viewport, entry, sourceLabel, rec.fileName);
  } catch {
    if (disposed || activeLightbox !== lb || !lb.isConnected) return;
    viewport.textContent = '';
    const errEl = document.createElement('div');
    errEl.className = 'gdu-mcp-img-placeholder';
    errEl.textContent = tr('load_failed');
    viewport.appendChild(errEl);
  }
}

function buildImageCard(rec) {
  const card = document.createElement('div');
  card.className = 'gdu-mcp-img-card';
  card.setAttribute('data-file-name', rec.fileName);

  const stage = document.createElement('div');
  stage.className = 'gdu-mcp-img-stage';
  const placeholder = document.createElement('div');
  placeholder.className = 'gdu-mcp-img-placeholder';
  placeholder.textContent = tr('loading');
  stage.appendChild(placeholder);

  const actions = document.createElement('div');
  actions.className = 'gdu-mcp-img-actions';

  const zoomBtn = document.createElement('button');
  zoomBtn.type = 'button';
  zoomBtn.className = 'gdu-mcp-img-btn';
  zoomBtn.title = tr('zoom');
  zoomBtn.setAttribute('aria-label', tr('zoom'));
  zoomBtn.appendChild(createSvgIcon(ICON_ZOOM, 15));
  zoomBtn.addEventListener('click', ev => {
    ev.stopPropagation();
    openLightbox(rec);
  });

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'gdu-mcp-img-btn';
  copyBtn.title = tr('copy');
  copyBtn.setAttribute('aria-label', tr('copy'));
  const copyIcon = createSvgIcon(ICON_COPY, 15);
  copyBtn.appendChild(copyIcon);
  copyBtn.addEventListener('click', async ev => {
    ev.stopPropagation();
    try {
      const entry = await loadImageBlob(rec.fileName);
      if (!entry) {
        flashButtonLabel(copyBtn, copyIcon, tr('copy_failed'));
        return;
      }
      const ok = await copyImageBlobToClipboard(entry);
      flashButtonLabel(copyBtn, copyIcon, ok ? tr('copied') : tr('copy_failed'));
    } catch {
      flashButtonLabel(copyBtn, copyIcon, tr('copy_failed'));
    }
  });

  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'gdu-mcp-img-btn';
  saveBtn.title = tr('save');
  saveBtn.setAttribute('aria-label', tr('save'));
  const saveIcon = createSvgIcon(ICON_SAVE, 15);
  saveBtn.appendChild(saveIcon);
  saveBtn.addEventListener('click', async ev => {
    ev.stopPropagation();
    try {
      const res = await window.geminiLinuxMcpImages?.save?.(rec.fileName);
      if (res?.ok) flashButtonLabel(saveBtn, saveIcon, tr('saved'));
    } catch {}
  });

  actions.appendChild(zoomBtn);
  actions.appendChild(copyBtn);
  actions.appendChild(saveBtn);

  stage.addEventListener('click', () => {
    openLightbox(rec);
  });

  const footer = document.createElement('div');
  footer.className = 'gdu-mcp-img-footer';

  const srcWrap = document.createElement('div');
  srcWrap.className = 'gdu-mcp-img-source';
  if (rec.server) {
    const pill = document.createElement('span');
    pill.className = 'gdu-mcp-img-pill';
    pill.textContent = rec.server;
    srcWrap.appendChild(pill);
  }
  const toolText = document.createElement('span');
  toolText.textContent = rec.tool || tr('source_fallback');
  srcWrap.appendChild(toolText);

  const meta = document.createElement('span');
  meta.className = 'gdu-mcp-img-meta';
  meta.textContent = formatBytes(rec.size);

  footer.appendChild(srcWrap);
  footer.appendChild(meta);

  card.appendChild(stage);
  card.appendChild(actions);
  card.appendChild(footer);

  const altText = [rec.server, rec.tool].filter(Boolean).join(' · ') || rec.fileName;
  loadImageBlob(rec.fileName).then(entry => {
    if (disposed || !stage.isConnected) return;
    if (!entry) {
      stage.textContent = '';
      const errEl = document.createElement('div');
      errEl.className = 'gdu-mcp-img-placeholder';
      errEl.textContent = tr('load_failed');
      stage.appendChild(errEl);
      return;
    }
    mountVisualIntoStage(stage, entry, altText, rec.fileName);
  }).catch(() => {
    if (disposed || !stage.isConnected) return;
    stage.textContent = '';
    const errEl = document.createElement('div');
    errEl.className = 'gdu-mcp-img-placeholder';
    errEl.textContent = tr('load_failed');
    stage.appendChild(errEl);
  });

  return card;
}

function renderGalleryForResponse(respEl, records) {
  if (!respEl || !respEl.isConnected || !records.length) return;
  const sig = records.map(r => r.fileName).join('|');
  const existing = respEl.querySelector(`[${GALLERY_ATTR}="1"]`);
  if (existing && renderedByResponse.get(respEl) === sig) {
    return;
  }

  ensureStyle();
  const mountPoint = findResponseMountPoint(respEl);
  let gallery = existing;
  if (!gallery) {
    gallery = document.createElement('div');
    gallery.className = 'gdu-mcp-img-gallery';
    gallery.setAttribute(GALLERY_ATTR, '1');
    gallery.setAttribute('data-gemini-userscript', typeof geminiUserscript !== 'undefined' ? geminiUserscript.filename : 'mcp-image-preview.js');
    mountPoint.appendChild(gallery);
  }
  gallery.classList.toggle('single', records.length === 1);

  // Incrementally append new cards without flickering already-rendered images.
  const existingNames = new Set(
    Array.from(gallery.querySelectorAll('.gdu-mcp-img-card'))
      .map(el => el.getAttribute('data-file-name'))
      .filter(Boolean),
  );
  for (const rec of records) {
    if (existingNames.has(rec.fileName)) continue;
    gallery.appendChild(buildImageCard(rec));
  }
  renderedByResponse.set(respEl, sig);
}

function extractExplicitFileNamesByResponse(responses) {
  const byFileName = new Map();
  const allNames = new Set();
  responses.forEach((respEl, idx) => {
    const text = respEl.textContent || '';
    if (!text.includes('mcp_img_')) return;
    IMAGE_NAME_RE.lastIndex = 0;
    let m;
    while ((m = IMAGE_NAME_RE.exec(text)) !== null) {
      const fn = m[0];
      allNames.add(fn);
      if (!byFileName.has(fn)) {
        byFileName.set(fn, {respEl, anchorKey: getResponseAnchorKey(respEl, idx)});
      }
    }
  });
  return {byFileName, allNames: Array.from(allNames)};
}

async function syncMcpImages() {
  if (disposed) return;
  if (syncInFlight) {
    pendingResync = true;
    return;
  }
  const bridge = window.geminiLinuxMcpImages;
  if (!bridge || typeof bridge.list !== 'function') return;

  const nextConvKey = getConversationKey();
  if (nextConvKey !== currentConversationKey) {
    handleConversationSwitch(nextConvKey);
  }

  const responses = getModelResponses();
  if (responses.length === 0) return;

  const chatId = extractChatIdFromLocation();
  currentChatId = chatId;
  const {byFileName, allNames} = extractExplicitFileNamesByResponse(responses);
  if (!chatId && allNames.length === 0) return;

  syncInFlight = true;
  try {
    const res = await bridge.list({
      chatId,
      names: allNames.length > 0 ? allNames : undefined,
      limit: 40,
    });
    if (disposed) return;

    const latestResponses = getModelResponses();
    for (const el of latestResponses) {
      if ((el.textContent || '').trim().length > 0) {
        seenResponses.add(el);
      }
    }
    if (!res || !res.ok || !Array.isArray(res.images) || res.images.length === 0) {
      return;
    }
    if (latestResponses.length === 0) return;

    const latestExplicit = extractExplicitFileNamesByResponse(latestResponses);
    const anchorToEl = new Map();
    latestResponses.forEach((el, idx) => {
      anchorToEl.set(getResponseAnchorKey(el, idx), el);
    });
    const lastIdx = latestResponses.length - 1;
    const lastEl = latestResponses[lastIdx];
    const lastAnchor = getResponseAnchorKey(lastEl, lastIdx);

    const savedBindings = getChatBindings(chatId);
    const grouped = new Map(); // respEl -> McpImageRecord[]

    for (const rec of res.images) {
      if (!rec || !rec.fileName) continue;
      let targetEl = null;
      let targetAnchor = '';

      // 1. Explicit filename match inside a specific response.
      const explicit = latestExplicit.byFileName.get(rec.fileName) || byFileName.get(rec.fileName);
      if (explicit && explicit.respEl.isConnected) {
        targetEl = explicit.respEl;
        targetAnchor = explicit.anchorKey;
      }

      // 2. Persisted binding from earlier live turn or previous visit.
      if (!targetEl && savedBindings[rec.fileName]) {
        const boundAnchor = savedBindings[rec.fileName];
        if (anchorToEl.has(boundAnchor)) {
          targetEl = anchorToEl.get(boundAnchor);
          targetAnchor = boundAnchor;
        }
      }

      // 3. Fallback for newly generated or previously unbound images in this chat: attach to latest response.
      if (!targetEl) {
        targetEl = lastEl;
        targetAnchor = lastAnchor;
      }

      if (chatId && targetAnchor) {
        setChatBinding(chatId, rec.fileName, targetAnchor);
      }

      let bucket = grouped.get(targetEl);
      if (!bucket) {
        bucket = [];
        grouped.set(targetEl, bucket);
      }
      bucket.push(rec);
    }

    for (const [respEl, recs] of grouped.entries()) {
      renderGalleryForResponse(respEl, recs);
    }
  } catch {
    // Keep UI unaffected on transient IPC errors.
  } finally {
    syncInFlight = false;
    if (pendingResync && !disposed) {
      pendingResync = false;
      scheduleSync(200);
    }
  }
}

function scheduleSync(delayMs = 240) {
  if (disposed) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    syncMcpImages();
  }, delayMs);
}

function needsResponseResync() {
  const responses = getModelResponses();
  if (responses.length === 0) return false;
  for (const el of responses) {
    if (!seenResponses.has(el) && (el.textContent || '').trim().length > 0) {
      return true;
    }
    if (renderedByResponse.has(el) && !el.querySelector(`[${GALLERY_ATTR}="1"]`)) {
      return true;
    }
  }
  return false;
}

function updateGenerationPolling() {
  if (disposed) return;
  const generating = detectGeneratingState();
  if (generating && !pollTimer) {
    pollTimer = setInterval(() => {
      if (disposed || document.hidden) return;
      syncMcpImages();
    }, GEN_POLL_INTERVAL_MS);
  } else if (!generating && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (wasGenerating && !generating) {
    scheduleSync(500);
  }
  wasGenerating = generating;
}

const unsubDom = geminiUserscript.onDomMutation(() => {
  if (disposed || observerTimer !== null) return;
  observerTimer = setTimeout(() => {
    observerTimer = null;
    if (disposed) return;
    const nextConvKey = getConversationKey();
    if (nextConvKey !== currentConversationKey) {
      handleConversationSwitch(nextConvKey);
      scheduleSync(350);
    } else if (needsResponseResync()) {
      scheduleSync(220);
    }
    updateGenerationPolling();
  }, 180);
}, {childList: true});

const onRouteChange = () => {
  handleConversationSwitch(getConversationKey());
  scheduleSync(450);
};
const unsubRoute = geminiUserscript.onRouteChange(onRouteChange);

// Initial hydration on page load.
scheduleSync(500);

return () => {
  disposed = true;
  unsubDom();
  unsubRoute();
  if (syncTimer) clearTimeout(syncTimer);
  if (observerTimer) clearTimeout(observerTimer);
  if (pollTimer) clearInterval(pollTimer);
  closeLightbox();
  for (const el of document.querySelectorAll(`[${GALLERY_ATTR}="1"]`)) {
    el.remove();
  }
  clearBlobCache();
  const style = document.getElementById(STYLE_ID);
  if (style) style.remove();
};
