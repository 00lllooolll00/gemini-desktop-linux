// @name Workspace & Chat Folders
// @name:zh-CN 项目文件夹与对话分组
// @name:zh-TW 專案資料夾與對話分組
// @description Organize conversations in the sidebar by connected local project folders (with one-click new chat auto-attaching the folder) and custom virtual folders, similar to Kettu workspaces.
// @description:zh-CN 在左侧边栏按已挂载的本地项目文件夹与自定义虚拟分组管理对话（类似 Kettu 工作区）：支持点击文件夹 + 一键新建并自动绑定该目录、本地标题缓存与分组归类。
// @description:zh-TW 在左側邊欄依已掛載的本機專案資料夾與自訂虛擬分組管理對話（類似 Kettu 工作區）：支援點擊資料夾 + 一鍵新建並自動綁定該目錄、本機標題快取與分組歸類。
// @target main

const STYLE_ID = 'gdu-chat-folders-style';
const ROOT_ID = 'gdu-chat-folders-root';
const POPOVER_ID = 'gdu-chat-folders-popover';
const MODAL_ID = 'gdu-chat-folders-modal';
const CHAT_ID_RE = /\/(?:u\/\d+\/)?app\/([a-zA-Z0-9_-]{4,128})(?:[/?#]|$)/;

const I18N = {
  section_title: {
    zh_CN: '文件夹',
    zh_TW: '資料夾',
    en: 'Folders',
  },
  group_local: {
    zh_CN: '项目文件夹',
    zh_TW: '專案資料夾',
    en: 'Workspaces',
  },
  group_virtual: {
    zh_CN: '自定义分组',
    zh_TW: '自訂分組',
    en: 'Custom groups',
  },
  btn_search: {
    zh_CN: '搜索文件夹或对话',
    zh_TW: '搜尋資料夾或對話',
    en: 'Filter folders or chats',
  },
  btn_add_local: {
    zh_CN: '挂载本地项目文件夹',
    zh_TW: '掛載本機專案資料夾',
    en: 'Mount local project folder',
  },
  btn_add_virtual: {
    zh_CN: '新建自定义分组',
    zh_TW: '新建自訂分組',
    en: 'New custom group',
  },
  btn_assign_current: {
    zh_CN: '将当前对话归类到分组',
    zh_TW: '將目前對話歸類到分組',
    en: 'Assign current chat to groups',
  },
  btn_new_chat_in_folder: {
    zh_CN: '在此文件夹新建任务对话',
    zh_TW: '在此資料夾新建任務對話',
    en: 'New Tasks chat in this folder',
  },
  btn_add_current_to_group: {
    zh_CN: '将当前对话加入此分组',
    zh_TW: '將目前對話加入此分組',
    en: 'Add current chat to this group',
  },
  btn_more: {
    zh_CN: '更多操作',
    zh_TW: '更多操作',
    en: 'More actions',
  },
  btn_remove_from_group: {
    zh_CN: '从分组移除',
    zh_TW: '從分組移除',
    en: 'Remove from group',
  },
  search_placeholder: {
    zh_CN: '筛选文件夹或对话…',
    zh_TW: '篩選資料夾或對話…',
    en: 'Filter folders or chats…',
  },
  empty_folder_chats: {
    zh_CN: '暂无对话，点 + 新建',
    zh_TW: '尚無對話，點 + 新建',
    en: 'No chats yet, click + to start',
  },
  empty_virtual_chats: {
    zh_CN: '暂无对话，可在对话页点 + 加入',
    zh_TW: '尚無對話，可在對話頁點 + 加入',
    en: 'Empty group — click + inside a chat',
  },
  empty_all: {
    zh_CN: '尚未挂载项目文件夹，点击上方按钮添加目录或新建分组。',
    zh_TW: '尚未掛載專案資料夾，點擊上方按鈕新增目錄或新建分組。',
    en: 'No folders yet. Mount a local folder or create a custom group above.',
  },
  empty_search: {
    zh_CN: '没有匹配的文件夹或对话',
    zh_TW: '沒有符合的資料夾或對話',
    en: 'No matching folders or chats',
  },
  bridge_unavailable: {
    zh_CN: '文件夹桥接未就绪，请重新构建并重启 Gemini Desktop。',
    zh_TW: '資料夾橋接未就緒，請重新建置並重啟 Gemini Desktop。',
    en: 'Folder bridge unavailable. Rebuild and restart Gemini Desktop.',
  },
  hidden_toggle_show: {
    zh_CN: '显示已隐藏 ($1)',
    zh_TW: '顯示已隱藏 ($1)',
    en: 'Show hidden ($1)',
  },
  hidden_toggle_hide: {
    zh_CN: '收起已隐藏 ($1)',
    zh_TW: '收起已隱藏 ($1)',
    en: 'Hide hidden ($1)',
  },
  menu_pin: {
    zh_CN: '置顶',
    zh_TW: '置頂',
    en: 'Pin',
  },
  menu_unpin: {
    zh_CN: '取消置顶',
    zh_TW: '取消置頂',
    en: 'Unpin',
  },
  menu_rename: {
    zh_CN: '重命名',
    zh_TW: '重新命名',
    en: 'Rename',
  },
  menu_set_alias: {
    zh_CN: '设置显示名称',
    zh_TW: '設定顯示名稱',
    en: 'Set display alias',
  },
  menu_open_dir: {
    zh_CN: '在文件管理器中打开',
    zh_TW: '在檔案管理員中開啟',
    en: 'Open in file manager',
  },
  menu_hide_local: {
    zh_CN: '隐藏此目录',
    zh_TW: '隱藏此目錄',
    en: 'Hide folder',
  },
  menu_unhide_local: {
    zh_CN: '取消隐藏',
    zh_TW: '取消隱藏',
    en: 'Unhide folder',
  },
  menu_manage_chats: {
    zh_CN: '批量添加/管理对话…',
    zh_TW: '批次加入/管理對話…',
    en: 'Manage chats in group…',
  },
  menu_delete_group: {
    zh_CN: '删除分组',
    zh_TW: '刪除分組',
    en: 'Delete group',
  },
  menu_confirm_delete: {
    zh_CN: '再次点击确认删除',
    zh_TW: '再次點擊確認刪除',
    en: 'Click again to confirm delete',
  },
  modal_new_group_title: {
    zh_CN: '新建自定义分组',
    zh_TW: '新建自訂分組',
    en: 'New custom group',
  },
  modal_rename_group_title: {
    zh_CN: '重命名分组',
    zh_TW: '重新命名分組',
    en: 'Rename group',
  },
  modal_alias_title: {
    zh_CN: '设置文件夹显示名称',
    zh_TW: '設定資料夾顯示名稱',
    en: 'Set folder display name',
  },
  modal_alias_hint: {
    zh_CN: '留空将恢复默认目录名',
    zh_TW: '留空將恢復預設目錄名',
    en: 'Leave blank to restore folder name',
  },
  modal_group_placeholder: {
    zh_CN: '输入分组名称…',
    zh_TW: '輸入分組名稱…',
    en: 'Enter group name…',
  },
  modal_assign_title: {
    zh_CN: '归类当前对话',
    zh_TW: '歸類目前對話',
    en: 'Assign current chat',
  },
  modal_assign_empty: {
    zh_CN: '还没有自定义分组，可以在下方直接新建。',
    zh_TW: '還沒有自訂分組，可以在下方直接新建。',
    en: 'No custom groups yet. Create one below.',
  },
  modal_manage_title: {
    zh_CN: '管理「$1」中的对话',
    zh_TW: '管理「$1」中的對話',
    en: 'Manage chats in "$1"',
  },
  modal_manage_filter: {
    zh_CN: '搜索已记录的对话…',
    zh_TW: '搜尋已記錄的對話…',
    en: 'Filter known chats…',
  },
  modal_manage_empty: {
    zh_CN: '暂未发现可选对话，请展开下方近期对话列表后再试。',
    zh_TW: '暫未發現可選對話，請展開下方近期對話列表後再試。',
    en: 'No known chats found yet. Expand Recent chats below to index them.',
  },
  modal_quick_create_placeholder: {
    zh_CN: '新建分组并加入…',
    zh_TW: '新建分組並加入…',
    en: 'Create & add group…',
  },
  btn_cancel: {
    zh_CN: '取消',
    zh_TW: '取消',
    en: 'Cancel',
  },
  btn_confirm: {
    zh_CN: '确定',
    zh_TW: '確定',
    en: 'Confirm',
  },
  btn_create: {
    zh_CN: '创建',
    zh_TW: '建立',
    en: 'Create',
  },
  btn_done: {
    zh_CN: '完成',
    zh_TW: '完成',
    en: 'Done',
  },
  toast_draft_ready: {
    zh_CN: '已为新对话预选：$1',
    zh_TW: '已為新對話預選：$1',
    en: 'Pre-selected folder: $1',
  },
  toast_draft_failed: {
    zh_CN: '预选目录失败：$1',
    zh_TW: '預選目錄失敗：$1',
    en: 'Failed to select folder: $1',
  },
  toast_added_to_group: {
    zh_CN: '已加入分组「$1」',
    zh_TW: '已加入分組「$1」',
    en: 'Added to "$1"',
  },
  toast_already_in_group: {
    zh_CN: '当前对话已在分组「$1」中',
    zh_TW: '目前對話已在分組「$1」中',
    en: 'Already in "$1"',
  },
  toast_open_chat_first: {
    zh_CN: '请先打开一个对话再归类到分组',
    zh_TW: '請先開啟一個對話再歸類到分組',
    en: 'Open a chat first to assign it to a group',
  },
  untitled_chat: {
    zh_CN: '对话 $1',
    zh_TW: '對話 $1',
    en: 'Chat $1',
  },
};

function t(key, ...args) {
  let text = geminiUserscript.t(I18N[key], key);
  for (let i = 0; i < args.length; i++) {
    text = text.replace(`$${i + 1}`, String(args[i]));
  }
  return text;
}

function isDarkTheme() {
  const b = document.body;
  const h = document.documentElement;
  if (b?.classList.contains('dark-theme') || h?.classList.contains('dark-theme')) return true;
  if (b?.classList.contains('light-theme') || h?.classList.contains('light-theme')) return false;
  return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)')?.matches);
}

function extractChatId(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const m = raw.match(CHAT_ID_RE);
  if (!m) return '';
  const id = m[1];
  return id.startsWith('c_') ? id.slice(2) : id;
}

function currentChatId() {
  try {
    return extractChatId(location.pathname || '');
  } catch {
    return '';
  }
}

function baseDirName(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath) return '';
  if (dirPath === '/') return '/';
  const cleaned = dirPath.replace(/\/+$/, '');
  const idx = cleaned.lastIndexOf('/');
  return idx >= 0 ? cleaned.slice(idx + 1) || '/' : cleaned;
}

function isTmpFolder(dirPath) {
  return dirPath === '/tmp' || dirPath === '/var/tmp';
}

function makeSvgIcon(pathD, size = 15, extraClass = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 -960 960 960');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  if (extraClass) svg.setAttribute('class', extraClass);
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', pathD);
  svg.appendChild(p);
  return svg;
}

const ICONS = {
  chevronRight: 'M504-480 320-664l56-56 240 240-240 240-56-56 184-184Z',
  chevronDown: 'M480-344 240-584l56-56 184 184 184-184 56 56-240 240Z',
  folder: 'M160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h240l80 80h320q33 0 56.5 23.5T880-640v400q0 33-23.5 56.5T800-160H160Zm0-80h640v-400H447l-80-80H160v480Zm0 0v-480 480Z',
  folderOpen: 'M160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h240l80 80h320q33 0 56.5 23.5T880-640H447l-80-80H160v480l96-320h684L837-217q-8 26-29.5 41.5T760-160H160Zm84-80h516l72-240H316l-72 240Zm0 0 72-240-72 240Zm-84-400v-80 80Z',
  folderAdd: 'M560-320h80v-80h80v-80h-80v-80h-80v80h-80v80h80v80ZM160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h240l80 80h320q33 0 56.5 23.5T880-640v400q0 33-23.5 56.5T800-160H160Zm0-80h640v-400H447l-80-80H160v480Zm0 0v-480 480Z',
  tagGroup: 'M160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h440q19 0 36 8.5t28 23.5l216 288-216 288q-11 15-28 23.5t-36 8.5H160Zm0-80h440l180-240-180-240H160v480Zm220-240Z',
  plus: 'M440-440H200v-80h240v-240h80v240h240v80H520v240h-80v-240Z',
  more: 'M240-400q-33 0-56.5-23.5T160-480q0-33 23.5-56.5T240-560q33 0 56.5 23.5T320-480q0 33-23.5 56.5T240-400Zm240 0q-33 0-56.5-23.5T400-480q0-33 23.5-56.5T480-560q33 0 56.5 23.5T560-480q0 33-23.5 56.5T480-400Zm240 0q-33 0-56.5-23.5T640-480q0-33 23.5-56.5T720-560q33 0 56.5 23.5T800-480q0 33-23.5 56.5T720-400Z',
  search: 'M784-120 532-372q-30 24-69 38t-83 14q-109 0-184.5-75.5T120-580q0-109 75.5-184.5T380-840q109 0 184.5 75.5T640-580q0 44-14 83t-38 69l252 252-56 56ZM380-400q75 0 127.5-52.5T560-580q0-75-52.5-127.5T380-760q-75 0-127.5 52.5T200-580q0 75 52.5 127.5T380-400Z',
  pin: 'm640-480 80 80v80H520v240l-40 40-40-40v-240H240v-80l80-80v-280h-40v-80h400v80h-40v280Zm-286 0h252l-46-46v-314H400v314l-46 46Zm126 0Z',
  chat: 'M240-400h320v-80H240v80Zm0-120h480v-80H240v80Zm0-120h480v-80H240v80ZM80-80v-720q0-33 23.5-56.5T160-880h640q33 0 56.5 23.5T880-800v480q0 33-23.5 56.5T800-240H240L80-80Zm126-240h594v-480H160v525l46-45Zm-46 0v-480 480Z',
  close: 'm256-200-56-56 224-224-224-224 56-56 224 224 224-224 56 56-224 224 224 224-56 56-224-224-224 224Z',
  bookmarkAdd: 'M200-120v-640q0-33 23.5-56.5T280-840h240v80H280v518l200-86 200 86v-278h80v400L480-240 200-120Zm80-640h240-240Zm400 160v-80h-80v-80h80v-80h80v80h80v80h-80v80h-80Z',
};

const CSS = `
#${ROOT_ID} {
  --gcf-text: #1f1f1f;
  --gcf-muted: #5f6368;
  --gcf-hover: rgba(31, 31, 31, 0.08);
  --gcf-active-bg: #d3e3fd;
  --gcf-active-text: #041e49;
  --gcf-accent: #0b57d0;
  --gcf-border: rgba(31, 31, 31, 0.12);
  --gcf-input-bg: rgba(31, 31, 31, 0.06);
  --gcf-badge-bg: rgba(31, 31, 31, 0.09);
  --gcf-surface: #ffffff;
  font-family: "Google Sans", "Segoe UI", Roboto, system-ui, -apple-system, sans-serif;
  font-size: 13px;
  line-height: 1.35;
  color: var(--gcf-text);
  padding: 2px 8px 6px 8px;
  box-sizing: border-box;
  user-select: none;
  width: 100%;
}
#${ROOT_ID}.gcf-dark,
#${POPOVER_ID}.gcf-dark,
#${MODAL_ID}.gcf-dark {
  --gcf-text: #e3e3e3;
  --gcf-muted: #9aa0a6;
  --gcf-hover: rgba(255, 255, 255, 0.08);
  --gcf-active-bg: #004a77;
  --gcf-active-text: #c2e7ff;
  --gcf-accent: #a8c7fa;
  --gcf-border: rgba(255, 255, 255, 0.12);
  --gcf-input-bg: rgba(255, 255, 255, 0.08);
  --gcf-badge-bg: rgba(255, 255, 255, 0.1);
  --gcf-surface: #282a2c;
}
#${ROOT_ID}.gcf-compact-hidden {
  display: none !important;
}
#${ROOT_ID} .gcf-section-hdr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  height: 32px;
  padding: 0 4px 0 6px;
  border-radius: 10px;
}
#${ROOT_ID} .gcf-section-toggle {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-width: 0;
  border: 0;
  background: transparent;
  color: var(--gcf-muted);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  padding: 4px 2px;
  text-align: left;
}
#${ROOT_ID} .gcf-section-toggle:hover {
  color: var(--gcf-text);
}
#${ROOT_ID} .gcf-section-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
#${ROOT_ID} .gcf-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: 9999px;
  background: transparent;
  color: var(--gcf-muted);
  cursor: pointer;
  padding: 0;
  transition: background-color 120ms ease, color 120ms ease;
}
#${ROOT_ID} .gcf-icon-btn:hover,
#${ROOT_ID} .gcf-icon-btn.gcf-on {
  background: var(--gcf-hover);
  color: var(--gcf-text);
}
#${ROOT_ID} .gcf-icon-btn.gcf-accent:hover {
  color: var(--gcf-accent);
}
#${ROOT_ID} .gcf-search-wrap {
  padding: 2px 4px 6px 4px;
}
#${ROOT_ID} .gcf-search-input {
  width: 100%;
  box-sizing: border-box;
  height: 28px;
  padding: 0 10px;
  border-radius: 9999px;
  border: 1px solid var(--gcf-border);
  background: var(--gcf-input-bg);
  color: var(--gcf-text);
  font-size: 12px;
  outline: none;
}
#${ROOT_ID} .gcf-search-input:focus {
  border-color: var(--gcf-accent);
}
#${ROOT_ID} .gcf-sublabel {
  font-size: 11px;
  font-weight: 500;
  color: var(--gcf-muted);
  padding: 6px 8px 2px 8px;
  letter-spacing: 0.02em;
}
#${ROOT_ID} .gcf-folder-block {
  margin: 1px 0;
}
#${ROOT_ID} .gcf-folder-row {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 32px;
  padding: 0 4px 0 6px;
  border-radius: 9999px;
  cursor: pointer;
  color: var(--gcf-text);
  transition: background-color 120ms ease;
}
#${ROOT_ID} .gcf-folder-row:hover {
  background: var(--gcf-hover);
}
#${ROOT_ID} .gcf-folder-row.gcf-hidden-item {
  opacity: 0.6;
}
#${ROOT_ID} .gcf-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  color: var(--gcf-muted);
}
#${ROOT_ID} .gcf-folder-ico {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  color: var(--gcf-muted);
}
#${ROOT_ID} .gcf-folder-row.gcf-pinned .gcf-folder-ico {
  color: var(--gcf-accent);
}
#${ROOT_ID} .gcf-folder-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 500;
}
#${ROOT_ID} .gcf-count {
  font-size: 11px;
  color: var(--gcf-muted);
  background: var(--gcf-badge-bg);
  border-radius: 9999px;
  padding: 0 6px;
  height: 18px;
  line-height: 18px;
  flex-shrink: 0;
}
#${ROOT_ID} .gcf-row-actions {
  display: none;
  align-items: center;
  gap: 1px;
  flex-shrink: 0;
}
#${ROOT_ID} .gcf-folder-row:hover .gcf-row-actions,
#${ROOT_ID} .gcf-folder-row:focus-within .gcf-row-actions,
#${ROOT_ID} .gcf-chat-row:hover .gcf-row-actions,
#${ROOT_ID} .gcf-chat-row:focus-within .gcf-row-actions {
  display: flex;
}
#${ROOT_ID} .gcf-folder-row:hover .gcf-count {
  display: none;
}
#${ROOT_ID} .gcf-chat-list {
  margin: 1px 0 4px 14px;
  padding-left: 8px;
  border-left: 1px solid var(--gcf-border);
  display: flex;
  flex-direction: column;
  gap: 1px;
}
#${ROOT_ID} .gcf-chat-row {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 4px 0 8px;
  border-radius: 9999px;
  cursor: pointer;
  color: var(--gcf-text);
  transition: background-color 120ms ease;
}
#${ROOT_ID} .gcf-chat-row:hover {
  background: var(--gcf-hover);
}
#${ROOT_ID} .gcf-chat-row.gcf-active {
  background: var(--gcf-active-bg);
  color: var(--gcf-active-text);
  font-weight: 500;
}
#${ROOT_ID} .gcf-chat-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
}
#${ROOT_ID} .gcf-empty {
  font-size: 12px;
  color: var(--gcf-muted);
  padding: 4px 10px 6px 10px;
}
#${ROOT_ID} .gcf-footer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 6px 2px 6px;
}
#${ROOT_ID} .gcf-text-btn {
  border: 0;
  background: transparent;
  color: var(--gcf-muted);
  font-size: 11.5px;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 8px;
}
#${ROOT_ID} .gcf-text-btn:hover {
  background: var(--gcf-hover);
  color: var(--gcf-text);
}
#${ROOT_ID} .gcf-divider {
  height: 1px;
  background: var(--gcf-border);
  margin: 6px 6px 2px 6px;
}
#${ROOT_ID} .gcf-toast {
  margin: 4px 4px 2px 4px;
  padding: 5px 10px;
  border-radius: 8px;
  font-size: 11.5px;
  background: var(--gcf-active-bg);
  color: var(--gcf-active-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${POPOVER_ID} {
  --gcf-text: #1f1f1f;
  --gcf-muted: #5f6368;
  --gcf-hover: rgba(31, 31, 31, 0.08);
  --gcf-border: rgba(31, 31, 31, 0.14);
  --gcf-surface: #ffffff;
  --gcf-danger: #d93025;
  position: fixed;
  z-index: 2147483200;
  min-width: 176px;
  max-width: 240px;
  padding: 4px;
  border-radius: 12px;
  background: var(--gcf-surface);
  color: var(--gcf-text);
  border: 1px solid var(--gcf-border);
  box-shadow: 0 8px 26px rgba(0, 0, 0, 0.28);
  font-family: "Google Sans", "Segoe UI", Roboto, system-ui, -apple-system, sans-serif;
  font-size: 12.5px;
  display: none;
  flex-direction: column;
  gap: 2px;
}
#${POPOVER_ID}.gcf-dark {
  --gcf-danger: #f28b82;
}
#${POPOVER_ID} .gcf-menu-item {
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  padding: 7px 10px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 12.5px;
  line-height: 1.3;
}
#${POPOVER_ID} .gcf-menu-item:hover {
  background: var(--gcf-hover);
}
#${POPOVER_ID} .gcf-menu-item.gcf-danger {
  color: var(--gcf-danger);
}
#${POPOVER_ID} .gcf-menu-path {
  padding: 5px 10px 4px 10px;
  font-size: 11px;
  color: var(--gcf-muted);
  word-break: break-all;
  border-bottom: 1px solid var(--gcf-border);
  margin-bottom: 2px;
}
#${MODAL_ID} {
  --gcf-text: #1f1f1f;
  --gcf-muted: #5f6368;
  --gcf-hover: rgba(31, 31, 31, 0.08);
  --gcf-accent: #0b57d0;
  --gcf-border: rgba(31, 31, 31, 0.16);
  --gcf-input-bg: rgba(31, 31, 31, 0.05);
  --gcf-surface: #ffffff;
  position: fixed;
  inset: 0;
  z-index: 2147483300;
  background: rgba(0, 0, 0, 0.48);
  display: none;
  align-items: center;
  justify-content: center;
  font-family: "Google Sans", "Segoe UI", Roboto, system-ui, -apple-system, sans-serif;
}
#${MODAL_ID} .gcf-dialog {
  width: min(380px, calc(100vw - 32px));
  max-height: min(520px, calc(100vh - 48px));
  display: flex;
  flex-direction: column;
  background: var(--gcf-surface);
  color: var(--gcf-text);
  border: 1px solid var(--gcf-border);
  border-radius: 16px;
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.42);
  padding: 16px 18px;
  box-sizing: border-box;
  gap: 10px;
}
#${MODAL_ID} .gcf-dialog-title {
  font-size: 15px;
  font-weight: 600;
  margin: 0;
}
#${MODAL_ID} .gcf-dialog-hint {
  font-size: 12px;
  color: var(--gcf-muted);
}
#${MODAL_ID} .gcf-dialog-input {
  width: 100%;
  box-sizing: border-box;
  height: 34px;
  padding: 0 12px;
  border-radius: 10px;
  border: 1px solid var(--gcf-border);
  background: var(--gcf-input-bg);
  color: var(--gcf-text);
  font-size: 13px;
  outline: none;
}
#${MODAL_ID} .gcf-dialog-input:focus {
  border-color: var(--gcf-accent);
}
#${MODAL_ID} .gcf-check-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  max-height: 260px;
  padding-right: 2px;
}
#${MODAL_ID} .gcf-check-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 13px;
}
#${MODAL_ID} .gcf-check-row:hover {
  background: var(--gcf-hover);
}
#${MODAL_ID} .gcf-check-row input[type="checkbox"] {
  accent-color: var(--gcf-accent);
  width: 15px;
  height: 15px;
  margin: 0;
  flex-shrink: 0;
}
#${MODAL_ID} .gcf-check-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${MODAL_ID} .gcf-quick-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
#${MODAL_ID} .gcf-dialog-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
#${MODAL_ID} .gcf-btn {
  border: 1px solid var(--gcf-border);
  background: transparent;
  color: var(--gcf-text);
  border-radius: 9999px;
  padding: 6px 14px;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}
#${MODAL_ID} .gcf-btn:hover {
  background: var(--gcf-hover);
}
#${MODAL_ID} .gcf-btn.gcf-btn-primary {
  background: var(--gcf-accent);
  color: #062e6f;
  border-color: transparent;
}
#${MODAL_ID}:not(.gcf-dark) .gcf-btn.gcf-btn-primary {
  color: #ffffff;
}
`;

let disposed = false;
let styleEl = null;
let rootEl = null;
let popoverEl = null;
let modalEl = null;
let domObserver = null;
let resizeObserver = null;
let scanTimer = null;
let renderTimer = null;
let toastTimer = null;
let hrefPollTimer = null;
let lastHref = '';
let lastObservedSidenav = null;

const pendingTimers = new Set();
const unsubscribers = [];

const state = {
  loaded: false,
  bridgeAvailable: Boolean(window.geminiLinuxFolders && typeof window.geminiLinuxFolders.getState === 'function'),
  mounted: [],
  byChat: {},
  prefs: {
    sectionCollapsed: false,
    nativeSectionCollapsed: false,
    pinnedLocal: [],
    hiddenLocal: [],
    collapsed: {},
    aliases: {},
    virtualFolders: [],
    chatIndex: {},
  },
  domChats: new Map(), // bareChatId -> { chatId, title, href, order }
  searchOpen: false,
  searchQuery: '',
  showHidden: false,
  toastText: '',
  confirmDeleteGroupId: '',
};

function trackTimeout(fn, delayMs) {
  if (disposed) return null;
  const id = setTimeout(() => {
    pendingTimers.delete(id);
    if (!disposed) fn();
  }, delayMs);
  pendingTimers.add(id);
  return id;
}

function clearTrackedTimeout(id) {
  if (!id) return;
  clearTimeout(id);
  pendingTimers.delete(id);
}

function showToast(text, durationMs = 2600) {
  state.toastText = String(text || '');
  clearTrackedTimeout(toastTimer);
  toastTimer = null;
  scheduleRender(0);
  if (state.toastText) {
    toastTimer = trackTimeout(() => {
      toastTimer = null;
      state.toastText = '';
      scheduleRender(0);
    }, durationMs);
  }
}

function ensureStyleAndOverlays() {
  if (!styleEl || !styleEl.isConnected) {
    const existing = document.getElementById(STYLE_ID);
    if (existing) existing.remove();
    styleEl = document.createElement('style');
    styleEl.id = STYLE_ID;
    styleEl.textContent = CSS;
    (document.head || document.documentElement).appendChild(styleEl);
  }
  if (!popoverEl || !popoverEl.isConnected) {
    const existing = document.getElementById(POPOVER_ID);
    if (existing) existing.remove();
    popoverEl = document.createElement('div');
    popoverEl.id = POPOVER_ID;
    popoverEl.setAttribute('role', 'menu');
    document.body?.appendChild(popoverEl);
  }
  if (!modalEl || !modalEl.isConnected) {
    const existing = document.getElementById(MODAL_ID);
    if (existing) existing.remove();
    modalEl = document.createElement('div');
    modalEl.id = MODAL_ID;
    modalEl.addEventListener('click', ev => {
      if (ev.target === modalEl) closeModal();
    });
    document.body?.appendChild(modalEl);
  }
}

function closePopover() {
  state.confirmDeleteGroupId = '';
  if (popoverEl) {
    popoverEl.style.display = 'none';
    popoverEl.textContent = '';
  }
}

function closeModal() {
  if (modalEl) {
    modalEl.style.display = 'none';
    modalEl.textContent = '';
  }
}

function syncThemeClasses() {
  const dark = isDarkTheme();
  rootEl?.classList.toggle('gcf-dark', dark);
  popoverEl?.classList.toggle('gcf-dark', dark);
  modalEl?.classList.toggle('gcf-dark', dark);
}

function updateCompactVisibility() {
  if (!rootEl) return;
  const sidenav = document.querySelector('bard-sidenav');
  if (!sidenav) {
    rootEl.classList.remove('gcf-compact-hidden');
    return;
  }
  const rect = sidenav.getBoundingClientRect?.();
  const tooNarrow = rect && rect.width > 0 && rect.width < 150;
  const explicitlyClosed = sidenav.classList.contains('sidenav-closed') ||
    (sidenav.className.includes('sidenav') && !sidenav.classList.contains('sidenav-open') && tooNarrow);
  rootEl.classList.toggle('gcf-compact-hidden', Boolean(tooNarrow || explicitlyClosed));
}

function findMountTarget() {
  const chatsSection = document.querySelector('side-navigation-content expandable-section[data-test-id="chats-expandable-section"]');
  if (chatsSection && chatsSection.parentElement) {
    return {parent: chatsSection.parentElement, before: chatsSection};
  }
  const convList = document.querySelector('side-navigation-content conversations-list, conversations-list[data-test-id="all-conversations"]');
  if (convList) {
    const exp = convList.closest('expandable-section');
    if (exp && exp.parentElement) {
      return {parent: exp.parentElement, before: exp};
    }
    if (convList.parentElement) {
      return {parent: convList.parentElement, before: convList};
    }
  }
  const scroller = document.querySelector('side-navigation-content infinite-scroller');
  if (scroller) {
    return {parent: scroller, before: scroller.lastElementChild || null};
  }
  return null;
}

function ensureMounted() {
  const target = findMountTarget();
  if (!target) return false;

  ensureStyleAndOverlays();

  if (!rootEl) {
    rootEl = document.createElement('div');
    rootEl.id = ROOT_ID;
  }

  if (rootEl.parentElement !== target.parent || (target.before && rootEl.nextElementSibling !== target.before)) {
    try {
      if (target.before && target.before.parentElement === target.parent) {
        target.parent.insertBefore(rootEl, target.before);
      } else {
        target.parent.appendChild(rootEl);
      }
    } catch {
      return false;
    }
  }

  const sidenav = document.querySelector('bard-sidenav');
  if (sidenav && sidenav !== lastObservedSidenav && typeof ResizeObserver === 'function') {
    if (resizeObserver) resizeObserver.disconnect();
    resizeObserver = new ResizeObserver(() => updateCompactVisibility());
    resizeObserver.observe(sidenav);
    lastObservedSidenav = sidenav;
  }

  syncThemeClasses();
  updateCompactVisibility();
  return true;
}

function scanDomChats() {
  const nextMap = new Map();
  const toSync = [];
  const links = document.querySelectorAll('conversations-list a[href*="/app/"], side-navigation-content a[href*="/app/"]');
  let order = 0;

  for (const a of links) {
    if (rootEl && rootEl.contains(a)) continue;
    const href = a.getAttribute('href') || '';
    const chatId = extractChatId(href);
    if (!chatId || nextMap.has(chatId)) continue;
    const rawLabel = (a.getAttribute('aria-label') || a.textContent || '').replace(/\s+/g, ' ').trim();
    const title = rawLabel || t('untitled_chat', chatId.slice(0, 6));
    const entry = {chatId, title, href, order: order++};
    nextMap.set(chatId, entry);
    toSync.push({chatId, title, href});
  }

  // Also capture current active chat title from document.title if not in sidebar yet
  const activeId = currentChatId();
  if (activeId && !nextMap.has(activeId)) {
    const docTitle = (document.title || '').replace(/\s*[-–—]\s*Google Gemini\s*$/i, '').trim();
    if (docTitle && !/^Google Gemini$/i.test(docTitle)) {
      const href = `/app/${activeId}`;
      nextMap.set(activeId, {chatId: activeId, title: docTitle, href, order: order++});
      toSync.push({chatId: activeId, title: docTitle, href});
    }
  }

  let changed = nextMap.size !== state.domChats.size;
  if (!changed) {
    for (const [cid, item] of nextMap) {
      const prev = state.domChats.get(cid);
      if (!prev || prev.title !== item.title || prev.order !== item.order) {
        changed = true;
        break;
      }
    }
  }
  state.domChats = nextMap;

  if (toSync.length > 0 && window.geminiLinuxFolders?.syncChatIndex) {
    let needsIndexSync = false;
    for (const item of toSync) {
      const cached = state.prefs.chatIndex?.[item.chatId];
      if (!cached || cached.title !== item.title || cached.href !== item.href) {
        needsIndexSync = true;
        state.prefs.chatIndex[item.chatId] = {
          title: item.title,
          href: item.href,
          updatedAt: Date.now(),
        };
      }
    }
    if (needsIndexSync) {
      try {
        window.geminiLinuxFolders.syncChatIndex(toSync);
      } catch {}
    }
  }

  if (changed) {
    scheduleRender(30);
  }
}

async function refreshState() {
  if (disposed || !state.bridgeAvailable) {
    state.loaded = true;
    scheduleRender(0);
    return;
  }
  try {
    const res = await window.geminiLinuxFolders.getState();
    if (disposed) return;
    if (res && res.ok) {
      state.mounted = Array.isArray(res.mounted) ? res.mounted : [];
      state.byChat = res.byChat && typeof res.byChat === 'object' ? res.byChat : {};
      if (res.prefs && typeof res.prefs === 'object') {
        state.prefs = {
          sectionCollapsed: res.prefs.sectionCollapsed === true,
          nativeSectionCollapsed: res.prefs.nativeSectionCollapsed === true,
          pinnedLocal: Array.isArray(res.prefs.pinnedLocal) ? res.prefs.pinnedLocal : [],
          hiddenLocal: Array.isArray(res.prefs.hiddenLocal) ? res.prefs.hiddenLocal : [],
          collapsed: res.prefs.collapsed && typeof res.prefs.collapsed === 'object' ? {...res.prefs.collapsed} : {},
          aliases: res.prefs.aliases && typeof res.prefs.aliases === 'object' ? {...res.prefs.aliases} : {},
          virtualFolders: Array.isArray(res.prefs.virtualFolders) ? res.prefs.virtualFolders : [],
          chatIndex: res.prefs.chatIndex && typeof res.prefs.chatIndex === 'object' ? {...res.prefs.chatIndex} : {},
        };
      }
      state.loaded = true;
      scanDomChats();
      scheduleRender(0);
    }
  } catch (err) {
    geminiUserscript.warn('failed to fetch folders state:', err?.message || err);
  }
}

async function savePrefsPatch(patch) {
  if (!state.bridgeAvailable) return false;
  // Optimistic local merge
  state.prefs = {...state.prefs, ...patch};
  scheduleRender(0);
  try {
    const res = await window.geminiLinuxFolders.saveState(patch);
    if (res && res.ok && res.prefs) {
      state.mounted = Array.isArray(res.mounted) ? res.mounted : state.mounted;
      state.byChat = res.byChat && typeof res.byChat === 'object' ? res.byChat : state.byChat;
      state.prefs = {...state.prefs, ...res.prefs};
      scheduleRender(0);
      return true;
    }
  } catch (err) {
    geminiUserscript.warn('failed to save folders state:', err?.message || err);
  }
  return false;
}

function resolveChatMeta(chatId) {
  const fromDom = state.domChats.get(chatId);
  if (fromDom) {
    return {
      chatId,
      title: fromDom.title,
      href: fromDom.href,
      inDom: true,
      order: fromDom.order,
      updatedAt: state.prefs.chatIndex?.[chatId]?.updatedAt || Date.now(),
    };
  }
  const fromIdx = state.prefs.chatIndex?.[chatId];
  if (fromIdx) {
    return {
      chatId,
      title: fromIdx.title || t('untitled_chat', chatId.slice(0, 6)),
      href: fromIdx.href || `/app/${chatId}`,
      inDom: false,
      order: 100000,
      updatedAt: fromIdx.updatedAt || 0,
    };
  }
  return {
    chatId,
    title: t('untitled_chat', chatId.slice(0, 8)),
    href: `/app/${chatId}`,
    inDom: false,
    order: 200000,
    updatedAt: 0,
  };
}

function sortChatsForFolder(chatIds) {
  const metas = chatIds.map(resolveChatMeta);
  metas.sort((a, b) => {
    if (a.inDom !== b.inDom) return a.inDom ? -1 : 1;
    if (a.inDom && b.inDom) return a.order - b.order;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
  return metas;
}

function getAllKnownChats() {
  const seen = new Set();
  const all = [];
  for (const [cid] of state.domChats) {
    seen.add(cid);
    all.push(resolveChatMeta(cid));
  }
  for (const cid of Object.keys(state.prefs.chatIndex || {})) {
    if (seen.has(cid)) continue;
    seen.add(cid);
    all.push(resolveChatMeta(cid));
  }
  for (const cid of Object.keys(state.byChat || {})) {
    if (seen.has(cid)) continue;
    seen.add(cid);
    all.push(resolveChatMeta(cid));
  }
  all.sort((a, b) => {
    if (a.inDom !== b.inDom) return a.inDom ? -1 : 1;
    if (a.inDom && b.inDom) return a.order - b.order;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
  return all;
}

function buildLocalFolderEntries() {
  const pinnedSet = new Set(state.prefs.pinnedLocal || []);
  const hiddenSet = new Set(state.prefs.hiddenLocal || []);
  const aliases = state.prefs.aliases || {};
  const chatsByDir = new Map();

  for (const dir of state.mounted) {
    chatsByDir.set(dir, []);
  }
  for (const [cid, dirs] of Object.entries(state.byChat || {})) {
    if (!Array.isArray(dirs)) continue;
    for (const dir of dirs) {
      if (!chatsByDir.has(dir)) continue;
      chatsByDir.get(dir).push(cid);
    }
  }

  const entries = [];
  for (const [dirPath, chatIds] of chatsByDir.entries()) {
    const hidden = hiddenSet.has(dirPath);
    const pinned = pinnedSet.has(dirPath);
    const displayName = (typeof aliases[dirPath] === 'string' && aliases[dirPath].trim())
      ? aliases[dirPath].trim()
      : baseDirName(dirPath);
    entries.push({
      key: `local:${dirPath}`,
      dirPath,
      displayName,
      pinned,
      hidden,
      isTmp: isTmpFolder(dirPath),
      chats: sortChatsForFolder(chatIds),
    });
  }

  entries.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.isTmp !== b.isTmp) return a.isTmp ? 1 : -1;
    if (a.chats.length !== b.chats.length) return b.chats.length - a.chats.length;
    return a.displayName.localeCompare(b.displayName);
  });
  return entries;
}

function buildVirtualFolderEntries() {
  const list = Array.isArray(state.prefs.virtualFolders) ? state.prefs.virtualFolders : [];
  const entries = list.map(vf => ({
    key: `virtual:${vf.id}`,
    id: vf.id,
    name: vf.name,
    pinned: vf.pinned === true,
    chats: sortChatsForFolder(Array.isArray(vf.chatIds) ? vf.chatIds : []),
  }));
  entries.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

function openConversation(meta) {
  closePopover();
  if (!meta || !meta.chatId) return;

  // Prefer clicking the native sidebar <a> for seamless Angular SPA navigation
  const links = document.querySelectorAll('conversations-list a[href*="/app/"]');
  for (const a of links) {
    if (rootEl && rootEl.contains(a)) continue;
    if (extractChatId(a.getAttribute('href') || '') === meta.chatId) {
      try {
        a.click();
        return;
      } catch {}
    }
  }

  // Fallback: native openInMainWindow or direct route navigation
  if (typeof window.geminiNative?.openInMainWindow === 'function') {
    try {
      window.geminiNative.openInMainWindow(meta.chatId);
      return;
    } catch {}
  }
  const targetHref = meta.href && meta.href.startsWith('/') ? meta.href : `/app/${meta.chatId}`;
  try {
    location.assign(targetHref);
  } catch {}
}

function triggerNewChatNavigation() {
  // Prefer clicking Gemini's native "New chat" anchor for zero-reload SPA transition
  const candidates = document.querySelectorAll(
    'side-navigation-content a[href="/app"], side-navigation-content a[href$="/app"], [data-test-id="new-chat-button"] a, [data-test-id="new-chat-button"] button, [data-test-id="new-chat-button"]'
  );
  for (const el of candidates) {
    if (rootEl && rootEl.contains(el)) continue;
    try {
      el.click();
      return true;
    } catch {}
  }
  try {
    location.assign('/app');
    return true;
  } catch {
    return false;
  }
}

function ensureTasksModeSelected() {
  const tryClick = () => {
    const toggle = document.querySelector('chat-spark-toggle');
    if (!toggle) return false;
    let seg = toggle.querySelector('gem-segmented-button[data-value="40"]');
    if (!seg) {
      for (const candidate of toggle.querySelectorAll('gem-segmented-button')) {
        if (/^(tasks?|任务|任務)$/i.test((candidate.textContent || '').trim())) {
          seg = candidate;
          break;
        }
      }
    }
    if (!seg) return false;
    const btn = seg.querySelector('button') || seg;
    if (btn.getAttribute?.('aria-pressed') === 'true' || seg.classList?.contains?.('gem-segmented-button-selected')) {
      return true;
    }
    try {
      btn.click();
      return true;
    } catch {
      return false;
    }
  };
  if (!tryClick()) {
    trackTimeout(() => {
      if (!tryClick()) trackTimeout(tryClick, 350);
    }, 180);
  }
}

async function startNewChatInLocalFolder(dirPath, displayName) {
  closePopover();
  if (!window.geminiLinuxFolders?.prepareDraftFolder) {
    showToast(t('bridge_unavailable'));
    return;
  }
  try {
    const res = await window.geminiLinuxFolders.prepareDraftFolder(dirPath);
    if (!res || !res.ok) {
      showToast(t('toast_draft_failed', res?.error || 'unknown'));
      return;
    }
    if (!res.appliedImmediately) {
      triggerNewChatNavigation();
      trackTimeout(ensureTasksModeSelected, 220);
    } else {
      ensureTasksModeSelected();
    }
    showToast(t('toast_draft_ready', displayName || baseDirName(dirPath)));
  } catch (err) {
    showToast(t('toast_draft_failed', err?.message || err));
  }
}

async function mountNewLocalFolder() {
  closePopover();
  if (typeof window.geminiNative?.pickConnectedFolder !== 'function') {
    showToast(t('bridge_unavailable'));
    return;
  }
  try {
    const res = await window.geminiNative.pickConnectedFolder('');
    if (res && !res.canceled) {
      trackTimeout(() => refreshState(), 200);
    }
  } catch (err) {
    geminiUserscript.warn('pickConnectedFolder failed:', err?.message || err);
  }
}

function toggleFolderCollapsed(folderKey, defaultCollapsed = false) {
  const cur = Object.prototype.hasOwnProperty.call(state.prefs.collapsed, folderKey)
    ? state.prefs.collapsed[folderKey]
    : defaultCollapsed;
  const next = {...state.prefs.collapsed, [folderKey]: !cur};
  savePrefsPatch({collapsed: next});
}

function isFolderCollapsed(folderKey, defaultCollapsed = false) {
  if (state.searchQuery.trim()) return false;
  if (Object.prototype.hasOwnProperty.call(state.prefs.collapsed, folderKey)) {
    return state.prefs.collapsed[folderKey] === true;
  }
  return defaultCollapsed;
}

function createVirtualFolder(name, initialChatIds = []) {
  const clean = String(name || '').trim();
  if (!clean) return null;
  const id = `vf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const nextList = [
    ...(state.prefs.virtualFolders || []),
    {id, name: clean, pinned: false, chatIds: [...initialChatIds]},
  ];
  savePrefsPatch({virtualFolders: nextList});
  return id;
}

function addChatToVirtualFolder(groupId, chatId) {
  if (!groupId || !chatId) return;
  const list = (state.prefs.virtualFolders || []).map(vf => {
    if (vf.id !== groupId) return vf;
    const ids = Array.isArray(vf.chatIds) ? [...vf.chatIds] : [];
    if (!ids.includes(chatId)) ids.unshift(chatId);
    return {...vf, chatIds: ids};
  });
  savePrefsPatch({virtualFolders: list});
}

function removeChatFromVirtualFolder(groupId, chatId) {
  if (!groupId || !chatId) return;
  const list = (state.prefs.virtualFolders || []).map(vf => {
    if (vf.id !== groupId) return vf;
    const ids = (Array.isArray(vf.chatIds) ? vf.chatIds : []).filter(x => x !== chatId);
    return {...vf, chatIds: ids};
  });
  savePrefsPatch({virtualFolders: list});
}

function positionPopover(anchorEl) {
  if (!popoverEl || !anchorEl) return;
  syncThemeClasses();
  popoverEl.style.display = 'flex';
  const rect = anchorEl.getBoundingClientRect();
  const popRect = popoverEl.getBoundingClientRect();
  const w = popRect.width || 190;
  const h = popRect.height || 140;
  let left = Math.min(rect.right + 4, window.innerWidth - w - 8);
  if (left < 8) left = Math.max(8, rect.left);
  let top = rect.top;
  if (top + h > window.innerHeight - 8) {
    top = Math.max(8, window.innerHeight - h - 8);
  }
  popoverEl.style.left = `${Math.round(left)}px`;
  popoverEl.style.top = `${Math.round(top)}px`;
}

function openTextModal({title, hint = '', placeholder = '', initialValue = '', submitLabel, onSubmit}) {
  closePopover();
  ensureStyleAndOverlays();
  syncThemeClasses();
  modalEl.textContent = '';

  const dialog = document.createElement('div');
  dialog.className = 'gcf-dialog';

  const h = document.createElement('h3');
  h.className = 'gcf-dialog-title';
  h.textContent = title;
  dialog.appendChild(h);

  if (hint) {
    const hintEl = document.createElement('div');
    hintEl.className = 'gcf-dialog-hint';
    hintEl.textContent = hint;
    dialog.appendChild(hintEl);
  }

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'gcf-dialog-input';
  input.placeholder = placeholder;
  input.value = initialValue;
  dialog.appendChild(input);

  const footer = document.createElement('div');
  footer.className = 'gcf-dialog-footer';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'gcf-btn';
  cancelBtn.textContent = t('btn_cancel');
  cancelBtn.addEventListener('click', () => closeModal());

  const okBtn = document.createElement('button');
  okBtn.type = 'button';
  okBtn.className = 'gcf-btn gcf-btn-primary';
  okBtn.textContent = submitLabel || t('btn_confirm');

  const submit = () => {
    const val = input.value;
    closeModal();
    onSubmit(val);
  };
  okBtn.addEventListener('click', submit);
  input.addEventListener('keydown', ev => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submit();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      closeModal();
    }
  });

  footer.appendChild(cancelBtn);
  footer.appendChild(okBtn);
  dialog.appendChild(footer);
  modalEl.appendChild(dialog);
  modalEl.style.display = 'flex';
  trackTimeout(() => {
    input.focus();
    input.select();
  }, 20);
}

function openAssignChatModal(chatId) {
  closePopover();
  if (!chatId) {
    showToast(t('toast_open_chat_first'));
    return;
  }
  ensureStyleAndOverlays();
  syncThemeClasses();

  const renderModalContent = () => {
    modalEl.textContent = '';
    const dialog = document.createElement('div');
    dialog.className = 'gcf-dialog';

    const meta = resolveChatMeta(chatId);
    const h = document.createElement('h3');
    h.className = 'gcf-dialog-title';
    h.textContent = t('modal_assign_title');
    dialog.appendChild(h);

    const sub = document.createElement('div');
    sub.className = 'gcf-dialog-hint';
    sub.textContent = meta.title;
    dialog.appendChild(sub);

    const listWrap = document.createElement('div');
    listWrap.className = 'gcf-check-list';
    const vfs = state.prefs.virtualFolders || [];

    if (vfs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'gcf-dialog-hint';
      empty.textContent = t('modal_assign_empty');
      listWrap.appendChild(empty);
    } else {
      for (const vf of vfs) {
        const row = document.createElement('label');
        row.className = 'gcf-check-row';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = Array.isArray(vf.chatIds) && vf.chatIds.includes(chatId);
        chk.addEventListener('change', () => {
          if (chk.checked) addChatToVirtualFolder(vf.id, chatId);
          else removeChatFromVirtualFolder(vf.id, chatId);
        });
        const span = document.createElement('span');
        span.className = 'gcf-check-label';
        span.textContent = vf.name;
        row.appendChild(chk);
        row.appendChild(span);
        listWrap.appendChild(row);
      }
    }
    dialog.appendChild(listWrap);

    const quickRow = document.createElement('div');
    quickRow.className = 'gcf-quick-row';
    const quickInput = document.createElement('input');
    quickInput.type = 'text';
    quickInput.className = 'gcf-dialog-input';
    quickInput.placeholder = t('modal_quick_create_placeholder');
    const quickBtn = document.createElement('button');
    quickBtn.type = 'button';
    quickBtn.className = 'gcf-btn';
    quickBtn.textContent = t('btn_create');
    const doQuickCreate = () => {
      const name = quickInput.value.trim();
      if (!name) return;
      createVirtualFolder(name, [chatId]);
      renderModalContent();
    };
    quickBtn.addEventListener('click', doQuickCreate);
    quickInput.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        doQuickCreate();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        closeModal();
      }
    });
    quickRow.appendChild(quickInput);
    quickRow.appendChild(quickBtn);
    dialog.appendChild(quickRow);

    const footer = document.createElement('div');
    footer.className = 'gcf-dialog-footer';
    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'gcf-btn gcf-btn-primary';
    doneBtn.textContent = t('btn_done');
    doneBtn.addEventListener('click', () => closeModal());
    footer.appendChild(doneBtn);
    dialog.appendChild(footer);

    modalEl.appendChild(dialog);
  };

  renderModalContent();
  modalEl.style.display = 'flex';
}

function openManageGroupChatsModal(groupId) {
  closePopover();
  const vf = (state.prefs.virtualFolders || []).find(item => item.id === groupId);
  if (!vf) return;
  ensureStyleAndOverlays();
  syncThemeClasses();
  scanDomChats();

  let filterText = '';
  const allChats = getAllKnownChats();

  const renderDialog = () => {
    const latestVf = (state.prefs.virtualFolders || []).find(item => item.id === groupId);
    if (!latestVf) {
      closeModal();
      return;
    }
    const memberSet = new Set(latestVf.chatIds || []);
    modalEl.textContent = '';

    const dialog = document.createElement('div');
    dialog.className = 'gcf-dialog';

    const h = document.createElement('h3');
    h.className = 'gcf-dialog-title';
    h.textContent = t('modal_manage_title', latestVf.name);
    dialog.appendChild(h);

    const filterInput = document.createElement('input');
    filterInput.type = 'text';
    filterInput.className = 'gcf-dialog-input';
    filterInput.placeholder = t('modal_manage_filter');
    filterInput.value = filterText;

    const listWrap = document.createElement('div');
    listWrap.className = 'gcf-check-list';

    const populateRows = () => {
      listWrap.textContent = '';
      const q = filterText.trim().toLowerCase();
      const filtered = q
        ? allChats.filter(c => c.title.toLowerCase().includes(q) || c.chatId.toLowerCase().includes(q))
        : allChats;

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'gcf-dialog-hint';
        empty.textContent = q ? t('empty_search') : t('modal_manage_empty');
        listWrap.appendChild(empty);
        return;
      }

      for (const chat of filtered) {
        const row = document.createElement('label');
        row.className = 'gcf-check-row';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = memberSet.has(chat.chatId);
        chk.addEventListener('change', () => {
          if (chk.checked) {
            memberSet.add(chat.chatId);
            addChatToVirtualFolder(groupId, chat.chatId);
          } else {
            memberSet.delete(chat.chatId);
            removeChatFromVirtualFolder(groupId, chat.chatId);
          }
        });
        const span = document.createElement('span');
        span.className = 'gcf-check-label';
        span.textContent = chat.title;
        span.title = chat.title;
        row.appendChild(chk);
        row.appendChild(span);
        listWrap.appendChild(row);
      }
    };

    filterInput.addEventListener('input', () => {
      filterText = filterInput.value;
      populateRows();
    });
    filterInput.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        closeModal();
      }
    });

    dialog.appendChild(filterInput);
    populateRows();
    dialog.appendChild(listWrap);

    const footer = document.createElement('div');
    footer.className = 'gcf-dialog-footer';
    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'gcf-btn gcf-btn-primary';
    doneBtn.textContent = t('btn_done');
    doneBtn.addEventListener('click', () => closeModal());
    footer.appendChild(doneBtn);
    dialog.appendChild(footer);

    modalEl.appendChild(dialog);
    trackTimeout(() => filterInput.focus(), 20);
  };

  renderDialog();
  modalEl.style.display = 'flex';
}

function openLocalFolderMenu(anchorEl, entry) {
  ensureStyleAndOverlays();
  popoverEl.textContent = '';

  const pathHdr = document.createElement('div');
  pathHdr.className = 'gcf-menu-path';
  pathHdr.textContent = entry.dirPath;
  popoverEl.appendChild(pathHdr);

  const addItem = (label, onClick, danger = false) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gcf-menu-item' + (danger ? ' gcf-danger' : '');
    btn.textContent = label;
    btn.addEventListener('click', ev => {
      ev.stopPropagation();
      onClick();
    });
    popoverEl.appendChild(btn);
  };

  addItem(entry.pinned ? t('menu_unpin') : t('menu_pin'), () => {
    closePopover();
    const set = new Set(state.prefs.pinnedLocal || []);
    if (entry.pinned) set.delete(entry.dirPath);
    else set.add(entry.dirPath);
    savePrefsPatch({pinnedLocal: [...set]});
  });

  addItem(t('menu_set_alias'), () => {
    openTextModal({
      title: t('modal_alias_title'),
      hint: `${entry.dirPath} · ${t('modal_alias_hint')}`,
      placeholder: baseDirName(entry.dirPath),
      initialValue: state.prefs.aliases?.[entry.dirPath] || '',
      onSubmit: val => {
        const nextAliases = {...(state.prefs.aliases || {})};
        const clean = String(val || '').trim();
        if (clean) nextAliases[entry.dirPath] = clean;
        else delete nextAliases[entry.dirPath];
        savePrefsPatch({aliases: nextAliases});
      },
    });
  });

  if (window.geminiLinuxFolders?.openInFileManager) {
    addItem(t('menu_open_dir'), () => {
      closePopover();
      window.geminiLinuxFolders.openInFileManager(entry.dirPath).catch(() => {});
    });
  }

  addItem(entry.hidden ? t('menu_unhide_local') : t('menu_hide_local'), () => {
    closePopover();
    const set = new Set(state.prefs.hiddenLocal || []);
    if (entry.hidden) set.delete(entry.dirPath);
    else set.add(entry.dirPath);
    savePrefsPatch({hiddenLocal: [...set]});
  });

  positionPopover(anchorEl);
}

function openVirtualFolderMenu(anchorEl, entry) {
  ensureStyleAndOverlays();
  popoverEl.textContent = '';

  const addItem = (label, onClick, danger = false) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'gcf-menu-item' + (danger ? ' gcf-danger' : '');
    btn.textContent = label;
    btn.addEventListener('click', ev => {
      ev.stopPropagation();
      onClick();
    });
    popoverEl.appendChild(btn);
    return btn;
  };

  addItem(entry.pinned ? t('menu_unpin') : t('menu_pin'), () => {
    closePopover();
    const next = (state.prefs.virtualFolders || []).map(vf => (
      vf.id === entry.id ? {...vf, pinned: !vf.pinned} : vf
    ));
    savePrefsPatch({virtualFolders: next});
  });

  addItem(t('menu_manage_chats'), () => {
    openManageGroupChatsModal(entry.id);
  });

  addItem(t('menu_rename'), () => {
    openTextModal({
      title: t('modal_rename_group_title'),
      placeholder: t('modal_group_placeholder'),
      initialValue: entry.name,
      onSubmit: val => {
        const clean = String(val || '').trim();
        if (!clean) return;
        const next = (state.prefs.virtualFolders || []).map(vf => (
          vf.id === entry.id ? {...vf, name: clean} : vf
        ));
        savePrefsPatch({virtualFolders: next});
      },
    });
  });

  const delBtn = addItem(t('menu_delete_group'), () => {
    if (state.confirmDeleteGroupId !== entry.id) {
      state.confirmDeleteGroupId = entry.id;
      delBtn.textContent = t('menu_confirm_delete');
      return;
    }
    closePopover();
    const next = (state.prefs.virtualFolders || []).filter(vf => vf.id !== entry.id);
    savePrefsPatch({virtualFolders: next});
  }, true);

  positionPopover(anchorEl);
}

function renderChatRow(meta, activeCid, {virtualGroupId = ''} = {}) {
  const row = document.createElement('div');
  row.className = 'gcf-chat-row' + (meta.chatId === activeCid ? ' gcf-active' : '');
  row.title = meta.title;
  row.dataset.chatId = meta.chatId;

  const titleEl = document.createElement('span');
  titleEl.className = 'gcf-chat-title';
  titleEl.textContent = meta.title;
  row.appendChild(titleEl);

  const actions = document.createElement('span');
  actions.className = 'gcf-row-actions';

  if (virtualGroupId) {
    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'gcf-icon-btn';
    rmBtn.title = t('btn_remove_from_group');
    rmBtn.appendChild(makeSvgIcon(ICONS.close, 13));
    rmBtn.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      removeChatFromVirtualFolder(virtualGroupId, meta.chatId);
    });
    actions.appendChild(rmBtn);
  } else {
    const assignBtn = document.createElement('button');
    assignBtn.type = 'button';
    assignBtn.className = 'gcf-icon-btn';
    assignBtn.title = t('btn_assign_current');
    assignBtn.appendChild(makeSvgIcon(ICONS.bookmarkAdd, 13));
    assignBtn.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      openAssignChatModal(meta.chatId);
    });
    actions.appendChild(assignBtn);
  }

  row.appendChild(actions);
  row.addEventListener('click', () => openConversation(meta));
  return row;
}

function render() {
  if (disposed) return;
  if (!ensureMounted()) return;

  const activeCid = currentChatId();
  const query = state.searchQuery.trim().toLowerCase();

  // Preserve search input focus if currently focused
  const prevSearchFocused = Boolean(
    rootEl.querySelector('.gcf-search-input') &&
    document.activeElement === rootEl.querySelector('.gcf-search-input')
  );
  const prevSelStart = prevSearchFocused ? document.activeElement.selectionStart : null;
  const prevSelEnd = prevSearchFocused ? document.activeElement.selectionEnd : null;

  rootEl.textContent = '';

  // Header
  const hdr = document.createElement('div');
  hdr.className = 'gcf-section-hdr';

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'gcf-section-toggle';
  toggleBtn.appendChild(makeSvgIcon(state.prefs.sectionCollapsed ? ICONS.chevronRight : ICONS.chevronDown, 15));
  const titleSpan = document.createElement('span');
  titleSpan.textContent = t('section_title');
  toggleBtn.appendChild(titleSpan);
  toggleBtn.addEventListener('click', () => {
    savePrefsPatch({sectionCollapsed: !state.prefs.sectionCollapsed});
  });
  hdr.appendChild(toggleBtn);

  const actions = document.createElement('div');
  actions.className = 'gcf-section-actions';

  const searchBtn = document.createElement('button');
  searchBtn.type = 'button';
  searchBtn.className = 'gcf-icon-btn' + (state.searchOpen ? ' gcf-on' : '');
  searchBtn.title = t('btn_search');
  searchBtn.appendChild(makeSvgIcon(ICONS.search, 14));
  searchBtn.addEventListener('click', ev => {
    ev.stopPropagation();
    state.searchOpen = !state.searchOpen;
    if (!state.searchOpen) state.searchQuery = '';
    if (state.searchOpen && state.prefs.sectionCollapsed) {
      savePrefsPatch({sectionCollapsed: false});
    } else {
      scheduleRender(0);
    }
    if (state.searchOpen) {
      trackTimeout(() => rootEl?.querySelector('.gcf-search-input')?.focus(), 20);
    }
  });
  actions.appendChild(searchBtn);

  if (activeCid) {
    const assignCurBtn = document.createElement('button');
    assignCurBtn.type = 'button';
    assignCurBtn.className = 'gcf-icon-btn gcf-accent';
    assignCurBtn.title = t('btn_assign_current');
    assignCurBtn.appendChild(makeSvgIcon(ICONS.bookmarkAdd, 14));
    assignCurBtn.addEventListener('click', ev => {
      ev.stopPropagation();
      openAssignChatModal(activeCid);
    });
    actions.appendChild(assignCurBtn);
  }

  const addLocalBtn = document.createElement('button');
  addLocalBtn.type = 'button';
  addLocalBtn.className = 'gcf-icon-btn';
  addLocalBtn.title = t('btn_add_local');
  addLocalBtn.appendChild(makeSvgIcon(ICONS.folderAdd, 15));
  addLocalBtn.addEventListener('click', ev => {
    ev.stopPropagation();
    mountNewLocalFolder();
  });
  actions.appendChild(addLocalBtn);

  const addVirtualBtn = document.createElement('button');
  addVirtualBtn.type = 'button';
  addVirtualBtn.className = 'gcf-icon-btn';
  addVirtualBtn.title = t('btn_add_virtual');
  addVirtualBtn.appendChild(makeSvgIcon(ICONS.tagGroup, 14));
  addVirtualBtn.addEventListener('click', ev => {
    ev.stopPropagation();
    openTextModal({
      title: t('modal_new_group_title'),
      placeholder: t('modal_group_placeholder'),
      submitLabel: t('btn_create'),
      onSubmit: val => {
        if (val && val.trim()) {
          createVirtualFolder(val.trim());
        }
      },
    });
  });
  actions.appendChild(addVirtualBtn);

  hdr.appendChild(actions);
  rootEl.appendChild(hdr);

  if (state.toastText) {
    const toast = document.createElement('div');
    toast.className = 'gcf-toast';
    toast.textContent = state.toastText;
    toast.title = state.toastText;
    rootEl.appendChild(toast);
  }

  if (!state.prefs.sectionCollapsed) {
    if (!state.bridgeAvailable) {
      const msg = document.createElement('div');
      msg.className = 'gcf-empty';
      msg.textContent = t('bridge_unavailable');
      rootEl.appendChild(msg);
    } else {
      if (state.searchOpen) {
        const sw = document.createElement('div');
        sw.className = 'gcf-search-wrap';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'gcf-search-input';
        input.placeholder = t('search_placeholder');
        input.value = state.searchQuery;
        input.addEventListener('input', () => {
          state.searchQuery = input.value;
          scheduleRender(0);
        });
        input.addEventListener('keydown', ev => {
          if (ev.key === 'Escape') {
            state.searchQuery = '';
            state.searchOpen = false;
            scheduleRender(0);
          }
        });
        sw.appendChild(input);
        rootEl.appendChild(sw);
        if (prevSearchFocused) {
          input.focus();
          if (prevSelStart !== null && prevSelEnd !== null) {
            try { input.setSelectionRange(prevSelStart, prevSelEnd); } catch {}
          }
        }
      }

      const allLocal = buildLocalFolderEntries();
      const hiddenCount = allLocal.filter(e => e.hidden).length;
      const visibleLocal = allLocal.filter(e => state.showHidden || !e.hidden || Boolean(query));
      const allVirtual = buildVirtualFolderEntries();

      const filterFolder = (name, pathText, chats) => {
        if (!query) return {matched: true, chats};
        const nameHit = name.toLowerCase().includes(query) || (pathText && pathText.toLowerCase().includes(query));
        if (nameHit) return {matched: true, chats};
        const matchingChats = chats.filter(c => c.title.toLowerCase().includes(query));
        return {matched: matchingChats.length > 0, chats: matchingChats};
      };

      const filteredLocal = [];
      for (const entry of visibleLocal) {
        const res = filterFolder(entry.displayName, entry.dirPath, entry.chats);
        if (res.matched) filteredLocal.push({...entry, chats: res.chats});
      }

      const filteredVirtual = [];
      for (const entry of allVirtual) {
        const res = filterFolder(entry.name, '', entry.chats);
        if (res.matched) filteredVirtual.push({...entry, chats: res.chats});
      }

      if (filteredLocal.length === 0 && filteredVirtual.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'gcf-empty';
        empty.textContent = query ? t('empty_search') : t('empty_all');
        rootEl.appendChild(empty);
      }

      if (filteredLocal.length > 0) {
        if (filteredVirtual.length > 0) {
          const sub = document.createElement('div');
          sub.className = 'gcf-sublabel';
          sub.textContent = t('group_local');
          rootEl.appendChild(sub);
        }

        for (const entry of filteredLocal) {
          const defaultCollapsed = entry.isTmp || entry.chats.length === 0;
          const collapsed = isFolderCollapsed(entry.key, defaultCollapsed);
          const block = document.createElement('div');
          block.className = 'gcf-folder-block';

          const row = document.createElement('div');
          row.className = 'gcf-folder-row' +
            (entry.pinned ? ' gcf-pinned' : '') +
            (entry.hidden ? ' gcf-hidden-item' : '');
          row.title = entry.dirPath;

          const chev = document.createElement('span');
          chev.className = 'gcf-chevron';
          chev.appendChild(makeSvgIcon(collapsed ? ICONS.chevronRight : ICONS.chevronDown, 14));
          row.appendChild(chev);

          const ico = document.createElement('span');
          ico.className = 'gcf-folder-ico';
          ico.appendChild(makeSvgIcon(collapsed ? ICONS.folder : ICONS.folderOpen, 15));
          row.appendChild(ico);

          const nameEl = document.createElement('span');
          nameEl.className = 'gcf-folder-name';
          nameEl.textContent = entry.displayName;
          row.appendChild(nameEl);

          if (entry.chats.length > 0) {
            const cnt = document.createElement('span');
            cnt.className = 'gcf-count';
            cnt.textContent = String(entry.chats.length);
            row.appendChild(cnt);
          }

          const rowActions = document.createElement('span');
          rowActions.className = 'gcf-row-actions';

          const newBtn = document.createElement('button');
          newBtn.type = 'button';
          newBtn.className = 'gcf-icon-btn gcf-accent';
          newBtn.title = t('btn_new_chat_in_folder');
          newBtn.appendChild(makeSvgIcon(ICONS.plus, 15));
          newBtn.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            startNewChatInLocalFolder(entry.dirPath, entry.displayName);
          });
          rowActions.appendChild(newBtn);

          const moreBtn = document.createElement('button');
          moreBtn.type = 'button';
          moreBtn.className = 'gcf-icon-btn';
          moreBtn.title = t('btn_more');
          moreBtn.appendChild(makeSvgIcon(ICONS.more, 14));
          moreBtn.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            openLocalFolderMenu(moreBtn, entry);
          });
          rowActions.appendChild(moreBtn);

          row.appendChild(rowActions);
          row.addEventListener('click', () => toggleFolderCollapsed(entry.key, defaultCollapsed));
          block.appendChild(row);

          if (!collapsed) {
            const list = document.createElement('div');
            list.className = 'gcf-chat-list';
            if (entry.chats.length === 0) {
              const empty = document.createElement('div');
              empty.className = 'gcf-empty';
              empty.textContent = t('empty_folder_chats');
              list.appendChild(empty);
            } else {
              for (const meta of entry.chats) {
                list.appendChild(renderChatRow(meta, activeCid));
              }
            }
            block.appendChild(list);
          }

          rootEl.appendChild(block);
        }
      }

      if (filteredVirtual.length > 0) {
        const sub = document.createElement('div');
        sub.className = 'gcf-sublabel';
        sub.textContent = t('group_virtual');
        rootEl.appendChild(sub);

        for (const entry of filteredVirtual) {
          const collapsed = isFolderCollapsed(entry.key, false);
          const block = document.createElement('div');
          block.className = 'gcf-folder-block';

          const row = document.createElement('div');
          row.className = 'gcf-folder-row' + (entry.pinned ? ' gcf-pinned' : '');
          row.title = entry.name;

          const chev = document.createElement('span');
          chev.className = 'gcf-chevron';
          chev.appendChild(makeSvgIcon(collapsed ? ICONS.chevronRight : ICONS.chevronDown, 14));
          row.appendChild(chev);

          const ico = document.createElement('span');
          ico.className = 'gcf-folder-ico';
          ico.appendChild(makeSvgIcon(ICONS.tagGroup, 14));
          row.appendChild(ico);

          const nameEl = document.createElement('span');
          nameEl.className = 'gcf-folder-name';
          nameEl.textContent = entry.name;
          row.appendChild(nameEl);

          if (entry.chats.length > 0) {
            const cnt = document.createElement('span');
            cnt.className = 'gcf-count';
            cnt.textContent = String(entry.chats.length);
            row.appendChild(cnt);
          }

          const rowActions = document.createElement('span');
          rowActions.className = 'gcf-row-actions';

          const addCurBtn = document.createElement('button');
          addCurBtn.type = 'button';
          addCurBtn.className = 'gcf-icon-btn gcf-accent';
          addCurBtn.title = t('btn_add_current_to_group');
          addCurBtn.appendChild(makeSvgIcon(ICONS.plus, 15));
          addCurBtn.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            const cid = currentChatId();
            if (!cid) {
              showToast(t('toast_open_chat_first'));
              return;
            }
            const exists = entry.chats.some(c => c.chatId === cid);
            if (exists) {
              showToast(t('toast_already_in_group', entry.name));
              return;
            }
            addChatToVirtualFolder(entry.id, cid);
            showToast(t('toast_added_to_group', entry.name));
          });
          rowActions.appendChild(addCurBtn);

          const moreBtn = document.createElement('button');
          moreBtn.type = 'button';
          moreBtn.className = 'gcf-icon-btn';
          moreBtn.title = t('btn_more');
          moreBtn.appendChild(makeSvgIcon(ICONS.more, 14));
          moreBtn.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            openVirtualFolderMenu(moreBtn, entry);
          });
          rowActions.appendChild(moreBtn);

          row.appendChild(rowActions);
          row.addEventListener('click', () => toggleFolderCollapsed(entry.key, false));
          block.appendChild(row);

          if (!collapsed) {
            const list = document.createElement('div');
            list.className = 'gcf-chat-list';
            if (entry.chats.length === 0) {
              const empty = document.createElement('div');
              empty.className = 'gcf-empty';
              empty.textContent = t('empty_virtual_chats');
              list.appendChild(empty);
            } else {
              for (const meta of entry.chats) {
                list.appendChild(renderChatRow(meta, activeCid, {virtualGroupId: entry.id}));
              }
            }
            block.appendChild(list);
          }

          rootEl.appendChild(block);
        }
      }

      if (hiddenCount > 0 && !query) {
        const footerBar = document.createElement('div');
        footerBar.className = 'gcf-footer-bar';
        const toggleHiddenBtn = document.createElement('button');
        toggleHiddenBtn.type = 'button';
        toggleHiddenBtn.className = 'gcf-text-btn';
        toggleHiddenBtn.textContent = state.showHidden
          ? t('hidden_toggle_hide', hiddenCount)
          : t('hidden_toggle_show', hiddenCount);
        toggleHiddenBtn.addEventListener('click', () => {
          state.showHidden = !state.showHidden;
          scheduleRender(0);
        });
        footerBar.appendChild(toggleHiddenBtn);
        rootEl.appendChild(footerBar);
      }
    }
  }

  const divider = document.createElement('div');
  divider.className = 'gcf-divider';
  rootEl.appendChild(divider);
}

function scheduleRender(delayMs = 40) {
  if (disposed) return;
  if (delayMs === 0) {
    clearTrackedTimeout(renderTimer);
    renderTimer = null;
    render();
    return;
  }
  if (renderTimer) return;
  renderTimer = trackTimeout(() => {
    renderTimer = null;
    render();
  }, delayMs);
}

function scheduleScan(delayMs = 200) {
  if (disposed || scanTimer) return;
  scanTimer = trackTimeout(() => {
    scanTimer = null;
    ensureMounted();
    scanDomChats();
  }, delayMs);
}

function onDocClick(ev) {
  if (popoverEl && popoverEl.style.display !== 'none' && !popoverEl.contains(ev.target)) {
    closePopover();
  }
}

function onDocKeyDown(ev) {
  if (ev.key === 'Escape') {
    closePopover();
    closeModal();
  }
}

function checkHrefChange() {
  if (disposed) return;
  const href = location.href || '';
  if (href !== lastHref) {
    lastHref = href;
    scanDomChats();
    scheduleRender(30);
  }
}

function startObservers() {
  if (disposed || domObserver || typeof MutationObserver !== 'function') return;
  if (!document.body) {
    trackTimeout(startObservers, 150);
    return;
  }

  domObserver = new MutationObserver(mutations => {
    if (disposed) return;
    let relevant = false;
    for (const m of mutations) {
      const target = m.target;
      if (rootEl && (target === rootEl || rootEl.contains(target))) continue;
      if (popoverEl && (target === popoverEl || popoverEl.contains(target))) continue;
      if (modalEl && (target === modalEl || modalEl.contains(target))) continue;
      if (m.type === 'attributes') {
        if (target === document.body || target === document.documentElement || target?.tagName === 'BARD-SIDENAV') {
          syncThemeClasses();
          updateCompactVisibility();
        }
        continue;
      }
      const el = target?.nodeType === Node.ELEMENT_NODE ? target : target?.parentElement;
      if (!el) continue;
      if (
        el.closest?.('side-navigation-content, bard-sidenav, conversations-list') ||
        !rootEl?.isConnected
      ) {
        relevant = true;
        break;
      }
    }
    if (relevant) {
      scheduleScan(180);
    }
  });

  domObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class'],
  });
}

// Init
lastHref = location.href || '';
document.addEventListener('click', onDocClick, true);
document.addEventListener('keydown', onDocKeyDown, true);
window.addEventListener('popstate', checkHrefChange);

if (typeof window.geminiNative?.onConnectedFoldersChanged === 'function') {
  try {
    const off = window.geminiNative.onConnectedFoldersChanged(() => {
      trackTimeout(() => refreshState(), 120);
    });
    if (typeof off === 'function') unsubscribers.push(off);
  } catch {}
}

if (typeof window.geminiLinuxFolders?.onChanged === 'function') {
  try {
    const off = window.geminiLinuxFolders.onChanged(() => {
      refreshState();
    });
    if (typeof off === 'function') unsubscribers.push(off);
  } catch {}
}

hrefPollTimer = setInterval(checkHrefChange, 600);
startObservers();
ensureMounted();
refreshState();

geminiUserscript.onCleanup(() => {
  disposed = true;
  if (hrefPollTimer) {
    clearInterval(hrefPollTimer);
    hrefPollTimer = null;
  }
  for (const id of pendingTimers) clearTimeout(id);
  pendingTimers.clear();
  if (domObserver) {
    domObserver.disconnect();
    domObserver = null;
  }
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  document.removeEventListener('click', onDocClick, true);
  document.removeEventListener('keydown', onDocKeyDown, true);
  window.removeEventListener('popstate', checkHrefChange);
  for (const off of unsubscribers) {
    try { off(); } catch {}
  }
  unsubscribers.length = 0;
  rootEl?.remove();
  popoverEl?.remove();
  modalEl?.remove();
  styleEl?.remove();
  rootEl = null;
  popoverEl = null;
  modalEl = null;
  styleEl = null;
});
