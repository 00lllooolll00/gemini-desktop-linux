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
    current: '当前用量',
    weekly: '每周限额',
    used_full: '已用 $1%',
    reset_short: '$1 重置',
    loading: '同步中…',
    loading_bar: '正在获取账户用量…',
    unavailable: '暂未获取用量，点击查看官方详情',
    refresh_tip: '刷新账户用量（30 秒冷却）',
    open_tip: '点击打开官方用量限额页面',
    just_now: '刚刚',
    mins_ago: '$1 分钟前',
    hours_ago: '$1 小时前',
    throttled: '冷却中 · $1s',
  },
  zh_TW: {
    current: '目前用量',
    weekly: '每週限額',
    used_full: '已用 $1%',
    reset_short: '$1 重設',
    loading: '同步中…',
    loading_bar: '正在取得帳戶用量…',
    unavailable: '尚未取得用量，點擊查看官方詳情',
    refresh_tip: '重新整理帳戶用量（30 秒冷卻）',
    open_tip: '點擊開啟官方用量限額頁面',
    just_now: '剛剛',
    mins_ago: '$1 分鐘前',
    hours_ago: '$1 小時前',
    throttled: '冷卻中 · $1s',
  },
  en: {
    current: 'Current',
    weekly: 'Weekly',
    used_full: '$1% used',
    reset_short: 'Resets $1',
    loading: 'Syncing…',
    loading_bar: 'Loading account usage…',
    unavailable: 'Usage unavailable — click to view',
    refresh_tip: 'Refresh usage (30s cooldown)',
    open_tip: 'Open official Usage Limits page',
    just_now: 'just now',
    mins_ago: '$1m ago',
    hours_ago: '$1h ago',
    throttled: 'Wait $1s',
  },
};

function normalizeLocaleTag(raw) {
  if (!raw) return '';
  const norm = String(raw).toLowerCase().replace(/-/g, '_');
  if (norm === 'zh' || norm === 'zh_cn' || norm === 'zh_sg' || norm.startsWith('zh_hans')) return 'zh_CN';
  if (norm === 'zh_tw' || norm === 'zh_hk' || norm === 'zh_mo' || norm.startsWith('zh_hant')) return 'zh_TW';
  if (norm.startsWith('en')) return 'en';
  return '';
}

function detectLocaleFromSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return '';
  const sample = [
    snapshot.current?.label,
    snapshot.current?.resetText,
    snapshot.weekly?.label,
    snapshot.weekly?.resetText,
  ].filter(Boolean).join(' ');
  if (!sample) return '';
  if (/[額週時設讀]/.test(sample)) return 'zh_TW';
  if (/[\u4e00-\u9fff]/.test(sample)) return 'zh_CN';
  return '';
}

function resolveLocaleKey(snapshot = currentSnapshot) {
  // Prefer actual page language and parsed card language over Electron OS locale to avoid mixed zh/en UI.
  const pageLocale = normalizeLocaleTag(document.documentElement?.lang);
  if (pageLocale && pageLocale !== 'en') return pageLocale;

  const snapLocale = detectLocaleFromSnapshot(snapshot);
  if (snapLocale) return snapLocale;

  if (pageLocale) return pageLocale;

  const scriptLocale = normalizeLocaleTag(typeof geminiUserscript !== 'undefined' ? geminiUserscript.locale : '');
  if (scriptLocale) return scriptLocale;

  return normalizeLocaleTag(navigator.language) || 'en';
}

function tr(key, ...args) {
  const dict = I18N[resolveLocaleKey()] || I18N.en;
  let text = dict[key] || I18N.en[key] || key;
  args.forEach((arg, idx) => {
    text = text.replace(`$${idx + 1}`, String(arg));
  });
  return text;
}

function formatCompactReset(resetText) {
  if (!resetText) return '';
  const raw = String(resetText).trim();
  if (!raw) return '';

  const zhMatch = /^(?:重置时间|重設時間)\s*[:：]\s*(.+)$/.exec(raw);
  if (zhMatch) {
    const timePart = zhMatch[1]
      .trim()
      .replace(/(\d+月\d+日)(\d{1,2}:\d{2})/, '$1 $2');
    return tr('reset_short', timePart);
  }

  const enMatch = /^resets?\s+(?:at\s+)?(.+)$/i.exec(raw);
  if (enMatch) {
    return tr('reset_short', enMatch[1].trim());
  }

  return raw;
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
  position: fixed;
  right: 16px;
  bottom: var(--gdu-usage-bottom, 8px);
  z-index: 900;
  width: max-content;
  max-width: calc(100vw - 32px);
  height: 26px;
  margin: 0;
  padding: 2px 4px 2px 8px;
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: nowrap;
  border-radius: 9999px;
  font-family: "Google Sans Flex", "Google Sans", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", "Helvetica Neue", system-ui, -apple-system, sans-serif;
  font-size: 11.5px;
  font-weight: 400;
  line-height: 1.2;
  letter-spacing: 0.01em;
  -webkit-font-smoothing: antialiased;
  color: var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--on-surface-variant, rgba(227, 227, 227, 0.72)));
  background: var(--lumi-sys-color--surface-container-low, color-mix(in srgb, var(--gem-sys-color--surface-container, #1e1f20) 76%, transparent));
  border: 1px solid var(--lumi-sys-color--on-surface-low, color-mix(in srgb, currentColor 12%, transparent));
  backdrop-filter: blur(8px);
  transition: background-color 160ms ease, border-color 160ms ease, bottom 140ms ease;
  user-select: none;
  pointer-events: auto;
}
#${BAR_ID}:hover {
  background: var(--lumi-sys-color--surface-container, color-mix(in srgb, var(--gem-sys-color--surface-container, #1e1f20) 92%, transparent));
  border-color: color-mix(in srgb, currentColor 20%, transparent);
}
#${BAR_ID} * {
  box-sizing: border-box;
}
#${BAR_ID} .gdu-usage-main {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  overflow: hidden;
  cursor: pointer;
  padding: 1px 2px 1px 0;
  border-radius: 9999px;
}
#${BAR_ID} .gdu-usage-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 18px;
  padding: 0 7px;
  border-radius: 9999px;
  flex-shrink: 0;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  background: rgba(138, 180, 248, 0.16);
  color: #a8c7fa;
  border: 1px solid rgba(168, 199, 250, 0.3);
}
body.light-theme #${BAR_ID} .gdu-usage-badge {
  background: rgba(11, 87, 208, 0.1);
  color: #0b57d0;
  border-color: rgba(11, 87, 208, 0.24);
}
body.light-theme #${BAR_ID} .gdu-usage-badge.plan-ultra {
  color: #7627bb;
}
body.light-theme #${BAR_ID} .gdu-usage-badge.plan-plus {
  color: #137333;
}
@media (prefers-color-scheme: light) {
  body:not(.dark-theme) #${BAR_ID} .gdu-usage-badge {
    background: rgba(11, 87, 208, 0.1);
    color: #0b57d0;
    border-color: rgba(11, 87, 208, 0.24);
  }
  body:not(.dark-theme) #${BAR_ID} .gdu-usage-badge.plan-ultra {
    color: #7627bb;
  }
  body:not(.dark-theme) #${BAR_ID} .gdu-usage-badge.plan-plus {
    color: #137333;
  }
}
#${BAR_ID} .gdu-usage-badge.plan-ultra {
  background: color-mix(in srgb, #c58af9 16%, transparent);
  color: #d7aefb;
  border-color: color-mix(in srgb, #c58af9 30%, transparent);
}
#${BAR_ID} .gdu-usage-badge.plan-plus {
  background: color-mix(in srgb, #81c995 16%, transparent);
  color: #a8dab5;
  border-color: color-mix(in srgb, #81c995 30%, transparent);
}
#${BAR_ID} .gdu-usage-sep {
  width: 1px;
  height: 12px;
  flex-shrink: 0;
  background: color-mix(in srgb, currentColor 16%, transparent);
}
#${BAR_ID} .gdu-usage-metric {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  white-space: nowrap;
}
#${BAR_ID} .gdu-usage-label {
  font-size: 11.5px;
  font-weight: 400;
  color: var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--on-surface-variant, rgba(227, 227, 227, 0.72)));
}
#${BAR_ID} .gdu-usage-track {
  position: relative;
  width: 34px;
  height: 4px;
  flex-shrink: 0;
  border-radius: 9999px;
  overflow: hidden;
  background: color-mix(in srgb, currentColor 16%, transparent);
}
#${BAR_ID} .gdu-usage-fill {
  position: absolute;
  inset: 0 auto 0 0;
  border-radius: 9999px;
  background: linear-gradient(90deg, #669df6, #a8c7fa);
  transition: width 240ms cubic-bezier(0.2, 0, 0, 1);
}
#${BAR_ID} .gdu-usage-fill.warn {
  background: linear-gradient(90deg, #f9ab00, #fdd663);
}
#${BAR_ID} .gdu-usage-fill.danger {
  background: linear-gradient(90deg, #ea4335, #f28b82);
}
#${BAR_ID} .gdu-usage-val {
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--lumi-sys-color--on-surface, var(--gem-sys-color--on-surface, #e3e3e3));
}
#${BAR_ID} .gdu-usage-val.warn {
  color: #fdd663;
}
#${BAR_ID} .gdu-usage-val.danger {
  color: #f28b82;
}
body.light-theme #${BAR_ID} .gdu-usage-val.warn {
  color: #b06000;
}
body.light-theme #${BAR_ID} .gdu-usage-val.danger {
  color: #c5221f;
}
@media (prefers-color-scheme: light) {
  body:not(.dark-theme) #${BAR_ID} .gdu-usage-val.warn {
    color: #b06000;
  }
  body:not(.dark-theme) #${BAR_ID} .gdu-usage-val.danger {
    color: #c5221f;
  }
}
#${BAR_ID} .gdu-usage-reset {
  display: none;
  font-size: 11px;
  opacity: 0.64;
}
#${BAR_ID}.gdu-usage-wide .gdu-usage-reset {
  display: inline;
}
#${BAR_ID}.gdu-usage-compact .gdu-usage-track,
#${BAR_ID}.gdu-usage-compact .gdu-usage-time {
  display: none;
}
#${BAR_ID}.gdu-usage-mini .gdu-usage-label,
#${BAR_ID}.gdu-usage-mini .gdu-usage-track,
#${BAR_ID}.gdu-usage-mini .gdu-usage-time {
  display: none;
}
#${BAR_ID} .gdu-usage-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  flex-shrink: 0;
  background: var(--gem-sys-color--primary, #8ab4f8);
  opacity: 0.75;
}
#${BAR_ID} .gdu-usage-status-dot.pulsing {
  animation: gdu-usage-pulse 1.2s ease-in-out infinite;
}
#${BAR_ID} .gdu-usage-right {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
  flex-shrink: 0;
}
#${BAR_ID} .gdu-usage-time {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--on-surface-variant, rgba(227, 227, 227, 0.52)));
  opacity: 0.72;
  white-space: nowrap;
  padding-right: 2px;
}
#${BAR_ID} .gdu-usage-time.notice {
  color: var(--lumi-sys-color-acc-color--accent, var(--gem-sys-color--primary, #a8c7fa));
  opacity: 0.95;
}
#${BAR_ID} .gdu-usage-refresh {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: 9999px;
  background: transparent;
  color: var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--on-surface-variant, rgba(227, 227, 227, 0.72)));
  cursor: pointer;
  outline: none;
  transition: color 150ms ease, background-color 150ms ease, transform 150ms ease;
}
#${BAR_ID} .gdu-usage-refresh:hover {
  color: var(--lumi-sys-color--on-surface, var(--gem-sys-color--on-surface, #ffffff));
  background: var(--lumi-sys-color-states--hover-on-surface, color-mix(in srgb, currentColor 11%, transparent));
}
#${BAR_ID} .gdu-usage-refresh:active {
  transform: scale(0.92);
}
#${BAR_ID} .gdu-usage-refresh:focus-visible {
  outline: 2px solid var(--gem-sys-color--primary, #8ab4f8);
  outline-offset: -2px;
}
#${BAR_ID} .gdu-usage-refresh.spinning svg {
  animation: gdu-usage-spin 0.85s linear infinite;
}
@keyframes gdu-usage-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@keyframes gdu-usage-pulse {
  0%, 100% { opacity: 0.35; transform: scale(0.9); }
  50% { opacity: 1; transform: scale(1.1); }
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
let posRaf = null;
let genCheckTimer = null;
let wasGenerating = false;
let barEl = null;

function ensureStyle() {
  const existing = document.getElementById(STYLE_ID);
  if (existing) {
    existing.textContent = CSS;
    return;
  }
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

function getLevelClass(percent) {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return '';
  if (percent >= 90) return ' danger';
  if (percent >= 70) return ' warn';
  return '';
}

function buildDetailTooltip(snapshot) {
  const lines = [];
  if (snapshot?.plan) lines.push(snapshot.plan);
  const appendMetric = (fallback, metric) => {
    if (!metric) return;
    const label = metric.label || fallback;
    const val = typeof metric.percent === 'number' && Number.isFinite(metric.percent)
      ? tr('used_full', metric.percent)
      : (metric.usedText || '');
    const reset = metric.resetText ? ` · ${metric.resetText}` : '';
    lines.push(`${label}：${val}${reset}`);
  };
  appendMetric(tr('current'), snapshot?.current);
  appendMetric(tr('weekly'), snapshot?.weekly);
  if (Array.isArray(snapshot?.extras)) {
    for (const extra of snapshot.extras) {
      if (!extra || (!extra.label && !extra.text)) continue;
      lines.push(extra.label && extra.text ? `${extra.label}：${extra.text}` : (extra.label || extra.text));
    }
  }
  lines.push(tr('open_tip'));
  return lines.join('\n');
}

function makeMetricEl(fallbackLabel, metric) {
  if (!metric) return null;
  const wrap = document.createElement('span');
  wrap.className = 'gdu-usage-metric';

  const label = document.createElement('span');
  label.className = 'gdu-usage-label';
  label.textContent = metric.label || fallbackLabel;
  wrap.appendChild(label);

  const hasPct = typeof metric.percent === 'number' && Number.isFinite(metric.percent);
  const levelClass = getLevelClass(metric.percent);

  if (hasPct) {
    const clamped = Math.max(0, Math.min(100, metric.percent));
    const visualWidth = clamped > 0 && clamped < 6 ? 6 : clamped;
    const track = document.createElement('span');
    track.className = 'gdu-usage-track';
    const fill = document.createElement('span');
    fill.className = 'gdu-usage-fill' + levelClass;
    fill.style.width = `${visualWidth}%`;
    track.appendChild(fill);
    wrap.appendChild(track);
  }

  const val = document.createElement('span');
  val.className = 'gdu-usage-val' + levelClass;
  val.textContent = hasPct ? `${metric.percent}%` : (metric.usedText || '');
  wrap.appendChild(val);

  const compactReset = formatCompactReset(metric.resetText);
  if (compactReset) {
    const reset = document.createElement('span');
    reset.className = 'gdu-usage-reset';
    reset.textContent = `· ${compactReset}`;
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
  main.title = currentSnapshot ? buildDetailTooltip(currentSnapshot) : tr('open_tip');
  main.addEventListener('click', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    navigateToUsage();
  });

  const hasMetrics = Boolean(
    currentSnapshot &&
    (currentSnapshot.current || currentSnapshot.weekly || (currentSnapshot.extras && currentSnapshot.extras.length)),
  );

  if (hasMetrics) {
    if (currentSnapshot.plan) {
      const badge = document.createElement('span');
      const planLower = String(currentSnapshot.plan).toLowerCase();
      const planVariant = planLower.includes('ultra')
        ? ' plan-ultra'
        : planLower.includes('plus')
          ? ' plan-plus'
          : '';
      badge.className = 'gdu-usage-badge' + planVariant;
      badge.textContent = currentSnapshot.plan;
      main.appendChild(badge);
    }

    const items = [];
    const curNode = makeMetricEl(tr('current'), currentSnapshot.current);
    if (curNode) items.push(curNode);
    const weekNode = makeMetricEl(tr('weekly'), currentSnapshot.weekly);
    if (weekNode) items.push(weekNode);
    if (Array.isArray(currentSnapshot.extras)) {
      for (const extra of currentSnapshot.extras) {
        if (!extra || (!extra.label && !extra.text)) continue;
        const item = document.createElement('span');
        item.className = 'gdu-usage-metric';
        item.textContent = extra.label && extra.text ? `${extra.label} ${extra.text}` : (extra.label || extra.text);
        items.push(item);
      }
    }

    items.forEach((node, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'gdu-usage-sep';
        sep.setAttribute('aria-hidden', 'true');
        main.appendChild(sep);
      }
      main.appendChild(node);
    });
  } else {
    const dot = document.createElement('span');
    dot.className = 'gdu-usage-status-dot' + (loading ? ' pulsing' : '');
    dot.setAttribute('aria-hidden', 'true');
    main.appendChild(dot);

    const status = document.createElement('span');
    status.className = 'gdu-usage-label';
    status.textContent = loading ? tr('loading_bar') : tr('unavailable');
    main.appendChild(status);
  }

  const right = document.createElement('div');
  right.className = 'gdu-usage-right';

  const statusText = noticeText || (loading ? tr('loading') : (currentSnapshot ? formatRelativeTime(currentSnapshot.updatedAt) : ''));
  if (statusText) {
    const timeEl = document.createElement('span');
    timeEl.className = 'gdu-usage-time' + (noticeText ? ' notice' : '');
    timeEl.textContent = statusText;
    right.appendChild(timeEl);
  }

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

function findDisclaimerElement() {
  const selectors = [
    'input-container hallucination-disclaimer',
    'hallucination-disclaimer',
    'input-container condensed-tos-disclaimer',
    'condensed-tos-disclaimer',
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && rect.bottom <= window.innerHeight + 8) {
      return el;
    }
  }
  return null;
}

function syncBarPosition() {
  if (!barEl || !barEl.isConnected) return;
  const barHeight = barEl.offsetHeight || 26;
  const disclaimer = findDisclaimerElement();
  let bottomPx = 8;
  let rightSpace = Math.floor(window.innerWidth * 0.34);

  if (disclaimer) {
    const rect = disclaimer.getBoundingClientRect();
    const centerY = rect.top + rect.height / 2;
    bottomPx = Math.max(4, Math.min(48, Math.round(window.innerHeight - centerY - barHeight / 2)));

    // Measure actual text span inside disclaimer when available so we avoid overlap accurately.
    const textEl = disclaimer.querySelector('span, p, a') || disclaimer;
    const textRect = textEl.getBoundingClientRect();
    const textRight = textRect.width > 0 ? textRect.right : rect.right;
    rightSpace = Math.max(0, window.innerWidth - textRight - 28);
  }

  barEl.style.setProperty('--gdu-usage-bottom', `${bottomPx}px`);
  barEl.classList.toggle('gdu-usage-mini', rightSpace < 230);
  barEl.classList.toggle('gdu-usage-compact', rightSpace >= 230 && rightSpace < 340);
  barEl.classList.toggle('gdu-usage-wide', rightSpace >= 470);
}

function scheduleBarPositionSync() {
  if (disposed || posRaf !== null) return;
  posRaf = requestAnimationFrame(() => {
    posRaf = null;
    if (!disposed) syncBarPosition();
  });
}

function scheduleTurnCompletionCheck() {
  if (disposed || genCheckTimer !== null) return;
  genCheckTimer = setTimeout(() => {
    genCheckTimer = null;
    checkTurnCompletion();
  }, 180);
}

const STREAM_ONLY_ANCESTOR = 'message-content, .markdown, spark-thinking-steps, model-thoughts, .thoughts-container, code-block';

function isPureStreamMutation(records) {
  if (!barEl || !barEl.isConnected || !Array.isArray(records) || records.length === 0) return false;
  for (let i = 0; i < records.length; i++) {
    const t = records[i].target;
    const el = t && t.nodeType === 1 ? t : t?.parentElement;
    if (!el || typeof el.closest !== 'function' || !el.closest(STREAM_ONLY_ANCESTOR)) {
      return false;
    }
  }
  return true;
}

function ensureMounted() {
  if (disposed) return;
  if (isOnUsagePage()) {
    if (barEl && barEl.isConnected) barEl.remove();
    schedulePassiveUsageCapture();
    return;
  }
  const inputContainer = document.querySelector('input-container');
  const root = document.body || document.documentElement;
  if (!inputContainer || !root) {
    if (barEl && barEl.isConnected) barEl.remove();
    return;
  }

  ensureStyle();
  if (!barEl) {
    barEl = document.createElement('div');
    barEl.id = BAR_ID;
    barEl.setAttribute('data-gemini-userscript', typeof geminiUserscript !== 'undefined' ? geminiUserscript.filename : 'usage-bar.js');
  }
  if (barEl.parentElement !== root) {
    root.appendChild(barEl);
  }
  renderBar();
  syncBarPosition();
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

const observer = new MutationObserver(records => {
  if (disposed) return;
  if (!barEl || !barEl.isConnected) {
    scheduleMount();
    scheduleTurnCompletionCheck();
    return;
  }
  if (isPureStreamMutation(records)) return;
  scheduleBarPositionSync();
  scheduleTurnCompletionCheck();
});

if (document.body) {
  observer.observe(document.body, {childList: true, subtree: true});
}

const onPopState = () => scheduleMount();
const onResize = () => scheduleBarPositionSync();
window.addEventListener('popstate', onPopState);
window.addEventListener('resize', onResize, {passive: true});
window.navigation?.addEventListener?.('currententrychange', onPopState);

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
    syncBarPosition();
  }
}, 60 * 1000);

return () => {
  disposed = true;
  observer.disconnect();
  window.removeEventListener('popstate', onPopState);
  window.removeEventListener('resize', onResize);
  window.navigation?.removeEventListener?.('currententrychange', onPopState);
  if (mountTimer) clearTimeout(mountTimer);
  if (turnTimer) clearTimeout(turnTimer);
  if (noticeTimer) clearTimeout(noticeTimer);
  if (passiveTimer) clearTimeout(passiveTimer);
  if (genCheckTimer) clearTimeout(genCheckTimer);
  if (posRaf !== null) cancelAnimationFrame(posRaf);
  if (relTimeTimer) clearInterval(relTimeTimer);
  if (barEl) {
    barEl.remove();
    barEl = null;
  }
  const style = document.getElementById(STYLE_ID);
  if (style) style.remove();
};
