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
  btn_new_chat_in_virtual: {
    zh_CN: '在此虚拟项目新建对话',
    zh_TW: '在此虛擬專案新建對話',
    en: 'New chat in this virtual project',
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
    zh_CN: '暂无对话，点 + 在此新建',
    zh_TW: '尚無對話，點 + 在此新建',
    en: 'No chats yet, click + to start',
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
  toast_virtual_draft_ready: {
    zh_CN: '虚拟项目「$1」草稿就绪（独立记忆，/tmp 运行命令）',
    zh_TW: '虛擬專案「$1」草稿就緒（獨立記憶，/tmp 執行命令）',
    en: 'Virtual project "$1" ready (isolated memory, /tmp shell)',
  },
  toast_virtual_draft_cleared: {
    zh_CN: '已切回普通临时草稿',
    zh_TW: '已切回一般臨時草稿',
    en: 'Switched back to plain scratch draft',
  },
  virtual_draft_banner: {
    zh_CN: '虚拟项目：$1',
    zh_TW: '虛擬專案：$1',
    en: 'Virtual project: $1',
  },
  virtual_draft_clear: {
    zh_CN: '退出虚拟项目草稿',
    zh_TW: '離開虛擬專案草稿',
    en: 'Leave virtual project draft',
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
  menu_project_memory: {
    zh_CN: '项目记忆',
    zh_TW: '專案記憶',
    en: 'Project memory',
  },
  menu_project_memory_count: {
    zh_CN: '项目记忆 ($1)',
    zh_TW: '專案記憶 ($1)',
    en: 'Project memory ($1)',
  },
  btn_open_memory: {
    zh_CN: '跨会话记忆（全局 / 项目）',
    zh_TW: '跨對話記憶（全域 / 專案）',
    en: 'Cross-session memory (Global / Project)',
  },
  memory_badge_title: {
    zh_CN: '已配置跨会话共享记忆',
    zh_TW: '已設定跨對話共享記憶',
    en: 'Has shared cross-session memory',
  },
  memory_modal_title: {
    zh_CN: '跨会话记忆 · $1',
    zh_TW: '跨對話記憶 · $1',
    en: 'Memory · $1',
  },
  memory_tab_project: {
    zh_CN: '项目记忆 · $1 ($2)',
    zh_TW: '專案記憶 · $1 ($2)',
    en: 'Project · $1 ($2)',
  },
  memory_tab_global: {
    zh_CN: '全局记忆 ($1)',
    zh_TW: '全域記憶 ($1)',
    en: 'Global ($1)',
  },
  memory_global_label: {
    zh_CN: '全局记忆',
    zh_TW: '全域記憶',
    en: 'Global Memory',
  },
  memory_modal_subtitle: {
    zh_CN: '内置 memory MCP（纯 Markdown 集中存储，不污染项目目录）；新对话仅注入紧凑薄索引，AI 可自主调用 remember / read_memory / list_memories / update_memory / forget_memory。',
    zh_TW: '內建 memory MCP（純 Markdown 集中儲存，不污染專案目錄）；新對話僅注入精簡薄索引，AI 可自主呼叫 remember / read_memory / list_memories / update_memory / forget_memory。',
    en: 'Powered by built-in `memory` MCP (centralized Markdown, zero repo intrusion). New chats inject only a thin index; Gemini autonomously calls remember / read_memory / list_memories / update_memory / forget_memory.',
  },
  memory_git_root_shared: {
    zh_CN: '已自动归并至 Git 仓库根目录共享：$1',
    zh_TW: '已自動歸併至 Git 儲存庫根目錄共享：$1',
    en: 'Automatically shared via Git repository root: $1',
  },
  memory_legacy_banner: {
    zh_CN: '检测到旧版 basic-memory 目录中有 $1 篇笔记，可一键无损导入',
    zh_TW: '偵測到舊版 basic-memory 目錄中有 $1 篇筆記，可一鍵無損匯入',
    en: 'Found $1 note(s) in legacy basic-memory folder — import without modifying originals',
  },
  memory_btn_import_legacy: {
    zh_CN: '一键导入',
    zh_TW: '一鍵匯入',
    en: 'Import now',
  },
  memory_import_done_toast: {
    zh_CN: '已导入 $1 篇旧版记忆笔记',
    zh_TW: '已匯入 $1 篇舊版記憶筆記',
    en: 'Imported $1 legacy memory note(s)',
  },
  memory_import_none_toast: {
    zh_CN: '没有需要新导入的旧版笔记（已全部存在）',
    zh_TW: '沒有需要新匯入的舊版筆記（已全部存在）',
    en: 'No new legacy notes to import (already imported)',
  },
  memory_search_ph: {
    zh_CN: '搜索标题、ID、摘要或正文…',
    zh_TW: '搜尋標題、ID、摘要或正文…',
    en: 'Search title, id, summary, or body…',
  },
  memory_entries_label: {
    zh_CN: '记忆条目 ($1)',
    zh_TW: '記憶條目 ($1)',
    en: 'Memory entries ($1)',
  },
  memory_entries_empty: {
    zh_CN: '暂无条目。可在下方添加，或在对话中让 Gemini 调用内置 memory MCP 的 remember 保存。',
    zh_TW: '尚無條目。可在下方新增，或在對話中讓 Gemini 呼叫內建 memory MCP 的 remember 儲存。',
    en: 'No entries yet. Add one below or ask Gemini to save via built-in `memory` MCP (`remember`).',
  },
  memory_entries_no_match: {
    zh_CN: '没有匹配的记忆条目',
    zh_TW: '沒有符合的記憶條目',
    en: 'No matching memory entries',
  },
  memory_entry_title_ph: {
    zh_CN: '记忆标题（如：构建与测试命令）',
    zh_TW: '記憶標題（如：建置與測試指令）',
    en: 'Title (e.g. Build & test commands)',
  },
  memory_entry_desc_ph: {
    zh_CN: '一句话索引摘要（注入薄索引，留空自动取正文首行）',
    zh_TW: '一句話索引摘要（注入薄索引，留空自動取正文首行）',
    en: 'One-line index summary (shown in thin index; auto-derived if empty)',
  },
  memory_pin_checkbox: {
    zh_CN: '置顶并保护（防止 AI 覆盖或删除）',
    zh_TW: '置頂並保護（防止 AI 覆寫或刪除）',
    en: 'Pin & protect from AI edits/deletion',
  },
  memory_pinned_badge: {
    zh_CN: '置顶 · AI 只读',
    zh_TW: '置頂 · AI 唯讀',
    en: 'Pinned · AI read-only',
  },
  memory_btn_pin: {
    zh_CN: '置顶并保护（防止 AI 修改）',
    zh_TW: '置頂並保護（防止 AI 修改）',
    en: 'Pin & protect from AI',
  },
  memory_btn_unpin: {
    zh_CN: '取消置顶保护',
    zh_TW: '取消置頂保護',
    en: 'Unpin',
  },
  memory_btn_add_entry: {
    zh_CN: '添加条目',
    zh_TW: '新增條目',
    en: 'Add entry',
  },
  memory_btn_save: {
    zh_CN: '保存',
    zh_TW: '儲存',
    en: 'Save',
  },
  memory_btn_refresh: {
    zh_CN: '刷新',
    zh_TW: '重新整理',
    en: 'Refresh',
  },
  memory_btn_open_dir: {
    zh_CN: '打开目录',
    zh_TW: '開啟目錄',
    en: 'Open folder',
  },
  memory_btn_summarize: {
    zh_CN: '填入总结写入指令',
    zh_TW: '填入總結寫入指令',
    en: 'Insert summarize prompt',
  },
  memory_auto_inject: {
    zh_CN: '新对话首轮自动注入记忆薄索引（项目 + 全局）',
    zh_TW: '新對話首輪自動注入記憶薄索引（專案 + 全域）',
    en: 'Auto-inject thin memory index on first message of new chats (project + global)',
  },
  memory_src_ai: {
    zh_CN: 'AI',
    zh_TW: 'AI',
    en: 'AI',
  },
  memory_src_user: {
    zh_CN: '手动',
    zh_TW: '手動',
    en: 'Manual',
  },
  memory_saved_toast: {
    zh_CN: '已保存「$1」的记忆',
    zh_TW: '已儲存「$1」的記憶',
    en: 'Saved memory for "$1"',
  },
  memory_save_failed: {
    zh_CN: '保存记忆失败：$1',
    zh_TW: '儲存記憶失敗：$1',
    en: 'Failed to save memory: $1',
  },
  memory_prompt_inserted: {
    zh_CN: '已将总结写入记忆指令填入输入框',
    zh_TW: '已將總結寫入記憶指令填入輸入框',
    en: 'Inserted memory-summary prompt into chat input',
  },
  memory_no_input: {
    zh_CN: '未找到聊天输入框，请打开对话页后重试',
    zh_TW: '找不到聊天輸入框，請開啟對話頁後重試',
    en: 'Chat input box not found',
  },
  memory_injected_toast: {
    zh_CN: '已自动注入记忆薄索引：$1',
    zh_TW: '已自動注入記憶薄索引：$1',
    en: 'Injected thin memory index: $1',
  },
  memory_btn_edit_entry: {
    zh_CN: '编辑条目',
    zh_TW: '編輯條目',
    en: 'Edit entry',
  },
  memory_btn_update_entry: {
    zh_CN: '更新条目',
    zh_TW: '更新條目',
    en: 'Update entry',
  },
  memory_btn_cancel_edit: {
    zh_CN: '取消编辑',
    zh_TW: '取消編輯',
    en: 'Cancel',
  },
  memory_entry_body_multi_ph: {
    zh_CN: '具体事实、原因与应用方式（支持多行 Markdown，Ctrl+Enter 添加/更新，Ctrl+S 保存）…',
    zh_TW: '具體事實、原因與應用方式（支援多行 Markdown，Ctrl+Enter 新增/更新，Ctrl+S 儲存）…',
    en: 'Durable fact, why it holds, and how to apply it (Markdown; Ctrl+Enter to add/update, Ctrl+S to save)…',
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
  const raw = String(dirPath || '').trim();
  if (!raw) return false;
  const clean = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
  return clean === '/tmp' || clean === '/var/tmp';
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
  memory: 'M240-80q-33 0-56.5-23.5T160-160v-640q0-33 23.5-56.5T240-880h320l240 240v480q0 33-23.5 56.5T720-80H240Zm280-520v-200H240v640h480v-440H520ZM240-800v200-200 640-640Z',
  edit: 'M200-200h57l391-391-57-57-391 391v57Zm-80 80v-170l528-527q12-11 26.5-17t30.5-6q16 0 31 6t26 18l55 56q12 11 17.5 26t5.5 30q0 16-5.5 30.5T817-647L290-120H120Zm640-584-56-56 56 56Zm-141 85-28-29 57 57-29-28Z',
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
#${ROOT_ID} .gcf-folder-row.gcf-has-active {
  background: color-mix(in srgb, var(--gcf-active-bg) 56%, transparent);
  color: var(--gcf-active-text);
}
#${ROOT_ID} .gcf-folder-row.gcf-has-active .gcf-folder-ico {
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
#${ROOT_ID} .gcf-mem-dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: var(--gcf-accent);
  flex-shrink: 0;
  opacity: 0.9;
}
#${ROOT_ID} .gcf-folder-row:hover .gcf-mem-dot {
  display: none;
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
#${ROOT_ID} .gcf-virtual-banner {
  margin: 4px 4px 2px 4px;
  padding: 4px 8px;
  border-radius: 8px;
  font-size: 11.5px;
  background: var(--gcf-active-bg);
  color: var(--gcf-active-text);
  display: flex;
  align-items: center;
  gap: 6px;
}
#${ROOT_ID} .gcf-virtual-banner-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}
#${ROOT_ID} .gcf-virtual-banner-close {
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0 3px;
  border-radius: 4px;
  font-size: 13px;
  line-height: 1;
  opacity: 0.78;
}
#${ROOT_ID} .gcf-virtual-banner-close:hover {
  opacity: 1;
  background: var(--gcf-hover);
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
#${MODAL_ID} .gcf-dialog.gcf-dialog-wide {
  width: min(620px, calc(100vw - 32px));
  max-height: min(740px, calc(100vh - 36px));
}
#${MODAL_ID} .gcf-dialog-hdr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
#${MODAL_ID} .gcf-mem-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
#${MODAL_ID} .gcf-mem-tab {
  border: 1px solid var(--gcf-border);
  background: transparent;
  color: var(--gcf-muted);
  border-radius: 9999px;
  padding: 4px 12px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${MODAL_ID} .gcf-mem-tab:hover {
  background: var(--gcf-hover);
  color: var(--gcf-text);
}
#${MODAL_ID} .gcf-mem-tab.gcf-active {
  background: var(--gcf-accent);
  color: #062e6f;
  border-color: transparent;
}
#${MODAL_ID}:not(.gcf-dark) .gcf-mem-tab.gcf-active {
  color: #ffffff;
}
#${MODAL_ID} .gcf-mem-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 10px;
  border: 1px solid var(--gcf-border);
  background: color-mix(in srgb, var(--gcf-accent) 8%, var(--gcf-input-bg));
  font-size: 11.5px;
  color: var(--gcf-text);
}
#${MODAL_ID} .gcf-mem-search-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
#${MODAL_ID} .gcf-mem-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--gcf-muted);
  margin-top: 2px;
}
#${MODAL_ID} .gcf-mem-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  overflow-y: auto;
  max-height: 270px;
  padding-right: 2px;
}
#${MODAL_ID} .gcf-mem-card {
  border: 1px solid var(--gcf-border);
  border-radius: 10px;
  padding: 8px 10px;
  background: var(--gcf-input-bg);
  display: flex;
  flex-direction: column;
  gap: 4px;
  transition: border-color 140ms ease, background-color 140ms ease;
}
#${MODAL_ID} .gcf-mem-card.gcf-pinned {
  border-left: 3px solid var(--gcf-accent);
}
#${MODAL_ID} .gcf-mem-card.gcf-editing {
  border-color: var(--gcf-accent);
  background: color-mix(in srgb, var(--gcf-accent) 10%, var(--gcf-input-bg));
}
#${MODAL_ID} .gcf-mem-entry-textarea {
  width: 100%;
  box-sizing: border-box;
  min-height: 68px;
  max-height: 170px;
  resize: vertical;
  padding: 7px 10px;
  border-radius: 10px;
  border: 1px solid var(--gcf-border);
  background: var(--gcf-input-bg);
  color: var(--gcf-text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.45;
  outline: none;
}
#${MODAL_ID} .gcf-mem-entry-textarea:focus {
  border-color: var(--gcf-accent);
}
#${MODAL_ID} .gcf-mem-card-hdr {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
#${MODAL_ID} .gcf-mem-card-title {
  font-size: 12.5px;
  font-weight: 600;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${MODAL_ID} .gcf-mem-id {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--gcf-hover);
  color: var(--gcf-muted);
  max-width: 150px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 0;
}
#${MODAL_ID} .gcf-mem-pin-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 9999px;
  background: color-mix(in srgb, var(--gcf-accent) 18%, transparent);
  color: var(--gcf-accent);
  font-weight: 600;
  flex-shrink: 0;
}
#${MODAL_ID} .gcf-mem-src {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 9999px;
  background: var(--gcf-hover);
  color: var(--gcf-muted);
  flex-shrink: 0;
}
#${MODAL_ID} .gcf-mem-card-desc {
  font-size: 12px;
  color: var(--gcf-text);
  line-height: 1.35;
}
#${MODAL_ID} .gcf-mem-card-body {
  font-size: 11.5px;
  color: var(--gcf-muted);
  white-space: pre-wrap;
  word-break: break-word;
  cursor: pointer;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
#${MODAL_ID} .gcf-mem-card-body.gcf-expanded {
  display: block;
  -webkit-line-clamp: unset;
  color: var(--gcf-text);
  opacity: 0.92;
}
#${MODAL_ID} .gcf-mem-add-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--gcf-border);
}
#${MODAL_ID} .gcf-mem-footer-wrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 2px;
  padding-top: 8px;
  border-top: 1px solid var(--gcf-border);
}
#${MODAL_ID} .gcf-mem-footer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
`;

let disposed = false;
let styleEl = null;
let rootEl = null;
let headerSlotEl = null;
let toastSlotEl = null;
let bannerSlotEl = null;
let searchSlotEl = null;
let listSlotEl = null;
let dividerEl = null;
let searchWrapEl = null;
let searchInputEl = null;
let searchComposing = false;
let popoverEl = null;
let modalEl = null;
let memoryModalOpen = false;
let domUnsub = null;
let themeClassObserver = null;
let observedDocElForTheme = null;
let observedBodyForTheme = null;
let sidenavClassObserver = null;
let lastClassObservedSidenav = null;
let resizeObserver = null;
let scanTimer = null;
let renderTimer = null;
let toastTimer = null;
let hrefPollTimer = null;
let lastHref = '';
let lastChatId = '';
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
  memory: {
    autoInjectOnFirstMessage: true,
    memoryRoot: '',
    global: {scopeKey: 'global', layer: 'global', label: 'Global', memoryDir: '', entries: []},
    scopes: {},
    scopeMeta: {},
  },
  activeDraftFolders: [],
  pendingDraftTarget: null, // { path: string, until: number } | null
  activeVirtualGroupId: '',
  pendingVirtualGroupUntil: 0,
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

function renderToastSlot() {
  if (!toastSlotEl || !toastSlotEl.isConnected) return false;
  toastSlotEl.textContent = '';
  if (state.toastText) {
    const toast = document.createElement('div');
    toast.className = 'gcf-toast';
    toast.textContent = state.toastText;
    toast.title = state.toastText;
    toastSlotEl.appendChild(toast);
  }
  return true;
}

function showToast(text, durationMs = 2600) {
  state.toastText = String(text || '');
  clearTrackedTimeout(toastTimer);
  toastTimer = null;
  if (!renderToastSlot()) {
    scheduleRender(0);
  }
  if (state.toastText) {
    toastTimer = trackTimeout(() => {
      toastTimer = null;
      state.toastText = '';
      if (!renderToastSlot()) {
        scheduleRender(0);
      }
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
  if (memoryModalOpen) {
    memoryModalOpen = false;
    stripMemoryContentFromState();
  }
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

  syncClassObservers();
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

async function refreshActiveDraftFolders() {
  if (disposed || typeof window.geminiNative?.listConnectedFolders !== 'function') return;
  try {
    const cid = currentChatId();
    const pending = state.pendingDraftTarget;
    const pendingAlive = Boolean(pending && pending.path && Date.now() < pending.until);
    if (cid) {
      if (pendingAlive) {
        // SPA transition from /app/<id> -> /app is still in flight; preserve pre-selected folder.
        state.activeDraftFolders = [pending.path];
      } else {
        state.pendingDraftTarget = null;
        state.activeDraftFolders = [];
      }
      return;
    }
    const res = await window.geminiNative.listConnectedFolders('');
    if (disposed) return;
    if (res && Array.isArray(res.attached)) {
      const attached = res.attached.filter(p => typeof p === 'string' && p.trim());
      if (attached.length > 0) {
        state.activeDraftFolders = attached;
        if (pendingAlive && attached.includes(pending.path)) {
          state.pendingDraftTarget = null;
        }
        if (attached.some(p => !isTmpFolder(p)) && Date.now() >= state.pendingVirtualGroupUntil) {
          state.activeVirtualGroupId = '';
        }
      } else if (pendingAlive) {
        state.activeDraftFolders = [pending.path];
      } else {
        state.activeDraftFolders = [];
      }
    }
  } catch {}
}

function getActiveVirtualGroup() {
  if (currentChatId()) return null;
  if (!state.activeVirtualGroupId) return null;
  const folders = Array.isArray(state.activeDraftFolders) ? state.activeDraftFolders : [];
  if (folders.some(p => !isTmpFolder(p))) return null;
  return (state.prefs.virtualFolders || []).find(vf => vf.id === state.activeVirtualGroupId) || null;
}

async function refreshPendingVirtualGroup() {
  if (disposed || typeof window.geminiLinuxFolders?.getPendingDraftVirtualGroup !== 'function') return;
  if (currentChatId()) return;
  try {
    const res = await window.geminiLinuxFolders.getPendingDraftVirtualGroup();
    if (disposed || currentChatId()) return;
    if (res && res.ok) {
      if (res.groupId) {
        state.activeVirtualGroupId = res.groupId;
      } else if (Date.now() >= state.pendingVirtualGroupUntil) {
        state.activeVirtualGroupId = '';
      }
    }
  } catch {}
}

function stripMemoryEntriesContent(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.map(entry => {
    if (!entry || typeof entry !== 'object') return entry;
    const rawDesc = typeof entry.description === 'string' && entry.description.trim()
      ? entry.description.trim()
      : String(entry.content || '').split('\n').map(l => l.trim().replace(/^[#>*•\-\s]+/, '')).find(Boolean) || '';
    const slim = {...entry};
    if (rawDesc && (!slim.description || !String(slim.description).trim())) {
      slim.description = rawDesc.replace(/\s+/g, ' ').trim().slice(0, 180);
    }
    delete slim.content;
    return slim;
  });
}

function sanitizeMemoryScope(scope, keepContent) {
  if (!scope || typeof scope !== 'object') return scope;
  if (keepContent) return scope;
  return {
    ...scope,
    entries: stripMemoryEntriesContent(scope.entries),
  };
}

function stripMemoryContentFromState() {
  if (!state.memory) return;
  if (state.memory.global && typeof state.memory.global === 'object') {
    state.memory.global = sanitizeMemoryScope(state.memory.global, false);
  }
  if (state.memory.scopes && typeof state.memory.scopes === 'object') {
    const slimScopes = {};
    for (const [k, sc] of Object.entries(state.memory.scopes)) {
      slimScopes[k] = sanitizeMemoryScope(sc, false);
    }
    state.memory.scopes = slimScopes;
  }
}

function applyMemoryStateResponse(mres, {keepContent = memoryModalOpen} = {}) {
  if (!mres || !mres.ok) return;
  const fallbackGlobal = {scopeKey: 'global', layer: 'global', label: 'Global', memoryDir: '', entries: []};
  const rawGlobal = mres.global && typeof mres.global === 'object' ? mres.global : fallbackGlobal;
  const rawScopes = mres.scopes && typeof mres.scopes === 'object' ? mres.scopes : {};
  let nextScopes = rawScopes;
  if (!keepContent) {
    nextScopes = {};
    for (const [k, sc] of Object.entries(rawScopes)) {
      nextScopes[k] = sanitizeMemoryScope(sc, false);
    }
  }
  state.memory = {
    autoInjectOnFirstMessage: mres.autoInjectOnFirstMessage !== false,
    memoryRoot: typeof mres.memoryRoot === 'string' ? mres.memoryRoot : (state.memory.memoryRoot || ''),
    global: sanitizeMemoryScope(rawGlobal, keepContent),
    scopes: nextScopes,
    scopeMeta: mres.scopeMeta && typeof mres.scopeMeta === 'object' ? mres.scopeMeta : {},
  };
}

async function refreshMemoryState({includeContent = memoryModalOpen} = {}) {
  if (disposed || typeof window.geminiLinuxFolders?.getMemoryState !== 'function') return;
  try {
    const mres = await window.geminiLinuxFolders.getMemoryState();
    if (disposed) return;
    if (mres && mres.ok) {
      applyMemoryStateResponse(mres, {keepContent: includeContent || memoryModalOpen});
      scheduleRender(20);
    }
  } catch (err) {
    geminiUserscript.warn('failed to fetch project memory:', err?.message || err);
  }
}

async function refreshState() {
  if (disposed || !state.bridgeAvailable) {
    state.loaded = true;
    scheduleRender(0);
    return;
  }
  try {
    const [res] = await Promise.all([
      window.geminiLinuxFolders.getState(),
      refreshMemoryState(),
      refreshActiveDraftFolders(),
      refreshPendingVirtualGroup(),
    ]);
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
    const targetDir = res.folderPath || dirPath;
    state.activeVirtualGroupId = '';
    state.pendingVirtualGroupUntil = 0;
    state.pendingDraftTarget = {path: targetDir, until: Date.now() + 4500};
    if (!res.appliedImmediately) {
      triggerNewChatNavigation();
      trackTimeout(ensureTasksModeSelected, 220);
    } else {
      ensureTasksModeSelected();
    }
    state.activeDraftFolders = [targetDir];
    showToast(t('toast_draft_ready', displayName || baseDirName(dirPath)));
  } catch (err) {
    showToast(t('toast_draft_failed', err?.message || err));
  }
}

async function startNewChatInVirtualFolder(groupId, groupName) {
  closePopover();
  const vf = (state.prefs.virtualFolders || []).find(item => item.id === groupId);
  const label = groupName || vf?.name || groupId;
  state.pendingDraftTarget = null;
  state.activeVirtualGroupId = groupId;
  state.pendingVirtualGroupUntil = Date.now() + 4500;

  let appliedImmediately = !currentChatId();
  if (typeof window.geminiLinuxFolders?.prepareDraftVirtualGroup === 'function') {
    try {
      const res = await window.geminiLinuxFolders.prepareDraftVirtualGroup(groupId);
      if (res && res.ok) {
        appliedImmediately = Boolean(res.appliedImmediately);
      } else if (res && res.error === 'virtual_group_not_found') {
        state.activeVirtualGroupId = '';
        state.pendingVirtualGroupUntil = 0;
        showToast(t('toast_draft_failed', res.error));
        return;
      }
    } catch (err) {
      geminiUserscript.warn('prepareDraftVirtualGroup failed:', err?.message || err);
    }
  }

  state.activeDraftFolders = state.mounted.includes('/tmp') ? ['/tmp'] : [];
  if (!appliedImmediately) {
    triggerNewChatNavigation();
    trackTimeout(ensureTasksModeSelected, 220);
  } else {
    ensureTasksModeSelected();
  }
  showToast(t('toast_virtual_draft_ready', label));
  scheduleRender(0);
}

async function clearActiveVirtualGroup({silent = false} = {}) {
  state.activeVirtualGroupId = '';
  state.pendingVirtualGroupUntil = 0;
  if (typeof window.geminiLinuxFolders?.prepareDraftVirtualGroup === 'function') {
    try {
      await window.geminiLinuxFolders.prepareDraftVirtualGroup('');
    } catch {}
  }
  if (!silent) {
    showToast(t('toast_virtual_draft_cleared'));
  }
  scheduleRender(0);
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

function positionPopover(anchorEl, point = null) {
  if (!popoverEl || (!anchorEl && !point)) return;
  syncThemeClasses();
  popoverEl.style.display = 'flex';
  const popRect = popoverEl.getBoundingClientRect();
  const w = popRect.width || 190;
  const h = popRect.height || 140;
  let left;
  let top;
  if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
    left = Math.min(point.x + 2, window.innerWidth - w - 8);
    top = point.y + 2;
  } else {
    const rect = anchorEl.getBoundingClientRect();
    left = Math.min(rect.right + 4, window.innerWidth - w - 8);
    if (left < 8) left = Math.max(8, rect.left);
    top = rect.top;
  }
  if (left < 8) left = 8;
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

function getMemoryScope(scopeKey) {
  if (scopeKey === 'global') return state.memory?.global || null;
  return state.memory?.scopes?.[scopeKey] || null;
}

function scopeMemoryCount(scopeKey) {
  const sc = getMemoryScope(scopeKey);
  if (!sc) return 0;
  const entryCount = Array.isArray(sc.entries) ? sc.entries.length : 0;
  const hasLegacyNotes = typeof sc.notes === 'string' && sc.notes.trim().length > 0;
  return entryCount + (hasLegacyNotes ? 1 : 0);
}

function hasScopeMemory(scopeKey) {
  return scopeMemoryCount(scopeKey) > 0;
}

function globalMemoryCount() {
  return scopeMemoryCount('global');
}

function findMainChatEditor() {
  const selectors = [
    'rich-textarea .ql-editor[contenteditable="true"]',
    '.input-area-container [contenteditable="true"]',
    'input-container [contenteditable="true"]',
    '.ql-editor[contenteditable="true"]',
    '[role="textbox"][contenteditable="true"]',
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el && el.isConnected) return el;
  }
  return null;
}

function setEditorText(editor, fullText) {
  if (!editor) return false;
  try {
    editor.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      if (typeof document.execCommand === 'function' && document.execCommand('insertText', false, fullText)) {
        return true;
      }
    }
    editor.textContent = fullText;
    editor.dispatchEvent(new InputEvent('input', {bubbles: true, data: fullText, inputType: 'insertText'}));
    return true;
  } catch {
    return false;
  }
}

function formatThinIndexEntryLine(entry) {
  const id = String(entry.id || entry.fileName || 'note').replace(/\.md$/i, '');
  const title = String(entry.title || id).replace(/\s+/g, ' ').trim();
  const rawDesc = typeof entry.description === 'string' && entry.description.trim()
    ? entry.description.trim()
    : String(entry.content || '').split('\n').map(l => l.trim().replace(/^[#>*•\-\s]+/, '')).find(Boolean) || '';
  const desc = rawDesc.replace(/\s+/g, ' ').trim().slice(0, 180);
  const pinMark = entry.pinned ? ' [pinned]' : '';
  return desc && desc !== title
    ? `- [${id}] ${title}: ${desc}${pinMark}`
    : `- [${id}] ${title}${pinMark}`;
}

function buildMemoryPrefixForDraft() {
  if (!state.memory?.autoInjectOnFirstMessage) return null;
  if (currentChatId()) return null;
  if (document.querySelector('user-query, .user-query-container, [data-test-id="user-query"]')) return null;

  const folders = Array.isArray(state.activeDraftFolders) ? state.activeDraftFolders : [];
  const nonTmp = folders.filter(p => !isTmpFolder(p));
  const activeVf = nonTmp.length === 0 ? getActiveVirtualGroup() : null;
  const isEphemeralTmpOnly = folders.length > 0 && nonTmp.length === 0 && !activeVf;

  const seenProjectKeys = new Set();
  const projectBlocks = [];
  for (const dirPath of nonTmp) {
    const scopeKey = `local:${dirPath}`;
    const sc = getMemoryScope(scopeKey);
    if (!sc) continue;
    const entries = Array.isArray(sc.entries) ? [...sc.entries] : [];
    const legacyNotes = typeof sc.notes === 'string' ? sc.notes.trim() : '';
    if (entries.length === 0 && !legacyNotes) continue;

    const meta = state.memory?.scopeMeta?.[scopeKey] || {};
    const dedupKey = meta.projectKey || sc.projectKey || sc.canonicalRoot || scopeKey;
    if (seenProjectKeys.has(dedupKey)) continue;
    seenProjectKeys.add(dedupKey);

    if (legacyNotes && entries.length === 0) {
      entries.push({
        id: 'project-overview',
        title: state.prefs.aliases?.[dirPath] || sc.label || baseDirName(dirPath),
        description: legacyNotes.split('\n').map(l => l.trim()).find(Boolean) || legacyNotes.slice(0, 140),
      });
    }
    projectBlocks.push({
      label: state.prefs.aliases?.[dirPath] || sc.label || baseDirName(dirPath),
      entries,
    });
  }

  if (activeVf) {
    const scopeKey = `virtual:${activeVf.id}`;
    const sc = getMemoryScope(scopeKey);
    const entries = Array.isArray(sc?.entries) ? [...sc.entries] : [];
    const legacyNotes = typeof sc?.notes === 'string' ? sc.notes.trim() : '';
    if (legacyNotes && entries.length === 0) {
      entries.push({
        id: 'project-overview',
        title: activeVf.name,
        description: legacyNotes.split('\n').map(l => l.trim()).find(Boolean) || legacyNotes.slice(0, 140),
      });
    }
    if (entries.length > 0) {
      projectBlocks.push({
        label: activeVf.name,
        entries,
      });
    }
  }

  const globalEntries = Array.isArray(state.memory?.global?.entries) ? state.memory.global.entries : [];
  if (projectBlocks.length === 0 && globalEntries.length === 0) return null;

  const MAX_INDEX_CHARS = 3200;
  const header = '[Memory Index | MCP: memory]';
  const footer = activeVf
    ? `(Built-in MCP \`memory\`: project layer is bound to virtual project "${activeVf.name}"; call \`read_memory(layer, id)\` for full details, \`list_memories\` to search, \`remember\`/\`update_memory\`/\`forget_memory\` to maintain durable facts; never save secrets.)`
    : (isEphemeralTmpOnly
      ? '(Built-in MCP `memory`: this /tmp scratch chat has no project memory layer; use layer="global" only for cross-project user preferences, call `read_memory(layer, id)` for full details, and never save secrets.)'
      : '(Built-in MCP `memory`: call `read_memory(layer, id)` for full details, `list_memories` to search, `remember`/`update_memory`/`forget_memory` to maintain durable facts; never save secrets.)');
  let budget = MAX_INDEX_CHARS - header.length - footer.length - 16;

  const lines = [header];
  const labels = [];

  const appendSection = (heading, entries) => {
    if (budget < 48 || entries.length === 0) return false;
    lines.push(heading);
    budget -= heading.length + 1;
    let shown = 0;
    for (const e of entries) {
      const line = formatThinIndexEntryLine(e);
      if (line.length + 1 > budget) break;
      lines.push(line);
      budget -= line.length + 1;
      shown += 1;
    }
    const omitted = entries.length - shown;
    if (omitted > 0) {
      const moreLine = `  (+${omitted} more; call memory.list_memories)`;
      lines.push(moreLine);
      budget -= moreLine.length + 1;
    }
    return shown > 0;
  };

  for (const pb of projectBlocks) {
    if (appendSection(`Project (${pb.label}):`, pb.entries)) {
      labels.push(pb.label);
    }
  }
  if (globalEntries.length > 0) {
    if (appendSection('Global:', globalEntries)) {
      labels.push(t('memory_global_label'));
    }
  }

  if (labels.length === 0) return null;
  lines.push(footer);
  return {
    labels,
    prefix: `${lines.join('\n')}\n\n---\n`,
  };
}

function maybeAutoInjectProjectMemory() {
  if (disposed) return false;
  const built = buildMemoryPrefixForDraft();
  if (!built) return false;
  const editor = findMainChatEditor();
  if (!editor) return false;
  const currentText = (editor.innerText || editor.textContent || '').trim();
  if (!currentText) return false;
  if (
    currentText.includes('[Memory Index | MCP: memory]') ||
    currentText.includes('[项目共享记忆:') ||
    currentText.includes('[Project Shared Memory:')
  ) {
    return false;
  }
  const ok = setEditorText(editor, built.prefix + currentText);
  if (ok) {
    showToast(t('memory_injected_toast', built.labels.join(', ')), 2400);
  }
  return ok;
}

async function openProjectMemoryModal({scopeKey = 'global', label = '', folderPath = ''} = {}) {
  closePopover();
  ensureStyleAndOverlays();
  syncThemeClasses();

  // Pull latest state from disk in case the AI recently wrote via built-in `memory` MCP
  await refreshMemoryState();
  if (disposed) return;

  // Build tabs: optional project/group tab + Global tab
  const requestedTmpScope = (
    (typeof folderPath === 'string' && isTmpFolder(folderPath)) ||
    (typeof scopeKey === 'string' && scopeKey.startsWith('local:') && isTmpFolder(scopeKey.slice(6)))
  );
  const effectiveScopeKey = requestedTmpScope ? 'global' : scopeKey;
  const tabs = [];
  if (effectiveScopeKey && effectiveScopeKey !== 'global') {
    tabs.push({
      scopeKey: effectiveScopeKey,
      label: label || (folderPath ? baseDirName(folderPath) : effectiveScopeKey),
      folderPath,
      isGlobal: false,
    });
  } else {
    // Opened from header: include active virtual project, active draft folder, or first mounted project as a convenient tab
    const activeNonTmp = (state.activeDraftFolders || []).find(p => !isTmpFolder(p));
    const activeVf = !activeNonTmp ? getActiveVirtualGroup() : null;
    if (activeVf) {
      tabs.push({
        scopeKey: `virtual:${activeVf.id}`,
        label: activeVf.name,
        folderPath: '',
        isGlobal: false,
      });
    } else {
      const defaultProjDir = activeNonTmp || (state.mounted || []).find(p => !isTmpFolder(p)) || '';
      if (defaultProjDir) {
        tabs.push({
          scopeKey: `local:${defaultProjDir}`,
          label: state.prefs.aliases?.[defaultProjDir] || baseDirName(defaultProjDir),
          folderPath: defaultProjDir,
          isGlobal: false,
        });
      }
    }
  }
  tabs.push({
    scopeKey: 'global',
    label: t('memory_global_label'),
    folderPath: '',
    isGlobal: true,
  });

  let activeTabKey = effectiveScopeKey === 'global'
    ? 'global'
    : (tabs.find(tb => tb.scopeKey === effectiveScopeKey)?.scopeKey || tabs[0].scopeKey);

  const makeTabDraft = key => {
    const existing = getMemoryScope(key);
    return {
      entries: Array.isArray(existing?.entries) ? existing.entries.map(e => ({...e})) : [],
      deletedFiles: new Set(),
      dirty: false,
      searchQuery: '',
      expandedIds: new Set(),
      editingIdx: -1,
      newTitle: '',
      newDesc: '',
      newBody: '',
      newPinned: false,
    };
  };

  const drafts = new Map();
  const getDraft = key => {
    if (!drafts.has(key)) drafts.set(key, makeTabDraft(key));
    return drafts.get(key);
  };
  for (const tb of tabs) drafts.set(tb.scopeKey, makeTabDraft(tb.scopeKey));

  const persistAll = async ({silent = false} = {}) => {
    if (typeof window.geminiLinuxFolders?.saveMemoryScope !== 'function') {
      showToast(t('bridge_unavailable'));
      return false;
    }
    const dirtyTabs = tabs.filter(tb => getDraft(tb.scopeKey).dirty);
    const toSave = dirtyTabs.length > 0 ? dirtyTabs : [tabs.find(tb => tb.scopeKey === activeTabKey) || tabs[0]];
    const savedLabels = [];
    for (const tb of toSave) {
      const dr = getDraft(tb.scopeKey);
      try {
        const res = await window.geminiLinuxFolders.saveMemoryScope({
          scopeKey: tb.scopeKey,
          label: tb.label,
          folderPath: tb.folderPath,
          entries: dr.entries,
          deletedFiles: [...dr.deletedFiles],
        });
        if (!res || !res.ok) {
          showToast(t('memory_save_failed', res?.error || 'unknown'));
          return false;
        }
        dr.deletedFiles.clear();
        dr.dirty = false;
        applyMemoryStateResponse(res);
        savedLabels.push(tb.label);
      } catch (err) {
        showToast(t('memory_save_failed', err?.message || err));
        return false;
      }
    }
    scheduleRender(0);
    if (!silent && savedLabels.length > 0) {
      showToast(t('memory_saved_toast', savedLabels.join(', ')));
    }
    return true;
  };

  const renderMemDialog = () => {
    const activeTab = tabs.find(tb => tb.scopeKey === activeTabKey) || tabs[0];
    const dr = getDraft(activeTab.scopeKey);
    const scopeInfo = state.memory?.scopeMeta?.[activeTab.scopeKey] || getMemoryScope(activeTab.scopeKey) || {};
    const diskMemDir = scopeInfo.memoryDir || state.memory.memoryRoot || '';

    modalEl.textContent = '';
    const dialog = document.createElement('div');
    dialog.className = 'gcf-dialog gcf-dialog-wide';
    dialog.addEventListener('keydown', ev => {
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === 's') {
        ev.preventDefault();
        ev.stopPropagation();
        persistAll().then(ok => {
          if (ok) closeModal();
        });
      }
    });

    // Header row
    const hdrRow = document.createElement('div');
    hdrRow.className = 'gcf-dialog-hdr';
    const h = document.createElement('h3');
    h.className = 'gcf-dialog-title';
    h.textContent = t('memory_modal_title', activeTab.label);
    hdrRow.appendChild(h);

    const hdrBtns = document.createElement('div');
    hdrBtns.style.display = 'flex';
    hdrBtns.style.gap = '6px';

    if (window.geminiLinuxFolders?.openInFileManager && diskMemDir) {
      const openDirBtn = document.createElement('button');
      openDirBtn.type = 'button';
      openDirBtn.className = 'gcf-btn';
      openDirBtn.textContent = t('memory_btn_open_dir');
      openDirBtn.addEventListener('click', async () => {
        const r = await window.geminiLinuxFolders.openInFileManager(diskMemDir);
        if (!r?.ok && state.memory.memoryRoot && diskMemDir !== state.memory.memoryRoot) {
          await window.geminiLinuxFolders.openInFileManager(state.memory.memoryRoot);
        }
      });
      hdrBtns.appendChild(openDirBtn);
    }

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'gcf-btn';
    refreshBtn.textContent = t('memory_btn_refresh');
    refreshBtn.addEventListener('click', async () => {
      await refreshMemoryState({includeContent: true});
      drafts.set(activeTab.scopeKey, makeTabDraft(activeTab.scopeKey));
      renderMemDialog();
    });
    hdrBtns.appendChild(refreshBtn);
    hdrRow.appendChild(hdrBtns);
    dialog.appendChild(hdrRow);

    // Tab bar (Project <-> Global)
    const tabRow = document.createElement('div');
    tabRow.className = 'gcf-mem-tabs';
    for (const tb of tabs) {
      const tbDraft = getDraft(tb.scopeKey);
      const tabBtn = document.createElement('button');
      tabBtn.type = 'button';
      tabBtn.className = 'gcf-mem-tab' + (tb.scopeKey === activeTab.scopeKey ? ' gcf-active' : '');
      tabBtn.textContent = tb.isGlobal
        ? t('memory_tab_global', tbDraft.entries.length)
        : t('memory_tab_project', tb.label, tbDraft.entries.length);
      tabBtn.title = tb.folderPath || tb.label;
      tabBtn.addEventListener('click', () => {
        activeTabKey = tb.scopeKey;
        renderMemDialog();
      });
      tabRow.appendChild(tabBtn);
    }
    dialog.appendChild(tabRow);

    const sub = document.createElement('div');
    sub.className = 'gcf-dialog-hint';
    sub.textContent = t('memory_modal_subtitle');
    dialog.appendChild(sub);

    // Git root sharing pill
    if (!activeTab.isGlobal && scopeInfo.sharedWithGitRoot && scopeInfo.canonicalRoot) {
      const gitBanner = document.createElement('div');
      gitBanner.className = 'gcf-mem-banner';
      gitBanner.textContent = t('memory_git_root_shared', scopeInfo.canonicalRoot);
      dialog.appendChild(gitBanner);
    }

    // Optional one-click legacy basic-memory import banner
    const legacyCnt = Number(scopeInfo.legacyBasicMemoryCount || 0);
    if (!activeTab.isGlobal && legacyCnt > 0 && typeof window.geminiLinuxFolders?.importLegacyMemory === 'function') {
      const legacyBar = document.createElement('div');
      legacyBar.className = 'gcf-mem-banner';
      const legacyText = document.createElement('span');
      legacyText.textContent = t('memory_legacy_banner', legacyCnt);
      const importBtn = document.createElement('button');
      importBtn.type = 'button';
      importBtn.className = 'gcf-btn';
      importBtn.textContent = t('memory_btn_import_legacy');
      importBtn.addEventListener('click', async () => {
        try {
          const res = await window.geminiLinuxFolders.importLegacyMemory({
            scopeKey: activeTab.scopeKey,
            label: activeTab.label,
          });
          if (res && res.ok) {
            if (res.state) applyMemoryStateResponse(res.state);
            drafts.set(activeTab.scopeKey, makeTabDraft(activeTab.scopeKey));
            scheduleRender(0);
            showToast(res.importedCount > 0 ? t('memory_import_done_toast', res.importedCount) : t('memory_import_none_toast'));
            renderMemDialog();
          }
        } catch {}
      });
      legacyBar.appendChild(legacyText);
      legacyBar.appendChild(importBtn);
      dialog.appendChild(legacyBar);
    }

    // Search + entry count row
    const searchRow = document.createElement('div');
    searchRow.className = 'gcf-mem-search-row';
    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'gcf-dialog-input';
    searchInput.placeholder = t('memory_search_ph');
    searchInput.value = dr.searchQuery;
    searchInput.addEventListener('input', () => {
      dr.searchQuery = searchInput.value;
      renderEntryList();
    });
    searchRow.appendChild(searchInput);
    dialog.appendChild(searchRow);

    const entriesLbl = document.createElement('div');
    entriesLbl.className = 'gcf-mem-label';
    entriesLbl.textContent = t('memory_entries_label', dr.entries.length);
    dialog.appendChild(entriesLbl);

    const listWrap = document.createElement('div');
    listWrap.className = 'gcf-mem-list';

    const renderEntryList = () => {
      listWrap.textContent = '';
      const q = dr.searchQuery.trim().toLowerCase();
      const sortedIndices = dr.entries
        .map((item, idx) => ({item, idx}))
        .sort((a, b) => {
          if (Boolean(a.item.pinned) !== Boolean(b.item.pinned)) return a.item.pinned ? -1 : 1;
          return (b.item.updatedAt || 0) - (a.item.updatedAt || 0);
        });

      const visible = q
        ? sortedIndices.filter(({item}) => {
            const hay = `${item.id || ''}\n${item.title || ''}\n${item.description || ''}\n${item.content || ''}`.toLowerCase();
            return hay.includes(q);
          })
        : sortedIndices;

      if (dr.entries.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'gcf-dialog-hint';
        empty.textContent = t('memory_entries_empty');
        listWrap.appendChild(empty);
        return;
      }
      if (visible.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'gcf-dialog-hint';
        empty.textContent = t('memory_entries_no_match');
        listWrap.appendChild(empty);
        return;
      }

      for (const {item, idx} of visible) {
        const card = document.createElement('div');
        card.className = 'gcf-mem-card' +
          (item.pinned ? ' gcf-pinned' : '') +
          (dr.editingIdx === idx ? ' gcf-editing' : '');

        const cardHdr = document.createElement('div');
        cardHdr.className = 'gcf-mem-card-hdr';

        const titleEl = document.createElement('span');
        titleEl.className = 'gcf-mem-card-title';
        titleEl.textContent = item.title;
        titleEl.title = item.title;
        cardHdr.appendChild(titleEl);

        if (item.id && !String(item.id).startsWith('mem_')) {
          const idBadge = document.createElement('span');
          idBadge.className = 'gcf-mem-id';
          idBadge.textContent = `[${item.id}]`;
          idBadge.title = item.id;
          cardHdr.appendChild(idBadge);
        }

        if (item.pinned) {
          const pinBadge = document.createElement('span');
          pinBadge.className = 'gcf-mem-pin-badge';
          pinBadge.textContent = t('memory_pinned_badge');
          cardHdr.appendChild(pinBadge);
        }

        const srcBadge = document.createElement('span');
        srcBadge.className = 'gcf-mem-src';
        srcBadge.textContent = item.source === 'assistant' ? t('memory_src_ai') : t('memory_src_user');
        cardHdr.appendChild(srcBadge);

        const pinBtn = document.createElement('button');
        pinBtn.type = 'button';
        pinBtn.className = 'gcf-icon-btn' + (item.pinned ? ' gcf-on gcf-accent' : '');
        pinBtn.title = item.pinned ? t('memory_btn_unpin') : t('memory_btn_pin');
        pinBtn.appendChild(makeSvgIcon(ICONS.pin, 13));
        pinBtn.addEventListener('click', () => {
          dr.entries[idx] = {...dr.entries[idx], pinned: !item.pinned};
          dr.dirty = true;
          renderEntryList();
        });
        cardHdr.appendChild(pinBtn);

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'gcf-icon-btn' + (dr.editingIdx === idx ? ' gcf-on gcf-accent' : '');
        editBtn.title = t('memory_btn_edit_entry');
        editBtn.appendChild(makeSvgIcon(ICONS.edit, 13));
        editBtn.addEventListener('click', () => {
          if (dr.editingIdx === idx) {
            dr.editingIdx = -1;
            dr.newTitle = '';
            dr.newDesc = '';
            dr.newBody = '';
            dr.newPinned = false;
          } else {
            dr.editingIdx = idx;
            dr.newTitle = item.title || '';
            dr.newDesc = item.description || '';
            dr.newBody = item.content || '';
            dr.newPinned = item.pinned === true;
          }
          renderMemDialog();
          if (dr.editingIdx === idx) {
            trackTimeout(() => {
              const ta = modalEl?.querySelector('.gcf-mem-entry-textarea');
              if (ta) {
                ta.focus();
                ta.selectionStart = ta.selectionEnd = ta.value.length;
              }
            }, 15);
          }
        });
        cardHdr.appendChild(editBtn);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'gcf-icon-btn';
        delBtn.title = t('btn_remove_from_group');
        delBtn.appendChild(makeSvgIcon(ICONS.close, 13));
        delBtn.addEventListener('click', () => {
          const [removed] = dr.entries.splice(idx, 1);
          if (removed?.fileName) dr.deletedFiles.add(removed.fileName);
          else if (removed?.id && !String(removed.id).startsWith('mem_')) dr.deletedFiles.add(`${removed.id}.md`);
          dr.dirty = true;
          if (dr.editingIdx === idx) {
            dr.editingIdx = -1;
            dr.newTitle = '';
            dr.newDesc = '';
            dr.newBody = '';
            dr.newPinned = false;
          } else if (dr.editingIdx > idx) {
            dr.editingIdx -= 1;
          }
          renderMemDialog();
        });
        cardHdr.appendChild(delBtn);
        card.appendChild(cardHdr);

        if (item.description && item.description !== item.title) {
          const descEl = document.createElement('div');
          descEl.className = 'gcf-mem-card-desc';
          descEl.textContent = item.description;
          card.appendChild(descEl);
        }

        const expandKey = item.id || `${idx}`;
        const bodyEl = document.createElement('div');
        bodyEl.className = 'gcf-mem-card-body' + (dr.expandedIds.has(expandKey) ? ' gcf-expanded' : '');
        bodyEl.textContent = item.content;
        bodyEl.addEventListener('click', () => {
          if (dr.expandedIds.has(expandKey)) dr.expandedIds.delete(expandKey);
          else dr.expandedIds.add(expandKey);
          bodyEl.classList.toggle('gcf-expanded', dr.expandedIds.has(expandKey));
        });
        card.appendChild(bodyEl);

        listWrap.appendChild(card);
      }
    };

    renderEntryList();
    dialog.appendChild(listWrap);

    // Quick add / inline edit box
    const addBox = document.createElement('div');
    addBox.className = 'gcf-mem-add-box';

    const titleRow = document.createElement('div');
    titleRow.className = 'gcf-quick-row';
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.className = 'gcf-dialog-input';
    titleInput.placeholder = t('memory_entry_title_ph');
    titleInput.value = dr.newTitle;
    titleInput.addEventListener('input', () => {
      dr.newTitle = titleInput.value;
    });

    const isEditing = dr.editingIdx >= 0 && dr.editingIdx < dr.entries.length;
    let cancelEditBtn = null;
    if (isEditing) {
      cancelEditBtn = document.createElement('button');
      cancelEditBtn.type = 'button';
      cancelEditBtn.className = 'gcf-btn';
      cancelEditBtn.textContent = t('memory_btn_cancel_edit');
      cancelEditBtn.addEventListener('click', () => {
        dr.editingIdx = -1;
        dr.newTitle = '';
        dr.newDesc = '';
        dr.newBody = '';
        dr.newPinned = false;
        renderMemDialog();
      });
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'gcf-btn' + (isEditing ? ' gcf-btn-primary' : '');
    addBtn.textContent = isEditing ? t('memory_btn_update_entry') : t('memory_btn_add_entry');

    const descInput = document.createElement('input');
    descInput.type = 'text';
    descInput.className = 'gcf-dialog-input';
    descInput.placeholder = t('memory_entry_desc_ph');
    descInput.value = dr.newDesc;
    descInput.addEventListener('input', () => {
      dr.newDesc = descInput.value;
    });

    const bodyInput = document.createElement('textarea');
    bodyInput.className = 'gcf-mem-entry-textarea';
    bodyInput.rows = 3;
    bodyInput.placeholder = t('memory_entry_body_multi_ph');
    bodyInput.value = dr.newBody;
    bodyInput.addEventListener('input', () => {
      dr.newBody = bodyInput.value;
    });

    const pinCheckRow = document.createElement('label');
    pinCheckRow.className = 'gcf-check-row';
    pinCheckRow.style.padding = '2px 4px';
    const pinChk = document.createElement('input');
    pinChk.type = 'checkbox';
    pinChk.checked = dr.newPinned === true;
    pinChk.addEventListener('change', () => {
      dr.newPinned = pinChk.checked;
    });
    const pinLbl = document.createElement('span');
    pinLbl.className = 'gcf-check-label';
    pinLbl.textContent = t('memory_pin_checkbox');
    pinCheckRow.appendChild(pinChk);
    pinCheckRow.appendChild(pinLbl);

    const doAddEntry = () => {
      const tt = dr.newTitle.trim();
      const bb = dr.newBody.trim();
      if (!tt || !bb) return;
      const dd = dr.newDesc.trim() ||
        bb.split('\n').map(l => l.trim().replace(/^[#>*•\-\s]+/, '')).find(Boolean)?.slice(0, 140) || tt;
      const now = Date.now();
      if (dr.editingIdx >= 0 && dr.editingIdx < dr.entries.length) {
        if (dr.entries[dr.editingIdx]?.fileName) dr.deletedFiles.delete(dr.entries[dr.editingIdx].fileName);
        dr.entries[dr.editingIdx] = {
          ...dr.entries[dr.editingIdx],
          title: tt,
          description: dd,
          content: bb,
          pinned: dr.newPinned === true,
          source: 'user',
          updatedAt: now,
        };
      } else {
        const lower = tt.toLowerCase();
        const hitIdx = dr.entries.findIndex(e => String(e.title || '').trim().toLowerCase() === lower);
        if (hitIdx >= 0) {
          if (dr.entries[hitIdx]?.fileName) dr.deletedFiles.delete(dr.entries[hitIdx].fileName);
          dr.entries[hitIdx] = {
            ...dr.entries[hitIdx],
            title: tt,
            description: dd,
            content: bb,
            pinned: dr.newPinned === true,
            source: 'user',
            updatedAt: now,
          };
        } else {
          dr.entries.push({
            id: `mem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            title: tt,
            description: dd,
            content: bb,
            pinned: dr.newPinned === true,
            source: 'user',
            createdAt: now,
            updatedAt: now,
          });
        }
      }
      dr.dirty = true;
      dr.editingIdx = -1;
      dr.newTitle = '';
      dr.newDesc = '';
      dr.newBody = '';
      dr.newPinned = false;
      renderMemDialog();
    };
    addBtn.addEventListener('click', doAddEntry);
    for (const inp of [titleInput, descInput, bodyInput]) {
      inp.addEventListener('keydown', ev => {
        if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
          ev.preventDefault();
          doAddEntry();
        }
      });
    }

    titleRow.appendChild(titleInput);
    if (cancelEditBtn) titleRow.appendChild(cancelEditBtn);
    titleRow.appendChild(addBtn);
    addBox.appendChild(titleRow);
    addBox.appendChild(descInput);
    addBox.appendChild(bodyInput);
    addBox.appendChild(pinCheckRow);
    dialog.appendChild(addBox);

    // Footer with auto-inject toggle, summarize prompt helper, and save
    const footerWrap = document.createElement('div');
    footerWrap.className = 'gcf-mem-footer-wrap';

    const autoRow = document.createElement('label');
    autoRow.className = 'gcf-check-row';
    autoRow.style.padding = '2px 4px';
    const autoChk = document.createElement('input');
    autoChk.type = 'checkbox';
    autoChk.checked = state.memory.autoInjectOnFirstMessage !== false;
    autoChk.addEventListener('change', async () => {
      state.memory.autoInjectOnFirstMessage = autoChk.checked;
      try {
        await window.geminiLinuxFolders?.setMemorySettings?.({autoInjectOnFirstMessage: autoChk.checked});
      } catch {}
    });
    const autoSpan = document.createElement('span');
    autoSpan.className = 'gcf-check-label';
    autoSpan.textContent = t('memory_auto_inject');
    autoRow.appendChild(autoChk);
    autoRow.appendChild(autoSpan);
    footerWrap.appendChild(autoRow);

    const btnRow = document.createElement('div');
    btnRow.className = 'gcf-mem-footer-row';

    const summarizeBtn = document.createElement('button');
    summarizeBtn.type = 'button';
    summarizeBtn.className = 'gcf-btn';
    summarizeBtn.textContent = t('memory_btn_summarize');
    summarizeBtn.addEventListener('click', () => {
      const editor = findMainChatEditor();
      if (!editor) {
        showToast(t('memory_no_input'));
        return;
      }
      const promptText = activeTab.isGlobal
        ? '请提炼当前对话中适用于所有项目的个人偏好或通用工作约定（不要包含密钥或过程日志），调用内置 MCP `memory` 的 `remember`（layer: "global"）或 `update_memory` 保存。'
        : '请提炼当前对话中值得长期保留的项目约定、架构结论或避坑要点（不要包含密钥或过程日志），调用内置 MCP `memory` 的 `remember`（layer: "project"）或 `update_memory` 保存。';
      closeModal();
      setEditorText(editor, promptText);
      showToast(t('memory_prompt_inserted'));
    });

    const rightBtns = document.createElement('div');
    rightBtns.style.display = 'flex';
    rightBtns.style.gap = '8px';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'gcf-btn';
    cancelBtn.textContent = t('btn_cancel');
    cancelBtn.addEventListener('click', () => closeModal());

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'gcf-btn gcf-btn-primary';
    saveBtn.textContent = t('memory_btn_save');
    saveBtn.addEventListener('click', async () => {
      // Auto-commit pending text in the add/edit box if the user filled it out before clicking Save
      if (dr.newTitle.trim() && dr.newBody.trim()) {
        doAddEntry();
      }
      const ok = await persistAll();
      if (ok) closeModal();
    });

    rightBtns.appendChild(cancelBtn);
    rightBtns.appendChild(saveBtn);
    btnRow.appendChild(summarizeBtn);
    btnRow.appendChild(rightBtns);
    footerWrap.appendChild(btnRow);
    dialog.appendChild(footerWrap);

    modalEl.appendChild(dialog);
  };

  memoryModalOpen = true;
  renderMemDialog();
  modalEl.style.display = 'flex';
  refreshMemoryState({includeContent: true}).then(() => {
    if (disposed || !memoryModalOpen) return;
    for (const tb of tabs) {
      const dr = drafts.get(tb.scopeKey);
      if (!dr || !dr.dirty) {
        drafts.set(tb.scopeKey, makeTabDraft(tb.scopeKey));
      }
    }
    renderMemDialog();
  });
}

function openLocalFolderMenu(anchorEl, entry, point = null) {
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

  if (!entry.isTmp) {
    const memCnt = scopeMemoryCount(entry.key);
    addItem(memCnt > 0 ? t('menu_project_memory_count', memCnt) : t('menu_project_memory'), () => {
      openProjectMemoryModal({
        scopeKey: entry.key,
        label: entry.displayName,
        folderPath: entry.dirPath,
      });
    });
  }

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

  positionPopover(anchorEl, point);
}

function openVirtualFolderMenu(anchorEl, entry, point = null) {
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

  const memCnt = scopeMemoryCount(entry.key);
  addItem(memCnt > 0 ? t('menu_project_memory_count', memCnt) : t('menu_project_memory'), () => {
    openProjectMemoryModal({
      scopeKey: entry.key,
      label: entry.name,
    });
  });

  addItem(t('btn_add_current_to_group'), () => {
    closePopover();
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

  positionPopover(anchorEl, point);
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

function ensureRootShell() {
  if (!rootEl) return;
  if (!headerSlotEl) {
    headerSlotEl = document.createElement('div');
    headerSlotEl.className = 'gcf-header-slot';
  }
  if (!toastSlotEl) {
    toastSlotEl = document.createElement('div');
    toastSlotEl.className = 'gcf-toast-slot';
  }
  if (!bannerSlotEl) {
    bannerSlotEl = document.createElement('div');
    bannerSlotEl.className = 'gcf-banner-slot';
  }
  if (!searchSlotEl) {
    searchSlotEl = document.createElement('div');
    searchSlotEl.className = 'gcf-search-slot';
  }
  if (!listSlotEl) {
    listSlotEl = document.createElement('div');
    listSlotEl.className = 'gcf-list-slot';
  }
  if (!dividerEl) {
    dividerEl = document.createElement('div');
    dividerEl.className = 'gcf-divider';
  }
  const slots = [headerSlotEl, toastSlotEl, bannerSlotEl, searchSlotEl, listSlotEl, dividerEl];
  for (let i = 0; i < slots.length; i++) {
    if (slots[i].parentNode !== rootEl) {
      rootEl.appendChild(slots[i]);
    }
  }
}

function ensureSearchControls() {
  if (searchWrapEl && searchInputEl) return;
  searchWrapEl = document.createElement('div');
  searchWrapEl.className = 'gcf-search-wrap';
  searchInputEl = document.createElement('input');
  searchInputEl.type = 'text';
  searchInputEl.className = 'gcf-search-input';
  searchInputEl.placeholder = t('search_placeholder');
  searchInputEl.value = state.searchQuery;
  searchInputEl.addEventListener('compositionstart', () => {
    searchComposing = true;
  });
  searchInputEl.addEventListener('compositionend', () => {
    searchComposing = false;
    if (state.searchQuery !== searchInputEl.value) {
      state.searchQuery = searchInputEl.value;
      renderList();
    }
  });
  searchInputEl.addEventListener('input', ev => {
    if (searchComposing || ev?.isComposing) return;
    if (state.searchQuery !== searchInputEl.value) {
      state.searchQuery = searchInputEl.value;
      renderList();
    }
  });
  searchInputEl.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && !searchComposing && !ev.isComposing) {
      state.searchQuery = '';
      state.searchOpen = false;
      searchInputEl.value = '';
      scheduleRender(0);
    }
  });
  searchWrapEl.appendChild(searchInputEl);
}

function renderList(activeCid = currentChatId()) {
  if (disposed || !listSlotEl) return;
  listSlotEl.textContent = '';

  if (state.prefs.sectionCollapsed) return;

  if (!state.bridgeAvailable) {
    const msg = document.createElement('div');
    msg.className = 'gcf-empty';
    msg.textContent = t('bridge_unavailable');
    listSlotEl.appendChild(msg);
    return;
  }

  const query = state.searchQuery.trim().toLowerCase();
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
    listSlotEl.appendChild(empty);
  }

  if (filteredLocal.length > 0) {
    if (filteredVirtual.length > 0) {
      const sub = document.createElement('div');
      sub.className = 'gcf-sublabel';
      sub.textContent = t('group_local');
      listSlotEl.appendChild(sub);
    }

    for (const entry of filteredLocal) {
      const defaultCollapsed = entry.isTmp || entry.chats.length === 0;
      const collapsed = isFolderCollapsed(entry.key, defaultCollapsed);
      const containsActive = Boolean(collapsed && activeCid && entry.chats.some(c => c.chatId === activeCid));
      const block = document.createElement('div');
      block.className = 'gcf-folder-block';

      const row = document.createElement('div');
      row.className = 'gcf-folder-row' +
        (entry.pinned ? ' gcf-pinned' : '') +
        (entry.hidden ? ' gcf-hidden-item' : '') +
        (containsActive ? ' gcf-has-active' : '');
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

      if (!entry.isTmp && hasScopeMemory(entry.key)) {
        const dot = document.createElement('span');
        dot.className = 'gcf-mem-dot';
        dot.title = t('memory_badge_title');
        row.appendChild(dot);
      }

      if (entry.chats.length > 0) {
        const cnt = document.createElement('span');
        cnt.className = 'gcf-count';
        cnt.textContent = String(entry.chats.length);
        row.appendChild(cnt);
      }

      const rowActions = document.createElement('span');
      rowActions.className = 'gcf-row-actions';

      if (!entry.isTmp) {
        const memBtn = document.createElement('button');
        memBtn.type = 'button';
        memBtn.className = 'gcf-icon-btn' + (hasScopeMemory(entry.key) ? ' gcf-accent' : '');
        memBtn.title = t('menu_project_memory');
        memBtn.appendChild(makeSvgIcon(ICONS.memory, 14));
        memBtn.addEventListener('click', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          openProjectMemoryModal({
            scopeKey: entry.key,
            label: entry.displayName,
            folderPath: entry.dirPath,
          });
        });
        rowActions.appendChild(memBtn);
      }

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
      row.addEventListener('contextmenu', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        openLocalFolderMenu(moreBtn, entry, {x: ev.clientX, y: ev.clientY});
      });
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

      listSlotEl.appendChild(block);
    }
  }

  if (filteredVirtual.length > 0) {
    const sub = document.createElement('div');
    sub.className = 'gcf-sublabel';
    sub.textContent = t('group_virtual');
    listSlotEl.appendChild(sub);

    for (const entry of filteredVirtual) {
      const collapsed = isFolderCollapsed(entry.key, false);
      const containsActive = Boolean(
        (collapsed && activeCid && entry.chats.some(c => c.chatId === activeCid)) ||
        (!activeCid && state.activeVirtualGroupId === entry.id)
      );
      const block = document.createElement('div');
      block.className = 'gcf-folder-block';

      const row = document.createElement('div');
      row.className = 'gcf-folder-row' +
        (entry.pinned ? ' gcf-pinned' : '') +
        (containsActive ? ' gcf-has-active' : '');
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

      if (hasScopeMemory(entry.key)) {
        const dot = document.createElement('span');
        dot.className = 'gcf-mem-dot';
        dot.title = t('memory_badge_title');
        row.appendChild(dot);
      }

      if (entry.chats.length > 0) {
        const cnt = document.createElement('span');
        cnt.className = 'gcf-count';
        cnt.textContent = String(entry.chats.length);
        row.appendChild(cnt);
      }

      const rowActions = document.createElement('span');
      rowActions.className = 'gcf-row-actions';

      const memBtn = document.createElement('button');
      memBtn.type = 'button';
      memBtn.className = 'gcf-icon-btn' + (hasScopeMemory(entry.key) ? ' gcf-accent' : '');
      memBtn.title = t('menu_project_memory');
      memBtn.appendChild(makeSvgIcon(ICONS.memory, 14));
      memBtn.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        openProjectMemoryModal({
          scopeKey: entry.key,
          label: entry.name,
        });
      });
      rowActions.appendChild(memBtn);

      const newVirtualBtn = document.createElement('button');
      newVirtualBtn.type = 'button';
      newVirtualBtn.className = 'gcf-icon-btn gcf-accent';
      newVirtualBtn.title = t('btn_new_chat_in_virtual');
      newVirtualBtn.appendChild(makeSvgIcon(ICONS.plus, 15));
      newVirtualBtn.addEventListener('click', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        startNewChatInVirtualFolder(entry.id, entry.name);
      });
      rowActions.appendChild(newVirtualBtn);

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
      row.addEventListener('contextmenu', ev => {
        ev.preventDefault();
        ev.stopPropagation();
        openVirtualFolderMenu(moreBtn, entry, {x: ev.clientX, y: ev.clientY});
      });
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

      listSlotEl.appendChild(block);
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
    listSlotEl.appendChild(footerBar);
  }
}

function render() {
  if (disposed) return;
  if (!ensureMounted()) return;
  ensureRootShell();

  const activeCid = currentChatId();

  // Header
  headerSlotEl.textContent = '';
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

  const globalMemBtn = document.createElement('button');
  globalMemBtn.type = 'button';
  globalMemBtn.className = 'gcf-icon-btn' + (globalMemoryCount() > 0 ? ' gcf-accent' : '');
  globalMemBtn.title = t('btn_open_memory');
  globalMemBtn.appendChild(makeSvgIcon(ICONS.memory, 14));
  globalMemBtn.addEventListener('click', ev => {
    ev.stopPropagation();
    openProjectMemoryModal({scopeKey: 'global'});
  });
  actions.appendChild(globalMemBtn);

  const searchBtn = document.createElement('button');
  searchBtn.type = 'button';
  searchBtn.className = 'gcf-icon-btn' + (state.searchOpen ? ' gcf-on' : '');
  searchBtn.title = t('btn_search');
  searchBtn.appendChild(makeSvgIcon(ICONS.search, 14));
  searchBtn.addEventListener('click', ev => {
    ev.stopPropagation();
    state.searchOpen = !state.searchOpen;
    if (!state.searchOpen) {
      state.searchQuery = '';
      searchComposing = false;
    }
    if (state.searchOpen && state.prefs.sectionCollapsed) {
      savePrefsPatch({sectionCollapsed: false});
    } else {
      scheduleRender(0);
    }
    if (state.searchOpen) {
      trackTimeout(() => rootEl?.querySelector('.gcf-search-input')?.focus?.(), 20);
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
  headerSlotEl.appendChild(hdr);

  // Toast
  renderToastSlot();

  // Active virtual project draft banner
  bannerSlotEl.textContent = '';
  const activeVirtualBannerGroup = getActiveVirtualGroup();
  if (activeVirtualBannerGroup) {
    const banner = document.createElement('div');
    banner.className = 'gcf-virtual-banner';
    banner.appendChild(makeSvgIcon(ICONS.tagGroup, 13));
    const bLabel = document.createElement('span');
    bLabel.className = 'gcf-virtual-banner-label';
    bLabel.textContent = t('virtual_draft_banner', activeVirtualBannerGroup.name);
    bLabel.title = activeVirtualBannerGroup.name;
    banner.appendChild(bLabel);
    const bClose = document.createElement('button');
    bClose.type = 'button';
    bClose.className = 'gcf-virtual-banner-close';
    bClose.textContent = '×';
    bClose.title = t('virtual_draft_clear');
    bClose.addEventListener('click', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      clearActiveVirtualGroup();
    });
    banner.appendChild(bClose);
    bannerSlotEl.appendChild(banner);
  }

  // Persistent search bar (never recreated while open, so CJK IME composition is never interrupted)
  const showSearch = !state.prefs.sectionCollapsed && state.bridgeAvailable && state.searchOpen;
  if (showSearch) {
    ensureSearchControls();
    searchInputEl.placeholder = t('search_placeholder');
    if (!searchComposing && searchInputEl.value !== state.searchQuery) {
      searchInputEl.value = state.searchQuery;
    }
    if (searchWrapEl.parentNode !== searchSlotEl) {
      searchSlotEl.textContent = '';
      searchSlotEl.appendChild(searchWrapEl);
    }
  } else {
    searchComposing = false;
    if (searchWrapEl && searchWrapEl.parentNode) {
      searchWrapEl.remove();
    }
    if (searchInputEl && !state.searchOpen && searchInputEl.value !== '') {
      searchInputEl.value = '';
    }
  }

  // Folder list section
  renderList(activeCid);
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

function isAutocompletePopupOpen() {
  const fmPopup = document.getElementById('gdu-file-mention-popup');
  if (fmPopup && fmPopup.style.display && fmPopup.style.display !== 'none') {
    return true;
  }
  if (!document.documentElement?.classList?.contains('gdu-fm-suppress-native')) {
    const nativePanels = document.querySelectorAll(
      '.cdk-overlay-container .mat-mdc-autocomplete-panel, .cdk-overlay-container [role="listbox"], .cdk-overlay-container [role="menu"]'
    );
    for (const panel of nativePanels) {
      if (!panel || !panel.isConnected) continue;
      const rect = typeof panel.getBoundingClientRect === 'function' ? panel.getBoundingClientRect() : null;
      if (rect && rect.width > 4 && rect.height > 4) return true;
    }
  }
  return false;
}

function onDocKeyDown(ev) {
  if (ev.key === 'Escape') {
    closePopover();
    closeModal();
    return;
  }
  if (
    ev.key === 'Enter' &&
    !ev.shiftKey &&
    !ev.ctrlKey &&
    !ev.altKey &&
    !ev.metaKey &&
    !ev.isComposing
  ) {
    const editor = findMainChatEditor();
    if (editor && (ev.target === editor || editor.contains(ev.target)) && !isAutocompletePopupOpen()) {
      maybeAutoInjectProjectMemory();
    }
  }
}

function onDocPointerDown(ev) {
  const target = ev?.target;
  if (!target || typeof target.closest !== 'function') return;
  const sendBtn = target.closest(
    'button.send-button, [data-test-id="send-button"], button[aria-label*="Send"], button[aria-label*="发送"], button[aria-label*="傳送"]'
  );
  if (sendBtn && !(rootEl && rootEl.contains(sendBtn))) {
    maybeAutoInjectProjectMemory();
  }
}

function checkHrefChange() {
  if (disposed) return;
  const href = location.href || '';
  if (href !== lastHref) {
    const prevCid = lastChatId;
    const nextCid = currentChatId();
    lastHref = href;
    lastChatId = nextCid;

    if (!prevCid && nextCid && state.activeVirtualGroupId) {
      const targetGroupId = state.activeVirtualGroupId;
      state.activeVirtualGroupId = '';
      state.pendingVirtualGroupUntil = 0;
      const alreadyKnown = Boolean(state.prefs.chatIndex?.[nextCid]) ||
        (state.prefs.virtualFolders || []).some(vf => Array.isArray(vf.chatIds) && vf.chatIds.includes(nextCid));
      if (!alreadyKnown) {
        addChatToVirtualFolder(targetGroupId, nextCid);
      }
      refreshState();
      return;
    }

    scanDomChats();
    refreshActiveDraftFolders();
    if (!nextCid) {
      refreshMemoryState();
      refreshPendingVirtualGroup();
    } else if (Date.now() >= state.pendingVirtualGroupUntil) {
      state.activeVirtualGroupId = '';
    }
    scheduleRender(30);
  }
}

function onClassAttrMutation() {
  if (disposed) return;
  syncThemeClasses();
  updateCompactVisibility();
}

function syncClassObservers() {
  if (disposed || typeof MutationObserver !== 'function') return;
  const docEl = document.documentElement || null;
  const body = document.body || null;
  if (docEl !== observedDocElForTheme || body !== observedBodyForTheme) {
    if (themeClassObserver) {
      try { themeClassObserver.disconnect(); } catch {}
      themeClassObserver = null;
    }
    observedDocElForTheme = docEl;
    observedBodyForTheme = body;
    if (docEl || body) {
      themeClassObserver = new MutationObserver(onClassAttrMutation);
      const opts = {attributes: true, attributeFilter: ['class']};
      if (docEl) {
        try { themeClassObserver.observe(docEl, opts); } catch {}
      }
      if (body) {
        try { themeClassObserver.observe(body, opts); } catch {}
      }
    }
  }

  const sidenav = document.querySelector('bard-sidenav');
  if (sidenav !== lastClassObservedSidenav) {
    if (sidenavClassObserver) {
      try { sidenavClassObserver.disconnect(); } catch {}
      sidenavClassObserver = null;
    }
    lastClassObservedSidenav = sidenav || null;
    if (sidenav) {
      sidenavClassObserver = new MutationObserver(onClassAttrMutation);
      try {
        sidenavClassObserver.observe(sidenav, {attributes: true, attributeFilter: ['class']});
      } catch {}
    }
  }
}

function onDomMutations(mutations) {
  if (disposed) return;
  let relevant = false;
  for (const m of mutations) {
    const target = m.target;
    if (rootEl && (target === rootEl || rootEl.contains(target))) continue;
    if (popoverEl && (target === popoverEl || popoverEl.contains(target))) continue;
    if (modalEl && (target === modalEl || modalEl.contains(target))) continue;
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
}

function startObservers() {
  if (disposed) return;
  if (!domUnsub && typeof geminiUserscript?.onDomMutation === 'function') {
    domUnsub = geminiUserscript.onDomMutation(onDomMutations, {childList: true});
  }
  syncClassObservers();
  if (!document.body) {
    trackTimeout(startObservers, 150);
  }
}

// Init
lastHref = location.href || '';
lastChatId = currentChatId();
document.addEventListener('click', onDocClick, true);
document.addEventListener('keydown', onDocKeyDown, true);
document.addEventListener('pointerdown', onDocPointerDown, true);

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

if (typeof geminiUserscript?.onRouteChange === 'function') {
  const offRoute = geminiUserscript.onRouteChange(checkHrefChange);
  if (typeof offRoute === 'function') unsubscribers.push(offRoute);
}

if (typeof window.navigation?.addEventListener !== 'function') {
  hrefPollTimer = setInterval(checkHrefChange, 600);
}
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
  if (domUnsub) {
    try { domUnsub(); } catch {}
    domUnsub = null;
  }
  if (themeClassObserver) {
    try { themeClassObserver.disconnect(); } catch {}
    themeClassObserver = null;
  }
  if (sidenavClassObserver) {
    try { sidenavClassObserver.disconnect(); } catch {}
    sidenavClassObserver = null;
  }
  observedDocElForTheme = null;
  observedBodyForTheme = null;
  lastClassObservedSidenav = null;
  lastObservedSidenav = null;
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  document.removeEventListener('click', onDocClick, true);
  document.removeEventListener('keydown', onDocKeyDown, true);
  document.removeEventListener('pointerdown', onDocPointerDown, true);
  for (const off of unsubscribers) {
    try { off(); } catch {}
  }
  unsubscribers.length = 0;
  rootEl?.remove();
  popoverEl?.remove();
  modalEl?.remove();
  styleEl?.remove();
  rootEl = null;
  headerSlotEl = null;
  toastSlotEl = null;
  bannerSlotEl = null;
  searchSlotEl = null;
  listSlotEl = null;
  dividerEl = null;
  searchWrapEl = null;
  searchInputEl = null;
  searchComposing = false;
  popoverEl = null;
  modalEl = null;
  styleEl = null;
});
