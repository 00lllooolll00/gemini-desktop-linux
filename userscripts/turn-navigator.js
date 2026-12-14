// @name Conversation Turn Navigator
// @name:zh-CN 右侧对话快速跳转导航条
// @name:zh-TW 右側對話快速跳轉導覽列
// @description Minimal vertical turn-tick minimap near the right scrollbar to preview and jump directly to any conversation turn.
// @description:zh-CN 在右侧滚动条旁显示极简对话刻度导航条，鼠标悬停即可预览该轮提问与回复摘要，点击快速跳转到对应对话。
// @description:zh-TW 在右側捲動軸旁顯示極簡對話刻度導覽列，滑鼠懸停即可預覽該輪提問與回覆摘要，點擊快速跳轉至對應對話。
// @target main

const RAIL_ID = 'gdu-turn-nav-rail';
const PREVIEW_ID = 'gdu-turn-nav-preview';
const STYLE_ID = 'gdu-turn-nav-style';
const SYNC_DEBOUNCE_MS = 220;
const HIDE_DELAY_MS = 140;

const I18N = {
  zh_CN: {
    turn_label: '第 $1 轮',
    empty_query: '（无提问文本）',
    empty_reply: '等待回复或包含多媒体内容…',
    nav_aria: '对话轮次快速导航',
  },
  zh_TW: {
    turn_label: '第 $1 輪',
    empty_query: '（無提問文字）',
    empty_reply: '等待回覆或包含多媒體內容…',
    nav_aria: '對話輪次快速導覽',
  },
  en: {
    turn_label: 'Turn $1',
    empty_query: '(No prompt text)',
    empty_reply: 'Awaiting reply or rich content…',
    nav_aria: 'Conversation turn navigator',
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

function tr(key, ...args) {
  const dict = I18N[resolveLocaleKey()] || I18N.en;
  let text = dict[key] || I18N.en[key] || key;
  args.forEach((arg, idx) => {
    text = text.replace(`$${idx + 1}`, String(arg));
  });
  return text;
}

const CSS = `
#${RAIL_ID} {
  box-sizing: border-box;
  position: fixed;
  right: 12px;
  top: 50%;
  transform: translateY(-50%);
  z-index: 880;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 0;
  max-height: 62vh;
  overflow-y: auto;
  overflow-x: visible;
  scrollbar-width: none;
  padding: 6px 2px 6px 10px;
  user-select: none;
  pointer-events: auto;
}
#${RAIL_ID}::-webkit-scrollbar {
  display: none;
}
#${RAIL_ID} * {
  box-sizing: border-box;
}
#${RAIL_ID} .gdu-tn-item {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  width: 28px;
  height: 13px;
  padding: 0;
  margin: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  outline: none;
  flex-shrink: 0;
}
#${RAIL_ID} .gdu-tn-bar {
  display: block;
  width: 9px;
  height: 3px;
  border-radius: 9999px;
  background: rgba(154, 168, 184, 0.34);
  transition: width 150ms cubic-bezier(0.2, 0, 0, 1), background-color 150ms ease, opacity 150ms ease;
}
#${RAIL_ID} .gdu-tn-item.is-near .gdu-tn-bar {
  width: 14px;
  background: rgba(173, 189, 209, 0.56);
}
#${RAIL_ID} .gdu-tn-item.is-hovered .gdu-tn-bar,
#${RAIL_ID} .gdu-tn-item:focus-visible .gdu-tn-bar {
  width: 20px;
  background: rgba(196, 213, 235, 0.85);
}
#${RAIL_ID} .gdu-tn-item.is-active .gdu-tn-bar {
  width: 18px;
  background: #b5d98a;
  box-shadow: 0 0 8px rgba(181, 217, 138, 0.32);
}
#${RAIL_ID} .gdu-tn-item.is-active.is-hovered .gdu-tn-bar {
  width: 22px;
  background: #c7e89e;
}
@media (prefers-color-scheme: light) {
  #${RAIL_ID} .gdu-tn-bar {
    background: rgba(68, 71, 70, 0.24);
  }
  #${RAIL_ID} .gdu-tn-item.is-near .gdu-tn-bar {
    background: rgba(68, 71, 70, 0.45);
  }
  #${RAIL_ID} .gdu-tn-item.is-hovered .gdu-tn-bar,
  #${RAIL_ID} .gdu-tn-item:focus-visible .gdu-tn-bar {
    background: rgba(31, 31, 31, 0.72);
  }
  #${RAIL_ID} .gdu-tn-item.is-active .gdu-tn-bar {
    background: #1a73e8;
    box-shadow: 0 0 6px rgba(26, 115, 232, 0.28);
  }
}

#${PREVIEW_ID} {
  box-sizing: border-box;
  position: fixed;
  right: 48px;
  top: 50%;
  z-index: 950;
  width: min(336px, calc(100vw - 84px));
  padding: 13px 16px 14px;
  border-radius: 16px;
  background: var(--lumi-sys-color--surface-container, var(--gem-sys-color--surface-container, #1c1d21));
  color: var(--lumi-sys-color--on-surface, var(--gem-sys-color--on-surface, #e8eaed));
  border: 1px solid var(--lumi-sys-color--on-surface-low, var(--gem-sys-color--outline-variant, rgba(255, 255, 255, 0.11)));
  box-shadow: 0 10px 32px rgba(0, 0, 0, 0.36);
  backdrop-filter: blur(12px);
  font-family: "Google Sans Flex", "Google Sans", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
  -webkit-font-smoothing: antialiased;
  opacity: 0;
  transform: translateX(6px);
  pointer-events: none;
  transition: opacity 130ms ease, transform 130ms cubic-bezier(0.2, 0, 0, 1);
  cursor: pointer;
}
#${PREVIEW_ID}.is-visible {
  opacity: 1;
  transform: translateX(0);
  pointer-events: auto;
}
#${PREVIEW_ID} * {
  box-sizing: border-box;
}
#${PREVIEW_ID} .gdu-tn-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
#${PREVIEW_ID} .gdu-tn-title {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.38;
  color: var(--lumi-sys-color--on-surface, var(--gem-sys-color--on-surface, #f1f3f4));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
#${PREVIEW_ID} .gdu-tn-index {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--on-surface-variant, rgba(227, 227, 227, 0.48)));
}
#${PREVIEW_ID} .gdu-tn-snippet {
  font-size: 12.5px;
  font-weight: 400;
  line-height: 1.5;
  color: var(--lumi-sys-color--on-surface-variant, var(--gem-sys-color--on-surface-variant, rgba(227, 227, 227, 0.64)));
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}
`;

let disposed = false;
let railEl = null;
let previewEl = null;
let previewTitleEl = null;
let previewIndexEl = null;
let previewSnippetEl = null;

let turns = [];
let itemButtons = [];
let activeIdx = -1;
let hoveredIdx = -1;
let scrollerEl = null;

let syncTimer = null;
let hideTimer = null;
let scrollRaf = null;
let jumpRetryTimer = null;

function ensureStyle() {
  let style = document.getElementById(STYLE_ID);
  if (!style) {
    style = document.createElement('style');
    style.id = STYLE_ID;
    (document.head || document.documentElement).appendChild(style);
  }
  style.textContent = CSS;
}

function isChatRoute() {
  const path = (window.location.pathname || '').replace(/\/+$/, '') || '/';
  return !/^(?:\/(?:u\/\d+|corp\d+))*\/usage$/i.test(path);
}

function cleanText(raw, maxLen) {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

function extractUserQueryText(turnEl) {
  const queryEl = turnEl.querySelector('user-query .query-text, user-query .user-query-bubble-with-background, user-query');
  if (!queryEl) return '';
  return cleanText(queryEl.innerText || queryEl.textContent, 120);
}

function extractModelReplySnippet(turnEl) {
  const md = turnEl.querySelector('model-response message-content .markdown, model-response .markdown-main-panel, model-response message-content');
  if (md) {
    const txt = cleanText(md.innerText || md.textContent, 180);
    if (txt) return txt;
  }
  const resp = turnEl.querySelector('model-response');
  if (!resp) return '';
  // Avoid reading thinking steps or our own injected image gallery footers.
  const clone = resp.cloneNode(true);
  for (const skip of clone.querySelectorAll('spark-thinking-steps, .thoughts-container, [data-gdu-mcp-img-gallery], message-actions, response-container-header, response-container-footer')) {
    skip.remove();
  }
  return cleanText(clone.textContent, 180);
}

function findScroller(turnEl) {
  for (let el = turnEl?.parentElement; el && el !== document.body; el = el.parentElement) {
    const ov = window.getComputedStyle(el).overflowY;
    if (/^(auto|scroll|overlay)$/.test(ov) && el.scrollHeight > el.clientHeight + 8) {
      return el;
    }
  }
  return document.scrollingElement || document.documentElement;
}

function bindScroller(nextScroller) {
  if (scrollerEl === nextScroller) return;
  if (scrollerEl) {
    scrollerEl.removeEventListener('scroll', onScroll);
  }
  scrollerEl = nextScroller;
  if (scrollerEl) {
    scrollerEl.addEventListener('scroll', onScroll, {passive: true});
  }
}

function updateBarStates() {
  for (let i = 0; i < itemButtons.length; i++) {
    const btn = itemButtons[i];
    const isActive = i === activeIdx;
    const isHovered = i === hoveredIdx;
    const isNear = hoveredIdx >= 0 && Math.abs(i - hoveredIdx) === 1;
    btn.classList.toggle('is-active', isActive);
    btn.classList.toggle('is-hovered', isHovered);
    btn.classList.toggle('is-near', isNear);
  }
}

function updateActiveTurn() {
  if (disposed || turns.length === 0) return;
  const anchorY = Math.round(window.innerHeight * 0.3);
  let best = 0;
  let bestDist = Infinity;

  for (let i = 0; i < turns.length; i++) {
    const el = turns[i];
    if (!el || !el.isConnected) continue;
    const rect = el.getBoundingClientRect();
    if (rect.top <= anchorY && rect.bottom >= anchorY) {
      best = i;
      break;
    }
    const dist = rect.top > anchorY ? (rect.top - anchorY) : (anchorY - rect.bottom);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }

  if (best !== activeIdx) {
    activeIdx = best;
    updateBarStates();
  }
}

function onScroll() {
  if (disposed || scrollRaf !== null) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = null;
    updateActiveTurn();
  });
}

function cancelHidePreview() {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
}

function scheduleHidePreview() {
  cancelHidePreview();
  hideTimer = setTimeout(() => {
    hideTimer = null;
    hoveredIdx = -1;
    updateBarStates();
    if (previewEl) {
      previewEl.classList.remove('is-visible');
    }
  }, HIDE_DELAY_MS);
}

function showPreviewFor(idx, btnEl) {
  if (disposed || idx < 0 || idx >= turns.length) return;
  cancelHidePreview();
  hoveredIdx = idx;
  updateBarStates();

  const turnEl = turns[idx];
  if (!turnEl || !turnEl.isConnected || !previewEl) return;

  const queryText = extractUserQueryText(turnEl) || tr('empty_query');
  const replyText = extractModelReplySnippet(turnEl) || tr('empty_reply');

  previewTitleEl.textContent = queryText;
  previewIndexEl.textContent = `#${idx + 1}`;
  previewSnippetEl.textContent = replyText;
  previewEl.setAttribute('data-turn-idx', String(idx));

  // Position vertically centered on hovered tick, clamped safely inside viewport.
  const btnRect = btnEl.getBoundingClientRect();
  const estHeight = previewEl.offsetHeight || 94;
  const rawTop = btnRect.top + btnRect.height / 2 - estHeight / 2;
  const clampedTop = Math.max(58, Math.min(window.innerHeight - estHeight - 48, rawTop));
  previewEl.style.top = `${Math.round(clampedTop)}px`;
  previewEl.classList.add('is-visible');
}

function jumpToTurn(idx) {
  if (disposed || idx < 0 || idx >= turns.length) return;
  const target = turns[idx];
  if (!target || !target.isConnected) return;

  // Pause content-visibility briefly if perf-long-chat.js is active so scroll target is exact.
  document.documentElement.classList.add('ge-auto-scroll-settling');
  target.scrollIntoView({behavior: 'smooth', block: 'start'});
  activeIdx = idx;
  updateBarStates();

  if (jumpRetryTimer) clearTimeout(jumpRetryTimer);
  jumpRetryTimer = setTimeout(() => {
    jumpRetryTimer = null;
    if (disposed) return;
    if (target.isConnected) {
      const rect = target.getBoundingClientRect();
      if (Math.abs(rect.top) > 120) {
        target.scrollIntoView({behavior: 'smooth', block: 'start'});
      }
    }
    document.documentElement.classList.remove('ge-auto-scroll-settling');
    updateActiveTurn();
  }, 420);
}

function ensureElements() {
  const root = document.body || document.documentElement;
  if (!root) return false;
  ensureStyle();

  if (!railEl) {
    railEl = document.createElement('nav');
    railEl.id = RAIL_ID;
    railEl.setAttribute('aria-label', tr('nav_aria'));
    railEl.setAttribute('data-gemini-userscript', typeof geminiUserscript !== 'undefined' ? geminiUserscript.filename : 'turn-navigator.js');
    railEl.addEventListener('mouseenter', cancelHidePreview);
    railEl.addEventListener('mouseleave', scheduleHidePreview);
  }
  if (railEl.parentElement !== root) {
    root.appendChild(railEl);
  }

  if (!previewEl) {
    previewEl = document.createElement('div');
    previewEl.id = PREVIEW_ID;
    previewEl.setAttribute('role', 'tooltip');
    previewEl.setAttribute('data-gemini-userscript', typeof geminiUserscript !== 'undefined' ? geminiUserscript.filename : 'turn-navigator.js');

    const head = document.createElement('div');
    head.className = 'gdu-tn-head';
    previewTitleEl = document.createElement('div');
    previewTitleEl.className = 'gdu-tn-title';
    previewIndexEl = document.createElement('span');
    previewIndexEl.className = 'gdu-tn-index';
    head.appendChild(previewTitleEl);
    head.appendChild(previewIndexEl);

    previewSnippetEl = document.createElement('div');
    previewSnippetEl.className = 'gdu-tn-snippet';

    previewEl.appendChild(head);
    previewEl.appendChild(previewSnippetEl);

    previewEl.addEventListener('mouseenter', cancelHidePreview);
    previewEl.addEventListener('mouseleave', scheduleHidePreview);
    previewEl.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      const idx = Number(previewEl.getAttribute('data-turn-idx'));
      if (Number.isInteger(idx) && idx >= 0) {
        jumpToTurn(idx);
      }
    });
  }
  if (previewEl.parentElement !== root) {
    root.appendChild(previewEl);
  }
  return true;
}

function hideUI() {
  cancelHidePreview();
  if (railEl && railEl.isConnected) railEl.remove();
  if (previewEl && previewEl.isConnected) {
    previewEl.classList.remove('is-visible');
    previewEl.remove();
  }
  turns = [];
  itemButtons = [];
  activeIdx = -1;
  hoveredIdx = -1;
}

function syncTurns() {
  if (disposed) return;
  if (!isChatRoute()) {
    hideUI();
    return;
  }

  const nextTurns = Array.from(document.querySelectorAll('.conversation-container'));
  if (nextTurns.length === 0) {
    hideUI();
    return;
  }

  if (!ensureElements()) return;
  bindScroller(findScroller(nextTurns[0]));

  const sameList =
    nextTurns.length === turns.length &&
    nextTurns.every((el, idx) => el === turns[idx]);

  if (!sameList) {
    turns = nextTurns;
    itemButtons = [];
    railEl.textContent = '';

    for (let i = 0; i < turns.length; i++) {
      const idx = i;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'gdu-tn-item';
      btn.setAttribute('aria-label', tr('turn_label', idx + 1));

      const bar = document.createElement('span');
      bar.className = 'gdu-tn-bar';
      btn.appendChild(bar);

      btn.addEventListener('mouseenter', () => showPreviewFor(idx, btn));
      btn.addEventListener('focus', () => showPreviewFor(idx, btn));
      btn.addEventListener('blur', scheduleHidePreview);
      btn.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        jumpToTurn(idx);
      });

      itemButtons.push(btn);
      railEl.appendChild(btn);
    }

    if (hoveredIdx >= turns.length) {
      hoveredIdx = -1;
      previewEl.classList.remove('is-visible');
    }
  }

  updateActiveTurn();
  updateBarStates();
}

function scheduleSync() {
  if (disposed || syncTimer !== null) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    syncTurns();
  }, SYNC_DEBOUNCE_MS);
}

const observer = new MutationObserver(() => {
  if (!disposed) scheduleSync();
});

if (document.body) {
  observer.observe(document.body, {childList: true, subtree: true});
}

const onRouteChange = () => scheduleSync();
window.addEventListener('popstate', onRouteChange);
window.addEventListener('scroll', onScroll, {passive: true});
window.addEventListener('resize', onScroll, {passive: true});
window.navigation?.addEventListener?.('currententrychange', onRouteChange);

// Initial mount
scheduleSync();

return () => {
  disposed = true;
  observer.disconnect();
  window.removeEventListener('popstate', onRouteChange);
  window.removeEventListener('scroll', onScroll);
  window.removeEventListener('resize', onScroll);
  window.navigation?.removeEventListener?.('currententrychange', onRouteChange);
  if (scrollerEl) {
    scrollerEl.removeEventListener('scroll', onScroll);
    scrollerEl = null;
  }
  if (syncTimer) clearTimeout(syncTimer);
  if (hideTimer) clearTimeout(hideTimer);
  if (jumpRetryTimer) clearTimeout(jumpRetryTimer);
  if (scrollRaf !== null) cancelAnimationFrame(scrollRaf);
  document.documentElement.classList.remove('ge-auto-scroll-settling');
  hideUI();
  const style = document.getElementById(STYLE_ID);
  if (style) style.remove();
};
