// ==UserScript==
// @name         BTW Side Question Drawer
// @name:zh_CN   BTW 旁路提问（/btw）
// @name:zh_TW   BTW 旁路提問（/btw）
// @description  Type /btw <question> in the main composer (or press Alt+B / click BTW) to ask side questions in a right-hand temporary chat drawer without polluting the main conversation.
// @description:zh_CN 在主输入框输入 /btw <问题>（或按 Alt+B / 点击 BTW 按钮），即可在右侧临时对话抽屉里携带当前主对话上下文旁路提问，完全不影响主会话路线。
// @description:zh_TW 在主輸入框輸入 /btw <問題>（或按 Alt+B / 點擊 BTW 按鈕），即可在右側臨時對話抽屜裡攜帶目前主對話上下文旁路提問，完全不影響主對話路線。
// @target       main
// @run-at       document-idle
// @require      chat-serializer
// ==/UserScript==

const STYLE_ID = 'gdu-btw-main-style';
const BANNER_ID = 'gdu-btw-composer-banner';
const BUTTON_ID = 'gdu-btw-toggle-btn';
const MAX_RECENT_TURNS = 12;
const MAX_CONTEXT_CHARS = 14000;

const I18N = {
  en: {
    btn_label: 'BTW',
    btn_title: 'Open BTW side-question drawer (Alt+B) · Shift+Click for new side chat',
    banner_title: 'BTW Side Question',
    banner_hint_ask: 'Enter sends to the right-side temporary chat without affecting this conversation',
    banner_hint_open: 'Enter opens the right-side BTW drawer',
    ctx_on: 'Context: On',
    ctx_off: 'Context: Off',
    btn_cancel: 'Esc',
    untitled: 'Untitled',
  },
  zh_CN: {
    btn_label: 'BTW',
    btn_title: '打开 BTW 旁路提问抽屉（Alt+B）· Shift+点击新开旁路',
    banner_title: 'BTW 旁路提问模式',
    banner_hint_ask: '回车将在右侧临时对话回答，不影响当前主会话',
    banner_hint_open: '回车将打开右侧 BTW 旁路抽屉',
    ctx_on: '携带主对话上下文',
    ctx_off: '不带上下文',
    btn_cancel: '取消',
    untitled: '未命名对话',
  },
  zh_TW: {
    btn_label: 'BTW',
    btn_title: '開啟 BTW 旁路提問抽屜（Alt+B）· Shift+點擊新開旁路',
    banner_title: 'BTW 旁路提問模式',
    banner_hint_ask: '按 Enter 將在右側臨時對話回答，不影響目前主對話',
    banner_hint_open: '按 Enter 將開啟右側 BTW 旁路抽屜',
    ctx_on: '攜帶主對話上下文',
    ctx_off: '不帶上下文',
    btn_cancel: '取消',
    untitled: '未命名對話',
  },
};

function tr(key) {
  const dict = {};
  for (const lang of Object.keys(I18N)) {
    dict[lang] = I18N[lang][key];
  }
  return geminiUserscript.t(dict, I18N.en[key] || key);
}

const bridge = window.geminiLinuxBtw || null;
const serializer = geminiUserscript.chatSerializer || null;

let disposed = false;
let btwState = {
  open: false,
  includeContext: true,
  width: 440,
  tempChatActive: false,
  hasSentContext: false,
};
let bannerEl = null;
let toggleBtnEl = null;
let mountTimer = null;
let activeComposing = false;

function extractChatIdFromLocation() {
  try {
    const pathname = String(window.location?.pathname || '');
    const m = /^\/(?:u\/\d+\/)?(?:app|gem\/[^/]+)\/([A-Za-z0-9_-]+)/.exec(pathname);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

function findMainEditor() {
  return document.querySelector(
    'rich-textarea .ql-editor[contenteditable="true"], .ql-editor[contenteditable="true"], div[role="textbox"][contenteditable="true"]'
  );
}

function readEditorText(editor) {
  if (!editor) return '';
  return String(editor.textContent || '').replace(/\u200B/g, '');
}

function parseBtwCommand(rawText) {
  const text = String(rawText || '').replace(/\u200B/g, '');
  const trimmedStart = text.replace(/^\s+/, '');
  const match = /^\/btw(?:(?:\s+)([\s\S]*))?$/i.exec(trimmedStart);
  if (!match) return null;
  return {
    question: String(match[1] || '').trim(),
  };
}

function clearEditor(editor) {
  if (!editor) return;
  try {
    editor.focus?.();
    const sel = window.getSelection?.();
    if (sel && typeof document.createRange === 'function') {
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    if (typeof document.execCommand === 'function') {
      document.execCommand('delete', false);
    }
  } catch {}
  if (String(editor.textContent || '').replace(/\u200B/g, '').trim()) {
    editor.textContent = '';
  }
  try {
    editor.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'deleteContentBackward', data: null}));
  } catch {
    try { editor.dispatchEvent(new Event('input', {bubbles: true})); } catch {}
  }
}

function isAutocompletePopupOpen() {
  const fmPopup = document.getElementById('gdu-file-mention-popup');
  if (fmPopup && fmPopup.style.display && fmPopup.style.display !== 'none') return true;
  return false;
}

function serializeMainContext() {
  const mainChatId = extractChatIdFromLocation();
  if (!serializer || typeof serializer.collectConversation !== 'function') {
    return {mainChatId, mainTitle: '', contextMarkdown: '', turnCount: 0};
  }
  try {
    const conv = serializer.collectConversation(document, {
      includeThoughts: false,
      untitled: tr('untitled'),
      tailTurns: MAX_RECENT_TURNS,
    });
    const allMessages = Array.isArray(conv?.messages) ? conv.messages : [];
    const maxMessages = MAX_RECENT_TURNS * 2;
    const recent = allMessages.length > maxMessages ? allMessages.slice(allMessages.length - maxMessages) : allMessages;
    const blocks = [];
    for (let i = 0; i < recent.length; i++) {
      const m = recent[i];
      const text = String(m?.text || '').trim();
      if (!text) continue;
      const roleLabel = m.role === 'user' ? 'User' : 'Gemini';
      blocks.push(`## ${roleLabel}\n${text}`);
    }
    let contextMarkdown = blocks.join('\n\n');
    if (contextMarkdown.length > MAX_CONTEXT_CHARS) {
      contextMarkdown = contextMarkdown.slice(contextMarkdown.length - MAX_CONTEXT_CHARS);
      const cut = contextMarkdown.indexOf('\n## ');
      if (cut > 0) contextMarkdown = contextMarkdown.slice(cut + 1);
    }
    return {
      mainChatId,
      mainTitle: String(conv?.title || '').trim(),
      contextMarkdown,
      turnCount: typeof conv?.turnCount === 'number' ? conv.turnCount : Math.ceil(allMessages.length / 2),
    };
  } catch {
    return {mainChatId, mainTitle: '', contextMarkdown: '', turnCount: 0};
  }
}

function injectStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    #${BANNER_ID} {
      position: fixed;
      z-index: 2147482000;
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 6px 12px;
      border-radius: 12px;
      font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
      font-size: 12px;
      background: rgba(248, 249, 250, 0.96);
      color: #1f1f1f;
      border: 1px solid rgba(26, 115, 232, 0.42);
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.14);
      backdrop-filter: blur(8px);
      max-width: min(680px, calc(100vw - 32px));
      box-sizing: border-box;
    }
    body.dark-theme #${BANNER_ID},
    html.dark-theme #${BANNER_ID} {
      background: rgba(28, 30, 34, 0.96);
      color: #e3e3e3;
      border-color: rgba(138, 180, 248, 0.48);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42);
    }
    #${BANNER_ID} .gdu-btw-b-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    #${BANNER_ID} .gdu-btw-b-tag {
      font-weight: 600;
      color: #1a73e8;
      white-space: nowrap;
    }
    body.dark-theme #${BANNER_ID} .gdu-btw-b-tag,
    html.dark-theme #${BANNER_ID} .gdu-btw-b-tag {
      color: #8ab4f8;
    }
    #${BANNER_ID} .gdu-btw-b-hint {
      opacity: 0.82;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    #${BANNER_ID} .gdu-btw-b-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    #${BANNER_ID} .gdu-btw-b-btn {
      appearance: none;
      border: 1px solid rgba(128, 128, 128, 0.3);
      background: transparent;
      color: inherit;
      border-radius: 999px;
      padding: 2px 8px;
      font-size: 11px;
      cursor: pointer;
      white-space: nowrap;
    }
    #${BANNER_ID} .gdu-btw-b-btn.is-on {
      border-color: rgba(26, 115, 232, 0.55);
      background: rgba(26, 115, 232, 0.14);
      color: #1a73e8;
    }
    body.dark-theme #${BANNER_ID} .gdu-btw-b-btn.is-on,
    html.dark-theme #${BANNER_ID} .gdu-btw-b-btn.is-on {
      border-color: rgba(138, 180, 248, 0.55);
      background: rgba(138, 180, 248, 0.16);
      color: #8ab4f8;
    }
    #${BUTTON_ID} {
      appearance: none;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 32px;
      padding: 0 10px;
      margin: 0 4px;
      border-radius: 999px;
      border: 1px solid rgba(128, 128, 128, 0.26);
      background: transparent;
      color: inherit;
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      flex-shrink: 0;
    }
    #${BUTTON_ID}:hover {
      background: rgba(128, 128, 128, 0.14);
    }
    #${BUTTON_ID}.is-open {
      border-color: rgba(26, 115, 232, 0.55);
      background: rgba(26, 115, 232, 0.14);
      color: #1a73e8;
    }
    body.dark-theme #${BUTTON_ID}.is-open,
    html.dark-theme #${BUTTON_ID}.is-open {
      border-color: rgba(138, 180, 248, 0.55);
      background: rgba(138, 180, 248, 0.16);
      color: #8ab4f8;
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

function ensureBanner() {
  if (bannerEl && bannerEl.isConnected) return bannerEl;
  bannerEl = document.getElementById(BANNER_ID);
  if (!bannerEl) {
    bannerEl = document.createElement('div');
    bannerEl.id = BANNER_ID;

    const left = document.createElement('div');
    left.className = 'gdu-btw-b-left';
    const tag = document.createElement('span');
    tag.className = 'gdu-btw-b-tag';
    tag.textContent = '✦ ' + tr('banner_title');
    const hint = document.createElement('span');
    hint.className = 'gdu-btw-b-hint';
    hint.dataset.role = 'hint';
    left.appendChild(tag);
    left.appendChild(hint);

    const actions = document.createElement('div');
    actions.className = 'gdu-btw-b-actions';

    const ctxBtn = document.createElement('button');
    ctxBtn.type = 'button';
    ctxBtn.className = 'gdu-btw-b-btn';
    ctxBtn.dataset.role = 'ctx';
    ctxBtn.addEventListener('mousedown', ev => ev.preventDefault());
    ctxBtn.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      const next = !btwState.includeContext;
      btwState.includeContext = next;
      bridge?.setOptions?.({includeContext: next});
      updateBanner();
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'gdu-btw-b-btn';
    cancelBtn.textContent = tr('btn_cancel');
    cancelBtn.addEventListener('mousedown', ev => ev.preventDefault());
    cancelBtn.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      const editor = findMainEditor();
      if (editor) clearEditor(editor);
      hideBanner();
    });

    actions.appendChild(ctxBtn);
    actions.appendChild(cancelBtn);
    bannerEl.appendChild(left);
    bannerEl.appendChild(actions);
    (document.body || document.documentElement).appendChild(bannerEl);
  }
  return bannerEl;
}

function hideBanner() {
  if (bannerEl) bannerEl.style.display = 'none';
}

function positionBanner(editor) {
  if (!bannerEl || !editor) return;
  try {
    const anchor = editor.closest?.('input-container, .input-area-container, rich-textarea') || editor;
    const rect = anchor.getBoundingClientRect?.();
    if (rect && rect.width > 0) {
      const left = Math.max(12, Math.round(rect.left));
      const bottom = Math.max(12, Math.round((window.innerHeight || 800) - rect.top + 8));
      bannerEl.style.left = `${left}px`;
      bannerEl.style.bottom = `${bottom}px`;
      bannerEl.style.width = `${Math.min(680, Math.round(rect.width))}px`;
      return;
    }
  } catch {}
  bannerEl.style.left = '24px';
  bannerEl.style.bottom = '96px';
}

function updateBanner(editorArg) {
  if (disposed) return;
  const editor = editorArg || findMainEditor();
  const parsed = parseBtwCommand(readEditorText(editor));
  if (!parsed) {
    hideBanner();
    return;
  }
  const el = ensureBanner();
  const hint = el.querySelector('[data-role="hint"]');
  if (hint) {
    hint.textContent = parsed.question ? tr('banner_hint_ask') : tr('banner_hint_open');
  }
  const ctxBtn = el.querySelector('[data-role="ctx"]');
  if (ctxBtn) {
    const on = btwState.includeContext !== false;
    ctxBtn.textContent = on ? tr('ctx_on') : tr('ctx_off');
    ctxBtn.classList.toggle('is-on', on);
  }
  positionBanner(editor);
  el.style.display = 'flex';
}

function syncButtonState() {
  if (!toggleBtnEl) return;
  toggleBtnEl.classList.toggle('is-open', Boolean(btwState.open));
  toggleBtnEl.setAttribute('aria-pressed', btwState.open ? 'true' : 'false');
}

function findComposerButtonHost() {
  const selectors = [
    '.input-buttons-wrapper-bottom',
    '.leading-actions-wrapper',
    '.trailing-actions-wrapper',
    'input-area-v2 .input-buttons-wrapper',
    'input-container .input-buttons-wrapper',
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  const sendBtn = document.querySelector('button.send-button, [data-test-id="send-button"]');
  return sendBtn?.parentElement || null;
}

function ensureComposerButton() {
  if (disposed || !bridge) return;
  const host = findComposerButtonHost();
  if (!host) return;
  if (toggleBtnEl && toggleBtnEl.isConnected && toggleBtnEl.parentElement === host) {
    syncButtonState();
    return;
  }
  if (!toggleBtnEl) {
    toggleBtnEl = document.createElement('button');
    toggleBtnEl.id = BUTTON_ID;
    toggleBtnEl.type = 'button';
    toggleBtnEl.textContent = '✦ ' + tr('btn_label');
    toggleBtnEl.title = tr('btn_title');
    toggleBtnEl.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.shiftKey) {
        bridge.reset?.();
      } else {
        bridge.toggle?.();
      }
    });
  }
  try {
    host.insertBefore(toggleBtnEl, host.firstChild || null);
  } catch {
    host.appendChild(toggleBtnEl);
  }
  syncButtonState();
}

function scheduleMount() {
  if (disposed || mountTimer !== null) return;
  mountTimer = setTimeout(() => {
    mountTimer = null;
    ensureComposerButton();
  }, 150);
}

function submitBtwFromEditor(editor) {
  const parsed = parseBtwCommand(readEditorText(editor));
  if (!parsed) return false;
  clearEditor(editor);
  hideBanner();
  if (!bridge) return true;

  if (!parsed.question) {
    bridge.open?.();
    return true;
  }

  const ctx = btwState.includeContext !== false
    ? serializeMainContext()
    : {mainChatId: extractChatIdFromLocation(), mainTitle: '', contextMarkdown: '', turnCount: 0};

  Promise.resolve(bridge.ask?.({
    question: parsed.question,
    contextMarkdown: ctx.contextMarkdown,
    mainTitle: ctx.mainTitle,
    mainChatId: ctx.mainChatId,
    turnCount: ctx.turnCount,
    includeContext: btwState.includeContext !== false,
  })).catch(() => {});
  return true;
}

function onCompositionStart() {
  activeComposing = true;
}

function onCompositionEnd(ev) {
  activeComposing = false;
  const editor = findMainEditor();
  if (editor && (ev.target === editor || editor.contains?.(ev.target))) {
    updateBanner(editor);
  }
}

function onDocInput(ev) {
  if (disposed) return;
  const editor = findMainEditor();
  if (!editor) return;
  if (ev.target === editor || editor.contains?.(ev.target)) {
    updateBanner(editor);
  }
}

function onDocKeydown(ev) {
  if (disposed) return;
  if (activeComposing || ev.isComposing || ev.keyCode === 229) return;
  const editor = findMainEditor();
  if (!editor || (ev.target !== editor && !editor.contains?.(ev.target))) return;

  if (ev.key === 'Escape' && bannerEl && bannerEl.style.display !== 'none') {
    const parsed = parseBtwCommand(readEditorText(editor));
    if (parsed) {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation?.();
      clearEditor(editor);
      hideBanner();
      return;
    }
  }

  if (ev.key === 'Enter' && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !isAutocompletePopupOpen()) {
    const parsed = parseBtwCommand(readEditorText(editor));
    if (parsed) {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation?.();
      submitBtwFromEditor(editor);
    }
  }
}

function onDocPointerOrClick(ev) {
  if (disposed) return;
  const target = ev?.target;
  if (!target || typeof target.closest !== 'function') return;
  const sendBtn = target.closest(
    'button.send-button, [data-test-id="send-button"], button[aria-label*="Send" i], button[aria-label*="发送"], button[aria-label*="傳送"]'
  );
  if (!sendBtn) return;
  const editor = findMainEditor();
  if (!editor) return;
  const parsed = parseBtwCommand(readEditorText(editor));
  if (!parsed) return;
  ev.preventDefault();
  ev.stopPropagation();
  ev.stopImmediatePropagation?.();
  if (ev.type === 'click') {
    submitBtwFromEditor(editor);
  }
}

injectStyles();
ensureComposerButton();

if (bridge) {
  Promise.resolve(bridge.getState?.()).then(st => {
    if (disposed || !st || typeof st !== 'object') return;
    btwState = {...btwState, ...st};
    syncButtonState();
    updateBanner();
  }).catch(() => {});
}

const unsubBridge = typeof bridge?.onStateChanged === 'function'
  ? bridge.onStateChanged(st => {
      if (disposed || !st || typeof st !== 'object') return;
      btwState = {...btwState, ...st};
      syncButtonState();
      updateBanner();
    })
  : () => {};

const unsubDom = geminiUserscript.onDomMutation(() => {
  if (disposed) return;
  if (!toggleBtnEl || !toggleBtnEl.isConnected) {
    scheduleMount();
  }
}, {childList: true});

const unsubRoute = geminiUserscript.onRouteChange(() => {
  if (disposed) return;
  hideBanner();
  scheduleMount();
});

document.addEventListener('compositionstart', onCompositionStart, true);
document.addEventListener('compositionend', onCompositionEnd, true);
document.addEventListener('input', onDocInput, true);
document.addEventListener('keydown', onDocKeydown, true);
document.addEventListener('pointerdown', onDocPointerOrClick, true);
document.addEventListener('click', onDocPointerOrClick, true);

return () => {
  disposed = true;
  if (mountTimer !== null) {
    clearTimeout(mountTimer);
    mountTimer = null;
  }
  unsubDom();
  unsubRoute();
  try { unsubBridge(); } catch {}
  document.removeEventListener('compositionstart', onCompositionStart, true);
  document.removeEventListener('compositionend', onCompositionEnd, true);
  document.removeEventListener('input', onDocInput, true);
  document.removeEventListener('keydown', onDocKeydown, true);
  document.removeEventListener('pointerdown', onDocPointerOrClick, true);
  document.removeEventListener('click', onDocPointerOrClick, true);
  if (bannerEl) {
    bannerEl.remove();
    bannerEl = null;
  }
  if (toggleBtnEl) {
    toggleBtnEl.remove();
    toggleBtnEl = null;
  }
  document.getElementById(STYLE_ID)?.remove();
};
