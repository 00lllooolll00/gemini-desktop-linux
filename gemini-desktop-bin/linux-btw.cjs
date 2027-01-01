// SPDX-License-Identifier: MIT
'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');

const BTW_DEFAULT_WIDTH = 440;
const BTW_MIN_WIDTH = 340;
const BTW_MAX_WIDTH = 720;
const BTW_MIN_MAIN_WIDTH = 380;
const BTW_MAX_RATIO = 0.56;
const BTW_WIDTH_PRESETS = [360, 460, 580];
const BTW_IDLE_DESTROY_MS = 5 * 60 * 1000;
const BTW_MIN_IDLE_DESTROY_MS = 30 * 1000;
const BTW_PURGE_MEMORY_DELAY_MS = 5 * 1000;
const MAX_BTW_CONTEXT_CHARS = 14_000;
const MAX_BTW_QUESTION_CHARS = 8_000;

function resolveBtwIdleDestroyMs(env = process.env) {
  const raw = String(env?.GEMINI_BTW_IDLE_DESTROY_MS ?? '').trim();
  if (!/^\d+$/.test(raw)) return BTW_IDLE_DESTROY_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return BTW_IDLE_DESTROY_MS;
  return Math.max(BTW_MIN_IDLE_DESTROY_MS, parsed);
}

const BTW_MESSAGES = {
  en: {
    title: 'BTW',
    brand_title: 'BTW Side Chat',
    mode_temp: 'Temp chat',
    mode_draft: 'Side chat',
    ctx_on: 'Context: On',
    ctx_off: 'Context: Off',
    ctx_title_on: 'Attach read-only main chat context on first side question',
    ctx_title_off: 'Ask independently without main chat context',
    btn_new: 'New BTW',
    btn_width: 'Cycle drawer width',
    btn_close: 'Close BTW (Alt+B)',
    prompt_header: '[Side Question (BTW) — Read-only context from my main conversation. Do NOT continue the main task or run tools for it; answer ONLY my side question below concisely and directly.]',
    prompt_title_prefix: 'Main conversation title: ',
    prompt_question_label: 'Side question:',
  },
  zh_CN: {
    title: 'BTW',
    brand_title: 'BTW 旁路提问',
    mode_temp: '临时对话',
    mode_draft: '旁路对话',
    ctx_on: '携带上下文',
    ctx_off: '独立旁路',
    ctx_title_on: '首次旁路提问时自动携带主对话只读上下文',
    ctx_title_off: '不携带主对话上下文，独立提问',
    btn_new: '新旁路',
    btn_width: '切换抽屉宽度',
    btn_close: '收起旁路 (Alt+B)',
    prompt_header: '[旁路提问 / BTW — 以下为当前主对话的只读上下文。请勿继续执行主对话任务，仅直接、简洁地回答末尾的旁路问题。]',
    prompt_title_prefix: '主对话标题：',
    prompt_question_label: '旁路问题：',
  },
  zh_TW: {
    title: 'BTW',
    brand_title: 'BTW 旁路提問',
    mode_temp: '臨時對話',
    mode_draft: '旁路對話',
    ctx_on: '攜帶上下文',
    ctx_off: '獨立旁路',
    ctx_title_on: '首次旁路提問時自動攜帶主對話唯讀上下文',
    ctx_title_off: '不攜帶主對話上下文，獨立提問',
    btn_new: '新旁路',
    btn_width: '切換抽屜寬度',
    btn_close: '收合旁路 (Alt+B)',
    prompt_header: '[旁路提問 / BTW — 以下為目前主對話的唯讀上下文。請勿繼續執行主對話任務，僅直接、簡潔地回答末尾的旁路問題。]',
    prompt_title_prefix: '主對話標題：',
    prompt_question_label: '旁路問題：',
  },
};

function getBtwMessages(locale) {
  if (locale === 'zh_CN' || locale === 'zh_TW') return BTW_MESSAGES[locale];
  return BTW_MESSAGES.en;
}

function clampBtwWidth(raw) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return BTW_DEFAULT_WIDTH;
  return Math.max(BTW_MIN_WIDTH, Math.min(BTW_MAX_WIDTH, n));
}

function computeBtwMaxWidth(totalWidth) {
  const total = Math.max(0, Math.round(Number(totalWidth) || 0));
  if (total < 480) return 0;
  const maxByRatio = Math.floor(total * BTW_MAX_RATIO);
  const maxByMain = Math.max(BTW_MIN_WIDTH, total - BTW_MIN_MAIN_WIDTH);
  return Math.min(BTW_MAX_WIDTH, maxByRatio, maxByMain);
}

function computeBtwDrawerWidth(totalWidth, requestedWidth = BTW_DEFAULT_WIDTH, isOpen = true) {
  if (!isOpen) return 0;
  const upper = computeBtwMaxWidth(totalWidth);
  if (upper <= 0) return 0;
  const lower = Math.min(BTW_MIN_WIDTH, upper);
  const target = clampBtwWidth(requestedWidth);
  return Math.max(lower, Math.min(upper, target));
}

function computeNextBtwCycleWidth(totalWidth, currentWidth = BTW_DEFAULT_WIDTH) {
  const total = Math.max(0, Math.round(Number(totalWidth) || 0));
  const upper = computeBtwMaxWidth(total);
  const hasHostBounds = upper > 0;
  const curEffective = hasHostBounds
    ? computeBtwDrawerWidth(total, currentWidth, true)
    : clampBtwWidth(currentWidth);

  const rawStops = hasHostBounds
    ? BTW_WIDTH_PRESETS.map(w => computeBtwDrawerWidth(total, w, true)).filter(w => w > 0)
    : [...BTW_WIDTH_PRESETS];

  const stops = [];
  for (const w of rawStops) {
    if (stops.length === 0) {
      stops.push(w);
      continue;
    }
    const prev = stops[stops.length - 1];
    if (w <= prev) continue;
    // If we already have >= 2 stops and the new upper stop is nearly identical to the previous,
    // replace the previous stop with the wider one so every click makes a clearly visible jump.
    if (w - prev < 24 && stops.length >= 2) {
      stops[stops.length - 1] = w;
    } else {
      stops.push(w);
    }
  }

  if (hasHostBounds && stops.length <= 1) {
    const lower = Math.min(BTW_MIN_WIDTH, upper);
    if (upper - lower >= 16) {
      stops.length = 0;
      stops.push(lower, upper);
    }
  }

  if (stops.length === 0) return BTW_WIDTH_PRESETS[0];

  const nextWider = stops.find(s => s > curEffective + 24);
  if (nextWider !== undefined) return nextWider;
  if (curEffective <= stops[0] + 12 && stops[stops.length - 1] > curEffective) {
    return stops[stops.length - 1];
  }
  if (stops[0] !== curEffective) return stops[0];
  return stops.find(s => s !== curEffective) ?? stops[0];
}

function resolveAccountPrefixFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname !== 'gemini.google.com') return '';
    const match = /^\/u\/(\d+)(?:\/|$)/.exec(parsed.pathname);
    return match ? `/u/${match[1]}` : '';
  } catch {
    return '';
  }
}

function resolveBtwTargetUrl(mainUrl = '') {
  const prefix = resolveAccountPrefixFromUrl(mainUrl);
  return `https://gemini.google.com${prefix}/app`;
}

function isAllowedBtwNavigationUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'gemini.google.com' ||
      host === 'accounts.google.com' ||
      host.endsWith('.google.com') && host === 'accounts.google.com';
  } catch {
    return false;
  }
}

function trimContextTail(contextMarkdown, maxChars = MAX_BTW_CONTEXT_CHARS) {
  const text = String(contextMarkdown || '').trim();
  if (!text || text.length <= maxChars) return text;
  const slice = text.slice(text.length - maxChars);
  const boundary = slice.indexOf('\n## ');
  if (boundary > 0 && boundary < maxChars * 0.5) {
    return `[...earlier turns omitted...]\n\n${slice.slice(boundary + 1).trim()}`;
  }
  const para = slice.indexOf('\n\n');
  if (para > 0 && para < maxChars * 0.3) {
    return `[...earlier turns omitted...]\n\n${slice.slice(para + 2).trim()}`;
  }
  return `[...earlier turns omitted...]\n\n${slice.trim()}`;
}

function formatBtwPrompt({
  question = '',
  contextMarkdown = '',
  mainTitle = '',
  includeContext = true,
  isFollowUp = false,
  locale = 'en',
} = {}) {
  const cleanQuestion = String(question || '').trim().slice(0, MAX_BTW_QUESTION_CHARS);
  if (!cleanQuestion) return '';
  if (isFollowUp || !includeContext) {
    return cleanQuestion;
  }
  const trimmedCtx = trimContextTail(contextMarkdown, MAX_BTW_CONTEXT_CHARS);
  if (!trimmedCtx) {
    return cleanQuestion;
  }
  const msg = getBtwMessages(locale);
  const titleLine = String(mainTitle || '').trim()
    ? `${msg.prompt_title_prefix}${String(mainTitle).replace(/\s+/g, ' ').trim().slice(0, 140)}\n\n`
    : '';
  return `${msg.prompt_header}\n${titleLine}${trimmedCtx}\n\n---\n${msg.prompt_question_label}\n${cleanQuestion}`;
}

function buildBtwChromeScript(initialState, locale) {
  const stateJson = JSON.stringify(initialState);
  const msgsJson = JSON.stringify(getBtwMessages(locale));

  return `(() => {
    try {
      const STYLE_ID = 'gdu-btw-drawer-style';
      const BAR_ID = 'gdu-btw-drawer-bar';
      const MSGS = ${msgsJson};
      window.__gduBtwState = {...(window.__gduBtwState || {}), ...(${stateJson})};

      if (!document.getElementById(STYLE_ID)) {
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = \`
          html, body {
            border-left: 1px solid rgba(128, 128, 128, 0.28) !important;
            box-sizing: border-box !important;
          }
          #\${BAR_ID} {
            position: fixed;
            top: 0;
            left: 0;
            right: 0;
            height: 40px;
            z-index: 2147483000;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 4px;
            padding: 0 8px;
            overflow: hidden;
            font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
            font-size: 12px;
            background: rgba(248, 249, 250, 0.96);
            color: #1f1f1f;
            border-bottom: 1px solid rgba(128, 128, 128, 0.22);
            backdrop-filter: blur(8px);
            box-sizing: border-box;
            user-select: none;
          }
          body.dark-theme #\${BAR_ID},
          html.dark-theme #\${BAR_ID},
          [data-theme="dark"] #\${BAR_ID} {
            background: rgba(24, 25, 28, 0.96);
            color: #e3e3e3;
            border-bottom-color: rgba(255, 255, 255, 0.12);
          }
          @media (prefers-color-scheme: dark) {
            body:not(.light-theme) #\${BAR_ID} {
              background: rgba(24, 25, 28, 0.96);
              color: #e3e3e3;
              border-bottom-color: rgba(255, 255, 255, 0.12);
            }
          }
          #\${BAR_ID} .gdu-btw-left {
            display: flex;
            align-items: center;
            gap: 4px;
            min-width: 0;
            flex: 1 1 auto;
            overflow: hidden;
          }
          #\${BAR_ID} .gdu-btw-right {
            display: flex;
            align-items: center;
            gap: 4px;
            flex: 0 0 auto;
          }
          #\${BAR_ID} .gdu-btw-brand {
            font-weight: 600;
            font-size: 12px;
            letter-spacing: 0.01em;
            white-space: nowrap;
            flex-shrink: 0;
            color: #1a73e8;
          }
          body.dark-theme #\${BAR_ID} .gdu-btw-brand,
          html.dark-theme #\${BAR_ID} .gdu-btw-brand {
            color: #8ab4f8;
          }
          #\${BAR_ID} .gdu-btw-pill {
            font-size: 10.5px;
            padding: 2px 6px;
            border-radius: 999px;
            background: rgba(128, 128, 128, 0.16);
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            max-width: 84px;
          }
          #\${BAR_ID} .gdu-btw-pill.is-temp {
            background: rgba(24, 128, 56, 0.18);
            color: #137333;
          }
          body.dark-theme #\${BAR_ID} .gdu-btw-pill.is-temp,
          html.dark-theme #\${BAR_ID} .gdu-btw-pill.is-temp {
            background: rgba(129, 201, 149, 0.18);
            color: #81c995;
          }
          #\${BAR_ID} .gdu-btw-btn {
            appearance: none;
            border: 1px solid rgba(128, 128, 128, 0.25);
            background: transparent;
            color: inherit;
            border-radius: 999px;
            padding: 3px 7px;
            font-size: 11px;
            line-height: 1.2;
            cursor: pointer;
            white-space: nowrap;
            flex-shrink: 0;
          }
          #\${BAR_ID} .gdu-btw-btn:hover {
            background: rgba(128, 128, 128, 0.16);
          }
          #\${BAR_ID} .gdu-btw-btn.is-active {
            border-color: rgba(26, 115, 232, 0.55);
            background: rgba(26, 115, 232, 0.14);
            color: #1a73e8;
          }
          body.dark-theme #\${BAR_ID} .gdu-btw-btn.is-active,
          html.dark-theme #\${BAR_ID} .gdu-btw-btn.is-active {
            border-color: rgba(138, 180, 248, 0.55);
            background: rgba(138, 180, 248, 0.16);
            color: #8ab4f8;
          }
          #\${BAR_ID} .gdu-btw-icon-btn {
            padding: 3px 6px;
            min-width: 24px;
            text-align: center;
            font-weight: 600;
          }
          @media (max-width: 430px) {
            #\${BAR_ID} .gdu-btw-pill {
              display: none;
            }
          }
          @media (max-width: 390px) {
            #\${BAR_ID} {
              padding: 0 6px;
              gap: 3px;
            }
            #\${BAR_ID} .gdu-btw-right {
              gap: 3px;
            }
            #\${BAR_ID} .gdu-btw-btn {
              padding: 2px 6px;
              font-size: 10.5px;
            }
            #\${BAR_ID} .gdu-btw-icon-btn {
              padding: 2px 5px;
              min-width: 22px;
            }
          }
          chat-app, main, bard-sidenav-container {
            padding-top: 40px !important;
            box-sizing: border-box !important;
          }
        \`;
        (document.head || document.documentElement).appendChild(style);
      }

      function renderBar() {
        const st = window.__gduBtwState || {};
        let bar = document.getElementById(BAR_ID);
        if (!bar) {
          bar = document.createElement('div');
          bar.id = BAR_ID;
          bar.setAttribute('role', 'toolbar');
          const left = document.createElement('div');
          left.className = 'gdu-btw-left';
          const brand = document.createElement('span');
          brand.className = 'gdu-btw-brand';
          brand.dataset.role = 'brand';
          brand.textContent = '✦ ' + MSGS.title;
          const modePill = document.createElement('span');
          modePill.className = 'gdu-btw-pill';
          modePill.dataset.role = 'mode';
          left.appendChild(brand);
          left.appendChild(modePill);

          const right = document.createElement('div');
          right.className = 'gdu-btw-right';

          const ctxBtn = document.createElement('button');
          ctxBtn.type = 'button';
          ctxBtn.className = 'gdu-btw-btn';
          ctxBtn.dataset.role = 'ctx';
          ctxBtn.addEventListener('click', () => {
            const cur = window.__gduBtwState || {};
            Promise.resolve(window.geminiLinuxBtw?.setOptions?.({includeContext: cur.includeContext === false}))
              .then(next => { if (next && next.ok) window.__gduBtwUpdateState?.(next); })
              .catch(() => {});
          });

          const newBtn = document.createElement('button');
          newBtn.type = 'button';
          newBtn.className = 'gdu-btw-btn';
          newBtn.dataset.role = 'new';
          newBtn.textContent = MSGS.btn_new;
          newBtn.addEventListener('click', () => {
            window.geminiLinuxBtw?.reset?.();
          });

          const widthBtn = document.createElement('button');
          widthBtn.type = 'button';
          widthBtn.className = 'gdu-btw-btn gdu-btw-icon-btn';
          widthBtn.dataset.role = 'width';
          widthBtn.title = MSGS.btn_width;
          widthBtn.textContent = '↔';
          widthBtn.addEventListener('click', () => {
            Promise.resolve(window.geminiLinuxBtw?.setOptions?.({cycleWidth: true}))
              .then(next => { if (next && next.ok) window.__gduBtwUpdateState?.(next); })
              .catch(() => {});
          });

          const closeBtn = document.createElement('button');
          closeBtn.type = 'button';
          closeBtn.className = 'gdu-btw-btn gdu-btw-icon-btn';
          closeBtn.dataset.role = 'close';
          closeBtn.title = MSGS.btn_close;
          closeBtn.textContent = '×';
          closeBtn.addEventListener('click', () => {
            window.geminiLinuxBtw?.close?.();
          });

          right.appendChild(ctxBtn);
          right.appendChild(newBtn);
          right.appendChild(widthBtn);
          right.appendChild(closeBtn);
          bar.appendChild(left);
          bar.appendChild(right);
          (document.body || document.documentElement).appendChild(bar);
        }

        const isTemp = Boolean(st.tempChatActive);
        const modeText = isTemp ? MSGS.mode_temp : MSGS.mode_draft;
        const brand = bar.querySelector('[data-role="brand"]');
        if (brand) {
          brand.title = (MSGS.brand_title || MSGS.title) + ' · ' + modeText;
        }
        const modePill = bar.querySelector('[data-role="mode"]');
        if (modePill) {
          modePill.textContent = modeText;
          modePill.classList.toggle('is-temp', isTemp);
        }
        const ctxBtn = bar.querySelector('[data-role="ctx"]');
        if (ctxBtn) {
          const on = st.includeContext !== false;
          ctxBtn.textContent = on ? MSGS.ctx_on : MSGS.ctx_off;
          ctxBtn.title = on ? MSGS.ctx_title_on : MSGS.ctx_title_off;
          ctxBtn.classList.toggle('is-active', on);
        }
        const widthBtn = bar.querySelector('[data-role="width"]');
        if (widthBtn) {
          const eff = Number(st.effectiveWidth) || Number(st.width) || 0;
          widthBtn.title = eff > 0 ? (MSGS.btn_width + ' (' + eff + 'px)') : MSGS.btn_width;
        }
      }

      window.__gduBtwUpdateState = st => {
        if (st && typeof st === 'object') {
          window.__gduBtwState = {...(window.__gduBtwState || {}), ...st};
          renderBar();
        }
      };

      if (!window.__gduBtwListenersBound) {
        window.__gduBtwListenersBound = true;
        window.geminiLinuxBtw?.onStateChanged?.(st => {
          window.__gduBtwUpdateState?.(st);
        });
        document.addEventListener('keydown', ev => {
          if (ev.key !== 'Escape' || ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return;
          if (document.querySelector('.cdk-overlay-pane, [role="dialog"], [role="menu"]')) return;
          const editor = document.querySelector('rich-textarea .ql-editor[contenteditable="true"], .ql-editor[contenteditable="true"]');
          const text = String(editor?.textContent || '').replace(/\\u200B/g, '').trim();
          if (text) return;
          window.geminiLinuxBtw?.close?.();
        }, false);
      }

      renderBar();
      return true;
    } catch {
      return false;
    }
  })();`;
}

function buildBtwEnsureTempChatScript() {
  return `(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const isTempActive = () => {
      if (document.querySelector('[data-test-id="temp-chat-button"][aria-pressed="true"], [data-test-id="temporary-chat-banner"], temporary-chat-banner, .temporary-chat-banner')) {
        return true;
      }
      const btn = findTempButton();
      if (btn) {
        const pressed = btn.getAttribute('aria-pressed');
        const checked = btn.getAttribute('aria-checked');
        if (pressed === 'true' || checked === 'true') return true;
        if (btn.classList?.contains('active') || btn.classList?.contains('selected')) return true;
      }
      const heading = document.querySelector('h1, .temp-chat-header, [data-test-id*="temp-chat"]');
      const hText = String(heading?.textContent || '').trim();
      if (/^(temporary chat|临时对话|臨時對話)$/i.test(hText)) return true;
      return false;
    };

    const findTempButton = () => {
      const selectors = [
        'button[data-test-id="temp-chat-button"]',
        '[data-test-id="temp-chat-button"] button',
        'button[data-test-id="temporary-chat-button"]',
        'button[data-test-id="incognito-button"]',
        'button[aria-label*="Temporary chat" i]',
        'button[aria-label*="临时对话"]',
        'button[aria-label*="臨時對話"]',
        'button[mattooltip*="Temporary chat" i]',
        'button[mattooltip*="临时对话"]',
        'button[mattooltip*="臨時對話"]',
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el) return el;
      }
      return null;
    };

    const findMenuToggle = () => document.querySelector(
      'button[data-test-id="side-nav-menu-button"], button[aria-label*="Main menu" i], button[aria-label*="主菜单"], button[aria-label*="主選單"]'
    );

    // Wait briefly for Gemini UI shell to mount
    for (let i = 0; i < 20; i++) {
      if (isTempActive()) return {active: true, already: true};
      if (findTempButton() || document.querySelector('rich-textarea .ql-editor')) break;
      await sleep(150);
    }
    if (isTempActive()) return {active: true, already: true};

    let btn = findTempButton();
    let openedMenu = false;
    if (!btn) {
      const menuBtn = findMenuToggle();
      if (menuBtn) {
        try { menuBtn.click(); openedMenu = true; } catch {}
        for (let i = 0; i < 10; i++) {
          await sleep(120);
          btn = findTempButton();
          if (btn) break;
        }
      }
    }

    if (btn) {
      try { btn.click(); } catch {}
      for (let i = 0; i < 12; i++) {
        await sleep(120);
        if (isTempActive()) break;
      }
      if (openedMenu) {
        const menuBtn = findMenuToggle();
        if (menuBtn && document.querySelector('bard-sidenav.side-nav-open, mat-sidenav.mat-drawer-opened')) {
          try { menuBtn.click(); } catch {}
        }
      }
      return {active: isTempActive(), clicked: true};
    }

    if (openedMenu) {
      const menuBtn = findMenuToggle();
      if (menuBtn) try { menuBtn.click(); } catch {}
    }
    return {active: isTempActive(), clicked: false};
  })();`;
}

function buildBtwSubmitPromptScript(promptText) {
  const textLit = JSON.stringify(String(promptText || ''));
  return `(async () => {
    const text = ${textLit};
    if (!text) return {ok: false, reason: 'empty_prompt'};
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const findEditor = () => document.querySelector(
      'rich-textarea .ql-editor[contenteditable="true"], .ql-editor[contenteditable="true"], div[role="textbox"][contenteditable="true"]'
    );
    const findSendBtn = () => document.querySelector(
      'button.send-button:not([disabled]):not([aria-disabled="true"]), [data-test-id="send-button"]:not([disabled]):not([aria-disabled="true"]), button[aria-label*="Send" i]:not([disabled]):not([aria-disabled="true"]), button[aria-label*="发送"]:not([disabled]):not([aria-disabled="true"]), button[aria-label*="傳送"]:not([disabled]):not([aria-disabled="true"])'
    );

    let editor = null;
    for (let i = 0; i < 60; i++) {
      editor = findEditor();
      if (editor) break;
      await sleep(150);
    }
    if (!editor) return {ok: false, reason: 'editor_not_found'};

    try { editor.focus(); } catch {}
    let inserted = false;
    try {
      const sel = window.getSelection?.();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(editor);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (typeof document.execCommand === 'function') {
        inserted = document.execCommand('insertText', false, text) === true;
      }
    } catch {}
    const currentText = String(editor.textContent || '').replace(/\\u200B/g, '').trim();
    if (!inserted || !currentText) {
      editor.textContent = '';
      const lines = text.split('\\n');
      for (let i = 0; i < lines.length; i++) {
        const p = document.createElement('p');
        if (lines[i]) p.textContent = lines[i];
        else p.appendChild(document.createElement('br'));
        editor.appendChild(p);
      }
    }
    try {
      editor.dispatchEvent(new InputEvent('input', {bubbles: true, inputType: 'insertText', data: text}));
    } catch {
      try { editor.dispatchEvent(new Event('input', {bubbles: true})); } catch {}
    }

    for (let i = 0; i < 25; i++) {
      const sendBtn = findSendBtn();
      if (sendBtn) {
        try { sendBtn.click(); } catch {}
        return {ok: true, method: 'button'};
      }
      await sleep(100);
    }

    try {
      editor.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', code: 'Enter', bubbles: true, cancelable: true}));
      return {ok: true, method: 'enter'};
    } catch {
      return {ok: false, reason: 'send_not_found'};
    }
  })();`;
}

function createBtwManager(deps = {}) {
  const electron = deps.electron || {};
  const {app, WebContentsView, webContents, shell} = electron;
  const fs = deps.fs || defaultFs;
  const path = deps.path || defaultPath;
  const configDir = deps.configDir;
  const getMainWindow = deps.getMainWindow;
  const findMainWebContents = deps.findMainWebContents;
  const resolveLocale = typeof deps.resolveLocale === 'function' ? deps.resolveLocale : () => 'en';
  const idleDestroyMs = Number.isFinite(deps.idleDestroyMs)
    ? deps.idleDestroyMs
    : resolveBtwIdleDestroyMs(deps.env || process.env);
  const purgeDelayMs = Number.isFinite(deps.purgeDelayMs) ? deps.purgeDelayMs : BTW_PURGE_MEMORY_DELAY_MS;
  const preloadPath = deps.preloadPath || path.join(__dirname, 'preload.js');

  const btwWebContentsSet = new WeakSet();
  let creatingBtwViewCount = 0;
  let guardRegistered = false;

  let hostWin = null;
  let hostRelayout = null;
  let hostTopBarHeight = () => 36;
  let hostResizeHandler = null;
  let hostHideHandler = null;
  let hostShowHandler = null;
  let hostClosedHandler = null;
  let hostHidden = false;

  let btwView = null;
  let attachedWin = null;
  let idleTimer = null;
  let purgeTimer = null;
  let pendingQueue = Promise.resolve();

  let persistedConfig = null;
  let state = {
    open: false,
    includeContext: true,
    width: BTW_DEFAULT_WIDTH,
    tempChatActive: false,
    hasSentContext: false,
    mainChatId: '',
    mainTitle: '',
    turnCount: 0,
    busy: false,
    accountPrefix: '',
  };

  function configFilePath() {
    if (typeof deps.configFile === 'function') return deps.configFile();
    if (typeof deps.configFile === 'string' && deps.configFile) return deps.configFile;
    if (typeof configDir === 'function') return path.join(configDir(), 'btw.json');
    return '';
  }

  function loadConfig() {
    if (persistedConfig) return persistedConfig;
    const defaults = {includeContext: true, width: BTW_DEFAULT_WIDTH};
    const file = configFilePath();
    if (!file) {
      persistedConfig = defaults;
      return persistedConfig;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      persistedConfig = {
        includeContext: parsed?.includeContext !== false,
        width: clampBtwWidth(parsed?.width),
      };
    } catch {
      persistedConfig = defaults;
    }
    state.includeContext = persistedConfig.includeContext;
    state.width = persistedConfig.width;
    return persistedConfig;
  }

  function saveConfig(patch = {}) {
    const cur = loadConfig();
    const next = {
      includeContext: typeof patch.includeContext === 'boolean' ? patch.includeContext : cur.includeContext,
      width: patch.width !== undefined ? clampBtwWidth(patch.width) : cur.width,
    };
    persistedConfig = next;
    state.includeContext = next.includeContext;
    state.width = next.width;
    const file = configFilePath();
    if (file) {
      try {
        fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, {mode: 0o600});
        fs.renameSync(tmp, file);
      } catch {}
    }
    return next;
  }

  function markInternalBtwWebContents(wc) {
    if (!wc || typeof wc !== 'object') return;
    btwWebContentsSet.add(wc);
    try {
      if (wc.__geminiInternalBtwView !== true) {
        Object.defineProperty(wc, '__geminiInternalBtwView', {
          value: true,
          configurable: true,
          enumerable: false,
          writable: false,
        });
      }
    } catch {
      try { wc.__geminiInternalBtwView = true; } catch {}
    }
  }

  function isInternalBtwWebContents(wc) {
    return Boolean(wc && (btwWebContentsSet.has(wc) || wc.__geminiInternalBtwView === true));
  }

  function ensureBtwWebContentsGuard() {
    if (guardRegistered || !app) return;
    const register = typeof app.prependListener === 'function'
      ? app.prependListener.bind(app)
      : typeof app.on === 'function'
        ? app.on.bind(app)
        : null;
    if (!register) return;
    guardRegistered = true;
    register('web-contents-created', (_ev, wc) => {
      if (creatingBtwViewCount > 0 && wc) {
        markInternalBtwWebContents(wc);
      }
    });
  }

  function getHostContentWidth() {
    const win = getActiveWindow();
    if (!win || win.isDestroyed?.()) return 0;
    const contentBounds = win.getContentBounds?.();
    return Math.max(0, Math.round(Number(contentBounds?.width) || 0));
  }

  function getState() {
    loadConfig();
    const hostW = getHostContentWidth();
    const maxWidth = hostW > 0 ? computeBtwMaxWidth(hostW) : BTW_MAX_WIDTH;
    const effectiveWidth = hostW > 0
      ? computeBtwDrawerWidth(hostW, state.width, true)
      : clampBtwWidth(state.width);
    return {
      ok: true,
      open: state.open,
      includeContext: state.includeContext,
      width: state.width,
      effectiveWidth,
      maxWidth,
      tempChatActive: state.tempChatActive,
      hasSentContext: state.hasSentContext,
      mainChatId: state.mainChatId,
      mainTitle: state.mainTitle,
      turnCount: state.turnCount,
      busy: state.busy,
      viewAlive: Boolean(btwView && !btwView.webContents?.isDestroyed?.()),
    };
  }

  function broadcastState() {
    const snap = getState();
    const targets = new Set();
    try {
      const mainWc = findMainWebContents?.();
      if (mainWc && !mainWc.isDestroyed?.()) targets.add(mainWc);
    } catch {}
    if (btwView && !btwView.webContents?.isDestroyed?.()) {
      targets.add(btwView.webContents);
    }
    try {
      for (const wc of webContents?.getAllWebContents?.() || []) {
        if (!wc || wc.isDestroyed?.()) continue;
        const url = String(wc.getURL?.() || '');
        if (url.startsWith('https://gemini.google.com/')) targets.add(wc);
      }
    } catch {}
    for (const wc of targets) {
      try { wc.send?.('linux:btw-state-changed', snap); } catch {}
    }
    if (btwView && !btwView.webContents?.isDestroyed?.()) {
      try {
        btwView.webContents.executeJavaScript?.(
          `window.__gduBtwUpdateState?.(${JSON.stringify(snap)});`
        )?.catch?.(() => {});
      } catch {}
    }
  }

  function clearPurgeTimer() {
    if (purgeTimer !== null) {
      clearTimeout(purgeTimer);
      purgeTimer = null;
    }
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function clearSleepTimers() {
    clearPurgeTimer();
    clearIdleTimer();
  }

  function schedulePurgeMemory() {
    clearPurgeTimer();
    if (!btwView || btwView.webContents?.isDestroyed?.() || purgeDelayMs < 0) return;
    const targetView = btwView;
    purgeTimer = setTimeout(() => {
      purgeTimer = null;
      if (btwView !== targetView || !targetView || targetView.webContents?.isDestroyed?.()) return;
      if (!state.open || hostHidden) {
        try { targetView.webContents.send?.('gemini:purge-memory'); } catch {}
      }
    }, purgeDelayMs);
    purgeTimer.unref?.();
  }

  function scheduleIdleDestroy() {
    clearIdleTimer();
    if (!btwView || btwView.webContents?.isDestroyed?.() || idleDestroyMs <= 0) return;
    const targetView = btwView;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (btwView !== targetView) return;
      if (!state.open || hostHidden) {
        destroyView();
      }
    }, idleDestroyMs);
    idleTimer.unref?.();
  }

  function getActiveWindow() {
    if (hostWin && !hostWin.isDestroyed?.()) return hostWin;
    try {
      const w = getMainWindow?.();
      if (w && !w.isDestroyed?.()) return w;
    } catch {}
    return null;
  }

  function getDrawerWidth(totalWidth) {
    loadConfig();
    return computeBtwDrawerWidth(totalWidth, state.width, state.open);
  }

  function syncBounds() {
    const win = getActiveWindow();
    if (!win || win.isDestroyed?.() || win.isMinimized?.()) return;
    const contentBounds = win.getContentBounds?.();
    if (!contentBounds) return;
    const totalW = Math.max(0, Math.round(Number(contentBounds.width) || 0));
    const totalH = Math.max(0, Math.round(Number(contentBounds.height) || 0));
    const rawTopBarH = Number(hostTopBarHeight?.());
    const topBarH = Math.min(totalH, Math.max(0, Math.round(Number.isFinite(rawTopBarH) ? rawTopBarH : 0)));
    const drawerW = getDrawerWidth(totalW);

    if (state.open && btwView && !btwView.webContents?.isDestroyed?.() && drawerW > 0) {
      try {
        btwView.setBounds?.({
          x: totalW - drawerW,
          y: topBarH,
          width: drawerW,
          height: Math.max(0, totalH - topBarH),
        });
      } catch {}
    }
  }

  function relayoutAll() {
    try { hostRelayout?.(); } catch {}
    syncBounds();
  }

  function detachHostListeners(win) {
    if (win && !win.isDestroyed?.()) {
      if (hostResizeHandler) try { win.removeListener?.('resize', hostResizeHandler); } catch {}
      if (hostHideHandler) try { win.removeListener?.('hide', hostHideHandler); } catch {}
      if (hostShowHandler) try { win.removeListener?.('show', hostShowHandler); } catch {}
      if (hostClosedHandler) try { win.removeListener?.('closed', hostClosedHandler); } catch {}
    }
    hostResizeHandler = null;
    hostHideHandler = null;
    hostShowHandler = null;
    hostClosedHandler = null;
  }

  function unregisterHost() {
    clearSleepTimers();
    detachHostListeners(hostWin);
    hostWin = null;
    hostRelayout = null;
    hostHidden = false;
  }

  function registerHost(win, relayoutFn, getTopBarHeightFn) {
    if (!win || win.isDestroyed?.()) return;
    const sameWin = hostWin === win;
    if (hostWin && !sameWin) {
      detachHostListeners(hostWin);
    }
    hostWin = win;
    if (typeof relayoutFn === 'function') hostRelayout = relayoutFn;
    if (typeof getTopBarHeightFn === 'function') hostTopBarHeight = getTopBarHeightFn;
    if (!sameWin) {
      hostHidden = typeof win.isVisible === 'function' ? !win.isVisible() : false;
      hostResizeHandler = () => syncBounds();
      hostHideHandler = () => {
        if (hostWin !== win) return;
        hostHidden = true;
        if (btwView && !btwView.webContents?.isDestroyed?.()) {
          if (state.open || purgeTimer === null) {
            schedulePurgeMemory();
          }
          if (state.open || idleTimer === null) {
            scheduleIdleDestroy();
          }
        }
      };
      hostShowHandler = () => {
        if (hostWin !== win) return;
        hostHidden = false;
        if (state.open) {
          clearSleepTimers();
          syncBounds();
        }
      };
      hostClosedHandler = () => {
        if (hostWin === win) {
          detachHostListeners(win);
          hostWin = null;
          hostRelayout = null;
          hostHidden = false;
          destroyView();
        }
      };
      win.on?.('resize', hostResizeHandler);
      win.on?.('hide', hostHideHandler);
      win.on?.('show', hostShowHandler);
      win.on?.('closed', hostClosedHandler);
    }
    if (state.open) syncBounds();
  }

  function injectChrome(wc) {
    if (!wc || wc.isDestroyed?.()) return Promise.resolve(false);
    const code = buildBtwChromeScript(getState(), resolveLocale());
    try {
      return Promise.resolve(wc.executeJavaScript?.(code)).catch(() => false);
    } catch {
      return Promise.resolve(false);
    }
  }

  function waitForViewReady(wc, timeoutMs = 15_000) {
    if (!wc || wc.isDestroyed?.()) return Promise.resolve(false);
    if (typeof wc.isLoadingMainFrame === 'function' && !wc.isLoadingMainFrame() && String(wc.getURL?.() || '').startsWith('https://gemini.google.com/')) {
      return Promise.resolve(true);
    }
    return new Promise(resolve => {
      let settled = false;
      const done = ok => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { wc.removeListener?.('did-finish-load', onLoad); } catch {}
        try { wc.removeListener?.('dom-ready', onDom); } catch {}
        try { wc.removeListener?.('destroyed', onDestroy); } catch {}
        resolve(ok);
      };
      const onLoad = () => done(true);
      const onDom = () => {
        if (String(wc.getURL?.() || '').startsWith('https://gemini.google.com/')) done(true);
      };
      const onDestroy = () => done(false);
      const timer = setTimeout(() => done(true), timeoutMs);
      timer.unref?.();
      wc.once?.('did-finish-load', onLoad);
      wc.once?.('dom-ready', onDom);
      wc.once?.('destroyed', onDestroy);
    });
  }

  function ensureView(targetUrl) {
    if (btwView && !btwView.webContents?.isDestroyed?.()) {
      return btwView;
    }
    if (typeof WebContentsView !== 'function') return null;

    ensureBtwWebContentsGuard();
    const mainWc = (() => {
      try { return findMainWebContents?.() || null; } catch { return null; }
    })();
    const webPreferences = {
      preload: preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    };
    if (mainWc?.session) {
      webPreferences.session = mainWc.session;
    }

    let view = null;
    creatingBtwViewCount += 1;
    try {
      view = new WebContentsView({webPreferences});
    } finally {
      creatingBtwViewCount = Math.max(0, creatingBtwViewCount - 1);
    }
    if (!view || !view.webContents) return null;

    markInternalBtwWebContents(view.webContents);
    try { view.setBackgroundColor?.('#131314'); } catch {}

    const wc = view.webContents;
    wc.setWindowOpenHandler?.(({url}) => {
      try {
        const parsed = new URL(String(url || ''));
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          shell?.openExternal?.(parsed.toString())?.catch?.(() => {});
        }
      } catch {}
      return {action: 'deny'};
    });
    wc.on?.('will-navigate', (ev, url) => {
      if (!isAllowedBtwNavigationUrl(url)) {
        ev.preventDefault?.();
        try {
          const parsed = new URL(String(url || ''));
          if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            shell?.openExternal?.(parsed.toString())?.catch?.(() => {});
          }
        } catch {}
      }
    });
    wc.on?.('dom-ready', () => {
      injectChrome(wc);
    });
    wc.on?.('did-finish-load', () => {
      injectChrome(wc);
    });
    wc.once?.('destroyed', () => {
      if (btwView === view) {
        clearSleepTimers();
        btwView = null;
        attachedWin = null;
        state.open = false;
        state.tempChatActive = false;
        state.hasSentContext = false;
        relayoutAll();
        broadcastState();
      }
    });

    btwView = view;
    const urlToLoad = targetUrl || resolveBtwTargetUrl(mainWc?.getURL?.() || '');
    state.accountPrefix = resolveAccountPrefixFromUrl(urlToLoad);
    try {
      wc.loadURL?.(urlToLoad);
    } catch {}
    return view;
  }

  function attachViewToHost(view) {
    const win = getActiveWindow();
    if (!win || !win.contentView || !view) return false;
    if (attachedWin === win) {
      try {
        win.contentView.removeChildView?.(view);
        win.contentView.addChildView?.(view);
      } catch {}
      return true;
    }
    if (attachedWin && !attachedWin.isDestroyed?.()) {
      try { attachedWin.contentView?.removeChildView?.(view); } catch {}
    }
    try {
      win.contentView.addChildView?.(view);
      attachedWin = win;
      return true;
    } catch {
      return false;
    }
  }

  function detachViewFromHost() {
    if (attachedWin && !attachedWin.isDestroyed?.() && btwView) {
      try { attachedWin.contentView?.removeChildView?.(btwView); } catch {}
    }
    attachedWin = null;
  }

  function destroyView() {
    clearSleepTimers();
    const view = btwView;
    detachViewFromHost();
    btwView = null;
    state.open = false;
    state.tempChatActive = false;
    state.hasSentContext = false;
    state.mainChatId = '';
    state.mainTitle = '';
    state.turnCount = 0;
    state.busy = false;
    if (view && !view.webContents?.isDestroyed?.()) {
      try { view.webContents.close?.(); } catch {}
    }
    relayoutAll();
    broadcastState();
    return true;
  }

  async function ensureTemporaryChat(wc) {
    if (!wc || wc.isDestroyed?.()) return false;
    try {
      const res = await wc.executeJavaScript?.(buildBtwEnsureTempChatScript());
      state.tempChatActive = Boolean(res?.active);
      broadcastState();
      return state.tempChatActive;
    } catch {
      return false;
    }
  }

  function open(opts = {}) {
    loadConfig();
    clearSleepTimers();
    const mainWc = (() => {
      try { return findMainWebContents?.() || null; } catch { return null; }
    })();
    const mainUrl = String(opts.senderUrl || mainWc?.getURL?.() || '');
    const targetUrl = resolveBtwTargetUrl(mainUrl);
    const nextPrefix = resolveAccountPrefixFromUrl(targetUrl);

    const isFreshView = !btwView || btwView.webContents?.isDestroyed?.();
    const accountChanged = !isFreshView && nextPrefix !== state.accountPrefix;
    const view = ensureView(targetUrl);
    if (!view) return {ok: false, error: 'btw_view_unavailable'};

    if (accountChanged) {
      state.accountPrefix = nextPrefix;
      state.hasSentContext = false;
      state.tempChatActive = false;
      try { view.webContents.loadURL?.(targetUrl); } catch {}
    }

    if (!attachViewToHost(view)) {
      return {ok: false, error: 'btw_host_unavailable'};
    }
    state.open = true;
    relayoutAll();
    broadcastState();

    if (opts.focus !== false) {
      try { view.webContents.focus?.(); } catch {}
    }

    if (isFreshView || accountChanged) {
      waitForViewReady(view.webContents).then(ok => {
        if (!ok || !btwView || btwView !== view || view.webContents.isDestroyed?.()) return;
        injectChrome(view.webContents);
        if (!state.busy) {
          ensureTemporaryChat(view.webContents).catch(() => {});
        }
      }).catch(() => {});
    } else {
      injectChrome(view.webContents);
    }

    return getState();
  }

  function close(opts = {}) {
    if (!state.open) return getState();
    state.open = false;
    detachViewFromHost();
    relayoutAll();
    broadcastState();
    schedulePurgeMemory();
    scheduleIdleDestroy();
    if (opts.focusMain !== false) {
      try { findMainWebContents?.()?.focus?.(); } catch {}
    }
    return getState();
  }

  function toggle(opts = {}) {
    return state.open ? close(opts) : open(opts);
  }

  async function reset(opts = {}) {
    loadConfig();
    clearSleepTimers();
    const mainWc = (() => {
      try { return findMainWebContents?.() || null; } catch { return null; }
    })();
    const targetUrl = resolveBtwTargetUrl(String(opts.senderUrl || mainWc?.getURL?.() || ''));
    state.hasSentContext = false;
    state.tempChatActive = false;
    state.mainChatId = '';
    state.mainTitle = '';
    state.turnCount = 0;
    state.accountPrefix = resolveAccountPrefixFromUrl(targetUrl);

    if (!btwView || btwView.webContents?.isDestroyed?.()) {
      return open(opts);
    }
    if (!state.open && opts.keepClosed !== true) {
      attachViewToHost(btwView);
      state.open = true;
      relayoutAll();
    }
    broadcastState();
    try {
      await btwView.webContents.loadURL?.(targetUrl);
    } catch {}
    await waitForViewReady(btwView.webContents);
    await injectChrome(btwView.webContents);
    await ensureTemporaryChat(btwView.webContents);
    if (state.open && opts.focus !== false) {
      try { btwView.webContents.focus?.(); } catch {}
    }
    return getState();
  }

  function setOptions(patch = {}) {
    loadConfig();
    const prevWidth = state.width;
    const hostW = getHostContentWidth();
    const prevEffectiveWidth = hostW > 0 ? computeBtwDrawerWidth(hostW, prevWidth, true) : prevWidth;
    const nextPatch = {...(patch && typeof patch === 'object' ? patch : {})};
    if (nextPatch.cycleWidth === true) {
      nextPatch.width = computeNextBtwCycleWidth(hostW, state.width);
      delete nextPatch.cycleWidth;
    }
    saveConfig(nextPatch);
    const nextEffectiveWidth = hostW > 0 ? computeBtwDrawerWidth(hostW, state.width, true) : state.width;
    if (state.open && (state.width !== prevWidth || nextEffectiveWidth !== prevEffectiveWidth)) {
      relayoutAll();
    }
    broadcastState();
    return getState();
  }

  function cycleWidth() {
    return setOptions({cycleWidth: true});
  }

  function ask(payload = {}) {
    const run = async () => {
      loadConfig();
      const question = String(payload?.question || '').trim();
      const senderUrl = String(payload?.senderUrl || '');
      const mainChatId = String(payload?.mainChatId || '').trim();
      const mainTitle = String(payload?.mainTitle || '').trim();
      const contextMarkdown = String(payload?.contextMarkdown || '');
      const turnCount = Number.isFinite(Number(payload?.turnCount)) ? Math.max(0, Math.round(Number(payload.turnCount))) : 0;
      const includeContext = typeof payload?.includeContext === 'boolean' ? payload.includeContext : state.includeContext;
      const forceNewSession = payload?.forceNewSession === true;

      if (!question) {
        return open({senderUrl, focus: true});
      }

      const switchedMainChat = Boolean(
        state.hasSentContext &&
        mainChatId &&
        state.mainChatId &&
        mainChatId !== state.mainChatId
      );
      const needsFreshSession = forceNewSession || switchedMainChat || !btwView || btwView.webContents?.isDestroyed?.();

      state.busy = true;
      try {
        if (needsFreshSession && btwView && !btwView.webContents?.isDestroyed?.()) {
          await reset({senderUrl, focus: true});
        } else {
          const openRes = open({senderUrl, focus: true});
          if (!openRes.ok) return openRes;
          await waitForViewReady(btwView.webContents);
          await injectChrome(btwView.webContents);
        }

        if (!btwView || btwView.webContents?.isDestroyed?.()) {
          return {ok: false, error: 'btw_view_destroyed'};
        }

        if (!state.hasSentContext && !state.tempChatActive) {
          await ensureTemporaryChat(btwView.webContents);
        }

        const isFollowUp = state.hasSentContext && !needsFreshSession;
        const prompt = formatBtwPrompt({
          question,
          contextMarkdown,
          mainTitle,
          includeContext,
          isFollowUp,
          locale: resolveLocale(),
        });

        const submitRes = await btwView.webContents.executeJavaScript?.(buildBtwSubmitPromptScript(prompt));
        if (!submitRes || submitRes.ok !== true) {
          return {ok: false, error: submitRes?.reason || 'btw_submit_failed', ...getState()};
        }

        if (!isFollowUp) {
          state.hasSentContext = true;
          state.mainChatId = mainChatId;
          state.mainTitle = mainTitle;
          state.turnCount = turnCount;
        }
        try { btwView.webContents.focus?.(); } catch {}
        broadcastState();
        return getState();
      } finally {
        state.busy = false;
        broadcastState();
      }
    };

    const next = pendingQueue.then(run, run);
    pendingQueue = next.catch(() => {});
    return next;
  }

  return {
    ensureBtwWebContentsGuard,
    markInternalBtwWebContents,
    isInternalBtwWebContents,
    registerHost,
    unregisterHost,
    getDrawerWidth,
    syncBounds,
    getState,
    open,
    close,
    toggle,
    reset,
    setOptions,
    cycleWidth,
    ask,
    destroyView,
  };
}

module.exports = {
  BTW_DEFAULT_WIDTH,
  BTW_MIN_WIDTH,
  BTW_MAX_WIDTH,
  BTW_MIN_MAIN_WIDTH,
  BTW_MAX_RATIO,
  BTW_WIDTH_PRESETS,
  BTW_IDLE_DESTROY_MS,
  BTW_MIN_IDLE_DESTROY_MS,
  BTW_PURGE_MEMORY_DELAY_MS,
  MAX_BTW_CONTEXT_CHARS,
  resolveBtwIdleDestroyMs,
  clampBtwWidth,
  computeBtwMaxWidth,
  computeBtwDrawerWidth,
  computeNextBtwCycleWidth,
  buildBtwChromeScript,
  resolveAccountPrefixFromUrl,
  resolveBtwTargetUrl,
  isAllowedBtwNavigationUrl,
  trimContextTail,
  formatBtwPrompt,
  createBtwManager,
};
