// @name Default Model Switcher
// @name:zh-CN 新对话自动切换默认模型
// @name:zh-TW 新對話自動切換預設模型
// @description Automatically switches new empty Gemini chats to your configured default model from Desktop Settings without overriding manual selections.
// @description:zh-CN 新建空白对话时自动切换为桌面设置中指定的默认模型（如 Neon），并自动记录可见模型列表供设置页选择，不干扰手动切换。
// @description:zh-TW 新建空白對話時自動切換為桌面設定中指定的預設模型（如 Neon），並自動記錄可見模型清單供設定頁選擇，不干擾手動切換。
// @target main

const STYLE_ID = 'gdu-default-model-style';
const SWITCHING_CLASS = 'gdu-dm-switching';
const EXCLUDED_BTN_RE = /^(?:共享屏幕|自动允许|連接|连接|发送|停止|麦克风|语音|上传|添加|对话|任务|share|auto-allow|send|stop|microphone|voice|upload|add|connect|chat|tasks?)/i;
const EXCLUDED_OPTION_RE = /^(?:升级|管理|了解更多|设置|chat|聊天|upgrade|manage|learn more|settings?)$/i;
const MENU_CONTAINER_SEL = '.cdk-overlay-pane [role="menu"], .cdk-overlay-pane [role="listbox"], .cdk-overlay-pane .mat-mdc-menu-panel';
const MENU_ITEM_SEL = 'button[role="menuitem"], button[role="menuitemradio"], [role="option"], button.mat-mdc-menu-item, [role="menuitem"], [role="menuitemradio"]';

const CSS = `
html.${SWITCHING_CLASS} .cdk-overlay-container {
  opacity: 0 !important;
  transition: none !important;
}
`;

let disposed = false;
let targetModel = '';
let switchInFlight = false;
let isProgrammaticClick = false;
let appliedOnCurrentBlank = false;
let userOverriddenBlank = false;
let hadTurns = Boolean(document.querySelector('.conversation-container'));
let lastRoute = (window.location.pathname || '').replace(/\/+$/, '') || '/';
let retryCount = 0;
let checkTimer = null;
let harvestTimer = null;
let unsubscribeChanged = null;
let lastReportedSig = '';

const MAX_RETRIES_PER_BLANK = 4;

function ensureStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (document.head || document.documentElement).appendChild(style);
}

function normalizeModelLabel(raw) {
  return String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractCleanText(el) {
  if (!el) return '';
  const parts = [];
  const walk = node => {
    if (!node) return;
    if (node.nodeType === 3) {
      const txt = node.nodeValue || '';
      if (txt.trim()) parts.push(txt);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = (node.tagName || '').toLowerCase();
    if (tag === 'mat-icon' || tag === 'gem-icon' || tag === 'svg' || tag === 'style' || tag === 'script') return;
    if (node.getAttribute?.('aria-hidden') === 'true') return;
    for (const child of node.childNodes) {
      walk(child);
    }
  };
  walk(el);
  return normalizeModelLabel(parts.join(' '));
}

function isElementVisible(el) {
  if (!el || !el.isConnected) return false;
  const style = window.getComputedStyle(el);
  if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 12 && rect.height > 12;
}

function isBlankChatState() {
  const path = (window.location.pathname || '').replace(/\/+$/, '') || '/';
  if (/^(?:\/(?:u\/\d+|corp\d+))*\/usage$/i.test(path)) return false;
  if (document.querySelector('.conversation-container')) return false;
  return Boolean(document.querySelector('input-container .input-area-container'));
}

function isOpenOverlayMenuPresent() {
  const panels = document.querySelectorAll(MENU_CONTAINER_SEL);
  for (const p of panels) {
    if (isElementVisible(p)) return true;
  }
  return false;
}

function findModelSwitcherButton() {
  const explicitSelectors = [
    'bard-mode-switcher button',
    '[data-test-id="bard-mode-menu-button"]',
    '[data-test-id*="mode-switcher"] button',
    '[data-test-id*="model-picker"] button',
    'input-container button[aria-label*="模型"]',
    'input-container button[aria-label*="model" i]',
    'input-container button[aria-label*="mode" i]',
  ];
  for (const sel of explicitSelectors) {
    for (const btn of document.querySelectorAll(sel)) {
      if (btn.closest('[data-gemini-userscript]')) continue;
      if (!isElementVisible(btn)) continue;
      const text = extractCleanText(btn);
      if (text && text.length <= 36 && !EXCLUDED_BTN_RE.test(text)) {
        return btn;
      }
    }
  }

  // Fallback: inspect visible buttons inside input-container's trailing / bottom bar that carry a dropdown cue.
  const inputContainer = document.querySelector('input-container');
  if (!inputContainer) return null;
  const candidates = Array.from(inputContainer.querySelectorAll('button')).filter(btn => {
    if (btn.closest('[data-gemini-userscript]')) return false;
    if (btn.closest('.leading-actions-wrapper')) return false;
    if (!isElementVisible(btn)) return false;
    const text = extractCleanText(btn);
    if (!text || text.length > 32 || EXCLUDED_BTN_RE.test(text)) return false;
    const hasPopupAttr = btn.hasAttribute('aria-haspopup') || btn.hasAttribute('aria-expanded');
    const hasChevronIcon = Boolean(btn.querySelector('mat-icon, gem-icon, svg'));
    return hasPopupAttr || hasChevronIcon;
  });

  if (candidates.length === 0) return null;
  // Prefer the rightmost visible candidate (model picker sits right next to mic/send button).
  candidates.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
  return candidates[0];
}

function extractOptionTitle(itemEl) {
  if (!itemEl) return '';
  const titleNode = itemEl.querySelector(
    '.mode-title, .gds-title-m, .gds-label-l, .model-name, [data-test-id*="mode-name"], [data-test-id*="title"], .mat-mdc-menu-item-text > span:first-child',
  );
  if (titleNode) {
    const t = extractCleanText(titleNode);
    if (t && t.length <= 44) return t;
  }
  const clone = itemEl.cloneNode(true);
  for (const skip of clone.querySelectorAll('mat-icon, gem-icon, svg, [aria-hidden="true"]')) {
    skip.remove();
  }
  const lines = String(clone.textContent || '')
    .split(/\r?\n/)
    .map(normalizeModelLabel)
    .filter(Boolean);
  if (lines.length > 0 && lines[0].length <= 44) return lines[0];
  return '';
}

function collectVisibleModelOptions() {
  const panels = Array.from(document.querySelectorAll(MENU_CONTAINER_SEL)).filter(isElementVisible);
  const options = [];
  const seen = new Set();

  for (const panel of panels) {
    for (const el of panel.querySelectorAll(MENU_ITEM_SEL)) {
      if (!isElementVisible(el)) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const title = extractOptionTitle(el);
      if (!title || title.length > 44 || EXCLUDED_OPTION_RE.test(title)) continue;
      const key = title.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      options.push({title, el});
    }
  }
  return options;
}

function reportDiscoveredModels(options) {
  const names = options.map(o => o.title).filter(Boolean);
  if (names.length === 0) return;
  const sig = names.join('|');
  if (sig === lastReportedSig) return;
  lastReportedSig = sig;
  try {
    window.geminiLinuxModel?.reportKnown?.(names);
  } catch {}
}

function matchesTargetModel(candidate, target) {
  const c = normalizeModelLabel(candidate).toLowerCase();
  const t = normalizeModelLabel(target).toLowerCase();
  if (!c || !t) return 0;
  if (c === t) return 3;
  if (c.startsWith(`${t} `) || c.startsWith(`${t}(`) || c.startsWith(`${t}（`) || c.startsWith(`${t}-`)) return 2;
  const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`(^|[\\s(\\-])${escaped}($|[\\s)\\-])`, 'i').test(c)) return 1;
  return 0;
}

function findBestMatchingOption(options, target) {
  let best = null;
  let bestScore = 0;
  for (const opt of options) {
    const score = matchesTargetModel(opt.title, target);
    if (score > bestScore) {
      bestScore = score;
      best = opt;
    }
  }
  return best;
}

function waitForMenuOptions(timeoutMs = 800) {
  return new Promise(resolve => {
    const deadline = Date.now() + timeoutMs;
    const poll = () => {
      if (disposed) {
        resolve([]);
        return;
      }
      const opts = collectVisibleModelOptions();
      if (opts.length > 0 || Date.now() >= deadline) {
        resolve(opts);
        return;
      }
      setTimeout(poll, 35);
    };
    setTimeout(poll, 35);
  });
}

function closeOpenMenu() {
  const backdrop = document.querySelector('.cdk-overlay-backdrop');
  if (backdrop) {
    isProgrammaticClick = true;
    try { backdrop.click(); } finally { isProgrammaticClick = false; }
    return;
  }
  document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
}

async function applyDefaultModelIfNeeded() {
  if (disposed || switchInFlight || !targetModel) return;
  if (appliedOnCurrentBlank || userOverriddenBlank) return;
  if (!isBlankChatState()) return;
  if (isOpenOverlayMenuPresent()) return;

  const btn = findModelSwitcherButton();
  if (!btn) return;

  const currentLabel = extractCleanText(btn);
  if (currentLabel && matchesTargetModel(currentLabel, targetModel) >= 2) {
    appliedOnCurrentBlank = true;
    return;
  }

  if (retryCount >= MAX_RETRIES_PER_BLANK) return;
  retryCount += 1;

  ensureStyle();
  switchInFlight = true;
  document.documentElement.classList.add(SWITCHING_CLASS);
  try {
    isProgrammaticClick = true;
    try {
      btn.click();
    } finally {
      isProgrammaticClick = false;
    }

    const options = await waitForMenuOptions(850);
    if (disposed) return;

    if (options.length > 0) {
      reportDiscoveredModels(options);
      const match = findBestMatchingOption(options, targetModel);
      if (match) {
        isProgrammaticClick = true;
        try {
          match.el.click();
        } finally {
          isProgrammaticClick = false;
        }
        appliedOnCurrentBlank = true;
        geminiUserscript.log(`switched default model to "${match.title}"`);
        return;
      }
      // Target model not in menu for this account; close menu cleanly and stop retrying this blank chat.
      closeOpenMenu();
      appliedOnCurrentBlank = true;
      return;
    }

    closeOpenMenu();
  } catch {
    // Non-fatal: never block user interaction.
  } finally {
    document.documentElement.classList.remove(SWITCHING_CLASS);
    switchInFlight = false;
  }
}

function scheduleCheck(delayMs = 260) {
  if (disposed) return;
  if (checkTimer) clearTimeout(checkTimer);
  checkTimer = setTimeout(() => {
    checkTimer = null;
    applyDefaultModelIfNeeded();
  }, delayMs);
}

function handleStateTransition() {
  const route = (window.location.pathname || '').replace(/\/+$/, '') || '/';
  const hasTurnsNow = Boolean(document.querySelector('.conversation-container'));

  // Entering a fresh blank chat (from another route or from a populated chat) resets per-chat state.
  if (!hasTurnsNow && (hadTurns || route !== lastRoute)) {
    appliedOnCurrentBlank = false;
    userOverriddenBlank = false;
    retryCount = 0;
  }
  hadTurns = hasTurnsNow;
  lastRoute = route;

  if (!hasTurnsNow && targetModel && !appliedOnCurrentBlank && !userOverriddenBlank) {
    scheduleCheck(280);
  }
}

function onDocumentClick(ev) {
  if (disposed || isProgrammaticClick || hadTurns) return;
  const target = ev.target;
  if (!target || typeof target.closest !== 'function') return;
  if (!target.closest('button, [role="button"]')) return;
  if (!target.closest('bard-mode-switcher, [data-test-id*="mode-switcher"], [data-test-id*="model-picker"], input-container')) {
    return;
  }
  const btn = findModelSwitcherButton();
  if (btn && (target === btn || btn.contains(target))) {
    // User manually interacted with model switcher -> never override their choice on this blank chat.
    userOverriddenBlank = true;
    // Also passively harvest model options after the menu opens so Desktop Settings stays up to date.
    if (harvestTimer) clearTimeout(harvestTimer);
    harvestTimer = setTimeout(() => {
      harvestTimer = null;
      if (disposed) return;
      const opts = collectVisibleModelOptions();
      if (opts.length > 0) reportDiscoveredModels(opts);
    }, 220);
  }
}

function isTurnStreamOnly(records) {
  if (!hadTurns || !Array.isArray(records) || records.length === 0) return false;
  const route = (window.location.pathname || '').replace(/\/+$/, '') || '/';
  if (route !== lastRoute) return false;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.removedNodes && rec.removedNodes.length > 0) return false;
    const t = rec.target;
    const el = t && t.nodeType === 1 ? t : t?.parentElement;
    if (!el || typeof el.closest !== 'function' || !el.closest('.conversation-container')) {
      return false;
    }
  }
  return true;
}

const unsubDom = geminiUserscript.onDomMutation(records => {
  if (disposed || isTurnStreamOnly(records)) return;
  handleStateTransition();
}, {childList: true});

const onRouteChange = () => handleStateTransition();
document.addEventListener('click', onDocumentClick, true);
const unsubRoute = geminiUserscript.onRouteChange(onRouteChange);

async function hydrateConfig() {
  const bridge = window.geminiLinuxModel;
  if (!bridge || typeof bridge.get !== 'function') return;
  try {
    const state = await bridge.get();
    if (disposed) return;
    targetModel = normalizeModelLabel(state?.model || '');
    if (targetModel && isBlankChatState()) {
      scheduleCheck(350);
    }
  } catch {}

  if (typeof bridge.onChanged === 'function') {
    unsubscribeChanged = bridge.onChanged(nextState => {
      if (disposed) return;
      const nextModel = normalizeModelLabel(nextState?.model || '');
      if (nextModel === targetModel) return;
      targetModel = nextModel;
      if (targetModel && isBlankChatState()) {
        appliedOnCurrentBlank = false;
        userOverriddenBlank = false;
        retryCount = 0;
        scheduleCheck(180);
      }
    });
  }
}

hydrateConfig();

return () => {
  disposed = true;
  unsubDom();
  document.removeEventListener('click', onDocumentClick, true);
  unsubRoute();
  if (typeof unsubscribeChanged === 'function') {
    try { unsubscribeChanged(); } catch {}
    unsubscribeChanged = null;
  }
  if (checkTimer) clearTimeout(checkTimer);
  if (harvestTimer) clearTimeout(harvestTimer);
  document.documentElement.classList.remove(SWITCHING_CLASS);
  const style = document.getElementById(STYLE_ID);
  if (style) style.remove();
};
