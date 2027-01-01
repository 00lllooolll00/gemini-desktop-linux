// SPDX-License-Identifier: MIT
'use strict';

const electron = require('electron');
const {app, Menu, Notification, Tray, clipboard, desktopCapturer, globalShortcut, nativeImage, screen, session, shell, dialog, webContents} = electron;
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync, spawn} = require('node:child_process');

const {createWindowManager} = require('./linux-window.cjs');
const {createCaptureManager} = require('./linux-capture-mgr.cjs');
const {createWorkspaceManager} = require('./linux-workspace.cjs');
const {createMemoryManager} = require('./linux-memory.cjs');
const {createBtwManager} = require('./linux-btw.cjs');

const desktopId = 'com.google.Gemini.desktop';
const stateDir = () => path.join((process.env.XDG_STATE_HOME || '').trim() || path.join(os.homedir(), '.local', 'state'), 'gemini-desktop');
const cacheDir = () => path.join((process.env.XDG_CACHE_HOME || '').trim() || path.join(os.homedir(), '.cache'), 'gemini-desktop');
const dataDir = () => path.join((process.env.XDG_DATA_HOME || '').trim() || path.join(os.homedir(), '.local', 'share'), 'gemini-desktop');
const memoryDir = () => {
  const envDir = (process.env.GEMINI_MEMORY_DIR || '').trim();
  if (envDir) return path.resolve(envDir);
  return path.join(dataDir(), 'memory');
};
const tasksDir = () => path.join(dataDir(), 'tasks');
const configDir = () => path.join((process.env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config'), 'gemini-desktop');
const electronUserDataDir = () => path.join(configDir(), 'electron');
const logDir = () => path.join(stateDir(), 'logs');
const crashDir = () => path.join(stateDir(), 'Crashpad');
const connectorLogPath = () => path.join(stateDir(), 'connector.log');
const sandboxConfigFile = () => path.join(configDir(), 'sandbox.json');
const chatFoldersConfigFile = () => path.join(configDir(), 'chat-folders.json');
const autostartFile = () => path.join((process.env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config'), 'autostart', desktopId);

function configureUserData() {
  windowMgr.ensureUsageWebContentsGuard();
  btwMgr.ensureBtwWebContentsGuard();
  require('./linux-userscripts.cjs').init();
  windowMgr.initUiZoom();
  if (app.commandLine.hasSwitch('user-data-dir')) return app.getPath('userData');
  const dir = electronUserDataDir();
  try { fs.mkdirSync(dir, {recursive: true, mode: 0o700}); } catch {}
  app.setPath('userData', dir);
  app.setPath('sessionData', dir);
  return dir;
}

function connectorSocketPath() {
  syncProxyEnvSync();
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (runtimeDir && runtimeDir.trim()) {
    return path.join(runtimeDir.trim(), 'google-gemini-connector.sock');
  }
  const dir = stateDir();
  try { fs.mkdirSync(dir, {recursive: true, mode: 0o700}); } catch {}
  return path.join(dir, 'google-gemini-connector.sock');
}

const CONNECTOR_PROXY_PROBE_URL = 'https://robinfrontend-pa.googleapis.com';
const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1';
const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];

function hasProxyEnv(env = process.env) {
  if (!env) return false;
  return PROXY_ENV_KEYS.some(key => typeof env[key] === 'string' && env[key].trim() !== '');
}

function parseChromiumProxyString(raw) {
  if (typeof raw !== 'string') return null;
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (/^DIRECT$/i.test(trimmed)) return null;
    const match = trimmed.match(/^(PROXY|HTTP|HTTPS|SOCKS5|SOCKS)\s+(.+)$/i);
    if (!match) continue;
    const kind = match[1].toUpperCase();
    const authority = match[2].trim();
    if (!authority || /\s/.test(authority)) continue;
    const scheme = kind === 'HTTPS'
      ? 'https'
      : (kind === 'SOCKS5' || kind === 'SOCKS') ? 'socks5' : 'http';
    const candidate = `${scheme}://${authority}`;
    try {
      const parsed = new URL(candidate);
      if (parsed.hostname) return candidate;
    } catch {}
  }
  return null;
}

function applyProxyEnv(env, proxyUrl, noProxy = DEFAULT_NO_PROXY) {
  if (!env || !proxyUrl || hasProxyEnv(env)) return null;
  env.HTTPS_PROXY = proxyUrl;
  env.https_proxy = proxyUrl;
  env.HTTP_PROXY = proxyUrl;
  env.http_proxy = proxyUrl;
  const hasNoProxy = ['NO_PROXY', 'no_proxy'].some(k => typeof env[k] === 'string' && env[k].trim() !== '');
  if (!hasNoProxy) {
    const resolvedNoProxy = typeof noProxy === 'string' && noProxy.trim() ? noProxy.trim() : DEFAULT_NO_PROXY;
    env.NO_PROXY = resolvedNoProxy;
    env.no_proxy = resolvedNoProxy;
  }
  return proxyUrl;
}

function normalizeProxyUrl(raw, defaultScheme = 'http') {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `${defaultScheme}://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) return null;
    if (!['http:', 'https:', 'socks5:', 'socks5h:', 'socks:'].includes(parsed.protocol)) return null;
    return parsed.protocol === 'socks:' ? candidate.replace(/^socks:/i, 'socks5:') : candidate;
  } catch {
    return null;
  }
}

function parseProxyServerSwitch(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = raw.split(';').map(s => s.trim()).filter(Boolean);
  let fallback = null;
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq > 0 && !part.slice(0, eq).includes('://')) {
      const key = part.slice(0, eq).trim().toLowerCase();
      const val = part.slice(eq + 1).trim();
      const url = normalizeProxyUrl(val, key === 'socks' || key === 'socks5' ? 'socks5' : 'http');
      if (!url) continue;
      if (key === 'https') return url;
      if (!fallback && (key === 'http' || key === 'socks' || key === 'socks5')) fallback = url;
    } else {
      const url = normalizeProxyUrl(part, 'http');
      if (url && !fallback) fallback = url;
    }
  }
  return fallback;
}

function parseGsettingsProxyOutput(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let mode = '';
  const endpoints = {https: {host: '', port: 0}, http: {host: '', port: 0}, socks: {host: '', port: 0}};
  let ignoreHosts = null;

  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^org\.gnome\.system\.proxy(?:\.(https|http|socks))?\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const section = m[1] || '';
    const key = m[2];
    const val = m[3].trim();
    const unquote = s => s.replace(/^'(.*)'$/, '$1').trim();

    if (!section && key === 'mode') {
      mode = unquote(val).toLowerCase();
    } else if (!section && key === 'ignore-hosts') {
      const items = [...val.matchAll(/'([^']+)'/g)].map(x => x[1].trim()).filter(Boolean);
      if (items.length > 0) ignoreHosts = items.join(',');
    } else if (section && key === 'host') {
      endpoints[section].host = unquote(val);
    } else if (section && key === 'port') {
      const port = Number.parseInt(val, 10);
      if (Number.isInteger(port) && port > 0 && port <= 65535) endpoints[section].port = port;
    }
  }

  if (mode !== 'manual') return null;
  const formatHost = h => (h.includes(':') && !h.startsWith('[') ? `[${h}]` : h);
  for (const [section, scheme] of [['https', 'http'], ['http', 'http'], ['socks', 'socks5']]) {
    const {host, port} = endpoints[section];
    if (host && port > 0) {
      const url = normalizeProxyUrl(`${scheme}://${formatHost(host)}:${port}`, scheme);
      if (url) return {proxyUrl: url, noProxy: ignoreHosts};
    }
  }
  return null;
}

function parseKioslavercProxy(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let inProxySettings = false;
  let proxyType = -1;
  let httpsProxy = '';
  let httpProxy = '';
  let socksProxy = '';
  let noProxyFor = '';
  let reversedException = false;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      inProxySettings = trimmed === '[Proxy Settings]';
      continue;
    }
    if (!inProxySettings) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key === 'ProxyType') proxyType = Number.parseInt(val, 10);
    else if (key === 'httpsProxy') httpsProxy = val.replace(/\s+/, ':');
    else if (key === 'httpProxy') httpProxy = val.replace(/\s+/, ':');
    else if (key === 'socksProxy') socksProxy = val.replace(/\s+/, ':');
    else if (key === 'NoProxyFor') noProxyFor = val.split(/[;,]/).map(s => s.trim()).filter(Boolean).join(',');
    else if (key === 'ReversedException') reversedException = val.toLowerCase() === 'true';
  }

  if (proxyType !== 1) return null;
  const url = normalizeProxyUrl(httpsProxy, 'http')
    || normalizeProxyUrl(httpProxy, 'http')
    || normalizeProxyUrl(socksProxy, 'socks5');
  if (!url) return null;
  return {proxyUrl: url, noProxy: (!reversedException && noProxyFor) ? noProxyFor : null};
}

function syncProxyEnvSync({
  env = process.env,
  proxySwitch = undefined,
  proxyBypassSwitch = undefined,
  readGsettings = null,
  readKioslaverc = null,
} = {}) {
  if (!env || hasProxyEnv(env)) return null;

  const cliProxy = proxySwitch !== undefined
    ? proxySwitch
    : (typeof app?.commandLine?.getSwitchValue === 'function' ? app.commandLine.getSwitchValue('proxy-server') : '');
  const cliUrl = parseProxyServerSwitch(cliProxy);
  if (cliUrl) {
    const cliBypass = proxyBypassSwitch !== undefined
      ? proxyBypassSwitch
      : (typeof app?.commandLine?.getSwitchValue === 'function' ? app.commandLine.getSwitchValue('proxy-bypass-list') : '');
    const noProxy = typeof cliBypass === 'string' && cliBypass.trim()
      ? cliBypass.split(/[;,]/).map(s => s.trim()).filter(Boolean).join(',')
      : DEFAULT_NO_PROXY;
    return applyProxyEnv(env, cliUrl, noProxy);
  }

  let gsRaw = null;
  if (typeof readGsettings === 'function') {
    try { gsRaw = readGsettings(); } catch {}
  } else {
    try {
      gsRaw = execFileSync('gsettings', ['list-recursively', 'org.gnome.system.proxy'], {
        encoding: 'utf8',
        timeout: 500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {}
  }
  const gs = parseGsettingsProxyOutput(gsRaw);
  if (gs) return applyProxyEnv(env, gs.proxyUrl, gs.noProxy || DEFAULT_NO_PROXY);

  let kdeRaw = null;
  if (typeof readKioslaverc === 'function') {
    try { kdeRaw = readKioslaverc(); } catch {}
  } else {
    try {
      const kdePath = path.join((env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config'), 'kioslaverc');
      if (fs.existsSync(kdePath)) kdeRaw = fs.readFileSync(kdePath, 'utf8');
    } catch {}
  }
  const kde = parseKioslavercProxy(kdeRaw);
  if (kde) return applyProxyEnv(env, kde.proxyUrl, kde.noProxy || DEFAULT_NO_PROXY);

  return null;
}

async function syncProxyEnvFromSystem({
  env = process.env,
  targetUrl = CONNECTOR_PROXY_PROBE_URL,
  resolveProxyFn = null,
} = {}) {
  if (!env || hasProxyEnv(env)) return null;
  const resolver = typeof resolveProxyFn === 'function'
    ? resolveProxyFn
    : (url => session?.defaultSession?.resolveProxy?.(url));
  let resolved;
  try {
    resolved = await resolver(targetUrl);
  } catch {
    return null;
  }
  const proxyUrl = parseChromiumProxyString(resolved);
  return applyProxyEnv(env, proxyUrl);
}

function connectorPath() {
  const candidates = [
    path.join(__dirname, '..', 'gemini-connector'),
    path.join(__dirname, 'gemini-connector'),
    ...(process.resourcesPath ? [path.join(process.resourcesPath, 'gemini-connector')] : []),
    path.join(path.dirname(process.execPath), 'gemini-connector'),
    '/usr/lib/gemini-desktop/gemini-connector',
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return null;
}

const DEFAULT_NUM_RASTER_THREADS = '2';
const DEFAULT_DISK_CACHE_SIZE_BYTES = String(100 * 1024 * 1024); // 100 MiB
const DEFAULT_MEDIA_CACHE_SIZE_BYTES = String(32 * 1024 * 1024); // 32 MiB
const DEFAULT_MAX_OLD_SPACE_SIZE_MB = 512;
const MIN_MAX_OLD_SPACE_SIZE_MB = 256;
const DEFAULT_DISABLED_FEATURES = Object.freeze([
  'BackForwardCache',
  'MediaRouter',
  'Translate',
  'CalculateNativeWinOcclusion',
]);

function parseChromiumFeatureList(raw) {
  return String(raw || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

function parseMaxOldSpaceSizeMb(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!/^\d+$/.test(trimmed)) return DEFAULT_MAX_OLD_SPACE_SIZE_MB;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return DEFAULT_MAX_OLD_SPACE_SIZE_MB;
  return Math.max(MIN_MAX_OLD_SPACE_SIZE_MB, parsed);
}

function applyMemoryCommandLineSwitches(commandLine = app?.commandLine, env = process.env) {
  const applied = {};
  if (!commandLine || typeof commandLine.appendSwitch !== 'function') {
    return applied;
  }

  const getValue = name => {
    try {
      return typeof commandLine.getSwitchValue === 'function'
        ? String(commandLine.getSwitchValue(name) || '')
        : '';
    } catch {
      return '';
    }
  };
  const hasSwitch = name => {
    try {
      if (typeof commandLine.hasSwitch === 'function' && commandLine.hasSwitch(name)) {
        return true;
      }
    } catch {}
    return getValue(name).trim() !== '';
  };

  if (!hasSwitch('num-raster-threads')) {
    commandLine.appendSwitch('num-raster-threads', DEFAULT_NUM_RASTER_THREADS);
    applied['num-raster-threads'] = DEFAULT_NUM_RASTER_THREADS;
  }

  if (!hasSwitch('disk-cache-size')) {
    commandLine.appendSwitch('disk-cache-size', DEFAULT_DISK_CACHE_SIZE_BYTES);
    applied['disk-cache-size'] = DEFAULT_DISK_CACHE_SIZE_BYTES;
  }

  if (!hasSwitch('media-cache-size')) {
    commandLine.appendSwitch('media-cache-size', DEFAULT_MEDIA_CACHE_SIZE_BYTES);
    applied['media-cache-size'] = DEFAULT_MEDIA_CACHE_SIZE_BYTES;
  }

  const enabledFeatureNames = new Set();
  for (const item of parseChromiumFeatureList(getValue('enable-features'))) {
    enabledFeatureNames.add(item);
    const baseName = item.split(/[:<]/)[0].trim();
    if (baseName) enabledFeatureNames.add(baseName);
  }
  const existingDisabled = parseChromiumFeatureList(getValue('disable-features'));
  const mergedDisabled = new Set(existingDisabled);
  const initialDisabledSize = mergedDisabled.size;
  for (const feat of DEFAULT_DISABLED_FEATURES) {
    if (!enabledFeatureNames.has(feat)) {
      mergedDisabled.add(feat);
    }
  }
  if (mergedDisabled.size > initialDisabledSize) {
    const value = [...mergedDisabled].join(',');
    commandLine.appendSwitch('disable-features', value);
    applied['disable-features'] = value;
  }

  if (!hasSwitch('js-flags') && String(env?.GEMINI_DISABLE_V8_MEM_FLAGS ?? '').trim() !== '1') {
    const maxOldSpaceMb = parseMaxOldSpaceSizeMb(env?.GEMINI_MAX_OLD_SPACE_SIZE);
    const jsFlags = `--max-old-space-size=${maxOldSpaceMb}`;
    commandLine.appendSwitch('js-flags', jsFlags);
    applied['js-flags'] = jsFlags;
  }

  return applied;
}

function configureDefaultSessionMemory(targetSession = session?.defaultSession, env = process.env) {
  if (String(env?.GEMINI_ENABLE_SPELLCHECK ?? '').trim() === '1') {
    return false;
  }
  if (!targetSession || typeof targetSession.setSpellCheckerEnabled !== 'function') {
    return false;
  }
  try {
    targetSession.setSpellCheckerEnabled(false);
    return true;
  } catch {
    return false;
  }
}

app.setDesktopName(desktopId);
// Electron 44 uses this portal on Wayland. GNOME also requires GlobalShortcutsPortalPreferredTrigger.
// Preserve features from the system wrapper.
const features = new Set(app.commandLine.getSwitchValue('enable-features').split(',').filter(Boolean));
features.add('GlobalShortcutsPortal');
features.add('GlobalShortcutsPortalPreferredTrigger');
app.commandLine.appendSwitch('enable-features', [...features].join(','));
applyMemoryCommandLineSwitches(app.commandLine, process.env);

let emit;
let setting;
let translate = key => key;
let tray;
let native;
let mainShortcut;
let stcShortcut;
let minichatShortcut;
let shortcutState = {main: null, stc: null, minichat: null};
let quitting = false;
let quitCompleted = false;
let quitWatchdogTimer = null;
let cuaActive = false;
let cuaControlHooks = null;
let cuaStopShortcut = null;
let authHooks = null;
let unsubscribeUserscriptsState = null;

function isTruthyEnv(name) {
  const v = String(process.env[name] || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function getLinuxAuth() {
  return require('./linux-auth.cjs');
}

function getActiveAccountKeySafe() {
  try {
    const auth = getLinuxAuth();
    return typeof auth.getActiveAccountKey === 'function' ? auth.getActiveAccountKey() : '';
  } catch {
    return '';
  }
}

const LINUX_SETTINGS_MESSAGES = {
  en: {
    linux_tasks_auth_label: 'Google Tasks authorization',
    linux_tasks_auth_desc_unauth: 'Authorize Google OAuth to enable cloud tasks and per-chat folder attachment.',
    linux_tasks_auth_desc_auth: 'Authorized for cloud tasks and per-chat folder attachment.',
    linux_tasks_auth_desc_auth_as: 'Authorized as $1',
    linux_tasks_auth_btn_authorize: 'Authorize Tasks',
    linux_tasks_auth_btn_signout: 'Sign out Tasks',
    linux_tasks_auth_failed: 'Tasks authorization failed: $1',
    linux_tasks_command_sandbox_label: 'Command sandbox (bubblewrap)',
    linux_tasks_command_sandbox_desc: 'Run local task commands inside bubblewrap isolation. Turn off to execute directly on the host.',
    linux_tasks_restrict_files_label: 'Restrict file tools to connected folders',
    linux_tasks_restrict_files_desc: 'Limit file reading, search, and editing to connected folders. Turn off for full user filesystem access.',
    linux_tasks_browser_tools_label: 'Built-in browser tools (CDP)',
    linux_tasks_browser_tools_desc: 'Enable built-in browser tools via local CDP (9222/9223). Keep this off if you already configured chrome-devtools-mcp or another browser MCP server to avoid tool conflicts.',
    linux_tasks_browser_scripts_label: 'Allow Gemini to run scripts on pages',
    linux_tasks_browser_scripts_desc: 'Enable browser_evaluate_script to read structured page data. Only active when built-in browser tools are enabled.',
    linux_tasks_antigravity_mcp_label: 'Use Antigravity MCP configuration',
    linux_tasks_antigravity_mcp_desc_on: 'Currently using Antigravity config: ~/.gemini/config/mcp_config.json. Turn off to use ~/.config/gemini-desktop/mcp_config.json.',
    linux_tasks_antigravity_mcp_desc_off: 'Currently using default config: ~/.config/gemini-desktop/mcp_config.json. Turn on to use Antigravity (~/.gemini/config/mcp_config.json).',
    linux_tasks_file_backups_label: 'Back up files before editing',
    linux_tasks_file_backups_desc: 'Save a copy of existing files before Gemini file tools overwrite or edit them (kept for 24 hours). Off by default.',
    linux_tasks_connector_starting: 'Local connector is starting or unavailable.',
    linux_oauth_connected_title: 'Gemini Tasks Connected',
    linux_oauth_connected_detail: 'Authorization succeeded. You can close this browser tab and return to Gemini.',
    linux_oauth_failed_title: 'Authorization Failed',
    linux_oauth_failed_detail: 'Unable to authorize local tasks. Please try again from Gemini.',
    linux_desktop_settings_menu_item: 'Desktop settings',
    linux_tray_whats_new: "What's New & Guide",
    linux_tray_devtools: 'Open DevTools',
    linux_tray_disable_all_scripts: 'Disable all scripts',
    linux_tray_stop_cua: 'Stop computer control',
    linux_download_failed_title: 'Download failed',
    linux_download_failed_body: 'Could not save "$1" ($2).',
    linux_close_to_tray_label: 'Minimize to system tray on close',
    linux_close_to_tray_desc: 'Hide the window to the system tray instead of quitting when clicking the close button.',
    linux_capture_entire_screen: 'Entire screen (live)',
    linux_capture_current_monitor: 'Current display (live)',
    linux_capture_region: 'Select region (Spectacle)',
    linux_capture_pick_window: 'Choose window or screen (Wayland)',
    linux_capture_switch_window: 'Change shared window (Wayland)',
    linux_capture_active_window: 'Shared window (live)',
    linux_capture_active_screen: 'Shared screen (live)',
    linux_capture_shared_source: 'Shared screen or window',
  },
  zh_CN: {
    linux_tasks_auth_label: 'Google 任务授权',
    linux_tasks_auth_desc_unauth: '完成 Google OAuth 授权以启用云端任务及对话内文件夹关联。',
    linux_tasks_auth_desc_auth: '已授权云端任务及对话内文件夹关联。',
    linux_tasks_auth_desc_auth_as: '已授权账号：$1',
    linux_tasks_auth_btn_authorize: '授权任务',
    linux_tasks_auth_btn_signout: '取消授权',
    linux_tasks_auth_failed: '任务授权失败：$1',
    linux_tasks_command_sandbox_label: '命令沙盒（bubblewrap）',
    linux_tasks_command_sandbox_desc: '在 bubblewrap 隔离环境中执行本地任务命令。关闭后将直接在宿主机执行。',
    linux_tasks_restrict_files_label: '将文件工具限制在已关联文件夹内',
    linux_tasks_restrict_files_desc: '仅允许读写和搜索已关联文件夹内的文件。关闭后将允许访问当前用户的完整文件系统。',
    linux_tasks_browser_tools_label: '内置浏览器工具（CDP）',
    linux_tasks_browser_tools_desc: '通过本地 CDP（9222/9223）启用内置浏览器工具。如果你已在 MCP 中配置了 chrome-devtools-mcp 等浏览器服务，请关闭此项以避免冲突。',
    linux_tasks_browser_scripts_label: '允许 Gemini 在页面上运行脚本',
    linux_tasks_browser_scripts_desc: '启用 browser_evaluate_script 以读取结构化页面数据。仅在开启内置浏览器工具时生效。',
    linux_tasks_antigravity_mcp_label: '接入 Antigravity MCP 配置',
    linux_tasks_antigravity_mcp_desc_on: '当前使用 Antigravity 配置：~/.gemini/config/mcp_config.json。关闭后将改用 ~/.config/gemini-desktop/mcp_config.json。',
    linux_tasks_antigravity_mcp_desc_off: '当前使用默认配置：~/.config/gemini-desktop/mcp_config.json。开启后将接入 ~/.gemini/config/mcp_config.json。',
    linux_tasks_file_backups_label: '文件修改前备份',
    linux_tasks_file_backups_desc: '在 Gemini 文件工具覆盖或编辑现有文件前保存副本（保留 24 小时）。默认关闭。',
    linux_tasks_connector_starting: '本地连接器正在启动或暂不可用。',
    linux_oauth_connected_title: 'Gemini 任务已连接',
    linux_oauth_connected_detail: '授权成功，你可以关闭此浏览器标签页并返回 Gemini。',
    linux_oauth_failed_title: '授权失败',
    linux_oauth_failed_detail: '无法授权本地任务，请返回 Gemini 重试。',
    linux_desktop_settings_menu_item: '桌面版设置',
    linux_tray_whats_new: '更新内容与功能指南',
    linux_tray_devtools: '打开开发者工具',
    linux_tray_disable_all_scripts: '禁用全部脚本',
    linux_tray_stop_cua: '停止电脑控制',
    linux_download_failed_title: '下载失败',
    linux_download_failed_body: '无法保存文件“$1”（$2）。',
    linux_close_to_tray_label: '关闭窗口时最小化到托盘',
    linux_close_to_tray_desc: '点击窗口关闭按钮时隐藏到系统托盘；关闭后点击关闭按钮将直接退出应用。',
    settings_computer_use_label: '控制电脑',
    settings_computer_use_desc: '允许 Gemini 在任务期间查看你的屏幕、点击、输入和打开应用。',
    settings_computer_use_toggle_error: '无法更新电脑控制设置。请确认已登录且当前会话支持 X11 或 Wayland。',
    linux_capture_entire_screen: '整个屏幕（实时）',
    linux_capture_current_monitor: '当前显示器（实时）',
    linux_capture_region: '框选区域截图（Spectacle）',
    linux_capture_pick_window: '选择指定窗口（系统持久共享）',
    linux_capture_switch_window: '更换共享窗口（系统共享）',
    linux_capture_active_window: '已共享窗口（实时）',
    linux_capture_active_screen: '已共享屏幕（实时）',
    linux_capture_shared_source: '共享的屏幕或窗口',
  },
  zh_TW: {
    linux_tasks_auth_label: 'Google 任務授權',
    linux_tasks_auth_desc_unauth: '完成 Google OAuth 授權以啟用雲端任務及對話內資料夾連結。',
    linux_tasks_auth_desc_auth: '已授權雲端任務及對話內資料夾連結。',
    linux_tasks_auth_desc_auth_as: '已授權帳號：$1',
    linux_tasks_auth_btn_authorize: '授權任務',
    linux_tasks_auth_btn_signout: '取消授權',
    linux_tasks_auth_failed: '任務授權失敗：$1',
    linux_tasks_command_sandbox_label: '指令沙盒（bubblewrap）',
    linux_tasks_command_sandbox_desc: '在 bubblewrap 隔離環境中執行本機任務指令。關閉後將直接在主機執行。',
    linux_tasks_restrict_files_label: '將檔案工具限制於已連結資料夾內',
    linux_tasks_restrict_files_desc: '僅允許讀寫與搜尋已連結資料夾內的檔案。關閉後將允許存取目前使用者的完整檔案系統。',
    linux_tasks_browser_tools_label: '內建瀏覽器工具（CDP）',
    linux_tasks_browser_tools_desc: '透過本機 CDP（9222/9223）啟用內建瀏覽器工具。若你已在 MCP 中設定 chrome-devtools-mcp 等瀏覽器服務，請關閉此項以避免衝突。',
    linux_tasks_browser_scripts_label: '允許 Gemini 在頁面上執行指令碼',
    linux_tasks_browser_scripts_desc: '啟用 browser_evaluate_script 以讀取結構化頁面資料。僅在開啟內建瀏覽器工具時生效。',
    linux_tasks_antigravity_mcp_label: '接入 Antigravity MCP 設定',
    linux_tasks_antigravity_mcp_desc_on: '目前使用 Antigravity 設定：~/.gemini/config/mcp_config.json。關閉後將改用 ~/.config/gemini-desktop/mcp_config.json。',
    linux_tasks_antigravity_mcp_desc_off: '目前使用預設設定：~/.config/gemini-desktop/mcp_config.json。開啟後將接入 ~/.gemini/config/mcp_config.json。',
    linux_tasks_file_backups_label: '修改檔案前備份',
    linux_tasks_file_backups_desc: '在 Gemini 檔案工具覆寫或編輯現有檔案前儲存副本（保留 24 小時）。預設關閉。',
    linux_tasks_connector_starting: '本機連接器正在啟動或暫時無法使用。',
    linux_oauth_connected_title: 'Gemini 任務已連線',
    linux_oauth_connected_detail: '授權成功，你可以關閉此瀏覽器分頁並返回 Gemini。',
    linux_oauth_failed_title: '授權失敗',
    linux_oauth_failed_detail: '無法授權本機任務，請返回 Gemini 重試。',
    linux_desktop_settings_menu_item: '桌面版設定',
    linux_tray_whats_new: '更新內容與功能指南',
    linux_tray_devtools: '開啟開發人員工具',
    linux_tray_disable_all_scripts: '停用全部腳本',
    linux_tray_stop_cua: '停止電腦控制',
    linux_download_failed_title: '下載失敗',
    linux_download_failed_body: '無法儲存檔案「$1」（$2）。',
    linux_close_to_tray_label: '關閉視窗時最小化到系統匣',
    linux_close_to_tray_desc: '點擊視窗關閉按鈕時隱藏到系統匣；關閉後點擊關閉按鈕將直接結束應用程式。',
    settings_computer_use_label: '控制電腦',
    settings_computer_use_desc: '允許 Gemini 在任務期間檢視你的螢幕、點擊、輸入與開啟應用程式。',
    settings_computer_use_toggle_error: '無法更新電腦控制設定。請確認已登入且目前工作階段支援 X11 或 Wayland。',
    linux_capture_entire_screen: '整個螢幕（即時）',
    linux_capture_current_monitor: '目前顯示器（即時）',
    linux_capture_region: '框選區域截圖（Spectacle）',
    linux_capture_pick_window: '選擇指定視窗（系統持久共用）',
    linux_capture_switch_window: '更換共用視窗（系統共用）',
    linux_capture_active_window: '已共用視窗（即時）',
    linux_capture_active_screen: '已共用螢幕（即時）',
    linux_capture_shared_source: '共用的螢幕或視窗',
  },
  ja: {
    linux_tasks_auth_label: 'Google タスク認証',
    linux_tasks_auth_desc_unauth: 'Google OAuth を認証して、クラウドタスクとチャット内のフォルダ連携を有効にします。',
    linux_tasks_auth_desc_auth: 'クラウドタスクとチャット内のフォルダ連携が認証されています。',
    linux_tasks_auth_desc_auth_as: '認証済みアカウント: $1',
    linux_tasks_auth_btn_authorize: 'タスクを認証',
    linux_tasks_auth_btn_signout: '認証を解除',
    linux_tasks_auth_failed: 'タスクの認証に失敗しました: $1',
    linux_tasks_command_sandbox_label: 'コマンド サンドボックス（bubblewrap）',
    linux_tasks_command_sandbox_desc: 'ローカル タスクのコマンドを bubblewrap の隔離環境で実行します。オフにするとホスト上で直接実行されます。',
    linux_tasks_restrict_files_label: 'ファイルツールを接続済みフォルダに制限',
    linux_tasks_restrict_files_desc: 'ファイルの読み取り、検索、編集を接続済みフォルダ内に制限します。オフにするとユーザーのファイルシステム全体にアクセスできます。',
    linux_tasks_browser_tools_label: '組み込みブラウザツール（CDP）',
    linux_tasks_browser_tools_desc: 'ローカル CDP（9222/9223）経由で組み込みブラウザツールを有効にします。MCP で chrome-devtools-mcp 等を設定済みの場合は競合を避けるためオフにしてください。',
    linux_tasks_browser_scripts_label: 'ページ上で Gemini のスクリプト実行を許可',
    linux_tasks_browser_scripts_desc: '構造化されたページデータを読み取る browser_evaluate_script を有効にします。組み込みブラウザツールがオンの場合のみ有効です。',
    linux_tasks_antigravity_mcp_label: 'Antigravity MCP 設定を使用',
    linux_tasks_antigravity_mcp_desc_on: '現在 Antigravity 設定を使用中: ~/.gemini/config/mcp_config.json。オフにすると ~/.config/gemini-desktop/mcp_config.json を使用します。',
    linux_tasks_antigravity_mcp_desc_off: '現在デフォルト設定を使用中: ~/.config/gemini-desktop/mcp_config.json。オンにすると ~/.gemini/config/mcp_config.json を使用します。',
    linux_tasks_file_backups_label: '編集前にファイルをバックアップ',
    linux_tasks_file_backups_desc: 'Gemini のファイルツールが既存ファイルを上書きまたは編集する前にコピーを保存します（24 時間保持）。デフォルトではオフです。',
    linux_tasks_connector_starting: 'ローカル コネクタを起動中または利用できません。',
    linux_oauth_connected_title: 'Gemini タスクに接続しました',
    linux_oauth_connected_detail: '認証が完了しました。このタブを閉じて Gemini に戻ることができます。',
    linux_oauth_failed_title: '認証に失敗しました',
    linux_oauth_failed_detail: 'ローカル タスクを認証できませんでした。Gemini からもう一度お試しください。',
    linux_desktop_settings_menu_item: 'デスクトップ設定',
    linux_tray_whats_new: '新機能とガイド',
    linux_tray_devtools: '開発者ツールを開く',
    linux_tray_disable_all_scripts: 'すべてのスクリプトを無効化',
    linux_tray_stop_cua: 'PC操作を停止',
    linux_download_failed_title: 'ダウンロードに失敗しました',
    linux_download_failed_body: '「$1」を保存できませんでした（$2）。',
    linux_close_to_tray_label: 'ウィンドウを閉じたときにトレイに最小化',
    linux_close_to_tray_desc: '閉じるボタンをクリックしたときに終了せずシステムトレイに隠します。オフにするとアプリを終了します。',
    linux_capture_entire_screen: '画面全体（ライブ）',
    linux_capture_current_monitor: '現在のディスプレイ（ライブ）',
    linux_capture_region: '範囲を選択して撮影（Spectacle）',
    linux_capture_pick_window: 'ウィンドウを選択（システム共有）',
    linux_capture_switch_window: '共有ウィンドウを変更',
    linux_capture_active_window: '共有中のウィンドウ（ライブ）',
    linux_capture_active_screen: '共有中の画面（ライブ）',
    linux_capture_shared_source: '共有画面またはウィンドウ',
  },
  ko: {
    linux_tasks_auth_label: 'Google 작업 인증',
    linux_tasks_auth_desc_unauth: 'Google OAuth를 인증하여 클라우드 작업 및 채팅별 폴더 연결을 활성화합니다.',
    linux_tasks_auth_desc_auth: '클라우드 작업 및 채팅별 폴더 연결이 인증되었습니다.',
    linux_tasks_auth_desc_auth_as: '인증된 계정: $1',
    linux_tasks_auth_btn_authorize: '작업 인증',
    linux_tasks_auth_btn_signout: '인증 해제',
    linux_tasks_auth_failed: '작업 인증 실패: $1',
    linux_tasks_command_sandbox_label: '명령 샌드박스(bubblewrap)',
    linux_tasks_command_sandbox_desc: 'bubblewrap 격리 환경에서 로컬 작업 명령을 실행합니다. 끄면 호스트에서 직접 실행됩니다.',
    linux_tasks_restrict_files_label: '파일 도구를 연결된 폴더로 제한',
    linux_tasks_restrict_files_desc: '파일 읽기, 검색 및 편집을 연결된 폴더로 제한합니다. 끄면 현재 사용자의 전체 파일 시스템에 액세스합니다.',
    linux_tasks_browser_tools_label: '내장 브라우저 도구(CDP)',
    linux_tasks_browser_tools_desc: '로컬 CDP(9222/9223)를 통해 내장 브라우저 도구를 활성화합니다. MCP에 chrome-devtools-mcp 등을 이미 설정한 경우 충돌을 피하려면 꺼 두세요.',
    linux_tasks_browser_scripts_label: '페이지에서 Gemini 스크립트 실행 허용',
    linux_tasks_browser_scripts_desc: '구조화된 페이지 데이터를 읽기 위해 browser_evaluate_script를 활성화합니다. 내장 브라우저 도구가 켜져 있을 때만 적용됩니다.',
    linux_tasks_antigravity_mcp_label: 'Antigravity MCP 설정 사용',
    linux_tasks_antigravity_mcp_desc_on: '현재 Antigravity 설정 사용 중: ~/.gemini/config/mcp_config.json. 끄면 ~/.config/gemini-desktop/mcp_config.json을 사용합니다.',
    linux_tasks_antigravity_mcp_desc_off: '현재 기본 설정 사용 중: ~/.config/gemini-desktop/mcp_config.json. 켜면 ~/.gemini/config/mcp_config.json을 사용합니다.',
    linux_tasks_file_backups_label: '편집 전 파일 백업',
    linux_tasks_file_backups_desc: 'Gemini 파일 도구가 기존 파일을 덮어쓰거나 편집하기 전에 복사본을 저장합니다(24시간 보관). 기본값은 꺼짐입니다.',
    linux_tasks_connector_starting: '로컬 커넥터를 시작 중이거나 사용할 수 없습니다.',
    linux_oauth_connected_title: 'Gemini 작업이 연결됨',
    linux_oauth_connected_detail: '인증이 완료되었습니다. 이 브라우저 탭을 닫고 Gemini로 돌아가세요.',
    linux_oauth_failed_title: '인증 실패',
    linux_oauth_failed_detail: '로컬 작업을 인증할 수 없습니다. Gemini에서 다시 시도하세요.',
    linux_desktop_settings_menu_item: '데스크톱 설정',
    linux_tray_whats_new: '새 기능 및 가이드',
    linux_tray_devtools: '개발자 도구 열기',
    linux_tray_disable_all_scripts: '모든 스크립트 비활성화',
    linux_tray_stop_cua: '컴퓨터 제어 중지',
    linux_download_failed_title: '다운로드 실패',
    linux_download_failed_body: '"$1" 파일을 저장할 수 없습니다 ($2).',
    linux_close_to_tray_label: '창을 닫을 때 시스템 트레이로 최소화',
    linux_close_to_tray_desc: '닫기 버튼을 클릭할 때 종료하지 않고 시스템 트레이로 숨깁니다. 끄면 앱이 바로 종료됩니다.',
    linux_capture_entire_screen: '전체 화면(실시간)',
    linux_capture_current_monitor: '현재 디스플레이(실시간)',
    linux_capture_region: '영역 선택 캡처(Spectacle)',
    linux_capture_pick_window: '창 선택(시스템 지속 공유)',
    linux_capture_switch_window: '공유 창 변경',
    linux_capture_active_window: '공유 중인 창(실시간)',
    linux_capture_active_screen: '공유 중인 화면(실시간)',
    linux_capture_shared_source: '공유 화면 또는 창',
  },
};

function normalizeLocale(raw) {
  const norm = String(raw || '').split('.')[0].trim().replace(/-/g, '_').toLowerCase();
  if (!norm) return null;
  if (norm === 'zh' || norm === 'zh_cn' || norm === 'zh_sg' || norm.startsWith('zh_hans')) return 'zh_CN';
  if (norm === 'zh_tw' || norm === 'zh_hk' || norm === 'zh_mo' || norm.startsWith('zh_hant')) return 'zh_TW';
  if (norm === 'ja' || norm.startsWith('ja_')) return 'ja';
  if (norm === 'ko' || norm.startsWith('ko_')) return 'ko';
  if (norm === 'en' || norm.startsWith('en_')) return 'en';
  return null;
}

function resolveLocale() {
  let raw = '';
  try { raw = app.getLocale() || ''; } catch {}
  if (!raw) raw = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '';
  return normalizeLocale(raw) || 'en';
}

function desktopSettingsLabel(preferredLocale) {
  const locale = normalizeLocale(preferredLocale) || resolveLocale();
  const dict = LINUX_SETTINGS_MESSAGES[locale] || LINUX_SETTINGS_MESSAGES.en;
  return dict.linux_desktop_settings_menu_item;
}

function trayDevToolsLabel() {
  const dict = LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
  return dict.linux_tray_devtools;
}

function trayDisableAllScriptsLabel() {
  const dict = LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
  return dict.linux_tray_disable_all_scripts;
}

function trayWhatsNewLabel() {
  const dict = LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
  return dict.linux_tray_whats_new || LINUX_SETTINGS_MESSAGES.en.linux_tray_whats_new;
}

function trayStopCuaLabel() {
  const dict = LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
  return dict.linux_tray_stop_cua;
}

function settingsMessages() {
  const locale = resolveLocale();
  const dict = LINUX_SETTINGS_MESSAGES[locale] || LINUX_SETTINGS_MESSAGES.en;
  return {
    ...(locale === 'zh_CN' || locale === 'zh_TW' ? {
      settings_computer_use_label: dict.settings_computer_use_label,
      settings_computer_use_desc: dict.settings_computer_use_desc,
      settings_computer_use_toggle_error: dict.settings_computer_use_toggle_error,
    } : {}),
    linux_tasks_auth_label: dict.linux_tasks_auth_label,
    linux_tasks_auth_desc_unauth: dict.linux_tasks_auth_desc_unauth,
    linux_tasks_auth_desc_auth: dict.linux_tasks_auth_desc_auth,
    linux_tasks_auth_desc_auth_as: dict.linux_tasks_auth_desc_auth_as,
    linux_tasks_auth_btn_authorize: dict.linux_tasks_auth_btn_authorize,
    linux_tasks_auth_btn_signout: dict.linux_tasks_auth_btn_signout,
    linux_tasks_auth_failed: dict.linux_tasks_auth_failed,
    linux_tasks_command_sandbox_label: dict.linux_tasks_command_sandbox_label,
    linux_tasks_command_sandbox_desc: dict.linux_tasks_command_sandbox_desc,
    linux_tasks_restrict_files_label: dict.linux_tasks_restrict_files_label,
    linux_tasks_restrict_files_desc: dict.linux_tasks_restrict_files_desc,
    linux_tasks_browser_tools_label: dict.linux_tasks_browser_tools_label,
    linux_tasks_browser_tools_desc: dict.linux_tasks_browser_tools_desc,
    linux_tasks_browser_scripts_label: dict.linux_tasks_browser_scripts_label,
    linux_tasks_browser_scripts_desc: dict.linux_tasks_browser_scripts_desc,
    linux_tasks_antigravity_mcp_label: dict.linux_tasks_antigravity_mcp_label,
    linux_tasks_antigravity_mcp_desc_on: dict.linux_tasks_antigravity_mcp_desc_on,
    linux_tasks_antigravity_mcp_desc_off: dict.linux_tasks_antigravity_mcp_desc_off,
    linux_tasks_file_backups_label: dict.linux_tasks_file_backups_label,
    linux_tasks_file_backups_desc: dict.linux_tasks_file_backups_desc,
    linux_tasks_connector_starting: dict.linux_tasks_connector_starting,
    linux_close_to_tray_label: dict.linux_close_to_tray_label,
    linux_close_to_tray_desc: dict.linux_close_to_tray_desc,
  };
}

function isDevToolsMenuEnabled() {
  try {
    return require('./linux-userscripts.cjs').isDevToolsMenuEnabled() === true;
  } catch {
    return false;
  }
}

function hasAnyEnabledUserscripts() {
  try {
    return require('./linux-userscripts.cjs').hasAnyEnabledScripts() === true;
  } catch {
    return false;
  }
}

function disableAllUserscriptsFromTray() {
  try {
    return require('./linux-userscripts.cjs').disableAllScripts({reloadPages: true}).catch(err => {
      console.warn('[linux] Failed to disable all userscripts:', err?.message || err);
    });
  } catch {}
}

// --- Extracted Subsystem Managers ---

let btwMgr;

const windowMgr = createWindowManager({
  electron,
  cacheDir,
  configDir,
  getEmit: () => emit,
  getSetting: () => setting,
  getTray: () => tray,
  getQuitting: () => quitting,
  isDevToolsMenuEnabled,
  isInternalBtwWebContents: wc => Boolean(btwMgr?.isInternalBtwWebContents?.(wc)),
  getBtwDrawerWidth: totalWidth => btwMgr?.getDrawerWidth?.(totalWidth) || 0,
  onToggleBtw: opts => btwMgr?.toggle?.(opts),
});

btwMgr = createBtwManager({
  electron,
  configDir,
  getMainWindow: windowMgr.mainWindow,
  findMainWebContents: windowMgr.findMainWebContents,
  resolveLocale,
});
app.on?.('before-quit', () => {
  try { btwMgr.destroyView(); } catch {}
});

const captureMgr = createCaptureManager({
  desktopCapturer,
  nativeImage,
  screen,
  resolveLocale,
  LINUX_SETTINGS_MESSAGES,
  isTruthyEnv,
});

let memoryMgr;

const workspaceMgr = createWorkspaceManager({
  dataDir,
  configDir,
  chatFoldersConfigFile,
  getCachedAuth: () => {
    const accountKey = getActiveAccountKeySafe();
    return accountKey ? {accountKey} : null;
  },
  findExecutableOnPath: captureMgr.findExecutableOnPath,
  electron,
  webContents,
  shell,
  isTmpMemoryFolder: (...args) => memoryMgr.isTmpMemoryFolder(...args),
});

memoryMgr = createMemoryManager({
  memoryDir,
  normalizeFolderDirPath: workspaceMgr.normalizeFolderDirPath,
  readConnectedFoldersSnapshot: workspaceMgr.readConnectedFoldersSnapshot,
  readChatFoldersStore: workspaceMgr.readChatFoldersStore,
  sanitizeAccountFolderPrefs: workspaceMgr.sanitizeAccountFolderPrefs,
  saveChatFoldersState: workspaceMgr.saveChatFoldersState,
  broadcastChatFoldersChanged: workspaceMgr.broadcastChatFoldersChanged,
  MAX_FOLDER_ALIAS_LEN: workspaceMgr.MAX_FOLDER_ALIAS_LEN,
});

// --- CUA Stop Shortcut & Quit Watchdog ---

function resolveCuaStopAccelerator() {
  const raw = String(process.env.GEMINI_CUA_STOP_SHORTCUT ?? 'Control+Shift+Escape').trim();
  if (!raw || /^(none|off|0|false)$/i.test(raw)) return null;
  return accelerator(raw);
}

function syncCuaStopShortcut(active) {
  if (active) {
    if (cuaStopShortcut) return;
    const accel = resolveCuaStopAccelerator();
    if (!accel) return;
    try {
      if (globalShortcut.register(accel, () => stopCuaFromTray())) {
        cuaStopShortcut = accel;
      }
    } catch {}
    return;
  }
  if (!cuaStopShortcut) return;
  const accel = cuaStopShortcut;
  cuaStopShortcut = null;
  try { globalShortcut.unregister(accel); } catch {}
}

function initCuaControl(hooks) {
  cuaControlHooks = hooks || null;
}

function onCuaStatus(msg) {
  const next = Boolean(msg && msg.active === true);
  if (cuaActive !== next) {
    cuaActive = next;
    syncCuaStopShortcut(cuaActive);
    refreshTrayMenu();
  }
}

function stopCuaFromTray() {
  try {
    const res = cuaControlHooks?.stopCua?.();
    if (res && typeof res.catch === 'function') res.catch(() => {});
  } catch {}
}

function clearQuitWatchdog() {
  if (quitWatchdogTimer !== null) {
    clearTimeout(quitWatchdogTimer);
    quitWatchdogTimer = null;
  }
}

function closeOrphanWebContents() {
  try {
    const list = typeof webContents?.getAllWebContents === 'function' ? webContents.getAllWebContents() : [];
    for (const wc of list) {
      if (!wc || wc.isDestroyed?.()) continue;
      try {
        wc.close?.({waitForBeforeUnload: false});
      } catch {}
    }
  } catch {}
}

function armQuitWatchdog(delayMs = 1500) {
  if (quitCompleted) return;
  clearQuitWatchdog();
  quitWatchdogTimer = setTimeout(() => {
    quitWatchdogTimer = null;
    if (quitCompleted) return;
    closeOrphanWebContents();
    try { app.exit?.(0); } catch { process.exit(0); }
  }, delayMs);
  quitWatchdogTimer.unref?.();
}

function finishQuit() {
  if (quitCompleted) return;
  quitting = true;
  windowMgr.destroyActiveUsageWindows();
  captureMgr.stopPortalDaemon();
  closeOrphanWebContents();
  try { app.quit?.(); } catch {}
  armQuitWatchdog(150);
}

app.on('before-quit', () => {
  quitting = true;
  windowMgr.destroyActiveUsageWindows();
});
app.on('will-quit', () => {
  armQuitWatchdog(1500);
});
app.on('quit', () => {
  quitCompleted = true;
  clearQuitWatchdog();
});
app.on('before-quit', captureMgr.stopPortalDaemon);
if (typeof app.whenReady === 'function') {
  Promise.resolve(app.whenReady())
    .then(() => {
      configureDefaultSessionMemory();
      return syncProxyEnvFromSystem();
    })
    .catch(() => {});
}

// --- Native Addon, Autostart & Accelerator ---

function addon() {
  if (!native) native = require('./gemini_native.node');
  return native;
}

function autostartStatus() {
  try {
    const text = fs.readFileSync(autostartFile(), 'utf8');
    return !/^Hidden\s*=\s*true\s*$/mi.test(text);
  } catch {
    return false;
  }
}

function resolveAutostartExec(envExec = process.env.GEMINI_DESKTOP_EXEC, existsSync = fs.existsSync) {
  const trimmed = String(envExec ?? '').trim();
  if (trimmed && !/[\r\n]/.test(trimmed)) {
    return trimmed;
  }
  try {
    if (existsSync('/usr/bin/gemini-desktop')) {
      return '/usr/bin/gemini-desktop';
    }
  } catch {}
  return 'gemini-desktop';
}

function setAutostart(enabled) {
  const filename = autostartFile();
  try {
    if (enabled) {
      fs.mkdirSync(path.dirname(filename), {recursive: true});
      const temporary = `${filename}.${process.pid}.tmp`;
      const execBin = resolveAutostartExec();
      fs.writeFileSync(temporary, '[Desktop Entry]\nType=Application\nName=Gemini\n' +
        `Exec=${execBin} --hide\nTryExec=${execBin}\n` +
        'Icon=com.google.Gemini\nTerminal=false\nX-GNOME-Autostart-enabled=true\n', {mode: 0o600});
      fs.renameSync(temporary, filename);
    } else {
      fs.rmSync(filename, {force: true});
    }
    return enabled === autostartStatus();
  } catch (error) {
    console.error('[linux] Cannot change autostart:', error.message);
    return false;
  }
}

function accelerator(shortcut) {
  if (!shortcut || shortcut === 'None') return null;
  return shortcut.split('+').map(key => ({Win: 'Super', Ctrl: 'Control'})[key] || key).join('+');
}

// --- Downloads & STC Clipboard Fallback ---

const DOWNLOAD_DEDUP_LIMIT = 100;
const DOWNLOAD_MAX_NAME_BYTES = 240;

function truncateUtf8Bytes(value, maxBytes) {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  let out = '';
  let bytes = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function sanitizeDownloadFilename(rawName) {
  const raw = String(rawName ?? '').replace(/[\x00-\x1f\x7f]/g, '');
  const base = path.win32.basename(raw);
  let cleaned = base
    .replace(/[/\\]/g, '_')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'download';
  }
  if (Buffer.byteLength(cleaned, 'utf8') > DOWNLOAD_MAX_NAME_BYTES) {
    const rawExt = path.extname(cleaned);
    const ext = rawExt && Buffer.byteLength(rawExt, 'utf8') <= 32 ? rawExt : '';
    const stem = ext ? cleaned.slice(0, -ext.length) : cleaned;
    const maxStemBytes = Math.max(1, DOWNLOAD_MAX_NAME_BYTES - Buffer.byteLength(ext, 'utf8'));
    const truncatedStem = truncateUtf8Bytes(stem, maxStemBytes).replace(/[.\s]+$/g, '');
    cleaned = `${truncatedStem || 'download'}${ext}`;
  }
  return cleaned;
}

function pathExistsSync(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
}

function resolveUniqueDownloadPath(downloadsDir, filename) {
  const safeName = sanitizeDownloadFilename(filename);
  const first = path.join(downloadsDir, safeName);
  if (!pathExistsSync(first)) return first;
  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let i = 1; i <= DOWNLOAD_DEDUP_LIMIT; i++) {
    const candidate = path.join(downloadsDir, `${stem}_${i}${ext}`);
    if (!pathExistsSync(candidate)) return candidate;
  }
  const ts = Date.now();
  const stamped = path.join(downloadsDir, `${stem}_${ts}${ext}`);
  if (!pathExistsSync(stamped)) return stamped;
  return path.join(downloadsDir, `${stem}_${ts}_${crypto.randomBytes(3).toString('hex')}${ext}`);
}

function resolveDownloadsDir() {
  let dir = '';
  try {
    dir = String(app.getPath('downloads') || '').trim();
  } catch {}
  if (!dir) {
    dir = path.join(os.homedir(), 'Downloads');
  }
  fs.mkdirSync(dir, {recursive: true});
  return dir;
}

function formatDownloadPathForLog(targetPath) {
  const home = os.homedir();
  const raw = String(targetPath || '');
  if (home && raw.startsWith(home)) {
    return `~${raw.slice(home.length)}`;
  }
  return raw;
}

function notifyDownloadFailed(filename, state) {
  try {
    if (!Notification || (typeof Notification.isSupported === 'function' && !Notification.isSupported())) {
      return false;
    }
    const dict = LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
    const title = dict.linux_download_failed_title || 'Download failed';
    const body = (dict.linux_download_failed_body || 'Could not save "$1" ($2).')
      .replace('$1', filename)
      .replace('$2', String(state || 'failed'));
    const notification = new Notification({title, body});
    notification.show();
    return true;
  } catch (err) {
    console.warn('[linux] Failed to show download failure notification:', err?.message || err);
    return false;
  }
}

function handleWillDownload(_event, item, opts = {}) {
  const log = opts.log || console;
  const logInfo = typeof log.info === 'function'
    ? (...args) => log.info('downloads', ...args)
    : (...args) => console.info('[downloads]', ...args);
  const logWarn = typeof log.warn === 'function'
    ? (...args) => log.warn('downloads', ...args)
    : (...args) => console.warn('[downloads]', ...args);
  const rawUrl = typeof opts.url === 'string'
    ? opts.url
    : (typeof item?.getURL === 'function' ? item.getURL() : '');
  const formattedUrl = typeof opts.formatUrl === 'function' ? opts.formatUrl(rawUrl) : rawUrl;
  const filename = sanitizeDownloadFilename(typeof item?.getFilename === 'function' ? item.getFilename() : '');

  let savePath = '';
  try {
    const downloadsDir = resolveDownloadsDir();
    savePath = resolveUniqueDownloadPath(downloadsDir, filename);
    item.setSavePath(savePath);
  } catch (err) {
    logWarn('Failed to prepare download save path:', err?.message || err, 'filename=', filename);
    notifyDownloadFailed(filename, 'save_path_error');
    try { item?.cancel?.(); } catch {}
    return null;
  }

  logInfo('Download started: url=', formattedUrl, 'filename=', filename, 'path=', formatDownloadPathForLog(savePath));

  if (typeof item?.on === 'function') {
    item.on('done', (_doneEvent, state) => {
      const finalPath = (typeof item.getSavePath === 'function' && item.getSavePath()) || savePath;
      if (state === 'completed') {
        logInfo('Download completed: state=', state, 'path=', formatDownloadPathForLog(finalPath));
      } else if (state === 'cancelled') {
        logInfo('Download cancelled: state=', state, 'filename=', filename);
      } else {
        logWarn('Download failed: state=', state, 'filename=', filename, 'path=', formatDownloadPathForLog(finalPath));
        notifyDownloadFailed(filename, state);
      }
    });
  }

  return savePath;
}

async function writeStcFallbackClipboard(text, fallbackClipboard = clipboard) {
  const value = String(text ?? '');
  if (windowMgr.isWaylandSession()) {
    try {
      const nativeAddon = addon();
      if (nativeAddon && typeof nativeAddon.writeClipboardTextExcluded === 'function') {
        const res = nativeAddon.writeClipboardTextExcluded(value);
        if (res && res.status === 'ok') {
          return true;
        }
      }
    } catch (err) {
      console.warn('[linux] Wayland data-control clipboard write failed, falling back to Electron clipboard:', err?.message || err);
    }
  }
  const targetClipboard = fallbackClipboard || clipboard;
  if (!targetClipboard || typeof targetClipboard.writeText !== 'function') {
    throw new Error('Clipboard API unavailable');
  }
  await targetClipboard.writeText(value);
  return true;
}

// --- Global Shortcuts, Tray & IPC Bridge ---

function suppressShortcut() {
  if (!setting('disableShortcutInFullScreen', true)) return false;
  if (windowMgr.isWaylandSession()) return false;
  try {
    const info = addon().getForegroundAppInfo();
    if (!info.hwnd || info.processId === process.pid) return false;
    const b = info.bounds;
    return screen.getAllDisplays().some(({bounds: d}) =>
      Math.abs(b.x - d.x) <= 2 && Math.abs(b.y - d.y) <= 2 &&
      b.width >= d.width - 2 && b.height >= d.height - 2);
  } catch (error) {
    console.error('[linux] Cannot read foreground window:', error.message);
    return false;
  }
}

function registerMainShortcut() {
  const shortcut = setting('shortcut', 'Alt+G');
  const nextAccel = accelerator(shortcut);
  const prev = shortcutState.main;
  if (prev && prev.accel === nextAccel && prev.registered && (!nextAccel || globalShortcut.isRegistered(nextAccel))) {
    return;
  }
  if (mainShortcut) globalShortcut.unregister(mainShortcut);
  mainShortcut = nextAccel;
  let registered = !mainShortcut;
  try {
    if (mainShortcut) registered = globalShortcut.register(mainShortcut, () => {
      if (suppressShortcut()) return;
      const win = windowMgr.mainWindow();
      const visible = Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized?.());
      const shouldHide = visible && (windowMgr.isWaylandSession() || Boolean(win.isFocused?.()));
      emit({cmd: shouldHide ? 'HIDE' : 'SHOW'});
    });
  } catch (error) {
    console.error('[linux] Cannot register shortcut:', error.message);
  }
  shortcutState.main = {accel: mainShortcut, registered};
  emit({cmd: 'HOTKEY_STATUS', slot: 'main', shortcut, registered, error: registered ? null : 'REGISTRATION_FAILED'});
}

function registerStcShortcut() {
  const env = process.env.GEMINI_ENABLE_SPEAK_TO_WINDOW;
  const enabled = env === 'true' || (env !== 'false' && typeof setting === 'function' && !!setting('speakToWindowEnabled', false));
  if (!enabled) {
    if (stcShortcut) globalShortcut.unregister(stcShortcut);
    stcShortcut = null;
    shortcutState.stc = null;
    return;
  }
  const shortcut = setting('stcShortcut', 'Alt+Shift+D');
  const nextAccel = accelerator(shortcut);
  const prev = shortcutState.stc;
  if (prev && prev.enabled === enabled && prev.accel === nextAccel && prev.registered && (!nextAccel || globalShortcut.isRegistered(nextAccel))) {
    return;
  }
  if (stcShortcut) globalShortcut.unregister(stcShortcut);
  stcShortcut = nextAccel;
  let registered = !stcShortcut;
  if (stcShortcut) {
    try {
      registered = globalShortcut.register(stcShortcut, () => {
        if (!suppressShortcut()) emit({cmd: 'STC_TRIGGER'});
      });
      if (!registered) console.error('[linux] Cannot register Speak to Window shortcut');
    } catch (error) {
      console.error('[linux] Cannot register Speak to Window shortcut:', error.message);
    }
  }
  shortcutState.stc = {enabled, accel: stcShortcut, registered};
  emit({cmd: 'HOTKEY_STATUS', slot: 'stc', shortcut, registered, error: registered ? null : 'REGISTRATION_FAILED'});
}

function registerMinichatShortcut() {
  const enabled = !!setting('minichatEnabled', false);
  if (!enabled) {
    if (minichatShortcut) globalShortcut.unregister(minichatShortcut);
    minichatShortcut = null;
    shortcutState.minichat = null;
    return;
  }
  const shortcut = setting('minichatShortcut', 'None');
  const nextAccel = accelerator(shortcut);
  const prev = shortcutState.minichat;
  if (prev && prev.enabled === enabled && prev.accel === nextAccel && prev.registered && (!nextAccel || globalShortcut.isRegistered(nextAccel))) {
    return;
  }
  if (minichatShortcut) globalShortcut.unregister(minichatShortcut);
  minichatShortcut = nextAccel;
  let registered = !minichatShortcut;
  if (minichatShortcut) {
    try {
      registered = globalShortcut.register(minichatShortcut, () => {
        if (!suppressShortcut()) emit({cmd: 'MINICHAT_TRIGGER'});
      });
      if (!registered) console.error('[linux] Cannot register Mini chat shortcut');
    } catch (error) {
      console.error('[linux] Cannot register Mini chat shortcut:', error.message);
    }
  }
  shortcutState.minichat = {enabled, accel: minichatShortcut, registered};
  emit({cmd: 'HOTKEY_STATUS', slot: 'minichat', shortcut, registered, error: registered ? null : 'REGISTRATION_FAILED'});
}

function openWhatsNewFromTray() {
  try {
    emit?.({cmd: 'SHOW'});
    const win = windowMgr.mainWindow();
    if (win) require('./linux-whats-new.cjs').open(win, {mode: 'manual', source: 'tray'});
  } catch (err) {
    console.warn('[linux] Failed to open What\'s New:', err?.message || err);
  }
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed?.() || !emit || !translate) return;
  const template = [
    {label: translate('tray_show'), click: () => emit({cmd: 'SHOW'})},
    {label: translate('tray_hide'), click: () => emit({cmd: 'HIDE'})},
    {label: translate('reload_gemini'), click: () => windowMgr.reloadMainWindow()},
    ...(cuaActive ? [{type: 'separator'}, {label: trayStopCuaLabel(), click: () => stopCuaFromTray()}] : []),
    {type: 'separator'},
    {label: translate('tray_settings'), click: () => emit({cmd: 'OPEN_SETTINGS'})},
    {label: trayWhatsNewLabel(), click: () => openWhatsNewFromTray()},
    ...(isDevToolsMenuEnabled() ? [{label: trayDevToolsLabel(), click: () => windowMgr.openDevTools()}] : []),
    ...(hasAnyEnabledUserscripts() ? [{label: trayDisableAllScriptsLabel(), click: () => disableAllUserscriptsFromTray()}] : []),
    {label: translate('switch_account'), click: () => emit({cmd: 'SWITCH_ACCOUNT'})},
    {label: translate('sign_out'), click: () => emit({cmd: 'SIGN_OUT'})},
    {type: 'separator'},
    {label: translate('tray_quit'), click: () => emit({cmd: 'QUIT'})},
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function start(callback, getSetting, getTranslation) {
  if (emit) return;
  emit = callback;
  setting = getSetting;
  translate = getTranslation;
  emit({cmd: 'PIPE_CONNECTED'});
  if (!setAutostart(!!setting('openAtLogin', true))) {
    emit({cmd: 'CONFIG_CHANGED', key: 'openAtLogin', value: autostartStatus()});
  }
  const icon = nativeImage.createFromPath(path.join(__dirname, '../assets/icon.png')).resize({width: 24, height: 24});
  tray = new Tray(icon);
  tray.setToolTip('Gemini');
  refreshTrayMenu();
  if (unsubscribeUserscriptsState) {
    try { unsubscribeUserscriptsState(); } catch {}
    unsubscribeUserscriptsState = null;
  }
  try {
    const unsub = require('./linux-userscripts.cjs').onStateChanged(() => refreshTrayMenu());
    if (typeof unsub === 'function') {
      unsubscribeUserscriptsState = unsub;
    }
  } catch {}
  try {
    require('./linux-whats-new.cjs').init({
      emit,
      resolveLocale,
      mainWindow: windowMgr.mainWindow,
      findMainWebContents: windowMgr.findMainWebContents,
      isGeminiMainPageUrl: windowMgr.isGeminiMainPageUrl,
    });
  } catch {}
  tray.on('click', () => {
    windowMgr.toggleMainWindow(
      windowMgr.mainWindow(),
      () => emit?.({cmd: 'SHOW'}),
      () => emit?.({cmd: 'HIDE'}),
      450
    );
  });
  registerMainShortcut();
  registerStcShortcut();
  registerMinichatShortcut();
}

function send(message) {
  if (!emit || !message) return;
  if (message.cmd === 'ROTATE_LOGS') {
    queueMicrotask(() => emit?.({cmd: 'LOGS_ROTATED'}));
    return;
  }
  if (message.cmd !== 'CONFIG_CHANGED') return;
  const keys = String(message.key || '').split(',').filter(Boolean);
  for (const key of keys) {
    switch (key) {
      case 'shortcut': registerMainShortcut(); break;
      case 'stcShortcut':
      case 'speakToWindowEnabled': registerStcShortcut(); break;
      case 'minichatShortcut':
      case 'minichatEnabled': registerMinichatShortcut(); break;
      case 'openAtLogin': {
        setAutostart(!!message.value);
        // Match the result on disk. Do not report a failed write as success.
        queueMicrotask(() => emit?.({cmd: 'CONFIG_CHANGED', key: 'openAtLogin', value: autostartStatus()}));
        break;
      }
    }
  }
}

function stop() {
  captureMgr.stopPortalDaemon();
  if (unsubscribeUserscriptsState) {
    try { unsubscribeUserscriptsState(); } catch {}
    unsubscribeUserscriptsState = null;
  }
  try { require('./linux-whats-new.cjs').stop(); } catch {}
  syncCuaStopShortcut(false);
  globalShortcut.unregisterAll();
  mainShortcut = null;
  stcShortcut = null;
  minichatShortcut = null;
  shortcutState = {main: null, stc: null, minichat: null};
  tray?.destroy();
  tray = null;
  emit = null;
}

// --- Updates, Offline Account Purge & System Settings ---

function updates() {
  return Promise.resolve({status: 'unavailable', message: 'Updates are managed by your system package manager.'});
}

function removeTreeBestEffort(target) {
  try {
    const st = fs.lstatSync(target);
    if (st.isSymbolicLink() || !st.isDirectory()) return true;
  } catch (err) {
    return err?.code === 'ENOENT';
  }
  try {
    if (addon()?.removeTreeBestEffort?.(target) === true) return true;
  } catch {}
  try {
    fs.rmSync(target, {recursive: true, force: true});
    return true;
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

function purgeConnectedFoldersStore(accountKey) {
  const storePath = path.join(dataDir(), 'connected_folders.json');
  let raw;
  try {
    raw = fs.readFileSync(storePath, 'utf8');
  } catch (err) {
    return {userAlias: '', storeUpdated: err?.code === 'ENOENT'};
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {userAlias: '', storeUpdated: false};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      parsed.version !== 2 || !parsed.accounts || typeof parsed.accounts !== 'object' || Array.isArray(parsed.accounts)) {
    return {userAlias: '', storeUpdated: false};
  }
  const entry = Object.prototype.hasOwnProperty.call(parsed.accounts, accountKey) ? parsed.accounts[accountKey] : null;
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return {userAlias: '', storeUpdated: true};
  }
  const userAlias = typeof entry.userAlias === 'string' && /^user[1-9][0-9]{0,11}$/.test(entry.userAlias)
    ? entry.userAlias
    : '';
  const hasMounted = Array.isArray(entry.mounted) && entry.mounted.length > 0;
  const hasByChat = entry.byChat != null;
  const hasSearch = entry.allowFolderSearch === true;
  const hasAlertsOff = entry.backupAlertsOff === true;
  const isPending = entry.pendingPurge === true;
  if (!hasMounted && !hasByChat && !hasSearch && !hasAlertsOff && isPending && userAlias !== '') {
    return {userAlias, storeUpdated: true};
  }
  const nextAccounts = {};
  for (const [k, v] of Object.entries(parsed.accounts)) {
    nextAccounts[k] = k === accountKey
      ? (userAlias !== '' ? {userAlias, pendingPurge: true} : {pendingPurge: true})
      : v;
  }
  const nextStore = {...parsed, accounts: nextAccounts};
  const tmpPath = `${storePath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(nextStore, null, 2), {mode: 0o600});
    fs.renameSync(tmpPath, storePath);
    return {userAlias, storeUpdated: true};
  } catch {
    try { fs.unlinkSync(tmpPath); } catch {}
    return {userAlias, storeUpdated: false};
  }
}

function offlinePurgeAccount(accountKey) {
  if (typeof accountKey !== 'string' || !/^[0-9a-f]{64}$/.test(accountKey)) return true;
  const {userAlias, storeUpdated} = purgeConnectedFoldersStore(accountKey);
  const root = tasksDir();
  let removed = removeTreeBestEffort(path.join(root, accountKey));
  if (userAlias && !removeTreeBestEffort(path.join(root, userAlias))) {
    removed = false;
  }
  return Boolean(storeUpdated && removed);
}

async function openSettings(kind) {
  if (kind === 'startupapps') {
    fs.mkdirSync(path.dirname(autostartFile()), {recursive: true});
    const error = await shell.openPath(path.dirname(autostartFile()));
    if (!error) return true;
  }
  if (kind === 'windowsupdate') {
    await dialog.showMessageBox({
      type: 'info',
      title: 'Gemini',
      message: 'Updates and sandboxing are managed by your Linux system.',
      detail: 'Install bubblewrap (bwrap) via your package manager if isolated command sandboxing is unavailable.'
    });
    return true;
  }
  const desktops = (process.env.XDG_CURRENT_DESKTOP || '').toLowerCase();
  const isSound = kind === 'sound';
  const command = desktops.includes('kde') ? 'systemsettings' : desktops.includes('gnome') ? 'gnome-control-center' : null;
  const args = isSound ? (command === 'systemsettings' ? ['kcm_pulseaudio'] : ['sound']) : [];
  if (command) {
    const child = spawn(command, args, {detached: true, stdio: 'ignore'});
    child.once('error', () => dialog.showMessageBox({
      type: 'info',
      message: isSound ? 'Open your desktop sound settings.' : 'Open your desktop privacy settings.',
    }));
    child.unref();
  } else if (isSound) {
    await dialog.showMessageBox({
      type: 'info',
      message: 'Open your desktop sound settings.',
      detail: 'Check your microphone input device and volume.'
    });
  } else {
    await dialog.showMessageBox({type: 'info', message: 'Open your desktop privacy settings.',
      detail: 'Check camera and microphone access. You can also change site permissions in Gemini settings.'});
  }
  return true;
}

// --- Sandbox Policy ---

function loadRawSandboxPolicy() {
  const policy = {
    commandSandbox: true,
    restrictFileTools: true,
    browserTools: false,
    browserScriptTools: false,
    useAntigravityMcp: true,
    fileBackups: false,
  };
  try {
    const raw = fs.readFileSync(sandboxConfigFile(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (typeof parsed.commandSandbox === 'boolean') policy.commandSandbox = parsed.commandSandbox;
      if (typeof parsed.restrictFileTools === 'boolean') policy.restrictFileTools = parsed.restrictFileTools;
      if (typeof parsed.browserTools === 'boolean') policy.browserTools = parsed.browserTools;
      if (typeof parsed.browserScriptTools === 'boolean') policy.browserScriptTools = parsed.browserScriptTools;
      if (typeof parsed.useAntigravityMcp === 'boolean') policy.useAntigravityMcp = parsed.useAntigravityMcp;
      if (typeof parsed.fileBackups === 'boolean') policy.fileBackups = parsed.fileBackups;
    }
  } catch {}
  return policy;
}

function getSandboxPolicy() {
  const policy = loadRawSandboxPolicy();
  if (isTruthyEnv('GEMINI_DISABLE_SANDBOX')) policy.commandSandbox = false;
  if (isTruthyEnv('GEMINI_UNRESTRICTED_FILES')) policy.restrictFileTools = false;
  if (isTruthyEnv('GEMINI_ENABLE_BROWSER_TOOLS')) policy.browserTools = true;
  if (isTruthyEnv('GEMINI_ENABLE_BROWSER_SCRIPT_TOOLS')) policy.browserScriptTools = true;
  if (isTruthyEnv('GEMINI_ENABLE_FILE_BACKUPS')) policy.fileBackups = true;
  return policy;
}

async function setSandboxPolicy(patch) {
  const next = loadRawSandboxPolicy();
  if (patch && typeof patch === 'object') {
    if (typeof patch.commandSandbox === 'boolean') next.commandSandbox = patch.commandSandbox;
    if (typeof patch.restrictFileTools === 'boolean') next.restrictFileTools = patch.restrictFileTools;
    if (typeof patch.browserTools === 'boolean') next.browserTools = patch.browserTools;
    if (typeof patch.browserScriptTools === 'boolean') next.browserScriptTools = patch.browserScriptTools;
    if (typeof patch.useAntigravityMcp === 'boolean') next.useAntigravityMcp = patch.useAntigravityMcp;
    if (typeof patch.fileBackups === 'boolean') next.fileBackups = patch.fileBackups;
  }
  const filename = sandboxConfigFile();
  try {
    fs.mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
    const tmp = `${filename}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, {mode: 0o600});
    fs.renameSync(tmp, filename);
  } catch (error) {
    console.error('[linux] Cannot save sandbox policy:', error.message);
    return {ok: false, error: error.message, ...getSandboxPolicy()};
  }
  const effective = getSandboxPolicy();
  try {
    const ipcRes = await authHooks?.sendSandboxPolicy?.(effective);
    if (authHooks?.sendSandboxPolicy && (!ipcRes || ipcRes.ok === false)) {
      console.warn('[linux] SET_SANDBOX_POLICY did not apply cleanly:', ipcRes?.error || 'no reply');
    }
  } catch (error) {
    console.warn('[linux] SET_SANDBOX_POLICY failed:', error?.message || error);
  }
  return {ok: true, ...effective};
}

// --- Thin Connector OAuth Delegation (delegates to linux-auth.cjs) ---

function initConnectorAuth(hooks) {
  authHooks = hooks || null;
  const auth = getLinuxAuth();
  auth.initConnectorBridge(hooks);
  hooks?.onTokenRequest?.(() => {
    auth.refreshConnectorToken(true).catch(() => {});
  });
  if (process.env.GEMINI_ACCESS_TOKEN) {
    auth.refreshConnectorToken(true).catch(() => {});
    return;
  }
  auth.refreshConnectorToken(false).catch(() => {});
}

function authorizeTasks() {
  return getLinuxAuth().authorizeTasks();
}

function refreshConnectorToken(force = false) {
  return getLinuxAuth().refreshConnectorToken(force);
}

function clearConnectorAuth() {
  return getLinuxAuth().clearConnectorAuth();
}

function hasConnectorAuth() {
  const auth = getLinuxAuth();
  return Boolean(
    authHooks?.isAuthenticated?.() ||
    auth.hasConnectorAuth?.() ||
    auth.argoLib?.isActiveAccountSignedIn?.()
  );
}

function connectorAuthStatus() {
  const auth = getLinuxAuth();
  const authorized = hasConnectorAuth() || Boolean(process.env.GEMINI_ACCESS_TOKEN);
  const email = String(auth.argoLib?.getActiveAccountInfo?.()?.email || '').trim();
  return {authorized, email};
}

function connectorAuthFields() {
  const status = connectorAuthStatus();
  const sandbox = getSandboxPolicy();
  return {
    tasksAuthorized: status.authorized,
    tasksAccountEmail: status.email,
    commandSandbox: sandbox.commandSandbox,
    restrictFileTools: sandbox.restrictFileTools,
    browserTools: sandbox.browserTools,
    browserScriptTools: sandbox.browserScriptTools,
    useAntigravityMcp: sandbox.useAntigravityMcp,
    fileBackups: sandbox.fileBackups,
  };
}

module.exports = {
  start,
  send,
  stop,
  finishQuit,
  closeToTray: windowMgr.closeToTray,
  computeLayoutBounds: windowMgr.computeLayoutBounds,
  isWaylandSession: windowMgr.isWaylandSession,
  logDir,
  crashDir,
  stateDir,
  dataDir,
  memoryDir,
  tasksDir,
  configDir,
  electronUserDataDir,
  configureUserData,
  connectorLogPath,
  connectorSocketPath,
  connectorPath,
  parseChromiumProxyString,
  parseGsettingsProxyOutput,
  parseKioslavercProxy,
  parseProxyServerSwitch,
  syncProxyEnvSync,
  syncProxyEnvFromSystem,
  applyMemoryCommandLineSwitches,
  configureDefaultSessionMemory,
  defaultTaskFolder: workspaceMgr.defaultTaskFolder,
  connectorWorkingDirArgs: workspaceMgr.connectorWorkingDirArgs,
  registerDraftFolderController: workspaceMgr.registerDraftFolderController,
  setPendingDraftFolder: workspaceMgr.setPendingDraftFolder,
  prepareDraftFolderForWebContents: workspaceMgr.prepareDraftFolderForWebContents,
  setPendingDraftVirtualGroup: workspaceMgr.setPendingDraftVirtualGroup,
  prepareDraftVirtualGroupForWebContents: workspaceMgr.prepareDraftVirtualGroupForWebContents,
  getPendingDraftVirtualGroup: workspaceMgr.getPendingDraftVirtualGroup,
  bindPendingVirtualGroupToChat: workspaceMgr.bindPendingVirtualGroupToChat,
  resolveDefaultDraftFolder: workspaceMgr.resolveDefaultDraftFolder,
  markDraftDefaultFolderCustomized: workspaceMgr.markDraftDefaultFolderCustomized,
  resetDraftDefaultFolder: workspaceMgr.resetDraftDefaultFolder,
  noteConversationLoaded: workspaceMgr.noteConversationLoaded,
  handleDraftInPageNavigation: workspaceMgr.handleDraftInPageNavigation,
  resetAllDraftDefaultFolders: workspaceMgr.resetAllDraftDefaultFolders,
  getChatFoldersState: workspaceMgr.getChatFoldersState,
  saveChatFoldersState: workspaceMgr.saveChatFoldersState,
  syncChatFolderIndex: workspaceMgr.syncChatFolderIndex,
  openFolderInFileManager: workspaceMgr.openFolderInFileManager,
  getProjectMemoryState: memoryMgr.getProjectMemoryState,
  saveProjectMemoryScope: memoryMgr.saveProjectMemoryScope,
  importLegacyBasicMemoryScope: memoryMgr.importLegacyBasicMemoryScope,
  setProjectMemorySettings: memoryMgr.setProjectMemorySettings,
  resolveProjectCanonicalRoot: memoryMgr.resolveProjectCanonicalRoot,
  computeProjectKey: memoryMgr.computeProjectKey,
  extractChatIdFromUrl: workspaceMgr.extractChatIdFromUrl,
  normalizeConnectorChatId: workspaceMgr.normalizeConnectorChatId,
  autostartStatus,
  setAutostart,
  resolveAutostartExec,
  sanitizeDownloadFilename,
  resolveUniqueDownloadPath,
  handleWillDownload,
  writeStcFallbackClipboard,
  updates,
  openSettings,
  offlinePurgeAccount,
  openDevTools: windowMgr.openDevTools,
  reloadMainWindow: windowMgr.reloadMainWindow,
  isDevToolsMenuEnabled,
  attachMinichatContextMenu: windowMgr.attachMinichatContextMenu,
  refreshTrayMenu,
  initConnectorAuth,
  initCuaControl,
  onCuaStatus,
  authorizeTasks,
  refreshConnectorToken,
  clearConnectorAuth,
  hasConnectorAuth,
  connectorAuthStatus,
  connectorAuthFields,
  getSandboxPolicy,
  setSandboxPolicy,
  settingsMessages,
  desktopSettingsLabel,
  trayDevToolsLabel,
  trackMainWindowBounds: windowMgr.trackMainWindowBounds,
  attachWindowRenderThrottle: windowMgr.attachWindowRenderThrottle,
  hideMainWindow: windowMgr.hideMainWindow,
  showMainWindow: windowMgr.showMainWindow,
  isMainWindowFocused: windowMgr.isMainWindowFocused,
  applyWaylandMainBounds: windowMgr.applyWaylandMainBounds,
  toggleMainWindow: windowMgr.toggleMainWindow,
  focusWebContentsIfWindowFocused: windowMgr.focusWebContentsIfWindowFocused,
  trackMinichatBounds: windowMgr.trackMinichatBounds,
  syncMinichatMouseEvents: windowMgr.syncMinichatMouseEvents,
  listWindowSources: captureMgr.listWindowSources,
  captureWindowSource: captureMgr.captureWindowSource,
  stopPortalDaemon: captureMgr.stopPortalDaemon,
  _createActionCardPng: captureMgr._createActionCardPng,
  getUsageSnapshot: windowMgr.getUsageSnapshot,
  reportUsageSnapshot: windowMgr.reportUsageSnapshot,
  isInternalUsageWindow: windowMgr.isInternalUsageWindow,
  isInternalUsageWebContents: windowMgr.isInternalUsageWebContents,
  registerBtwHost: btwMgr.registerHost,
  isInternalBtwWebContents: btwMgr.isInternalBtwWebContents,
  getBtwState: btwMgr.getState,
  openBtwDrawer: btwMgr.open,
  closeBtwDrawer: btwMgr.close,
  toggleBtwDrawer: btwMgr.toggle,
  resetBtwDrawer: btwMgr.reset,
  setBtwOptions: btwMgr.setOptions,
  askBtwDrawer: btwMgr.ask,
  destroyBtwView: btwMgr.destroyView,
  getUiZoomState: windowMgr.getUiZoomState,
  setUiZoomFactor: windowMgr.setUiZoomFactor,
  stepUiZoomFactor: windowMgr.stepUiZoomFactor,
  handleWebContentsShortcutInput: windowMgr.handleWebContentsShortcutInput,
  normalizeUiZoomFactor: windowMgr.normalizeUiZoomFactor,
  getDefaultModelState: windowMgr.getDefaultModelState,
  setDefaultModel: windowMgr.setDefaultModel,
  reportKnownModels: windowMgr.reportKnownModels,
  normalizeDefaultModelName: windowMgr.normalizeDefaultModelName,
  searchConnectedFiles: workspaceMgr.searchConnectedFiles,
  listMcpImages: workspaceMgr.listMcpImages,
  readMcpImage: workspaceMgr.readMcpImage,
  saveMcpImage: workspaceMgr.saveMcpImage,
  _resolveSafeMcpImagePath: workspaceMgr._resolveSafeMcpImagePath,
  _extractChatIdFromUrl: workspaceMgr._extractChatIdFromUrl,
  _isTmpRootDir: workspaceMgr._isTmpRootDir,
  _matchFileQuery: workspaceMgr._matchFileQuery,
  _parseFileQueryLineSuffix: workspaceMgr._parseFileQueryLineSuffix,
  _fileIndexCache: workspaceMgr._fileIndexCache,
  _fzfPayloadCache: workspaceMgr._fzfPayloadCache,
  _pruneFileIndexCache: workspaceMgr._pruneFileIndexCache,
  _indexRootFolder: workspaceMgr._indexRootFolder,
  _getCachedFzfSingleBuffer: workspaceMgr._getCachedFzfSingleBuffer,
  _FILE_SEARCH_MAX_CACHED_ROOTS: workspaceMgr._FILE_SEARCH_MAX_CACHED_ROOTS,
  _captureSourceRegistry: captureMgr._captureSourceRegistry,
  _rawCaptureSourceIds: captureMgr._rawCaptureSourceIds,
  _CAPTURE_REGISTRY_MAX_ENTRIES: captureMgr._CAPTURE_REGISTRY_MAX_ENTRIES,
  _legacyListWindowSources: captureMgr._legacyListWindowSources,
  _legacyCaptureWindowSource: captureMgr._legacyCaptureWindowSource,
  _pruneCaptureRegistry: captureMgr._pruneCaptureRegistry,
  _registerSyntheticSource: captureMgr._registerSyntheticSource,
  _parseUsageCardText: windowMgr._parseUsageCardText,
  _normalizeUsageSnapshot: windowMgr._normalizeUsageSnapshot,
  _resolveUsageAccountPrefix: windowMgr._resolveUsageAccountPrefix,
};
