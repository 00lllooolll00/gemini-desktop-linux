// @name @File & @mcp Mentions
// @name:zh-CN @文件与 @mcp 引用指派
// @name:zh-TW @檔案與 @mcp 引用指派
// @description Type @ in the chat input to fuzzy-search files/folders in connected directories or type @mcp to pick and assign a local MCP server.
// @description:zh-CN 在输入框输入 @ 模糊搜索当前会话已选目录中的文件/文件夹，或输入 @mcp 列出并直接指派本地已配置的 MCP 服务。
// @description:zh-TW 在輸入框輸入 @ 模糊搜尋目前對話已選目錄中的檔案／資料夾，或輸入 @mcp 列出並直接指派本機已設定的 MCP 服務。
// @target main

const STYLE_ID = 'gdu-file-mention-style';
const POPUP_ID = 'gdu-file-mention-popup';
const SUPPRESS_CLASS = 'gdu-fm-suppress-native';
const MODE_KEY = 'gemini-userscript:file-mention:path-mode';
const DEBOUNCE_MS = 35;
const SEARCH_LIMIT = 30;
const TRIGGER_RE = /(?:^|[\s(\[{"'‘“，。！？：；、])@([^\s@]*)$/;
const LINE_SUFFIX_RE = /^(.+?)(:\d*(?:[-:]\d*)?|#L?\d*(?:-L?\d*)?)$/i;

function splitQueryLineSuffix(rawQuery) {
  const trimmed = String(rawQuery || '').trim();
  if (!trimmed) return {pathQuery: '', lineSuffix: ''};
  const m = trimmed.match(LINE_SUFFIX_RE);
  if (!m || !m[1].trim()) return {pathQuery: trimmed, lineSuffix: ''};
  const rawSuffix = m[2] || '';
  return {
    pathQuery: m[1].trim(),
    lineSuffix: /\d/.test(rawSuffix) ? rawSuffix : '',
  };
}

const I18N = {
  title: {
    zh_CN: '引用文件或文件夹',
    zh_TW: '引用檔案或資料夾',
    en: 'Reference files or folders',
  },
  title_mcp: {
    zh_CN: '指派本地 MCP 服务',
    zh_TW: '指派本機 MCP 服務',
    en: 'Assign local MCP server',
  },
  kind_dir: {
    zh_CN: '文件夹',
    zh_TW: '資料夾',
    en: 'Folder',
  },
  kind_mcp: {
    zh_CN: 'MCP',
    zh_TW: 'MCP',
    en: 'MCP',
  },
  kind_mcp_builtin: {
    zh_CN: '内置 MCP',
    zh_TW: '內建 MCP',
    en: 'Built-in MCP',
  },
  scope_chat: {
    zh_CN: '当前对话 · $1 个目录',
    zh_TW: '目前對話 · $1 個目錄',
    en: 'Chat · $1 folder(s)',
  },
  scope_mounted: {
    zh_CN: '已挂载 · $1 个目录',
    zh_TW: '已掛載 · $1 個目錄',
    en: 'Mounted · $1 folder(s)',
  },
  scope_mcp: {
    zh_CN: '$1 个本地 MCP',
    zh_TW: '$1 個本機 MCP',
    en: '$1 local MCP(s)',
  },
  switch_mcp: {
    zh_CN: '@mcp ($1)',
    zh_TW: '@mcp ($1)',
    en: '@mcp ($1)',
  },
  switch_mcp_title: {
    zh_CN: '切换到本地 MCP 服务列表 (@mcp:)',
    zh_TW: '切換到本機 MCP 服務列表 (@mcp:)',
    en: 'Switch to local MCP server list (@mcp:)',
  },
  switch_files: {
    zh_CN: '文件',
    zh_TW: '檔案',
    en: 'Files',
  },
  switch_files_title: {
    zh_CN: '返回文件/文件夹搜索 (@)',
    zh_TW: '返回檔案／資料夾搜尋 (@)',
    en: 'Back to file/folder search (@)',
  },
  refresh_title: {
    zh_CN: '刷新文件列表缓存',
    zh_TW: '重新整理檔案列表快取',
    en: 'Refresh file list cache',
  },
  empty_no_folders: {
    zh_CN: '当前对话未选择本地文件夹。请先点击输入框下方文件夹按钮勾选目录。',
    zh_TW: '目前對話未選擇本機資料夾。請先點擊輸入框下方資料夾按鈕勾選目錄。',
    en: 'No local folder selected for this conversation. Select a folder from the toolbar below.',
  },
  empty_no_matches: {
    zh_CN: '未找到匹配的文件或文件夹',
    zh_TW: '找不到符合的檔案或資料夾',
    en: 'No matching files or folders found',
  },
  empty_no_mcp: {
    zh_CN: '未找到匹配的本地 MCP 服务',
    zh_TW: '找不到符合的本機 MCP 服務',
    en: 'No matching local MCP servers found',
  },
  bridge_unavailable: {
    zh_CN: '当前应用构建未启用文件检索桥接（请重新构建并重启 Gemini Desktop）。',
    zh_TW: '目前應用建置未啟用檔案檢索橋接（請重新建置並重啟 Gemini Desktop）。',
    en: 'File search bridge unavailable (rebuild and restart Gemini Desktop).',
  },
  loading: {
    zh_CN: '搜索中…',
    zh_TW: '搜尋中…',
    en: 'Searching…',
  },
  mode_auto: {
    zh_CN: '路径：自动',
    zh_TW: '路徑：自動',
    en: 'Path: Auto',
  },
  mode_relative: {
    zh_CN: '路径：相对',
    zh_TW: '路徑：相對',
    en: 'Path: Relative',
  },
  mode_absolute: {
    zh_CN: '路径：绝对',
    zh_TW: '路徑：絕對',
    en: 'Path: Absolute',
  },
  hint_keys: {
    zh_CN: '↑↓ 选择 · Enter 插入 · Tab 进目录 · Esc 原生@',
    zh_TW: '↑↓ 選擇 · Enter 插入 · Tab 進目錄 · Esc 原生@',
    en: '↑↓ Select · Enter Insert · Tab Drill dir · Esc Native @',
  },
  hint_keys_mcp: {
    zh_CN: '↑↓ 选择 · Enter 指派该 MCP · Esc 原生@',
    zh_TW: '↑↓ 選擇 · Enter 指派該 MCP · Esc 原生@',
    en: '↑↓ Select · Enter Assign MCP · Esc Native @',
  },
  switch_native: {
    zh_CN: '原生 @',
    zh_TW: '原生 @',
    en: 'Native @',
  },
  switch_native_title: {
    zh_CN: '切换到 Gemini 原生 @ 扩展菜单 (Esc)',
    zh_TW: '切換到 Gemini 原生 @ 擴充功能選單 (Esc)',
    en: 'Switch to Gemini native @ extensions menu (Esc)',
  },
};

function t(key, ...args) {
  let text = geminiUserscript.t(I18N[key], key);
  for (let i = 0; i < args.length; i++) {
    text = text.replace(`$${i + 1}`, String(args[i]));
  }
  return text;
}

function loadPathMode() {
  try {
    const val = localStorage.getItem(MODE_KEY);
    if (val === 'auto' || val === 'relative' || val === 'absolute') return val;
  } catch {}
  return 'auto';
}

function savePathMode(mode) {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {}
}

function cyclePathMode(current) {
  if (current === 'auto') return 'relative';
  if (current === 'relative') return 'absolute';
  return 'auto';
}

function isDarkTheme() {
  const b = document.body;
  const h = document.documentElement;
  if (b?.classList.contains('dark-theme') || h?.classList.contains('dark-theme')) return true;
  if (b?.classList.contains('light-theme') || h?.classList.contains('light-theme')) return false;
  return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
}

const CSS = `
#${POPUP_ID} {
  position: fixed;
  z-index: 2147483000;
  width: min(460px, calc(100vw - 24px));
  max-height: 320px;
  display: none;
  flex-direction: column;
  border-radius: 14px;
  overflow: hidden;
  font-family: "Google Sans", "Segoe UI", Roboto, system-ui, -apple-system, sans-serif;
  font-size: 13px;
  line-height: 1.4;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.24), 0 1px 3px rgba(0, 0, 0, 0.14);
  border: 1px solid rgba(128, 128, 128, 0.25);
  background: #ffffff;
  color: #1f1f1f;
  user-select: none;
}
#${POPUP_ID}.gdu-dark {
  background: #1e1f20;
  color: #e3e3e3;
  border-color: rgba(255, 255, 255, 0.12);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.52), 0 1px 4px rgba(0, 0, 0, 0.35);
}
#${POPUP_ID} .gdu-fm-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid rgba(128, 128, 128, 0.16);
  font-size: 12px;
}
#${POPUP_ID} .gdu-fm-title {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${POPUP_ID} .gdu-fm-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  opacity: 0.78;
}
#${POPUP_ID} .gdu-fm-btn {
  appearance: none;
  border: 1px solid rgba(128, 128, 128, 0.28);
  background: transparent;
  color: inherit;
  border-radius: 6px;
  padding: 2px 7px;
  font-size: 11px;
  cursor: pointer;
  line-height: 1.4;
}
#${POPUP_ID} .gdu-fm-btn:hover {
  background: rgba(128, 128, 128, 0.16);
}
#${POPUP_ID} .gdu-fm-list {
  overflow-y: auto;
  max-height: 230px;
  padding: 4px;
}
#${POPUP_ID} .gdu-fm-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 9px;
  padding: 7px 10px;
  border-radius: 8px;
  cursor: pointer;
}
#${POPUP_ID} .gdu-fm-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  opacity: 0.78;
}
#${POPUP_ID} .gdu-fm-icon-dir {
  color: #1a73e8;
  opacity: 0.92;
}
#${POPUP_ID}.gdu-dark .gdu-fm-icon-dir {
  color: #8ab4f8;
}
#${POPUP_ID} .gdu-fm-icon-mcp {
  color: #7c3aed;
  opacity: 0.94;
}
#${POPUP_ID}.gdu-dark .gdu-fm-icon-mcp {
  color: #c4b5fd;
}
#${POPUP_ID} .gdu-fm-kind {
  font-size: 10.5px;
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(26, 115, 232, 0.12);
  color: #1a73e8;
}
#${POPUP_ID}.gdu-dark .gdu-fm-kind {
  background: rgba(138, 180, 248, 0.16);
  color: #a8c7fa;
}
#${POPUP_ID} .gdu-fm-kind-mcp {
  background: rgba(124, 58, 237, 0.12);
  color: #6d28d9;
}
#${POPUP_ID}.gdu-dark .gdu-fm-kind-mcp {
  background: rgba(196, 181, 253, 0.18);
  color: #ddd6fe;
}
#${POPUP_ID} .gdu-fm-item:hover,
#${POPUP_ID} .gdu-fm-item.gdu-active {
  background: rgba(26, 115, 232, 0.12);
}
#${POPUP_ID}.gdu-dark .gdu-fm-item:hover,
#${POPUP_ID}.gdu-dark .gdu-fm-item.gdu-active {
  background: rgba(138, 180, 248, 0.18);
}
#${POPUP_ID} .gdu-fm-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
}
#${POPUP_ID} .gdu-fm-name {
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${POPUP_ID} .gdu-fm-path {
  font-size: 11.5px;
  opacity: 0.7;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
#${POPUP_ID} mark.gdu-fm-hl {
  background: rgba(26, 115, 232, 0.16);
  color: #1a73e8;
  border-radius: 2px;
  padding: 0 1px;
  font-weight: 600;
}
#${POPUP_ID}.gdu-dark mark.gdu-fm-hl {
  background: rgba(138, 180, 248, 0.24);
  color: #a8c7fa;
}
#${POPUP_ID} .gdu-fm-root {
  font-size: 11px;
  opacity: 0.65;
  flex-shrink: 0;
  max-width: 110px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(128, 128, 128, 0.14);
}
#${POPUP_ID} .gdu-fm-empty {
  padding: 14px 12px;
  font-size: 12.5px;
  opacity: 0.78;
}
#${POPUP_ID} .gdu-fm-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 12px;
  border-top: 1px solid rgba(128, 128, 128, 0.16);
  font-size: 11px;
  opacity: 0.75;
}
#${POPUP_ID} .gdu-fm-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
html.${SUPPRESS_CLASS} .cdk-overlay-container .mat-mdc-autocomplete-panel,
html.${SUPPRESS_CLASS} .cdk-overlay-container .cdk-overlay-pane:has(.mat-mdc-autocomplete-panel),
html.${SUPPRESS_CLASS} .cdk-overlay-container .cdk-overlay-pane:has([role="listbox"]),
html.${SUPPRESS_CLASS} .cdk-overlay-container .cdk-overlay-pane:has([role="menu"]) {
  opacity: 0 !important;
  pointer-events: none !important;
  visibility: hidden !important;
}
`;

let styleEl = document.getElementById(STYLE_ID);
if (!styleEl) {
  styleEl = document.createElement('style');
  styleEl.id = STYLE_ID;
  styleEl.textContent = CSS;
  document.head.appendChild(styleEl);
}

let popupEl = document.getElementById(POPUP_ID);
if (!popupEl) {
  popupEl = document.createElement('div');
  popupEl.id = POPUP_ID;
  popupEl.setAttribute('role', 'listbox');
  document.body.appendChild(popupEl);
}

const state = {
  open: false,
  editor: null,
  trigger: null, // { node, startOffset, endOffset, query }
  bypassedTrigger: null, // { node, startOffset }
  items: [],
  folders: [],
  scope: 'none',
  mode: 'files',
  mcpCount: 0,
  lineSuffix: '',
  activeIndex: 0,
  loading: false,
  error: '',
  pathMode: loadPathMode(),
  searchSeq: 0,
  debounceTimer: null,
  unsuppressTimer: null,
};

function setNativeSuppressed(on, delayMs = 0) {
  if (state.unsuppressTimer) {
    clearTimeout(state.unsuppressTimer);
    state.unsuppressTimer = null;
  }
  if (on) {
    document.documentElement.classList.add(SUPPRESS_CLASS);
  } else if (delayMs > 0) {
    state.unsuppressTimer = setTimeout(() => {
      state.unsuppressTimer = null;
      if (!state.open) {
        document.documentElement.classList.remove(SUPPRESS_CLASS);
      }
    }, delayMs);
  } else {
    document.documentElement.classList.remove(SUPPRESS_CLASS);
  }
}

function isSameTrigger(a, b) {
  return Boolean(a && b && a.node === b.node && a.startOffset === b.startOffset);
}

function bypassCurrentTrigger() {
  const trig = state.trigger;
  const editor = state.editor;
  closePopup(0, {preserveBypass: true});
  if (trig && trig.node && trig.node.isConnected !== false) {
    state.bypassedTrigger = { node: trig.node, startOffset: trig.startOffset };
  }
  if (editor) {
    try {
      editor.focus();
    } catch {}
  }
}

function findChatEditor(el) {
  if (!el || !(el instanceof Node)) return null;
  const elem = el.nodeType === Node.ELEMENT_NODE ? el : el.parentElement;
  if (!elem) return null;
  const editable = elem.closest('[contenteditable="true"]');
  if (!editable) return null;
  if (
    editable.classList.contains('ql-editor') ||
    editable.getAttribute('role') === 'textbox' ||
    editable.closest('rich-textarea, input-container, .input-area-container')
  ) {
    return editable;
  }
  return null;
}

function getTriggerAtCaret(editor) {
  const sel = window.getSelection();
  if (!sel || !sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const node = range.startContainer;
  if (!editor.contains(node)) return null;
  if (node.nodeType !== Node.TEXT_NODE) return null;
  const textBefore = node.textContent.slice(0, range.startOffset);
  const match = textBefore.match(TRIGGER_RE);
  if (!match) return null;
  const query = match[1] ?? '';
  const atOffset = range.startOffset - query.length - 1;
  if (atOffset < 0 || node.textContent[atOffset] !== '@') return null;
  return {
    node,
    startOffset: atOffset,
    endOffset: range.startOffset,
    query,
  };
}

function formatInsertion(item, {drillDir = false} = {}) {
  if (item.type === 'mcp') {
    return `@mcp:${item.name} `;
  }
  let chosen;
  if (state.pathMode === 'absolute') {
    chosen = item.absPath;
  } else if (state.pathMode === 'relative') {
    chosen = item.relPath;
  } else {
    chosen = state.folders.length > 1 ? item.absPath : item.relPath;
  }
  const isDir = item.isDir === true || item.type === 'dir';
  if (isDir) {
    if (typeof chosen === 'string' && chosen && !chosen.endsWith('/')) {
      chosen += '/';
    }
    return drillDir ? `@${chosen}` : `@${chosen} `;
  }
  const suffix = state.lineSuffix || splitQueryLineSuffix(state.trigger?.query || '').lineSuffix;
  return `@${chosen}${suffix} `;
}

function replaceTriggerText(insertion, {reEvaluate = false} = {}) {
  const editor = state.editor;
  const trig = state.trigger;
  if (!editor || !trig) return false;
  try {
    editor.focus();
    const sel = window.getSelection();
    if (sel && trig.node.isConnected) {
      const len = trig.node.textContent.length;
      const start = Math.min(trig.startOffset, len);
      const end = Math.min(trig.endOffset, len);
      const range = document.createRange();
      range.setStart(trig.node, start);
      range.setEnd(trig.node, end);
      sel.removeAllRanges();
      sel.addRange(range);
      const inserted = document.execCommand && document.execCommand('insertText', false, insertion);
      if (!inserted) {
        range.deleteContents();
        const textNode = document.createTextNode(insertion);
        range.insertNode(textNode);
        const after = document.createRange();
        after.setStart(textNode, insertion.length);
        after.collapse(true);
        sel.removeAllRanges();
        sel.addRange(after);
        editor.dispatchEvent(new InputEvent('input', {bubbles: true, data: insertion, inputType: 'insertText'}));
      }
      if (reEvaluate) {
        setTimeout(() => evaluateCaret(true), 0);
      }
      return true;
    }
  } catch (err) {
    geminiUserscript.warn('Failed to replace mention text:', err);
  }
  return false;
}

function insertSelectedItem(item, {drillDir = false} = {}) {
  const editor = state.editor;
  const trig = state.trigger;
  if (!editor || !trig || !item) {
    closePopup();
    return;
  }
  const isDir = item.isDir === true || item.type === 'dir';
  const shouldDrill = Boolean(drillDir && isDir);
  const insertion = formatInsertion(item, {drillDir: shouldDrill});
  replaceTriggerText(insertion, {reEvaluate: shouldDrill});
  if (shouldDrill) return;
  closePopup(100);
}

function positionPopup() {
  if (!state.open || !state.editor) return;
  let anchorRect = null;
  try {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const rects = sel.getRangeAt(0).getClientRects();
      if (rects && rects.length > 0) anchorRect = rects[0];
    }
  } catch {}
  if (!anchorRect || (anchorRect.width === 0 && anchorRect.height === 0)) {
    anchorRect = state.editor.getBoundingClientRect();
  }
  const popupRect = popupEl.getBoundingClientRect();
  const popupW = popupRect.width || 440;
  const popupH = popupRect.height || 240;
  const margin = 10;

  let left = anchorRect.left;
  if (left + popupW > window.innerWidth - margin) {
    left = Math.max(margin, window.innerWidth - popupW - margin);
  }
  left = Math.max(margin, left);

  let top = anchorRect.top - popupH - 8;
  if (top < margin) {
    top = Math.min(window.innerHeight - popupH - margin, anchorRect.bottom + 8);
  }
  top = Math.max(margin, top);

  popupEl.style.left = `${Math.round(left)}px`;
  popupEl.style.top = `${Math.round(top)}px`;
}

function appendHighlightedText(el, text, query) {
  const str = String(text || '');
  const q = splitQueryLineSuffix(query).pathQuery.replace(/\\/g, '/').toLowerCase();
  if (!q) {
    el.textContent = str;
    return;
  }
  const lower = str.toLowerCase();
  const positions = new Set();
  const directIdx = lower.indexOf(q);
  if (directIdx !== -1) {
    for (let i = directIdx; i < directIdx + q.length; i++) positions.add(i);
  } else {
    let qi = 0;
    for (let i = 0; i < lower.length && qi < q.length; i++) {
      if (lower[i] === q[qi]) {
        positions.add(i);
        qi++;
      }
    }
    if (qi < q.length) positions.clear();
  }
  if (positions.size === 0) {
    el.textContent = str;
    return;
  }
  let i = 0;
  while (i < str.length) {
    const isHit = positions.has(i);
    let j = i + 1;
    while (j < str.length && positions.has(j) === isHit) j++;
    const slice = str.slice(i, j);
    if (isHit) {
      const mark = document.createElement('mark');
      mark.className = 'gdu-fm-hl';
      mark.textContent = slice;
      el.appendChild(mark);
    } else {
      el.appendChild(document.createTextNode(slice));
    }
    i = j;
  }
}

function createEntryIcon(kind) {
  const wrap = document.createElement('span');
  const iconClass = kind === 'mcp'
    ? 'gdu-fm-icon-mcp'
    : (kind === 'dir' ? 'gdu-fm-icon-dir' : 'gdu-fm-icon-file');
  wrap.className = 'gdu-fm-icon ' + iconClass;
  wrap.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  if (kind === 'mcp') {
    pathEl.setAttribute('d', 'M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z');
  } else if (kind === 'dir') {
    pathEl.setAttribute('d', 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z');
  } else {
    pathEl.setAttribute('d', 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z');
    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    poly.setAttribute('points', '14 2 14 8 20 8');
    svg.appendChild(poly);
  }
  svg.appendChild(pathEl);
  wrap.appendChild(svg);
  return wrap;
}

function getEffectiveHighlightQuery(rawQuery, isMcpItem) {
  const q = String(rawQuery || '');
  if (!isMcpItem) return q;
  const m = /^mcp[:/](.*)$/i.exec(q.trim());
  if (m) return m[1] || '';
  if (/^mcp$/i.test(q.trim())) return '';
  return q;
}

function renderPopup() {
  if (!state.open) {
    popupEl.style.display = 'none';
    return;
  }
  popupEl.classList.toggle('gdu-dark', isDarkTheme());
  popupEl.style.display = 'flex';
  popupEl.textContent = '';

  const isMcpMode = state.mode === 'mcp' || state.scope === 'mcp';

  const header = document.createElement('div');
  header.className = 'gdu-fm-header';

  const titleEl = document.createElement('span');
  titleEl.className = 'gdu-fm-title';
  titleEl.textContent = isMcpMode ? t('title_mcp') : t('title');
  header.appendChild(titleEl);

  const metaEl = document.createElement('span');
  metaEl.className = 'gdu-fm-meta';
  if (isMcpMode) {
    const scopeSpan = document.createElement('span');
    scopeSpan.textContent = t('scope_mcp', state.mcpCount || state.items.filter(x => x.type === 'mcp').length);
    metaEl.appendChild(scopeSpan);
    if (state.folders.length > 0) {
      const filesBtn = document.createElement('button');
      filesBtn.type = 'button';
      filesBtn.className = 'gdu-fm-btn';
      filesBtn.textContent = t('switch_files');
      filesBtn.title = t('switch_files_title');
      filesBtn.addEventListener('mousedown', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        replaceTriggerText('@', {reEvaluate: true});
      });
      metaEl.appendChild(filesBtn);
    }
  } else {
    if (state.folders.length > 0) {
      const scopeSpan = document.createElement('span');
      scopeSpan.textContent = state.scope === 'chat'
        ? t('scope_chat', state.folders.length)
        : t('scope_mounted', state.folders.length);
      metaEl.appendChild(scopeSpan);
    }
    if (state.mcpCount > 0) {
      const mcpBtn = document.createElement('button');
      mcpBtn.type = 'button';
      mcpBtn.className = 'gdu-fm-btn';
      mcpBtn.textContent = t('switch_mcp', state.mcpCount);
      mcpBtn.title = t('switch_mcp_title');
      mcpBtn.addEventListener('mousedown', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        replaceTriggerText('@mcp:', {reEvaluate: true});
      });
      metaEl.appendChild(mcpBtn);
    }
  }
  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'gdu-fm-btn';
  refreshBtn.textContent = '↻';
  refreshBtn.title = t('refresh_title');
  refreshBtn.addEventListener('mousedown', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    triggerSearch(true);
  });
  metaEl.appendChild(refreshBtn);
  header.appendChild(metaEl);
  popupEl.appendChild(header);

  const listEl = document.createElement('div');
  listEl.className = 'gdu-fm-list';

  if (state.error) {
    const empty = document.createElement('div');
    empty.className = 'gdu-fm-empty';
    empty.textContent = state.error;
    listEl.appendChild(empty);
  } else if (state.loading && state.items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'gdu-fm-empty';
    empty.textContent = t('loading');
    listEl.appendChild(empty);
  } else if (!isMcpMode && state.folders.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'gdu-fm-empty';
    empty.textContent = t('empty_no_folders');
    listEl.appendChild(empty);
  } else if (state.items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'gdu-fm-empty';
    empty.textContent = isMcpMode ? t('empty_no_mcp') : t('empty_no_matches');
    listEl.appendChild(empty);
  } else {
    state.items.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'gdu-fm-item' + (idx === state.activeIndex ? ' gdu-active' : '');
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', idx === state.activeIndex ? 'true' : 'false');
      row.dataset.index = String(idx);

      const isMcp = item.type === 'mcp';
      const isDir = !isMcp && (item.isDir === true || item.type === 'dir');
      row.appendChild(createEntryIcon(isMcp ? 'mcp' : (isDir ? 'dir' : 'file')));

      const main = document.createElement('div');
      main.className = 'gdu-fm-main';

      const activeQuery = getEffectiveHighlightQuery(state.trigger?.query || '', isMcp);
      const nameEl = document.createElement('div');
      nameEl.className = 'gdu-fm-name';
      const displayName = isMcp ? item.name : (isDir ? `${item.name}/` : item.name);
      appendHighlightedText(nameEl, displayName, activeQuery);
      main.appendChild(nameEl);

      const pathEl = document.createElement('div');
      pathEl.className = 'gdu-fm-path';
      const displayPath = isMcp
        ? (item.detail || item.relPath)
        : (state.pathMode === 'absolute' ? item.absPath : item.relPath);
      appendHighlightedText(pathEl, displayPath, activeQuery);
      main.appendChild(pathEl);

      row.appendChild(main);

      if (isMcp) {
        const kindTag = document.createElement('span');
        kindTag.className = 'gdu-fm-kind gdu-fm-kind-mcp';
        kindTag.textContent = item.builtin ? t('kind_mcp_builtin') : t('kind_mcp');
        row.appendChild(kindTag);
      } else if (isDir) {
        const kindTag = document.createElement('span');
        kindTag.className = 'gdu-fm-kind';
        kindTag.textContent = t('kind_dir');
        row.appendChild(kindTag);
      }

      if (!isMcp && state.folders.length > 1 && item.rootName) {
        const rootTag = document.createElement('span');
        rootTag.className = 'gdu-fm-root';
        rootTag.textContent = item.rootName;
        row.appendChild(rootTag);
      }

      row.addEventListener('mouseenter', () => {
        if (state.activeIndex !== idx) {
          state.activeIndex = idx;
          updateActiveRow(listEl);
        }
      });
      row.addEventListener('mousedown', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        insertSelectedItem(item);
      });
      listEl.appendChild(row);
    });
  }
  popupEl.appendChild(listEl);

  const footer = document.createElement('div');
  footer.className = 'gdu-fm-footer';

  const hintEl = document.createElement('span');
  hintEl.textContent = isMcpMode ? t('hint_keys_mcp') : t('hint_keys');
  footer.appendChild(hintEl);

  const actionsEl = document.createElement('div');
  actionsEl.className = 'gdu-fm-actions';

  const nativeBtn = document.createElement('button');
  nativeBtn.type = 'button';
  nativeBtn.className = 'gdu-fm-btn';
  nativeBtn.textContent = t('switch_native');
  nativeBtn.title = t('switch_native_title');
  nativeBtn.addEventListener('mousedown', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    bypassCurrentTrigger();
  });
  actionsEl.appendChild(nativeBtn);

  if (!isMcpMode) {
    const modeBtn = document.createElement('button');
    modeBtn.type = 'button';
    modeBtn.className = 'gdu-fm-btn';
    modeBtn.textContent = t(`mode_${state.pathMode}`);
    modeBtn.addEventListener('mousedown', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      state.pathMode = cyclePathMode(state.pathMode);
      savePathMode(state.pathMode);
      renderPopup();
    });
    actionsEl.appendChild(modeBtn);
  }

  footer.appendChild(actionsEl);
  popupEl.appendChild(footer);

  positionPopup();
  scrollActiveRowIntoView(listEl);
}

function updateActiveRow(listEl) {
  const rows = listEl.querySelectorAll('.gdu-fm-item');
  rows.forEach((row, i) => {
    const active = i === state.activeIndex;
    row.classList.toggle('gdu-active', active);
    row.setAttribute('aria-selected', active ? 'true' : 'false');
  });
}

function scrollActiveRowIntoView(listEl) {
  const active = listEl?.querySelector('.gdu-fm-item.gdu-active');
  if (active && typeof active.scrollIntoView === 'function') {
    active.scrollIntoView({block: 'nearest'});
  }
}

function closePopup(unsuppressDelayMs = 0, {preserveBypass = false} = {}) {
  if (state.debounceTimer) {
    clearTimeout(state.debounceTimer);
    state.debounceTimer = null;
  }
  state.searchSeq++;
  state.open = false;
  state.editor = null;
  state.trigger = null;
  if (!preserveBypass) {
    state.bypassedTrigger = null;
  }
  state.items = [];
  state.mode = 'files';
  state.mcpCount = 0;
  state.lineSuffix = '';
  state.activeIndex = 0;
  state.loading = false;
  state.error = '';
  popupEl.style.display = 'none';
  popupEl.textContent = '';
  setNativeSuppressed(false, unsuppressDelayMs);
}

async function triggerSearch(forceRefresh = false) {
  if (!state.trigger) return;
  const bridge = window.geminiLinuxFiles;
  if (!bridge || typeof bridge.search !== 'function') {
    if (state.open) closePopup(0);
    return;
  }
  const seq = ++state.searchSeq;
  state.loading = true;
  state.error = '';
  if (state.open) renderPopup();

  try {
    const res = await bridge.search({
      query: state.trigger.query,
      limit: SEARCH_LIMIT,
      refresh: forceRefresh,
    });
    if (seq !== state.searchSeq || !state.trigger || !state.editor || state.editor.isConnected === false) return;
    state.loading = false;
    if (!res || res.ok === false) {
      closePopup(0);
      return;
    }
    state.folders = Array.isArray(res.folders) ? res.folders : [];
    state.scope = res.scope || 'none';
    state.mode = res.mode || (state.scope === 'mcp' ? 'mcp' : 'files');
    state.mcpCount = Number.isFinite(Number(res.mcpCount)) ? Number(res.mcpCount) : 0;
    state.lineSuffix = typeof res.lineSuffix === 'string'
      ? res.lineSuffix
      : splitQueryLineSuffix(state.trigger?.query || '').lineSuffix;
    const isMcpMode = state.mode === 'mcp' || state.scope === 'mcp';
    if (!isMcpMode && state.folders.length === 0) {
      closePopup(0);
      return;
    }
    state.items = Array.isArray(res.files) ? res.files : [];
    state.activeIndex = 0;
    state.open = true;
    setNativeSuppressed(true);
    renderPopup();
  } catch (err) {
    if (seq !== state.searchSeq || !state.open) return;
    state.loading = false;
    state.error = err?.message || String(err);
    state.items = [];
    renderPopup();
  }
}

function evaluateCaret(immediate = false) {
  const editor = findChatEditor(document.activeElement);
  if (!editor) {
    state.bypassedTrigger = null;
    if (state.open || state.trigger || state.editor) closePopup(0);
    return;
  }
  const trig = getTriggerAtCaret(editor);
  if (!trig) {
    state.bypassedTrigger = null;
    if (state.open || state.trigger || state.editor) closePopup(0);
    return;
  }
  if (state.bypassedTrigger && state.bypassedTrigger.node?.isConnected === false) {
    state.bypassedTrigger = null;
  }
  if (isSameTrigger(trig, state.bypassedTrigger)) {
    if (state.open || state.trigger || state.editor) closePopup(0, {preserveBypass: true});
    return;
  }
  state.bypassedTrigger = null;
  const wasTracking = Boolean(state.trigger);
  const queryChanged = !state.trigger || state.trigger.query !== trig.query;
  state.editor = editor;
  state.trigger = trig;

  if (!wasTracking || queryChanged) {
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
    }
    if (immediate || !wasTracking) {
      triggerSearch(false);
    } else {
      state.debounceTimer = setTimeout(() => {
        state.debounceTimer = null;
        triggerSearch(false);
      }, DEBOUNCE_MS);
    }
  } else if (state.open) {
    positionPopup();
  }
}

function onInput() {
  evaluateCaret(false);
}

function onKeyUp(ev) {
  if (
    ev.key === 'ArrowUp' ||
    ev.key === 'ArrowDown' ||
    ev.key === 'PageUp' ||
    ev.key === 'PageDown' ||
    ev.key === 'Enter' ||
    ev.key === 'Tab' ||
    ev.key === 'Escape' ||
    (ev.ctrlKey && !ev.altKey && !ev.metaKey && (ev.key === 'n' || ev.key === 'p' || ev.key === 'N' || ev.key === 'P'))
  ) {
    return;
  }
  evaluateCaret(false);
}

function onKeyDown(ev) {
  if (!state.open) return;
  if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    bypassCurrentTrigger();
    return;
  }
  if (state.items.length === 0) return;
  const isCtrlN = ev.ctrlKey && !ev.altKey && !ev.metaKey && !ev.shiftKey && ev.key.toLowerCase() === 'n';
  const isCtrlP = ev.ctrlKey && !ev.altKey && !ev.metaKey && !ev.shiftKey && ev.key.toLowerCase() === 'p';
  if (ev.key === 'ArrowDown' || isCtrlN) {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    state.activeIndex = (state.activeIndex + 1) % state.items.length;
    const listEl = popupEl.querySelector('.gdu-fm-list');
    if (listEl) {
      updateActiveRow(listEl);
      scrollActiveRowIntoView(listEl);
    }
    return;
  }
  if (ev.key === 'ArrowUp' || isCtrlP) {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    state.activeIndex = (state.activeIndex - 1 + state.items.length) % state.items.length;
    const listEl = popupEl.querySelector('.gdu-fm-list');
    if (listEl) {
      updateActiveRow(listEl);
      scrollActiveRowIntoView(listEl);
    }
    return;
  }
  if (ev.key === 'PageDown' || ev.key === 'PageUp') {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    const delta = ev.key === 'PageDown' ? 6 : -6;
    state.activeIndex = Math.max(0, Math.min(state.items.length - 1, state.activeIndex + delta));
    const listEl = popupEl.querySelector('.gdu-fm-list');
    if (listEl) {
      updateActiveRow(listEl);
      scrollActiveRowIntoView(listEl);
    }
    return;
  }
  if (ev.key === 'Tab' && !ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    const chosen = state.items[state.activeIndex];
    if (chosen) {
      const isDir = chosen.isDir === true || chosen.type === 'dir';
      insertSelectedItem(chosen, {drillDir: isDir});
    }
    return;
  }
  if (ev.key === 'Enter' && !ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    const chosen = state.items[state.activeIndex];
    if (chosen) insertSelectedItem(chosen, {drillDir: false});
  }
}

function onMouseDown(ev) {
  if (!state.open) {
    if (state.editor || state.bypassedTrigger) {
      const clickedEditor = ev?.target ? findChatEditor(ev.target) : null;
      if (!clickedEditor || state.bypassedTrigger?.node?.isConnected === false) {
        state.editor = null;
        state.bypassedTrigger = null;
      }
    }
    return;
  }
  if (popupEl.contains(ev.target)) return;
  if (state.editor && state.editor.contains(ev.target)) {
    setTimeout(() => evaluateCaret(false), 0);
    return;
  }
  closePopup();
}

function onResizeOrScroll() {
  if (state.open) positionPopup();
}

function onRouteChange() {
  closePopup(0);
}

document.addEventListener('input', onInput, true);
document.addEventListener('keyup', onKeyUp, true);
document.addEventListener('keydown', onKeyDown, true);
document.addEventListener('mousedown', onMouseDown, true);
window.addEventListener('resize', onResizeOrScroll, true);
window.addEventListener('scroll', onResizeOrScroll, true);
const unsubRoute = geminiUserscript.onRouteChange(onRouteChange);

geminiUserscript.onCleanup(() => {
  closePopup(0);
  document.removeEventListener('input', onInput, true);
  document.removeEventListener('keyup', onKeyUp, true);
  document.removeEventListener('keydown', onKeyDown, true);
  document.removeEventListener('mousedown', onMouseDown, true);
  window.removeEventListener('resize', onResizeOrScroll, true);
  window.removeEventListener('scroll', onResizeOrScroll, true);
  unsubRoute();
  if (popupEl && popupEl.parentNode) popupEl.parentNode.removeChild(popupEl);
  if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
});
