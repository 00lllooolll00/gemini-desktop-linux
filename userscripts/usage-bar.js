// @name Usage & Quota Bar
// @name:zh-CN 账户用量与额度显示条
// @name:zh-TW 帳戶用量與額度顯示列
// @description Display Gemini account usage limits (current window & weekly quota) below the chat input box via low-frequency reads of the official /usage page.
// @description:zh-CN 通过低频读取官方 /usage 页面，在聊天输入框下方展示当前周期与每周限额用量，支持点击刷新与跳转详情。
// @description:zh-TW 透過低頻讀取官方 /usage 頁面，在聊天輸入框下方顯示目前週期與每週限額用量，支援點擊重新整理與跳轉詳情。
// @target main

const BAR_ID = 'gdu-usage-bar';
const STYLE_ID = 'gdu-usage-bar-style';
const STORAGE_KEY = 'gemini-userscript:usage-bar:cache:v1';
const AUTO_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const POST_TURN_DEBOUNCE_MS = 3500;
const MOUNT_DEBOUNCE_MS = 180;
const SVG_NS = 'http://www.w3.org/2000/svg';

const I18N = {
  zh_CN: {
    current: '当前额度',
    weekly: '每周限额',
    used: '已用 $1%',
    loading: '正在读取用量…',
    unavailable: '暂未获取用量，点击查看',
    refresh_tip: '手动刷新用量（30 秒冷却）',
    open_tip: '点击打开官方用量限额页面',
    just_now: '刚刚',
    mins_ago: '$1 分钟前',
    hours_ago: '$1 小时前',
    throttled: '刷新过于频繁，请 $1 秒后再试',
  },
  zh_TW: {
    current: '目前額度',
    weekly: '每週限額',
    used: '已用 $1%',
    loading: '正在讀取用量…',
    unavailable: '尚未取得用量，點擊查看',
    refresh_tip: '手動重新整理用量（30 秒冷卻）',
    open_tip: '點擊開啟官方用量限額頁面',
    just_now: '剛剛',
    mins_ago: '$1 分鐘前',
    hours_ago: '$1 小時前',
    throttled: '重新整理過於頻繁，請 $1 秒後再試',
  },
  en: {
    current: 'Current',
    weekly: 'Weekly',
    used: '$1% used',
    loading: 'Loading usage…',
    unavailable: 'Usage unavailable — click to view',
    refresh_tip: 'Refresh usage (30s cooldown)',
    open_tip: 'Open official Usage Limits page',
    just_now: 'just now',
    mins_ago: '$1m ago',
    hours_ago: '$1h ago',
    throttled: 'Please wait $1s before refreshing again',
  },
};

function resolveLocaleKey() {
  const raw = (typeof geminiUserscript !== 'undefined' && geminiUserscript.locale)
    || document.documentElement?.lang
    || navigator.language
    || 'en';
  const norm = String(raw).toLowerCase().replace(/-/g, '_');
  if (norm === 'zh' || norm === 'zh_cn' || norm === 'zh_sg' || norm.startsWith('zh_hans')) return 'zh_CN';
  if (norm === 'zh_tw' || norm === 'zh_hk' || norm === 'zh_mo' || norm.startsWith('zh_hant')) return 'zh_TW';
  return 'en';
}

function tr(key, ...args) {
  const dict = I18N[resolveLocaleKey()] || I18N.en;
  let text = dict[key] || I18N.en[key] || key;
  args.forEach((arg, idx) => {
    text = text.replace(`$${idx + 1}`, String(arg));
  });
  return text;
}

function getAccountPrefix() {
  const m = /^((?:\/(?:u\/\d+|corp\d+))+)(?:\/|$)/i.exec(window.location.pathname || '');
  return m ? m[1] : '';
}

function getUsagePageUrl() {
  return `https://gemini.google.com${getAccountPrefix()}/usage`;
}

function isOnUsagePage() {
  return /^(?:\/(?:u\/\d+|corp\d+))*\/usage(?:\/|$)/i.test(window.location.pathname || '');
}

const CSS = `
#${BAR_ID} {
  box-sizing: border-box;
  width: 100%;
  max-width: var(--gdu-usage-max-width, 830px);
  margin: 6px auto 2px;
  padding: 4px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  border-radius: 12px;
  font-family: inherit;
  font-size: 12px;
  line-height: 1.35;
  color: var(--gem-sys-color--on-surface-variant, rgba(227, 227, 227, 0.72));
  background: color-mix(in srgb, var(--gem-sys-color--surface-container, rgba(255, 255, 255, 0.05)) 65%, transparent);
  border: 1px solid color-mix(in srgb, currentColor 12%, transparent);
  user-select: none;
  pointer-events: auto;
}
#${BAR_ID}.gdu-usage-full {
  max-width: none;
}
#${BAR_ID} .gdu-usage-main {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px 14px;
  min-width: 0;
  cursor: pointer;
}
#${BAR_ID} .gdu-usage-main:hover {
  color: var(--gem-sys-color--on-surface, rgba(255, 255, 255, 0.92));
}
#${BAR_ID} .gdu-usage-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  background: color-mix(in srgb, #8ab4f8 20%, transparent);
  color: #8ab4f8;
  border: 1px solid color-mix(in srgb, #8ab4f8 35%, transparent);
}
#${BAR_ID} .gdu-usage-metric {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  white-space: nowrap;
}
#${BAR_ID} .gdu-usage-label {
  opacity: 0.85;
}
#${BAR_ID} .gdu-usage-track {
  position: relative;
  width: 52px;
  height: 5px;
  border-radius: 999px;
  overflow: hidden;
  background: color-mix(in srgb, currentColor 18%, transparent);
}
#${BAR_ID} .gdu-usage-fill {
  position: absolute;
  inset: 0 auto 0 0;
  border-radius: 999px;
  background: #8ab4f8;
  transition: width 220ms ease;
}
#${BAR_ID} .gdu-usage-fill.warn {
  background: #fdd663;
}
#${BAR_ID} .gdu-usage-fill.danger {
  background: #f28b82;
}
#${BAR_ID} .gdu-usage-val {
  font-variant-numeric: tabular-nums;
  font-weight: 500;
}
#${BAR_ID} .gdu-usage-reset {
  opacity: 0.68;
  font-size: 11px;
}
#${BAR_ID} .gdu-usage-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  flex-shrink: 0;
}
#${BAR_ID} .gdu-usage-time {
  opacity: 0.62;
  font-size: 11px;
  white-space: nowrap;
}
#${BAR_ID} .gdu-usage-refresh {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: inherit;
  cursor: pointer;
  opacity: 0.72;
  transition: opacity 150ms ease, background-color 150ms ease;
}
#${BAR_ID} .gdu-usage-refresh:hover {
  opacity: 1;
  background: color-mix(in srgb, currentColor 12%, transparent);
}
#${BAR_ID} .gdu-usage-refresh.spinning svg {
  animation: gdu-usage-spin 0.9s linear infinite;
}
@keyframes gdu-usage-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
`;

let disposed = false;
let currentSnapshot = null;
let loading = false;
let noticeText = '';
let noticeTimer = null;
let mountTimer = null;
let turnTimer = null;
let relTimeTimer = null;
let passiveTimer = null;
let wasGenerating = false;
let barEl = null;

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (document.head || document.documentElement).appendChild(style);
}

function readLocalCache() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const prefix = getAccountPrefix() || 'default';
    return parsed && typeof parsed === 'object' ? (parsed[prefix] || null) : null;
  } catch {
    return null;
  }
}

function writeLocalCache(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const store = raw ? JSON.parse(raw) : {};
    const prefix = getAccountPrefix() || 'default';
    store[prefix] = snapshot;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {}
}

function formatRelativeTime(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return tr('just_now');
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return tr('mins_ago', diffMin);
  return tr('hours_ago', Math.floor(diffMin / 60));
}

function createRefreshIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 -960 960 960');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M480-160q-134 0-227-93t-93-227q0-134 93-227t227-93q69 0 132 28.5T720-690v-110h80v280H520v-80h168q-32-56-87.5-88T480-720q-100 0-170 70t-70 170q0 100 70 170t170 70q77 0 139-44t87-116h84q-28 106-114 173t-196 67Z');
  svg.appendChild(path);
  return svg;
}

function makeMetricEl(fallbackLabel, metric) {
  if (!metric) return null;
  const wrap = document.createElement('span');
  wrap.className = 'gdu-usage-metric';

  const label = document.createElement('span');
  label.className = 'gdu-usage-label';
  label.textContent = metric.label || fallbackLabel;
  wrap.appendChild(label);

  if (typeof metric.percent === 'number' && Number.isFinite(metric.percent)) {
    const track = document.createElement('span');
    track.className = 'gdu-usage-track';
    const fill = document.createElement('span');
    fill.className = 'gdu-usage-fill' + (metric.percent >= 90 ? ' danger' : metric.percent >= 70 ? ' warn' : '');
    fill.style.width = `${Math.max(0, Math.min(100, metric.percent))}%`;
    track.appendChild(fill);
    wrap.appendChild(track);
  }

  const val = document.createElement('span');
  val.className = 'gdu-usage-val';
  val.textContent = typeof metric.percent === 'number' && Number.isFinite(metric.percent)
    ? tr('used', metric.percent)
    : (metric.usedText || '');
  wrap.appendChild(val);

  if (metric.resetText) {
    const reset = document.createElement('span');
    reset.className = 'gdu-usage-reset';
    reset.textContent = `(${metric.resetText})`;
    wrap.appendChild(reset);
  }
  return wrap;
}

function showTemporaryNotice(msg) {
  noticeText = msg;
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    noticeTimer = null;
    noticeText = '';
    renderBar();
  }, 3000);
  renderBar();
}

function navigateToUsage() {
  const url = (currentSnapshot && currentSnapshot.usageUrl) || getUsagePageUrl();
  window.location.assign(url);
}

function renderBar() {
  if (disposed || !barEl || !barEl.isConnected) return;
  barEl.textContent = '';

  const main = document.createElement('div');
  main.className = 'gdu-usage-main';
  main.title = tr('open_tip');
  main.addEventListener('click', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    navigateToUsage();
  });

  if (currentSnapshot && (currentSnapshot.current || currentSnapshot.weekly || (currentSnapshot.extras && currentSnapshot.extras.length))) {
    if (currentSnapshot.plan) {
      const badge = document.createElement('span');
      badge.className = 'gdu-usage-badge';
      badge.textContent = currentSnapshot.plan;
      main.appendChild(badge);
    }
    const curNode = makeMetricEl(tr('current'), currentSnapshot.current);
    if (curNode) main.appendChild(curNode);
    const weekNode = makeMetricEl(tr('weekly'), currentSnapshot.weekly);
    if (weekNode) main.appendChild(weekNode);
    if (Array.isArray(currentSnapshot.extras)) {
      for (const extra of currentSnapshot.extras) {
        if (!extra || (!extra.label && !extra.text)) continue;
        const item = document.createElement('span');
        item.className = 'gdu-usage-metric';
        item.textContent = extra.label && extra.text ? `${extra.label}: ${extra.text}` : (extra.label || extra.text);
        main.appendChild(item);
      }
    }
  } else {
    const status = document.createElement('span');
    status.className = 'gdu-usage-label';
    status.textContent = loading ? tr('loading') : tr('unavailable');
    main.appendChild(status);
  }

  const right = document.createElement('div');
  right.className = 'gdu-usage-right';

  const timeEl = document.createElement('span');
  timeEl.className = 'gdu-usage-time';
  timeEl.textContent = noticeText || (loading ? tr('loading') : (currentSnapshot ? formatRelativeTime(currentSnapshot.updatedAt) : ''));
  right.appendChild(timeEl);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'gdu-usage-refresh' + (loading ? ' spinning' : '');
  btn.title = tr('refresh_tip');
  btn.setAttribute('aria-label', tr('refresh_tip'));
  btn.appendChild(createRefreshIcon());
  btn.addEventListener('click', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    requestUsageSync({force: true});
  });
  right.appendChild(btn);

  barEl.appendChild(main);
  barEl.appendChild(right);
}

function syncBarWidth(area) {
  if (!barEl || !area) return;
  const zeroState = area.classList.contains('is-zero-state');
  const computedMax = window.getComputedStyle(area).maxWidth;
  if (!zeroState && computedMax === 'none') {
    barEl.classList.add('gdu-usage-full');
    barEl.style.removeProperty('--gdu-usage-max-width');
  } else {
    barEl.classList.remove('gdu-usage-full');
    const maxW = computedMax && computedMax !== 'none' && computedMax !== '0px' ? computedMax : '830px';
    barEl.style.setProperty('--gdu-usage-max-width', maxW);
  }
}

function ensureMounted() {
  if (disposed) return;
  if (isOnUsagePage()) {
    if (barEl && barEl.isConnected) barEl.remove();
    schedulePassiveUsageCapture();
    return;
  }
  const inputContainer = document.querySelector('input-container');
  const area = inputContainer?.querySelector('.input-area-container');
  if (!inputContainer || !area) return;

  ensureStyle();
  if (!barEl) {
    barEl = document.createElement('div');
    barEl.id = BAR_ID;
    barEl.setAttribute('data-gemini-userscript', typeof geminiUserscript !== 'undefined' ? geminiUserscript.filename : 'usage-bar.js');
  }
  if (barEl.previousElementSibling !== area) {
    area.insertAdjacentElement('afterend', barEl);
  }
  syncBarWidth(area);
  renderBar();
}

function scheduleMount() {
  if (disposed || mountTimer !== null) return;
  mountTimer = setTimeout(() => {
    mountTimer = null;
    ensureMounted();
  }, MOUNT_DEBOUNCE_MS);
}

function captureUsageFromCurrentPage() {
  if (disposed || !isOnUsagePage()) return false;
  const curEl = document.querySelector('[data-testid="current-usage"]');
  const weekEl = document.querySelector('[data-testid="weekly-usage"]');
  const updatedEl = document.querySelector('[data-testid="usage-updated"]');
  if (!curEl && !weekEl) return false;

  const sec = (curEl || weekEl || updatedEl)?.closest('section') || null;
  let plan = '';
  const header = sec?.querySelector('header');
  if (header) {
    const h1 = header.querySelector('h1');
    const spans = Array.from(header.querySelectorAll('span'))
      .map(el => (el.innerText || '').trim())
      .filter(t => t && t.length <= 24 && t !== (h1?.innerText || '').trim());
    const badge = spans.find(t => /^(?:FREE|PLUS|PRO|ULTRA|AI\s+(?:PLUS|PRO|ULTRA)|WORKSPACE|ENTERPRISE)$/i.test(t));
    if (badge) plan = badge;
  }
  const extraRaws = [];
  if (sec) {
    for (const li of sec.querySelectorAll('ul > li')) {
      const tid = li.getAttribute('data-testid') || '';
      if (tid === 'current-usage' || tid === 'weekly-usage') continue;
      const txt = (li.innerText || '').trim();
      if (txt) extraRaws.push(txt);
    }
  }
  const rawPayload = {
    plan,
    updatedText: (updatedEl?.innerText || '').trim(),
    currentRaw: (curEl?.innerText || '').trim(),
    weeklyRaw: (weekEl?.innerText || '').trim(),
    extraRaws,
    updatedAt: Date.now(),
  };
  try {
    window.geminiLinuxUsage?.reportUsage?.(rawPayload);
  } catch {}
  return true;
}

function schedulePassiveUsageCapture() {
  if (disposed || passiveTimer !== null) return;
  let tries = 0;
  const tick = () => {
    passiveTimer = null;
    if (disposed || !isOnUsagePage()) return;
    if (captureUsageFromCurrentPage() || ++tries >= 10) return;
    passiveTimer = setTimeout(tick, 700);
  };
  passiveTimer = setTimeout(tick, 400);
}

async function requestUsageSync({force = false, cacheOnly = false} = {}) {
  if (disposed) return;
  const bridge = window.geminiLinuxUsage;
  if (!bridge || typeof bridge.getUsage !== 'function') return;

  if (!cacheOnly) {
    loading = true;
    renderBar();
  }
  try {
    const res = await bridge.getUsage({force, cacheOnly});
    if (disposed) return;
    if (res && res.snapshot) {
      currentSnapshot = res.snapshot;
      writeLocalCache(res.snapshot);
    }
    if (force && res && res.throttled && Number.isFinite(res.retryAfterMs)) {
      const secs = Math.max(1, Math.ceil(res.retryAfterMs / 1000));
      showTemporaryNotice(tr('throttled', secs));
    }
  } catch {
    // Keep last cached snapshot on transient failure.
  } finally {
    if (!disposed) {
      if (!cacheOnly) loading = false;
      renderBar();
    }
  }
}

function detectGeneratingState() {
  const stopBtn = document.querySelector('button[aria-label*="Stop" i], button[aria-label*="停止"], .stop-icon, mat-icon[fonticon="stop"]');
  return Boolean(stopBtn && stopBtn.offsetParent !== null);
}

function checkTurnCompletion() {
  if (disposed || isOnUsagePage()) return;
  const generating = detectGeneratingState();
  if (wasGenerating && !generating) {
    if (turnTimer) clearTimeout(turnTimer);
    turnTimer = setTimeout(() => {
      turnTimer = null;
      if (disposed) return;
      const lastTs = currentSnapshot?.updatedAt || 0;
      if (Date.now() - lastTs >= AUTO_SYNC_INTERVAL_MS) {
        requestUsageSync({force: false});
      }
    }, POST_TURN_DEBOUNCE_MS);
  }
  wasGenerating = generating;
}

const observer = new MutationObserver(() => {
  if (disposed) return;
  if (!barEl || !barEl.isConnected) {
    scheduleMount();
  }
  checkTurnCompletion();
});

if (document.body) {
  observer.observe(document.body, {childList: true, subtree: true});
}

const onPopState = () => scheduleMount();
window.addEventListener('popstate', onPopState);

// Initial load: hydrate instantly from local/main cache, then trigger low-frequency sync
currentSnapshot = readLocalCache();
ensureMounted();
requestUsageSync({cacheOnly: true}).then(() => {
  if (!disposed && !isOnUsagePage()) {
    requestUsageSync({force: false});
  }
});

relTimeTimer = setInterval(() => {
  if (!disposed && barEl && barEl.isConnected && !document.hidden) {
    renderBar();
  }
}, 60 * 1000);

return () => {
  disposed = true;
  observer.disconnect();
  window.removeEventListener('popstate', onPopState);
  if (mountTimer) clearTimeout(mountTimer);
  if (turnTimer) clearTimeout(turnTimer);
  if (noticeTimer) clearTimeout(noticeTimer);
  if (passiveTimer) clearTimeout(passiveTimer);
  if (relTimeTimer) clearInterval(relTimeTimer);
  if (barEl) {
    barEl.remove();
    barEl = null;
  }
  const style = document.getElementById(STYLE_ID);
  if (style) style.remove();
};
