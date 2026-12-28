// SPDX-License-Identifier: MIT
'use strict';

const {app, BaseWindow, BrowserWindow, Menu, Tray, desktopCapturer, globalShortcut, nativeImage, screen, shell, dialog, webContents} = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn, execFile} = require('node:child_process');
const zlib = require('node:zlib');

const desktopId = 'com.google.Gemini.desktop';
const stateDir = () => path.join((process.env.XDG_STATE_HOME || '').trim() || path.join(os.homedir(), '.local', 'state'), 'gemini-desktop');
const cacheDir = () => path.join((process.env.XDG_CACHE_HOME || '').trim() || path.join(os.homedir(), '.cache'), 'gemini-desktop');
const usageCacheFile = () => path.join(cacheDir(), 'usage-cache.json');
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
const authFile = () => path.join(configDir(), 'connector-auth.json');
const sandboxConfigFile = () => path.join(configDir(), 'sandbox.json');
const uiZoomConfigFile = () => path.join(configDir(), 'ui-zoom.json');
const defaultModelConfigFile = () => path.join(configDir(), 'default-model.json');
const chatFoldersConfigFile = () => path.join(configDir(), 'chat-folders.json');
const autostartFile = () => path.join((process.env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config'), 'autostart', desktopId);

function configureUserData() {
  require('./linux-userscripts.cjs').init();
  initUiZoom();
  if (app.commandLine.hasSwitch('user-data-dir')) return app.getPath('userData');
  const dir = electronUserDataDir();
  try { fs.mkdirSync(dir, {recursive: true, mode: 0o700}); } catch {}
  app.setPath('userData', dir);
  app.setPath('sessionData', dir);
  return dir;
}

function connectorSocketPath() {
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (runtimeDir && runtimeDir.trim()) {
    return path.join(runtimeDir.trim(), 'google-gemini-connector.sock');
  }
  const dir = stateDir();
  try { fs.mkdirSync(dir, {recursive: true, mode: 0o700}); } catch {}
  return path.join(dir, 'google-gemini-connector.sock');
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

app.setDesktopName(desktopId);
// Electron 44 uses this portal on Wayland. GNOME also requires GlobalShortcutsPortalPreferredTrigger.
// Preserve features from the system wrapper.
const features = new Set(app.commandLine.getSwitchValue('enable-features').split(',').filter(Boolean));
features.add('GlobalShortcutsPortal');
features.add('GlobalShortcutsPortalPreferredTrigger');
app.commandLine.appendSwitch('enable-features', [...features].join(','));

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
  destroyActiveUsageWindows();
  stopPortalDaemon();
  closeOrphanWebContents();
  try { app.quit?.(); } catch {}
  armQuitWatchdog(150);
}

app.on('before-quit', () => {
  quitting = true;
  destroyActiveUsageWindows();
});
app.on('will-quit', () => {
  armQuitWatchdog(1500);
});
app.on('quit', () => {
  quitCompleted = true;
  clearQuitWatchdog();
});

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

function setAutostart(enabled) {
  const filename = autostartFile();
  try {
    if (enabled) {
      fs.mkdirSync(path.dirname(filename), {recursive: true});
      const temporary = `${filename}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, '[Desktop Entry]\nType=Application\nName=Gemini\n' +
        'Exec=/usr/bin/gemini-desktop --hide\nTryExec=/usr/bin/gemini-desktop\n' +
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

function mainWindow() {
  return BaseWindow.getAllWindows().find(win => !win.isDestroyed() && win.getTitle() === 'Gemini');
}

function isMainWindowFocused() {
  const win = mainWindow();
  if (!win || win.isDestroyed()) return false;
  if (typeof win.isVisible === 'function' && !win.isVisible()) return false;
  if (typeof win.isMinimized === 'function' && win.isMinimized()) return false;
  return typeof win.isFocused === 'function' ? Boolean(win.isFocused()) : true;
}

function isGeminiMainPageUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('https://gemini.google.com/')) return false;
  try {
    const pathname = new URL(rawUrl).pathname;
    return !/^(\/u\/\d+)?\/mini(\/|$)/.test(pathname);
  } catch {
    return false;
  }
}

function isInternalOverlayUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  return /\/(?:settings|top_bar|back_bar|find_bar|permission_dialog|display_capture_dialog|crash_reporting_dialog|update_banner|whats_new)\.html(?:[?#]|$)/.test(rawUrl);
}

function findMainWebContents() {
  const win = mainWindow();
  const children = win && !win.isDestroyed() ? (win.contentView?.children || []) : [];
  const childWcs = children
    .map(view => view?.webContents)
    .filter(wc => wc && !wc.isDestroyed());

  const fromChildGemini = childWcs.find(wc => isGeminiMainPageUrl(wc.getURL?.()));
  if (fromChildGemini) return fromChildGemini;

  const allWcs = (webContents?.getAllWebContents?.() || []).filter(wc =>
    wc && !wc.isDestroyed() && wc.getType?.() !== 'devtools'
  );
  const fromAllMain = allWcs.find(wc => isGeminiMainPageUrl(wc.getURL?.()));
  if (fromAllMain) return fromAllMain;

  const fromAllGemini = allWcs.find(wc => String(wc.getURL?.() || '').startsWith('https://gemini.google.com/'));
  if (fromAllGemini) return fromAllGemini;

  return childWcs.find(wc => wc.getType?.() !== 'devtools' && !isInternalOverlayUrl(wc.getURL?.())) || null;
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

function openDevTools(targetWc) {
  let wc = targetWc && !targetWc.isDestroyed?.() ? targetWc : null;
  if (!wc) {
    const win = mainWindow();
    if (!win || !win.isVisible?.() || win.isMinimized?.()) {
      emit?.({cmd: 'SHOW'});
    }
    wc = findMainWebContents();
  }
  if (!wc || wc.isDestroyed()) return false;
  if (wc.isDevToolsOpened?.()) {
    wc.devToolsWebContents?.focus?.();
  } else {
    wc.openDevTools({mode: 'detach'});
  }
  return true;
}

function reloadMainWindow(targetWc) {
  let wc = targetWc && !targetWc.isDestroyed?.() ? targetWc : null;
  if (!wc) {
    emit?.({cmd: 'SHOW'});
    wc = findMainWebContents();
  }
  if (!wc || wc.isDestroyed?.()) {
    emit?.({cmd: 'RELOAD'});
    return false;
  }
  const currentUrl = String(wc.getURL?.() || '');
  if (/\/loading\.html(?:[?#]|$)/.test(currentUrl)) {
    return true;
  }
  if (!currentUrl || /\/offline\.html(?:[?#]|$)/.test(currentUrl)) {
    emit?.({cmd: 'RELOAD'});
    return true;
  }
  if (typeof wc.reloadIgnoringCache === 'function') {
    wc.reloadIgnoringCache();
    return true;
  }
  if (typeof wc.reload === 'function') {
    wc.reload();
    return true;
  }
  return false;
}

function attachMinichatContextMenu(win, buildItems, onPopupChange) {
  const wc = win && !win.isDestroyed?.() ? win.webContents : null;
  if (!wc || wc.isDestroyed?.() || typeof wc.on !== 'function') return;
  wc.on('context-menu', (_ev, params) => {
    if (!win || win.isDestroyed?.()) return;
    let items;
    try {
      items = buildItems(params);
    } catch {
      return;
    }
    if (!Array.isArray(items) || items.length === 0) return;
    const menu = Menu.buildFromTemplate(items);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try { onPopupChange?.(-1); } catch {}
    };
    try { onPopupChange?.(1); } catch {}
    try {
      menu.popup({window: win, callback: release});
    } catch {
      release();
    }
  });
}

function closeToTray(event) {
  if (quitting || !emit || !tray || tray.isDestroyed()) return false;
  event.preventDefault();
  emit({cmd: 'HIDE'});
  return true;
}

function computeLayoutBounds(contentBounds, topBarHeight = 36, extraTopOffset = 0) {
  const width = Math.max(0, Math.round(Number(contentBounds?.width) || 0));
  const height = Math.max(0, Math.round(Number(contentBounds?.height) || 0));
  const tb = Math.max(0, Math.round(Number(topBarHeight) || 0));
  const extra = Math.max(0, Math.round(Number(extraTopOffset) || 0));
  const topBarActualHeight = Math.min(height, tb);
  const contentY = topBarActualHeight + extra;
  return {
    topBar: {x: 0, y: 0, width, height: topBarActualHeight},
    backBar: {x: 0, y: topBarActualHeight, width, height: Math.min(Math.max(0, height - topBarActualHeight), extra)},
    content: {x: 0, y: contentY, width, height: Math.max(0, height - contentY)},
  };
}

const windowBoundsState = new WeakMap();
const mainBoundsTracked = new WeakSet();
const minichatBoundsTracked = new WeakSet();
const renderThrottleTracked = new WeakSet();
const renderThrottleWcs = new WeakSet();
const BLUR_THROTTLE_GRACE_MS = 400;
const UNFOCUSED_RAF_INTERVAL_MS = 250;

function isBlurThrottleDisabled() {
  return /^(1|true)$/i.test(String(process.env.GEMINI_DISABLE_BLUR_THROTTLE || '').trim());
}

function buildRenderThrottleBootstrap(unfocusedRafIntervalMs = UNFOCUSED_RAF_INTERVAL_MS) {
  const intervalMs = Math.max(16, Math.round(Number(unfocusedRafIntervalMs) || UNFOCUSED_RAF_INTERVAL_MS));
  return `(() => {
  if (window.__geminiLinuxRenderThrottle) return window.__geminiLinuxRenderThrottle;
  const STYLE_ID = 'gemini-linux-perf-throttle-style';
  const UNFOCUSED_CLASS = 'gemini-linux-unfocused';
  const INTERVAL_MS = ${intervalMs};
  const CSS_TEXT = [
    'thinking-dots-animation, .thinking-dots-animation { contain: layout paint; will-change: transform; }',
    'gem-icon.spinning, .badge-icon.in-progress.spinning { will-change: transform; }',
    'html.' + UNFOCUSED_CLASS + ' *, html.' + UNFOCUSED_CLASS + ' *::before, html.' + UNFOCUSED_CLASS + ' *::after { animation-play-state: paused !important; }',
  ].join('\\n');

  function ensureStyle() {
    if (typeof document === 'undefined' || !document.getElementById) return;
    if (document.getElementById(STYLE_ID)) return;
    const parent = document.head || document.documentElement;
    if (!parent || typeof document.createElement !== 'function') return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS_TEXT;
    parent.appendChild(style);
  }

  ensureStyle();

  const origRAF = typeof window.requestAnimationFrame === 'function'
    ? window.requestAnimationFrame.bind(window)
    : (cb => setTimeout(() => cb(typeof performance !== 'undefined' ? performance.now() : Date.now()), 16));
  const origCAF = typeof window.cancelAnimationFrame === 'function'
    ? window.cancelAnimationFrame.bind(window)
    : (id => clearTimeout(id));

  let seq = 0;
  const entries = new Map();
  const queuedIds = new Set();
  let unfocused = false;
  let throttleTimer = null;
  let flushRafId = null;

  function flushQueued(ts) {
    flushRafId = null;
    if (queuedIds.size === 0) return;
    const ids = Array.from(queuedIds);
    queuedIds.clear();
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const entry = entries.get(id);
      if (!entry) continue;
      entries.delete(id);
      try {
        entry.cb(ts);
      } catch (err) {
        try { console?.error?.('[linux-render-throttle]', err); } catch {}
      }
    }
  }

  function scheduleThrottledFlush() {
    if (queuedIds.size === 0 || flushRafId !== null || throttleTimer !== null) return;
    if (typeof document !== 'undefined' && document.hidden) {
      flushRafId = origRAF(flushQueued);
      return;
    }
    throttleTimer = setTimeout(() => {
      throttleTimer = null;
      if (queuedIds.size > 0 && flushRafId === null) {
        flushRafId = origRAF(flushQueued);
      }
    }, INTERVAL_MS);
  }

  window.requestAnimationFrame = function throttledRequestAnimationFrame(cb) {
    if (typeof cb !== 'function') {
      return origRAF(cb);
    }
    const id = ++seq;
    if (!unfocused || (typeof document !== 'undefined' && document.hidden)) {
      const entry = {kind: 'native', nativeId: 0, cb};
      entries.set(id, entry);
      entry.nativeId = origRAF(ts => {
        const cur = entries.get(id);
        if (!cur) return;
        entries.delete(id);
        cur.cb(ts);
      });
      return id;
    }
    entries.set(id, {kind: 'queued', nativeId: 0, cb});
    queuedIds.add(id);
    scheduleThrottledFlush();
    return id;
  };

  window.cancelAnimationFrame = function throttledCancelAnimationFrame(id) {
    const entry = entries.get(id);
    if (!entry) {
      try { return origCAF(id); } catch { return; }
    }
    entries.delete(id);
    if (entry.kind === 'native') {
      origCAF(entry.nativeId);
      return;
    }
    queuedIds.delete(id);
    if (queuedIds.size === 0 && throttleTimer !== null) {
      clearTimeout(throttleTimer);
      throttleTimer = null;
    }
  };

  function setUnfocused(next) {
    const flag = Boolean(next);
    ensureStyle();
    if (unfocused !== flag) {
      unfocused = flag;
      document?.documentElement?.classList?.toggle?.(UNFOCUSED_CLASS, flag);
    }
    if (!flag) {
      if (throttleTimer !== null) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      if (queuedIds.size > 0 && flushRafId === null) {
        flushRafId = origRAF(flushQueued);
      }
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && throttleTimer !== null) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
        if (queuedIds.size > 0 && flushRafId === null) {
          flushRafId = origRAF(flushQueued);
        }
      }
    });
  }

  window.__geminiLinuxRenderThrottle = {
    setUnfocused,
    isUnfocused: () => unfocused,
  };
  return window.__geminiLinuxRenderThrottle;
})();`;
}

function attachWindowRenderThrottle(win) {
  if (isBlurThrottleDisabled() || !win || win.isDestroyed?.() || renderThrottleTracked.has(win)) {
    return false;
  }
  renderThrottleTracked.add(win);

  let currentUnfocused = typeof win.isFocused === 'function' ? !win.isFocused() : false;
  let blurTimer = null;

  const clearBlurTimer = () => {
    if (blurTimer !== null) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
  };

  const syncTargetWc = (wc, nextUnfocused) => {
    if (!wc || wc.isDestroyed?.() || typeof wc.executeJavaScript !== 'function') return;
    if (!isGeminiMainPageUrl(wc.getURL?.())) return;
    const code = `${buildRenderThrottleBootstrap()}\n;window.__geminiLinuxRenderThrottle?.setUnfocused(${JSON.stringify(Boolean(nextUnfocused))});`;
    try {
      Promise.resolve(wc.executeJavaScript(code, true)).catch(() => {});
    } catch {}
  };

  const bindWc = wc => {
    if (!wc || wc.isDestroyed?.() || wc.getType?.() === 'devtools') return;
    if (!renderThrottleWcs.has(wc)) {
      renderThrottleWcs.add(wc);
      wc.on?.('dom-ready', () => {
        syncTargetWc(wc, currentUnfocused);
      });
    }
    syncTargetWc(wc, currentUnfocused);
  };

  const collectAndSync = nextUnfocused => {
    currentUnfocused = Boolean(nextUnfocused);
    const children = win.isDestroyed?.() ? [] : (win.contentView?.children || []);
    for (const view of children) {
      const wc = view?.webContents;
      if (wc && !wc.isDestroyed?.() && !isInternalOverlayUrl(wc.getURL?.())) {
        bindWc(wc);
      }
    }
  };

  collectAndSync(currentUnfocused);

  win.on?.('blur', () => {
    clearBlurTimer();
    blurTimer = setTimeout(() => {
      blurTimer = null;
      if (win.isDestroyed?.() || win.isFocused?.()) return;
      collectAndSync(true);
    }, BLUR_THROTTLE_GRACE_MS);
    blurTimer.unref?.();
  });

  win.on?.('focus', () => {
    clearBlurTimer();
    collectAndSync(false);
  });

  win.on?.('show', () => {
    if (typeof win.isFocused !== 'function' || win.isFocused()) {
      clearBlurTimer();
      collectAndSync(false);
    }
  });

  win.on?.('closed', clearBlurTimer);
  return true;
}

function isWaylandSession() {
  return Boolean(process.env.WAYLAND_DISPLAY) || String(process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland';
}

function isValidBounds(b) {
  return Boolean(
    b &&
    Number.isFinite(b.x) &&
    Number.isFinite(b.y) &&
    Number.isFinite(b.width) &&
    Number.isFinite(b.height) &&
    b.x > -30000 &&
    b.y > -30000 &&
    b.width > 0 &&
    b.height > 0
  );
}

function boundsCloseEnough(a, b, tol = 8) {
  return Boolean(
    a &&
    b &&
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol &&
    Math.abs(a.height - b.height) <= tol
  );
}

function isNormalWindow(win) {
  return Boolean(
    win &&
    !win.isDestroyed() &&
    !win.isMinimized?.() &&
    !win.isMaximized?.() &&
    !win.isFullScreen?.()
  );
}

function getBoundsState(win, initialSuppressMs = 0) {
  let state = windowBoundsState.get(win);
  if (!state) {
    state = {
      suppressUntil: initialSuppressMs > 0 ? Date.now() + initialSuppressMs : 0,
      lastNormalBounds: null,
      restoreTimer: null,
      wrappedSetBounds: false,
    };
    windowBoundsState.set(win, state);
  }
  return state;
}

function clearRestoreTimer(state) {
  if (state.restoreTimer !== null) {
    clearTimeout(state.restoreTimer);
    state.restoreTimer = null;
  }
}

function wrapSetBounds(win, state) {
  if (state.wrappedSetBounds || typeof win.setBounds !== 'function') return;
  const originalSetBounds = win.setBounds.bind(win);
  state.wrappedSetBounds = true;
  win.setBounds = (bounds, animate) => {
    state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 250);
    if (isValidBounds(bounds) && isNormalWindow(win)) {
      state.lastNormalBounds = {x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height};
    }
    return originalSetBounds(bounds, animate);
  };
}

function trackMainWindowBounds(win, onBoundsChange) {
  if (!win || win.isDestroyed() || mainBoundsTracked.has(win) || typeof onBoundsChange !== 'function') return;
  mainBoundsTracked.add(win);
  const state = getBoundsState(win, 300);
  state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 300);
  wrapSetBounds(win, state);

  const handleBoundsEvent = () => {
    if (!isNormalWindow(win) || !win.isVisible()) return;
    if (Date.now() < state.suppressUntil) return;
    try {
      const b = win.getBounds();
      if (isValidBounds(b)) state.lastNormalBounds = b;
    } catch {}
    onBoundsChange();
  };

  win.on('move', handleBoundsEvent);
  win.on('resize', handleBoundsEvent);
  win.on('blur', () => { state.lastBlurAt = Date.now(); });
  win.on('focus', () => { state.lastBlurAt = 0; });
  win.on('closed', () => clearRestoreTimer(state));
  attachWindowRenderThrottle(win);
  try { require('./linux-whats-new.cjs').trackMainWindow(win); } catch {}
}

function hideMainWindow(win) {
  if (!win || win.isDestroyed()) return;
  const state = getBoundsState(win);
  clearRestoreTimer(state);
  if (win.isVisible() && isNormalWindow(win)) {
    try {
      const b = win.getBounds();
      if (isValidBounds(b)) state.lastNormalBounds = b;
    } catch {}
  }
  state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 300);
  win.hide();
}

function applyWaylandMainBounds(win, target, workArea, layoutFn) {
  if (!win || win.isDestroyed()) return {x: 0, y: 0, width: 0, height: 0};
  const state = getBoundsState(win);
  let current;
  try {
    current = win.getBounds();
  } catch {
    current = {x: 0, y: 0, width: 0, height: 0};
  }
  if (isNormalWindow(win) && target && Number.isFinite(target.width) && Number.isFinite(target.height)) {
    let width = Math.max(1, Math.round(target.width));
    let height = Math.max(1, Math.round(target.height));
    if (workArea && Number.isFinite(workArea.width) && workArea.width > 0) {
      width = Math.min(width, Math.round(workArea.width));
    }
    if (workArea && Number.isFinite(workArea.height) && workArea.height > 0) {
      height = Math.min(height, Math.round(workArea.height));
    }
    const curW = Number.isFinite(current?.width) ? current.width : 0;
    const curH = Number.isFinite(current?.height) ? current.height : 0;
    if (Math.abs(curW - width) > 1 || Math.abs(curH - height) > 1) {
      state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 250);
      try {
        if (typeof win.setSize === 'function') {
          win.setSize(width, height);
        } else if (typeof win.setBounds === 'function') {
          win.setBounds({x: current.x || 0, y: current.y || 0, width, height});
        }
        current = win.getBounds();
      } catch {}
    }
  }
  try { layoutFn?.(); } catch {}
  return current;
}

function showMainWindow(win) {
  if (!win || win.isDestroyed()) return;
  const state = getBoundsState(win);
  clearRestoreTimer(state);
  const wasHidden = !win.isVisible();
  const wayland = isWaylandSession();
  let target = null;

  if (isNormalWindow(win)) {
    let cur = null;
    try {
      cur = win.getBounds();
    } catch {}
    if (isValidBounds(cur)) {
      if (
        !wayland &&
        state.lastNormalBounds &&
        cur.x === 0 &&
        cur.y === 0 &&
        (state.lastNormalBounds.x !== 0 || state.lastNormalBounds.y !== 0)
      ) {
        target = state.lastNormalBounds;
      } else {
        target = cur;
      }
    } else if (isValidBounds(state.lastNormalBounds)) {
      target = state.lastNormalBounds;
    }
  }

  state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 350);
  win.show();

  if (wasHidden && !wayland && target && isNormalWindow(win)) {
    const reapply = () => {
      if (!isNormalWindow(win) || !win.isVisible()) return;
      try {
        const now = win.getBounds();
        if (!boundsCloseEnough(now, target, 8)) {
          state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 250);
          win.setBounds(target);
        }
      } catch {}
    };
    reapply();
    state.restoreTimer = setTimeout(() => {
      state.restoreTimer = null;
      reapply();
    }, 80);
    state.restoreTimer.unref?.();
  }
}

function toggleMainWindow(win, showFn, hideFn, blurGraceMs = 0) {
  const target = win && !win.isDestroyed() ? win : mainWindow();
  const visible = Boolean(target && !target.isDestroyed() && target.isVisible() && !target.isMinimized?.());
  let recentlyFocused = false;
  if (visible && blurGraceMs > 0 && target) {
    const st = windowBoundsState.get(target);
    if (st && st.lastBlurAt > 0 && Date.now() - st.lastBlurAt <= blurGraceMs) {
      recentlyFocused = true;
    }
  }
  const shouldHide = visible && (isWaylandSession() || Boolean(target.isFocused?.()) || recentlyFocused);
  if (shouldHide) {
    hideFn?.();
  } else {
    showFn?.();
  }
}

function syncMinichatMouseEvents(win, state, stopPoll) {
  if (!state) return;
  if (state.ignoresMouseEvents) {
    state.ignoresMouseEvents = false;
    stopPoll?.();
    if (win && !win.isDestroyed()) {
      try { win.setIgnoreMouseEvents(false); } catch {}
    }
  }
}

function trackMinichatBounds(win, onMove, onResize) {
  if (!win || win.isDestroyed() || minichatBoundsTracked.has(win)) return;
  minichatBoundsTracked.add(win);
  const state = getBoundsState(win, 250);
  state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 250);
  wrapSetBounds(win, state);
  let showRefreshTimer = null;

  const clearShowRefreshTimer = () => {
    if (showRefreshTimer !== null) {
      clearTimeout(showRefreshTimer);
      showRefreshTimer = null;
    }
  };

  const refreshMinichatSurface = (invalidate = false) => {
    if (!win || win.isDestroyed()) return;
    try { win.setIgnoreMouseEvents(false); } catch {}
    if (invalidate) {
      try { win.webContents?.invalidate?.(); } catch {}
    }
  };

  win.on('show', () => {
    state.suppressUntil = Math.max(state.suppressUntil, Date.now() + 200);
    if (!isWaylandSession()) return;
    clearShowRefreshTimer();
    refreshMinichatSurface(false);
    showRefreshTimer = setTimeout(() => {
      showRefreshTimer = null;
      if (!win.isDestroyed() && win.isVisible()) {
        refreshMinichatSurface(true);
      }
    }, 60);
    showRefreshTimer.unref?.();
  });
  win.on('hide', clearShowRefreshTimer);
  win.on('closed', clearShowRefreshTimer);
  win.on('move', () => {
    if (win.isDestroyed() || !win.isVisible() || Date.now() < state.suppressUntil) return;
    onMove?.();
  });
  win.on('resize', () => {
    if (win.isDestroyed() || !win.isVisible() || Date.now() < state.suppressUntil) return;
    onResize?.();
  });
}

function suppressShortcut() {
  if (!setting('disableShortcutInFullScreen', true)) return false;
  if (isWaylandSession()) return false;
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
      const win = mainWindow();
      const visible = Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized?.());
      const shouldHide = visible && (isWaylandSession() || Boolean(win.isFocused?.()));
      emit({cmd: shouldHide ? 'HIDE' : 'SHOW'});
    });
  } catch (error) {
    console.error('[linux] Cannot register shortcut:', error.message);
  }
  shortcutState.main = {accel: mainShortcut, registered};
  emit({cmd: 'HOTKEY_STATUS', slot: 'main', shortcut, registered, error: registered ? null : 'REGISTRATION_FAILED'});
}

function registerStcShortcut() {
  if (process.env.GEMINI_ENABLE_SPEAK_TO_WINDOW !== 'true') {
    if (stcShortcut) globalShortcut.unregister(stcShortcut);
    stcShortcut = null;
    shortcutState.stc = null;
    return;
  }
  const shortcut = setting('stcShortcut', 'Alt+Shift+D');
  const nextAccel = accelerator(shortcut);
  const prev = shortcutState.stc;
  if (prev && prev.accel === nextAccel && prev.registered && (!nextAccel || globalShortcut.isRegistered(nextAccel))) {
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
  shortcutState.stc = {accel: stcShortcut, registered};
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

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed?.() || !emit || !translate) return;
  const template = [
    {label: translate('tray_show'), click: () => emit({cmd: 'SHOW'})},
    {label: translate('tray_hide'), click: () => emit({cmd: 'HIDE'})},
    {label: translate('reload_gemini'), click: () => reloadMainWindow()},
    {type: 'separator'},
    {label: translate('tray_settings'), click: () => emit({cmd: 'OPEN_SETTINGS'})},
    {label: trayWhatsNewLabel(), click: () => openWhatsNewFromTray()},
    ...(isDevToolsMenuEnabled() ? [{label: trayDevToolsLabel(), click: () => openDevTools()}] : []),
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
  try {
    require('./linux-userscripts.cjs').onStateChanged(() => refreshTrayMenu());
  } catch {}
  try {
    require('./linux-whats-new.cjs').init({
      emit,
      resolveLocale,
      mainWindow,
      findMainWebContents,
      isGeminiMainPageUrl,
    });
  } catch {}
  tray.on('click', () => {
    toggleMainWindow(
      mainWindow(),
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
  stopPortalDaemon();
  if (proactiveRefreshTimer) {
    clearTimeout(proactiveRefreshTimer);
    proactiveRefreshTimer = null;
  }
  try { require('./linux-whats-new.cjs').stop(); } catch {}
  globalShortcut.unregisterAll();
  mainShortcut = null;
  stcShortcut = null;
  minichatShortcut = null;
  shortcutState = {main: null, stc: null, minichat: null};
  tray?.destroy();
  tray = null;
  emit = null;
}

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

// --- Linux OAuth Loopback & Token Management for GeminiConnector ---

const OAUTH_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/auth';
const OAUTH_TOKEN_ENDPOINT = 'https://www.googleapis.com/oauth2/v4/token';
const OAUTH_USERINFO_ENDPOINT = 'https://www.googleapis.com/oauth2/v2/userinfo';
const OAUTH_DEFAULT_CLIENT_ID = '839509190550-l232s7lupkp6f57818eshd7u4sl4920h.apps.googleusercontent.com';
const OAUTH_SECRET_ENC = [
  0x1d, 0x15, 0x19, 0x09, 0x0a, 0x02, 0x77, 0x39, 0x3e, 0x3f, 0x38, 0x6a,
  0x1d, 0x19, 0x31, 0x0e, 0x17, 0x16, 0x03, 0x1c, 0x0e, 0x1f, 0x32, 0x11,
  0x1b, 0x69, 0x6b, 0x2a, 0x32, 0x1c, 0x19, 0x18, 0x08, 0x29, 0x34,
];
const OAUTH_DEFAULT_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/assistant',
  'https://www.googleapis.com/auth/client_channel',
  'https://www.googleapis.com/auth/gemini',
  'https://www.googleapis.com/auth/experimentsandconfigs',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/supportcontent',
  'https://www.googleapis.com/auth/flexible-api',
  'https://www.googleapis.com/auth/drive',
].join(' ');
const DRIVE_OAUTH_SCOPE = 'https://www.googleapis.com/auth/drive';

let authHooks = null;
let cachedAuth = null;
let refreshPromise = null;
let oauthPromise = null;
let lastRefreshAt = 0;
let proactiveRefreshTimer = null;

function oauthClientId() {
  return process.env.GEMINI_OAUTH_CLIENT_ID || OAUTH_DEFAULT_CLIENT_ID;
}

function oauthClientSecret() {
  return process.env.GEMINI_OAUTH_CLIENT_SECRET || Buffer.from(OAUTH_SECRET_ENC.map(b => b ^ 0x5a)).toString('utf8');
}

function computeAccountKey(subject) {
  return crypto.createHash('sha256').update(`gemini-linux-connector-acct-v1:${subject || 'default'}`, 'utf8').digest('hex');
}

function loadSavedAuth() {
  try {
    const raw = fs.readFileSync(authFile(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  return null;
}

function saveAuth(data) {
  const filename = authFile();
  try {
    fs.mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
    const tmp = `${filename}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), {mode: 0o600});
    fs.renameSync(tmp, filename);
  } catch (error) {
    console.error('[linux] Cannot save connector auth:', error.message);
  }
}

function scheduleProactiveRefresh(auth) {
  if (proactiveRefreshTimer) {
    clearTimeout(proactiveRefreshTimer);
    proactiveRefreshTimer = null;
  }
  if (!auth?.refreshToken || !auth?.expiresAtMs) return;
  const delay = Math.min(2_147_483_647, Math.max(5_000, Number(auth.expiresAtMs) - 90_000 - Date.now()));
  proactiveRefreshTimer = setTimeout(() => {
    proactiveRefreshTimer = null;
    refreshConnectorToken(true).catch(() => {});
  }, delay);
  proactiveRefreshTimer.unref?.();
}

function pushTokenToConnector(auth) {
  scheduleProactiveRefresh(auth);
  if (!authHooks?.setToken) return;
  if (auth && auth.accessToken && auth.accountKey) {
    authHooks.setToken(auth.accessToken, Number(auth.expiresAtMs) || 0, auth.accountKey);
  } else {
    authHooks.setToken('', 0, '');
  }
  try {
    const res = authHooks.onAuthChanged?.();
    if (res && typeof res.catch === 'function') res.catch(() => {});
  } catch {}
}

function decodeJwtPayload(jwt) {
  if (typeof jwt !== 'string') return null;
  const parts = jwt.split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

async function fetchAccountIdentity(accessToken, idToken) {
  const claims = decodeJwtPayload(idToken);
  if (claims && (claims.sub || claims.email)) {
    return {subject: String(claims.sub || claims.email), email: String(claims.email || '')};
  }
  try {
    const resp = await fetch(OAUTH_USERINFO_ENDPOINT, {
      headers: {Authorization: `Bearer ${accessToken}`},
    });
    if (resp.ok) {
      const info = await resp.json();
      if (info && (info.id || info.email)) {
        return {subject: String(info.id || info.email), email: String(info.email || '')};
      }
    }
  } catch {}
  return {subject: 'default', email: ''};
}

async function refreshConnectorToken(force = false) {
  if (process.env.GEMINI_ACCESS_TOKEN) {
    const envAuth = {
      accessToken: process.env.GEMINI_ACCESS_TOKEN,
      expiresAtMs: Date.now() + 3600_000,
      accountKey: computeAccountKey('env-token'),
    };
    cachedAuth = envAuth;
    pushTokenToConnector(envAuth);
    return true;
  }
  if (!cachedAuth) cachedAuth = loadSavedAuth();
  if (!cachedAuth?.refreshToken) return false;
  if (!force && cachedAuth.accessToken && cachedAuth.expiresAtMs > Date.now() + 60_000 && Date.now() - lastRefreshAt < 10_000) {
    pushTokenToConnector(cachedAuth);
    return true;
  }
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: cachedAuth.clientId || oauthClientId(),
        client_secret: cachedAuth.clientSecret || oauthClientSecret(),
        refresh_token: cachedAuth.refreshToken,
      });
      const resp = await fetch(OAUTH_TOKEN_ENDPOINT, {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded'},
        body: body.toString(),
      });
      const text = await resp.text();
      if (!resp.ok) {
        console.warn('[linux] Connector token refresh failed:', resp.status, text);
        if (resp.status === 400 || resp.status === 401) {
          let errCode = '';
          try { errCode = JSON.parse(text)?.error || ''; } catch {}
          if (errCode === 'invalid_grant' || errCode === 'unauthorized_client') {
            const oldKey = cachedAuth?.accountKey;
            cachedAuth = null;
            try { fs.rmSync(authFile(), {force: true}); } catch {}
            pushTokenToConnector(null);
            if (oldKey) authHooks?.clearAccount?.(oldKey);
          }
        }
        return false;
      }
      const tokenResp = JSON.parse(text);
      if (!tokenResp?.access_token) return false;
      const expiresIn = Number(tokenResp.expires_in) || 3600;
      cachedAuth = {
        ...cachedAuth,
        accessToken: tokenResp.access_token,
        expiresAtMs: Date.now() + expiresIn * 1000,
        ...(tokenResp.refresh_token ? {refreshToken: tokenResp.refresh_token} : {}),
        ...(typeof tokenResp.scope === 'string' && tokenResp.scope.trim()
          ? {scopes: tokenResp.scope.trim().split(/\s+/).filter(Boolean)}
          : {}),
        accountKey: cachedAuth.accountKey || computeAccountKey(cachedAuth.email || 'default'),
      };
      lastRefreshAt = Date.now();
      saveAuth(cachedAuth);
      pushTokenToConnector(cachedAuth);
      return true;
    } catch (error) {
      console.warn('[linux] Connector token refresh error:', error.message);
      return false;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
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

function openWhatsNewFromTray() {
  try {
    emit?.({cmd: 'SHOW'});
    const win = mainWindow();
    if (win) require('./linux-whats-new.cjs').open(win, {mode: 'manual', source: 'tray'});
  } catch (err) {
    console.warn('[linux] Failed to open What\'s New:', err?.message || err);
  }
}
function settingsMessages() {
  const dict = LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
  return {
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
  };
}

function completionHtml(ok, message) {
  const dict = LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
  const title = ok ? dict.linux_oauth_connected_title : dict.linux_oauth_failed_title;
  const detail = ok
    ? dict.linux_oauth_connected_detail
    : (message || dict.linux_oauth_failed_detail);
  const escapedDetail = String(detail).replace(/[&<>"']/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch]));
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#131314;color:#e3e3e3}.card{max-width:420px;padding:28px 32px;border-radius:16px;background:#1e1f20;border:1px solid #3c4043;text-align:center}h1{font-size:18px;margin:0 0 10px}p{font-size:14px;color:#c4c7c5;line-height:1.5;margin:0}</style></head><body><div class="card"><h1>${title}</h1><p>${escapedDetail}</p>${ok ? '<script>setTimeout(()=>window.close(),1500)</script>' : ''}</div></body></html>`;
}

async function authorizeTasks() {
  if (process.env.GEMINI_ACCESS_TOKEN) {
    await refreshConnectorToken(true);
    return {ok: true};
  }
  if (!cachedAuth) cachedAuth = loadSavedAuth();
  const hasDriveScope = !cachedAuth || (cachedAuth.clientId && cachedAuth.clientId !== OAUTH_DEFAULT_CLIENT_ID)
    || (Array.isArray(cachedAuth.scopes) && cachedAuth.scopes.includes(DRIVE_OAUTH_SCOPE));
  if (hasDriveScope && cachedAuth?.accessToken && cachedAuth.expiresAtMs > Date.now() + 60_000) {
    pushTokenToConnector(cachedAuth);
    return {ok: true};
  }
  if (hasDriveScope && cachedAuth?.refreshToken) {
    const refreshed = await refreshConnectorToken(true);
    if (refreshed) return {ok: true};
  }
  if (oauthPromise) return oauthPromise;

  oauthPromise = new Promise(resolve => {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(16).toString('hex');
    const clientId = oauthClientId();
    const clientSecret = oauthClientSecret();
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { server.close(); } catch {}
      oauthPromise = null;
      resolve(result);
    };

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        if (reqUrl.pathname !== '/') {
          res.writeHead(404);
          res.end();
          return;
        }
        const errParam = reqUrl.searchParams.get('error');
        if (errParam) {
          res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
          res.end(completionHtml(false, `OAuth error: ${errParam}`));
          finish({ok: false, error: errParam});
          return;
        }
        const code = reqUrl.searchParams.get('code');
        const gotState = reqUrl.searchParams.get('state');
        if (!code || gotState !== state) {
          res.writeHead(400, {'Content-Type': 'text/html; charset=utf-8'});
          res.end(completionHtml(false, 'Invalid or mismatched OAuth state.'));
          finish({ok: false, error: 'invalid_state'});
          return;
        }
        const port = server.address().port;
        const redirectUri = `http://127.0.0.1:${port}/`;
        const body = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          client_secret: clientSecret,
          code,
          code_verifier: verifier,
          redirect_uri: redirectUri,
        });
        const resp = await fetch(OAUTH_TOKEN_ENDPOINT, {
          method: 'POST',
          headers: {'Content-Type': 'application/x-www-form-urlencoded'},
          body: body.toString(),
        });
        const text = await resp.text();
        if (!resp.ok) {
          res.writeHead(500, {'Content-Type': 'text/html; charset=utf-8'});
          res.end(completionHtml(false, `Token exchange failed (${resp.status}).`));
          finish({ok: false, error: 'token_exchange_failed'});
          return;
        }
        const tokenResp = JSON.parse(text);
        if (!tokenResp?.access_token) {
          res.writeHead(500, {'Content-Type': 'text/html; charset=utf-8'});
          res.end(completionHtml(false, 'No access token returned.'));
          finish({ok: false, error: 'no_access_token'});
          return;
        }
        const identity = await fetchAccountIdentity(tokenResp.access_token, tokenResp.id_token);
        const accountKey = computeAccountKey(identity.subject);
        const expiresIn = Number(tokenResp.expires_in) || 3600;
        cachedAuth = {
          clientId,
          clientSecret,
          refreshToken: tokenResp.refresh_token || '',
          accessToken: tokenResp.access_token,
          expiresAtMs: Date.now() + expiresIn * 1000,
          scopes: typeof tokenResp.scope === 'string' && tokenResp.scope.trim()
            ? tokenResp.scope.trim().split(/\s+/).filter(Boolean)
            : [],
          accountKey,
          email: identity.email,
        };
        lastRefreshAt = Date.now();
        saveAuth(cachedAuth);
        pushTokenToConnector(cachedAuth);
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
        res.end(completionHtml(true));
        finish({ok: true});
      } catch (error) {
        try {
          res.writeHead(500, {'Content-Type': 'text/html; charset=utf-8'});
          res.end(completionHtml(false, error.message));
        } catch {}
        finish({ok: false, error: error.message});
      }
    });

    server.on('error', error => {
      finish({ok: false, error: error.message});
    });

    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const redirectUri = `http://127.0.0.1:${port}/`;
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: OAUTH_DEFAULT_SCOPES,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        access_type: 'offline',
        prompt: 'consent',
        state,
      });
      shell.openExternal(`${OAUTH_AUTH_ENDPOINT}?${params.toString()}`).catch(error => {
        finish({ok: false, error: error.message});
      });
    });

    timer = setTimeout(() => {
      finish({ok: false, error: 'timeout'});
    }, 180_000);
    timer.unref?.();
  });
  return oauthPromise;
}

function clearConnectorAuth() {
  const oldKey = cachedAuth?.accountKey || loadSavedAuth()?.accountKey || '';
  cachedAuth = null;
  lastRefreshAt = 0;
  try { fs.rmSync(authFile(), {force: true}); } catch {}
  pushTokenToConnector(null);
  if (oldKey) authHooks?.clearAccount?.(oldKey);
}

function hasConnectorAuth() {
  return Boolean(authHooks?.isAuthenticated?.());
}

function connectorAuthStatus() {
  const saved = cachedAuth || loadSavedAuth();
  const authorized = hasConnectorAuth() || Boolean(process.env.GEMINI_ACCESS_TOKEN);
  const email = String(cachedAuth?.email || saved?.email || '').trim();
  return {authorized, email};
}

function isTruthyEnv(name) {
  const v = String(process.env[name] || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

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

function initConnectorAuth(hooks) {
  authHooks = hooks;
  hooks?.onTokenRequest?.(() => {
    refreshConnectorToken(true).catch(() => {});
  });
  if (process.env.GEMINI_ACCESS_TOKEN) {
    refreshConnectorToken(true).catch(() => {});
    return;
  }
  cachedAuth = loadSavedAuth();
  if (cachedAuth?.accessToken && cachedAuth.expiresAtMs > Date.now() + 60_000 && cachedAuth.accountKey) {
    pushTokenToConnector(cachedAuth);
  } else if (cachedAuth?.refreshToken) {
    refreshConnectorToken(true).catch(() => {});
  }
}

// --- Linux Wayland Screen & Window Capture (xdg-desktop-portal + PipeWire) ---

const WINDOW_THUMBNAIL_SIZE = {width: 320, height: 200};
const WINDOW_CAPTURE_MAX_EDGE = 2560;
const WINDOW_CAPTURE_FALLBACK_SIZE = {width: 1920, height: 1080};
const WINDOW_CAPTURE_MAX_SOURCES = 50;
const WAYLAND_CAPTURE_CACHE_MS = 15_000;
const WAYLAND_FRESH_PREVIEW_MS = 3_000;
const WAYLAND_LIST_CACHE_MS = 2_500;
const WAYLAND_PORTAL_CANCEL_COOLDOWN_MS = 4_000;

const captureSourceRegistry = new Map();
let nextSyntheticSourceId = 900000;
let windowCaptureInProgress = false;
let listSourcesInFlight = null;
let listSourcesCache = {ts: 0, items: null};
let portalCancelUntilMs = 0;

let spectaclePathCache = null;
let grimPathCache = null;
let portalHelperAvailableCache = null;
const actionCardPngCache = new Map();

let portalDaemonProc = null;
let portalDaemonStdoutBuf = '';
let portalDaemonNextReqId = 1;
const portalDaemonPending = new Map();
let activePortalSession = null; // { seq, nodeId, sourceType, width, height }
let portalSessionSeq = 0;
let portalQuitHookRegistered = false;

function findExecutableOnPath(name) {
  const candidates = [`/usr/bin/${name}`, `/usr/local/bin/${name}`];
  const pathEnv = String(process.env.PATH || '');
  for (const dir of pathEnv.split(':')) {
    if (dir) candidates.push(path.join(dir, name));
  }
  for (const p of candidates) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return '';
}

function getSpectaclePath() {
  if (spectaclePathCache === null) {
    spectaclePathCache = findExecutableOnPath('spectacle');
  }
  return spectaclePathCache;
}

function getGrimPath() {
  if (grimPathCache === null) {
    grimPathCache = findExecutableOnPath('grim');
  }
  return grimPathCache;
}

function portalHelperScriptPath() {
  const candidates = [
    path.join(__dirname, 'linux-wayland-screencast.py'),
    path.join(__dirname, '..', 'src', 'linux-wayland-screencast.py'),
    '/usr/lib/gemini-desktop/src/linux-wayland-screencast.py',
  ];
  for (const p of candidates) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return '';
}

function portalTokenFile() {
  return path.join(stateDir(), 'wayland-screencast-token.json');
}

function loadPortalRestoreToken() {
  try {
    const raw = fs.readFileSync(portalTokenFile(), 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed?.restoreToken === 'string' ? parsed.restoreToken.trim() : '';
  } catch {
    return '';
  }
}

function savePortalRestoreToken(token) {
  const trimmed = typeof token === 'string' ? token.trim() : '';
  const file = portalTokenFile();
  try {
    if (!trimmed) {
      fs.rmSync(file, {force: true});
      return;
    }
    fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({restoreToken: trimmed, updatedAt: Date.now()}, null, 2) + '\n', {mode: 0o600});
    fs.renameSync(tmp, file);
  } catch {}
}

function execFilePromise(file, args, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024}, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({stdout, stderr});
      }
    });
  });
}

async function isPortalHelperAvailable() {
  if (portalHelperAvailableCache !== null) return portalHelperAvailableCache;
  const script = portalHelperScriptPath();
  const py = findExecutableOnPath('python3');
  if (!script || !py) {
    portalHelperAvailableCache = false;
    return false;
  }
  try {
    await execFilePromise(py, [script, '--check'], 4000);
    portalHelperAvailableCache = true;
  } catch {
    portalHelperAvailableCache = false;
  }
  return portalHelperAvailableCache;
}

function computeCaptureSize() {
  let maxW = 0;
  let maxH = 0;
  try {
    for (const display of screen.getAllDisplays()) {
      const scale = display.scaleFactor > 0 ? display.scaleFactor : 1;
      maxW = Math.max(maxW, Math.round(display.size.width * scale));
      maxH = Math.max(maxH, Math.round(display.size.height * scale));
    }
  } catch {}
  if (!(maxW > 0 && maxH > 0)) return {...WINDOW_CAPTURE_FALLBACK_SIZE};
  const maxEdge = Math.max(maxW, maxH);
  if (maxEdge <= WINDOW_CAPTURE_MAX_EDGE) return {width: maxW, height: maxH};
  const ratio = WINDOW_CAPTURE_MAX_EDGE / maxEdge;
  return {
    width: Math.max(1, Math.round(maxW * ratio)),
    height: Math.max(1, Math.round(maxH * ratio)),
  };
}

function nativeImageToDataUrl(img) {
  if (!img) return '';
  try {
    if (img.isEmpty()) return '';
    const size = img.getSize();
    if (!size || size.width <= 0 || size.height <= 0) return '';
    return img.toDataURL();
  } catch {
    return '';
  }
}

function nativeImageToThumbnailDataUrl(img, maxW = WINDOW_THUMBNAIL_SIZE.width, maxH = WINDOW_THUMBNAIL_SIZE.height) {
  if (!img) return '';
  try {
    if (img.isEmpty()) return '';
    const size = img.getSize();
    if (!size || size.width <= 0 || size.height <= 0) return '';
    if (size.width <= maxW && size.height <= maxH) {
      return img.toDataURL();
    }
    const scale = Math.min(maxW / size.width, maxH / size.height);
    const width = Math.max(1, Math.round(size.width * scale));
    const height = Math.max(1, Math.round(size.height * scale));
    return img.resize({width, height}).toDataURL();
  } catch {
    return '';
  }
}

function pngBufferToCapturePair(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 64) return null;
  let img;
  try {
    img = nativeImage.createFromBuffer(buf);
  } catch {
    return null;
  }
  if (!img || img.isEmpty()) return null;
  const size = img.getSize();
  if (!size || size.width <= 0 || size.height <= 0) return null;
  const maxEdge = Math.max(size.width, size.height);
  let fullImg = img;
  if (maxEdge > WINDOW_CAPTURE_MAX_EDGE) {
    const ratio = WINDOW_CAPTURE_MAX_EDGE / maxEdge;
    fullImg = img.resize({
      width: Math.max(1, Math.round(size.width * ratio)),
      height: Math.max(1, Math.round(size.height * ratio)),
    });
  }
  const fullDataUrl = maxEdge > WINDOW_CAPTURE_MAX_EDGE
    ? nativeImageToDataUrl(fullImg)
    : `data:image/png;base64,${buf.toString('base64')}`;
  const thumbnailDataUrl = nativeImageToThumbnailDataUrl(fullImg, WINDOW_THUMBNAIL_SIZE.width, WINDOW_THUMBNAIL_SIZE.height);
  if (!fullDataUrl || !thumbnailDataUrl) return null;
  return {fullDataUrl, thumbnailDataUrl};
}

// Pure-Node RGBA -> PNG encoder for clean zero-dependency Wayland action card thumbnails.
const PNG_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function pngCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = PNG_CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(pngCrc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeRgbaToPngDataUrl(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const dst = y * (width * 4 + 1);
    raw[dst] = 0;
    rgba.copy(raw, dst + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const compressed = zlib.deflateSync(raw, {level: 6});
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function createActionCardPng(kind) {
  if (actionCardPngCache.has(kind)) return actionCardPngCache.get(kind);
  const W = 320;
  const H = 180;
  const buf = Buffer.alloc(W * H * 4);
  const setPx = (x, y, r, g, b, a = 255) => {
    if (x < 0 || x >= W || y < 0 || y >= H) return;
    const i = (y * W + x) * 4;
    buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
  };
  const fillRect = (x0, y0, w, h, r, g, b) => {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) setPx(x, y, r, g, b);
    }
  };
  const strokeRect = (x0, y0, w, h, t, r, g, b) => {
    fillRect(x0, y0, w, t, r, g, b);
    fillRect(x0, y0 + h - t, w, t, r, g, b);
    fillRect(x0, y0, t, h, r, g, b);
    fillRect(x0 + w - t, y0, t, h, r, g, b);
  };

  // Subtle dark gradient background matching Gemini dark surface
  for (let y = 0; y < H; y++) {
    const shade = Math.round(24 + (y / H) * 8);
    for (let x = 0; x < W; x++) setPx(x, y, shade, shade + 2, shade + 6);
  }
  strokeRect(2, 2, W - 4, H - 4, 2, 54, 58, 66);

  if (kind === 'region') {
    // Dashed selection frame + bright corner brackets + center crosshair
    const rx = 86, ry = 38, rw = 148, rh = 104;
    fillRect(rx, ry, rw, rh, 34, 42, 58);
    for (let x = rx; x < rx + rw; x += 12) {
      fillRect(x, ry, Math.min(7, rx + rw - x), 2, 138, 180, 248);
      fillRect(x, ry + rh - 2, Math.min(7, rx + rw - x), 2, 138, 180, 248);
    }
    for (let y = ry; y < ry + rh; y += 12) {
      fillRect(rx, y, 2, Math.min(7, ry + rh - y), 138, 180, 248);
      fillRect(rx + rw - 2, y, 2, Math.min(7, ry + rh - y), 138, 180, 248);
    }
    // Corner handles
    const c = 18;
    fillRect(rx - 3, ry - 3, c, 4, 168, 199, 250);
    fillRect(rx - 3, ry - 3, 4, c, 168, 199, 250);
    fillRect(rx + rw - c + 3, ry - 3, c, 4, 168, 199, 250);
    fillRect(rx + rw - 1, ry - 3, 4, c, 168, 199, 250);
    fillRect(rx - 3, ry + rh - 1, c, 4, 168, 199, 250);
    fillRect(rx - 3, ry + rh - c + 3, 4, c, 168, 199, 250);
    fillRect(rx + rw - c + 3, ry + rh - 1, c, 4, 168, 199, 250);
    fillRect(rx + rw - 1, ry + rh - c + 3, 4, c, 168, 199, 250);
    // Center crosshair
    fillRect(159, 76, 2, 28, 138, 180, 248);
    fillRect(146, 89, 28, 2, 138, 180, 248);
  } else {
    // Layered desktop windows icon with live status accent
    fillRect(72, 34, 128, 86, 40, 44, 52);
    strokeRect(72, 34, 128, 86, 2, 86, 92, 104);
    fillRect(74, 36, 124, 16, 52, 57, 68);

    fillRect(114, 58, 136, 90, 32, 37, 46);
    strokeRect(114, 58, 136, 90, 3, 138, 180, 248);
    fillRect(117, 61, 130, 18, 46, 58, 78);
    // Window control dots
    fillRect(124, 68, 6, 6, 129, 201, 149);
    fillRect(135, 68, 6, 6, 253, 214, 99);
    fillRect(146, 68, 6, 6, 242, 139, 130);
    // Inner content bars
    fillRect(130, 92, 96, 8, 92, 108, 134);
    fillRect(130, 108, 72, 8, 70, 82, 104);
    fillRect(130, 124, 52, 8, 70, 82, 104);
  }

  const dataUrl = encodeRgbaToPngDataUrl(W, H, buf);
  actionCardPngCache.set(kind, dataUrl);
  return dataUrl;
}

async function captureWithSpectacle(mode) {
  const bin = getSpectaclePath();
  if (!bin) throw new Error('Spectacle is not installed.');
  const tmpFile = path.join(os.tmpdir(), `gemini-spectacle-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`);
  const flag = mode === 'region' ? '-r' : mode === 'current-monitor' ? '-m' : '-f';
  const timeoutMs = mode === 'region' ? 120_000 : 8_000;
  try {
    await execFilePromise(bin, ['-b', '-n', flag, '-o', tmpFile], timeoutMs);
    const buf = fs.readFileSync(tmpFile);
    const pair = pngBufferToCapturePair(buf);
    if (!pair) throw new Error('Spectacle returned an empty image.');
    return pair;
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

async function captureWithGrim() {
  const bin = getGrimPath();
  if (!bin) throw new Error('grim is not installed.');
  const tmpFile = path.join(os.tmpdir(), `gemini-grim-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`);
  try {
    await execFilePromise(bin, [tmpFile], 8_000);
    const buf = fs.readFileSync(tmpFile);
    const pair = pngBufferToCapturePair(buf);
    if (!pair) throw new Error('grim returned an empty image.');
    return pair;
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

function rejectAllPortalPending(err) {
  for (const [, pending] of portalDaemonPending) {
    clearTimeout(pending.timer);
    pending.reject(err);
  }
  portalDaemonPending.clear();
}

function stopPortalDaemon() {
  activePortalSession = null;
  listSourcesCache = {ts: 0, items: null};
  const proc = portalDaemonProc;
  portalDaemonProc = null;
  portalDaemonStdoutBuf = '';
  rejectAllPortalPending(new Error('ScreenCast helper stopped.'));
  if (!proc) return;
  try {
    proc.stdin?.write?.('{"cmd":"stop"}\n');
    proc.stdin?.end?.();
  } catch {}
  try {
    proc.kill('SIGTERM');
  } catch {}
}

function ensurePortalDaemon() {
  if (portalDaemonProc && !portalDaemonProc.killed && portalDaemonProc.exitCode === null) {
    return portalDaemonProc;
  }
  const script = portalHelperScriptPath();
  const py = findExecutableOnPath('python3');
  if (!script || !py) {
    throw new Error('Wayland ScreenCast helper is unavailable.');
  }
  if (!portalQuitHookRegistered && app && typeof app.once === 'function') {
    portalQuitHookRegistered = true;
    app.once('before-quit', () => stopPortalDaemon());
  }
  const proc = spawn(py, [script], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  portalDaemonProc = proc;
  portalDaemonStdoutBuf = '';

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => {
    portalDaemonStdoutBuf += chunk;
    let nl;
    while ((nl = portalDaemonStdoutBuf.indexOf('\n')) !== -1) {
      const line = portalDaemonStdoutBuf.slice(0, nl).trim();
      portalDaemonStdoutBuf = portalDaemonStdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const pending = portalDaemonPending.get(msg.id);
      if (pending) {
        portalDaemonPending.delete(msg.id);
        clearTimeout(pending.timer);
        pending.resolve(msg);
      }
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', chunk => {
    const text = String(chunk || '').trim();
    if (text) console.warn('[linux] wayland-screencast:', text.slice(0, 300));
  });
  proc.on('exit', () => {
    if (portalDaemonProc === proc) {
      portalDaemonProc = null;
      activePortalSession = null;
      rejectAllPortalPending(new Error('ScreenCast helper exited.'));
    }
  });
  proc.on('error', err => {
    if (portalDaemonProc === proc) {
      portalDaemonProc = null;
      activePortalSession = null;
      rejectAllPortalPending(err);
    }
  });
  return proc;
}

function sendPortalCommand(payload, timeoutMs = 15_000) {
  const proc = ensurePortalDaemon();
  const id = portalDaemonNextReqId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      portalDaemonPending.delete(id);
      reject(new Error(`ScreenCast command ${payload.cmd} timed out.`));
    }, timeoutMs);
    timer.unref?.();
    portalDaemonPending.set(id, {resolve, reject, timer});
    try {
      proc.stdin.write(`${JSON.stringify({...payload, id})}\n`);
    } catch (err) {
      portalDaemonPending.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });
}

async function grabPortalFrame(nodeId) {
  const tmpFile = path.join(os.tmpdir(), `gemini-pw-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`);
  try {
    const res = await sendPortalCommand({
      cmd: 'grab',
      node_id: nodeId || activePortalSession?.nodeId || 0,
      out_path: tmpFile,
      max_edge: WINDOW_CAPTURE_MAX_EDGE,
      timeout_sec: 5.0,
    }, 10_000);
    if (!res || !res.ok) {
      if (res?.session_closed) {
        activePortalSession = null;
        listSourcesCache = {ts: 0, items: null};
      }
      const err = new Error(res?.error || 'Failed to capture PipeWire frame.');
      err.sessionClosed = Boolean(res?.session_closed);
      throw err;
    }
    const buf = fs.readFileSync(tmpFile);
    const pair = pngBufferToCapturePair(buf);
    if (!pair) throw new Error('PipeWire capture produced an empty image.');
    return pair;
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

async function startPortalSession({forcePicker = false} = {}) {
  const restoreToken = forcePicker ? '' : loadPortalRestoreToken();
  const res = await sendPortalCommand({
    cmd: 'start',
    restore_token: restoreToken,
    source_types: 3, // Monitor | Window
    multiple: false,
    persist_mode: 2, // Persist across sessions
  }, 130_000);
  if (!res || !res.ok) {
    if (res?.canceled) {
      portalCancelUntilMs = Date.now() + WAYLAND_PORTAL_CANCEL_COOLDOWN_MS;
      const err = new Error('Screen sharing was canceled.');
      err.canceled = true;
      throw err;
    }
    throw new Error(res?.error || 'Failed to start Wayland ScreenCast session.');
  }
  const stream = Array.isArray(res.streams) && res.streams.length > 0 ? res.streams[0] : null;
  if (!stream || !stream.node_id) {
    throw new Error('Wayland ScreenCast returned no streams.');
  }
  if (res.restore_token) {
    savePortalRestoreToken(res.restore_token);
  }
  portalSessionSeq++;
  activePortalSession = {
    seq: portalSessionSeq,
    nodeId: Number(stream.node_id),
    sourceType: Number(stream.source_type) || 0,
    width: Number(stream.width) || 0,
    height: Number(stream.height) || 0,
  };
  listSourcesCache = {ts: 0, items: null};
  const pair = await grabPortalFrame(activePortalSession.nodeId);
  return {session: activePortalSession, pair};
}

function captureMessages() {
  return LINUX_SETTINGS_MESSAGES[resolveLocale()] || LINUX_SETTINGS_MESSAGES.en;
}

function defaultCaptureName(rawId, index) {
  const dict = captureMessages();
  if (String(rawId || '').startsWith('screen:')) {
    return `${dict.linux_capture_entire_screen}${index > 0 ? ` ${index + 1}` : ''}`;
  }
  return dict.linux_capture_shared_source;
}

function pruneCaptureRegistry(keepIds) {
  for (const [id, entry] of captureSourceRegistry) {
    if (!keepIds.has(id)) {
      entry.fullDataUrl = '';
    }
  }
  while (captureSourceRegistry.size > 64) {
    const oldestKey = captureSourceRegistry.keys().next().value;
    if (oldestKey === undefined) break;
    if (keepIds.has(oldestKey) && captureSourceRegistry.size <= keepIds.size) break;
    captureSourceRegistry.delete(oldestKey);
  }
}

function registerSyntheticSource(entry, name, thumbnailDataUrl, appIconDataUrl = '') {
  const exposedId = `window:${++nextSyntheticSourceId}:0`;
  captureSourceRegistry.set(exposedId, entry);
  return {
    id: exposedId,
    name,
    thumbnailDataUrl,
    ...(appIconDataUrl ? {appIconDataUrl} : {}),
  };
}

async function listWindowSourcesInternal() {
  const dict = captureMessages();
  const result = [];
  const hasKdeSpectacle = Boolean(getSpectaclePath());
  const hasWlGrim = !hasKdeSpectacle && Boolean(getGrimPath());
  const hasPortal = await isPortalHelperAvailable();

  // 1. If a persistent Portal window/screen session is already active, grab its live preview silently (zero popup).
  if (activePortalSession && hasPortal) {
    try {
      const pair = await grabPortalFrame(activePortalSession.nodeId);
      const activeName = activePortalSession.sourceType === 1
        ? dict.linux_capture_active_screen
        : dict.linux_capture_active_window;
      result.push(registerSyntheticSource({
        kind: 'portal-active',
        nodeId: activePortalSession.nodeId,
        sessionSeq: activePortalSession.seq,
        fullDataUrl: pair.fullDataUrl,
        capturedAtMs: Date.now(),
        consumed: false,
      }, activeName, pair.thumbnailDataUrl));
    } catch (err) {
      if (err?.sessionClosed) {
        activePortalSession = null;
      } else {
        console.warn('[linux] window_capture: active portal preview failed:', err?.message || err);
      }
    }
  }

  // 2. KDE Plasma native zero-popup capture via spectacle (instant live preview + region selector).
  if (hasKdeSpectacle) {
    try {
      const fullPair = await captureWithSpectacle('fullscreen');
      result.push(registerSyntheticSource({
        kind: 'spectacle-fullscreen',
        fullDataUrl: fullPair.fullDataUrl,
        capturedAtMs: Date.now(),
        consumed: false,
      }, dict.linux_capture_entire_screen, fullPair.thumbnailDataUrl));
    } catch (err) {
      console.warn('[linux] window_capture: spectacle fullscreen preview failed:', err?.message || err);
    }

    let displayCount = 1;
    try { displayCount = screen.getAllDisplays().length; } catch {}
    if (displayCount > 1) {
      try {
        const monPair = await captureWithSpectacle('current-monitor');
        result.push(registerSyntheticSource({
          kind: 'spectacle-monitor',
          fullDataUrl: monPair.fullDataUrl,
          capturedAtMs: Date.now(),
          consumed: false,
        }, dict.linux_capture_current_monitor, monPair.thumbnailDataUrl));
      } catch (err) {
        console.warn('[linux] window_capture: spectacle monitor preview failed:', err?.message || err);
      }
    }

    result.push(registerSyntheticSource({
      kind: 'spectacle-region',
      fullDataUrl: '',
      capturedAtMs: 0,
      consumed: true,
    }, dict.linux_capture_region, createActionCardPng('region')));
  } else if (hasWlGrim) {
    // Generic wlroots (Hyprland/Sway) zero-popup capture via grim.
    try {
      const fullPair = await captureWithGrim();
      result.push(registerSyntheticSource({
        kind: 'grim-fullscreen',
        fullDataUrl: fullPair.fullDataUrl,
        capturedAtMs: Date.now(),
        consumed: false,
      }, dict.linux_capture_entire_screen, fullPair.thumbnailDataUrl));
    } catch (err) {
      console.warn('[linux] window_capture: grim fullscreen preview failed:', err?.message || err);
    }
  }

  // 3. On-demand persistent Portal picker card: NEVER pops up when listing; only prompts once when clicked.
  if (hasPortal) {
    const pickLabel = activePortalSession
      ? dict.linux_capture_switch_window
      : dict.linux_capture_pick_window;
    result.push(registerSyntheticSource({
      kind: 'portal-pick',
      forcePicker: Boolean(activePortalSession),
      boundSessionSeq: 0,
      boundNodeId: 0,
      fullDataUrl: '',
      capturedAtMs: 0,
      consumed: true,
    }, pickLabel, createActionCardPng('portal')));
  }

  if (result.length > 0) {
    pruneCaptureRegistry(new Set(result.map(item => item.id)));
    return result;
  }

  // 4. Last-resort fallback (minimal Wayland without spectacle/grim/py-gst):
  // guard desktopCapturer with cancel cooldown so polling cannot cause a popup storm.
  if (Date.now() < portalCancelUntilMs) {
    return [];
  }
  let sources;
  try {
    sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: computeCaptureSize(),
      fetchWindowIcons: false,
    });
  } catch (err) {
    portalCancelUntilMs = Date.now() + WAYLAND_PORTAL_CANCEL_COOLDOWN_MS;
    console.warn('[linux] window_capture: Wayland getSources failed:', err?.message || err);
    return [];
  }
  if (!Array.isArray(sources) || sources.length === 0) {
    portalCancelUntilMs = Date.now() + WAYLAND_PORTAL_CANCEL_COOLDOWN_MS;
    return [];
  }

  for (const src of sources) {
    const fullDataUrl = nativeImageToDataUrl(src.thumbnail);
    if (!fullDataUrl) continue;
    const thumbnailDataUrl = nativeImageToThumbnailDataUrl(src.thumbnail, WINDOW_THUMBNAIL_SIZE.width, WINDOW_THUMBNAIL_SIZE.height);
    if (!thumbnailDataUrl) continue;

    const name = (typeof src.name === 'string' ? src.name.trim() : '') || defaultCaptureName(src.id, result.length);
    const appIconDataUrl = nativeImageToDataUrl(src.appIcon);
    result.push(registerSyntheticSource({
      kind: 'desktop-capturer',
      rawId: src.id,
      fullDataUrl,
      capturedAtMs: Date.now(),
      consumed: false,
    }, name, thumbnailDataUrl, appIconDataUrl));
    if (result.length >= WINDOW_CAPTURE_MAX_SOURCES) break;
  }

  if (result.length > 0) {
    pruneCaptureRegistry(new Set(result.map(item => item.id)));
  }
  return result;
}

async function listWindowSources() {
  if (listSourcesCache.items && Date.now() - listSourcesCache.ts < WAYLAND_LIST_CACHE_MS) {
    return listSourcesCache.items;
  }
  if (listSourcesInFlight) return listSourcesInFlight;
  listSourcesInFlight = listWindowSourcesInternal()
    .then(items => {
      if (Array.isArray(items) && items.length > 0) {
        listSourcesCache = {ts: Date.now(), items};
      }
      return items;
    })
    .finally(() => {
      listSourcesInFlight = null;
    });
  return listSourcesInFlight;
}

async function captureWindowSource(exposedId) {
  if (typeof exposedId !== 'string') throw new Error('Invalid window source.');
  const entry = captureSourceRegistry.get(exposedId);
  if (!entry) throw new Error('Invalid window source.');

  if (windowCaptureInProgress) {
    throw new Error('A window capture is already in progress.');
  }
  windowCaptureInProgress = true;
  try {
    if (entry.kind === 'spectacle-fullscreen' || entry.kind === 'spectacle-monitor') {
      if (entry.fullDataUrl && !entry.consumed && Date.now() - entry.capturedAtMs < WAYLAND_FRESH_PREVIEW_MS) {
        entry.consumed = true;
        return entry.fullDataUrl;
      }
      const mode = entry.kind === 'spectacle-monitor' ? 'current-monitor' : 'fullscreen';
      const pair = await captureWithSpectacle(mode);
      entry.fullDataUrl = pair.fullDataUrl;
      entry.capturedAtMs = Date.now();
      entry.consumed = true;
      return pair.fullDataUrl;
    }

    if (entry.kind === 'spectacle-region') {
      const pair = await captureWithSpectacle('region');
      entry.fullDataUrl = pair.fullDataUrl;
      entry.capturedAtMs = Date.now();
      entry.consumed = true;
      return pair.fullDataUrl;
    }

    if (entry.kind === 'grim-fullscreen') {
      if (entry.fullDataUrl && !entry.consumed && Date.now() - entry.capturedAtMs < WAYLAND_FRESH_PREVIEW_MS) {
        entry.consumed = true;
        return entry.fullDataUrl;
      }
      const pair = await captureWithGrim();
      entry.fullDataUrl = pair.fullDataUrl;
      entry.capturedAtMs = Date.now();
      entry.consumed = true;
      return pair.fullDataUrl;
    }

    if (entry.kind === 'portal-active') {
      if (entry.fullDataUrl && !entry.consumed && Date.now() - entry.capturedAtMs < WAYLAND_FRESH_PREVIEW_MS) {
        entry.consumed = true;
        return entry.fullDataUrl;
      }
      if (!activePortalSession || activePortalSession.seq !== entry.sessionSeq) {
        const started = await startPortalSession({forcePicker: false});
        entry.nodeId = started.session.nodeId;
        entry.sessionSeq = started.session.seq;
        entry.fullDataUrl = started.pair.fullDataUrl;
        entry.capturedAtMs = Date.now();
        entry.consumed = true;
        return started.pair.fullDataUrl;
      }
      const pair = await grabPortalFrame(entry.nodeId);
      entry.fullDataUrl = pair.fullDataUrl;
      entry.capturedAtMs = Date.now();
      entry.consumed = true;
      return pair.fullDataUrl;
    }

    if (entry.kind === 'portal-pick') {
      // Once this source card has been picked, subsequent captures reuse the persistent PipeWire stream silently!
      if (entry.boundSessionSeq && activePortalSession && activePortalSession.seq === entry.boundSessionSeq) {
        try {
          const pair = await grabPortalFrame(entry.boundNodeId);
          entry.fullDataUrl = pair.fullDataUrl;
          entry.capturedAtMs = Date.now();
          entry.consumed = true;
          return pair.fullDataUrl;
        } catch (err) {
          if (!err?.sessionClosed) throw err;
          entry.boundSessionSeq = 0;
          entry.boundNodeId = 0;
        }
      }
      if (Date.now() < portalCancelUntilMs) {
        throw new Error('Screen sharing was canceled.');
      }
      const started = await startPortalSession({forcePicker: entry.forcePicker === true});
      entry.boundSessionSeq = started.session.seq;
      entry.boundNodeId = started.session.nodeId;
      entry.forcePicker = false;
      entry.fullDataUrl = started.pair.fullDataUrl;
      entry.capturedAtMs = Date.now();
      entry.consumed = true;
      return started.pair.fullDataUrl;
    }

    // Legacy desktopCapturer fallback entry
    if (entry.fullDataUrl && (!entry.consumed || Date.now() - entry.capturedAtMs < WAYLAND_CAPTURE_CACHE_MS)) {
      entry.consumed = true;
      return entry.fullDataUrl;
    }
    if (Date.now() < portalCancelUntilMs) {
      throw new Error('Screen sharing was canceled.');
    }
    let sources;
    try {
      sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: computeCaptureSize(),
        fetchWindowIcons: false,
      });
    } catch (err) {
      portalCancelUntilMs = Date.now() + WAYLAND_PORTAL_CANCEL_COOLDOWN_MS;
      console.warn('[linux] window_capture: Wayland capture failed:', err?.message || err);
      throw new Error('Failed to capture window.');
    }
    const matched =
      sources.find(s => s.id === entry.rawId && nativeImageToDataUrl(s.thumbnail)) ||
      sources.find(s => nativeImageToDataUrl(s.thumbnail));
    const png = nativeImageToDataUrl(matched?.thumbnail);
    if (!png) {
      portalCancelUntilMs = Date.now() + WAYLAND_PORTAL_CANCEL_COOLDOWN_MS;
      throw new Error('Window is no longer available.');
    }
    entry.fullDataUrl = png;
    entry.capturedAtMs = Date.now();
    entry.consumed = true;
    return png;
  } finally {
    windowCaptureInProgress = false;
  }
}

// --- Low-frequency Gemini Account Usage Reader (official /usage page) ---

const USAGE_AUTO_COOLDOWN_MS = 5 * 60 * 1000;
const USAGE_MANUAL_COOLDOWN_MS = 30 * 1000;
const USAGE_ERROR_BACKOFF_MS = 60 * 1000;
const USAGE_FETCH_TIMEOUT_MS = 18 * 1000;
const USAGE_POLL_INTERVAL_MS = 700;
const USAGE_POLL_MAX_ATTEMPTS = 14;

const usageMemoryCache = new Map();
const usageLastFetchAt = new Map();
const usageLastErrorAt = new Map();
const usageInFlight = new Map();
const activeUsageWindows = new Set();
const activeUsageWebContents = new WeakSet();
let isCreatingUsageWindow = false;

function isInternalUsageWindow(win) {
  return Boolean(isCreatingUsageWindow || (win && activeUsageWindows.has(win)));
}

function destroyActiveUsageWindows() {
  for (const win of Array.from(activeUsageWindows)) {
    activeUsageWindows.delete(win);
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch {}
  }
}

function resolveUsageAccountPrefix(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'gemini.google.com') {
      return '';
    }
    const match = /^((?:\/(?:u\/\d+|corp\d+))+)(?:\/|$)/i.exec(parsed.pathname);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

function sanitizeShortText(value, maxLen = 120) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function parseUsageCardText(rawText, fallbackLabel = '') {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(line => line && !/^(info|help|help_outline|info_outline)$/i.test(line));
  if (lines.length === 0) return null;

  let percent = null;
  let usedText = '';
  let resetText = '';
  let label = '';

  for (const line of lines) {
    if (!usedText) {
      const pctMatch = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(line);
      if (pctMatch) {
        const val = Number(pctMatch[1]);
        if (Number.isFinite(val)) {
          percent = Math.min(100, Math.max(0, Math.round(val * 10) / 10));
          usedText = sanitizeShortText(line, 64);
          continue;
        }
      }
    }
    if (!resetText && /(?:重置|重設|reset|リセット|재설정|\d{1,2}:\d{2})/i.test(line)) {
      resetText = sanitizeShortText(line, 80);
      continue;
    }
    if (!label) {
      label = sanitizeShortText(line, 64);
    }
  }

  if (percent === null && !usedText && !resetText && lines.length <= 1) {
    return null;
  }

  return {
    label: label || fallbackLabel,
    percent,
    remainingPercent: percent === null ? null : Math.max(0, Math.round((100 - percent) * 10) / 10),
    usedText: usedText || (percent !== null ? `${percent}%` : sanitizeShortText(lines.slice(1).join(' · '), 80)),
    resetText,
  };
}

function normalizeUsageSnapshot(raw, accountPrefix = '') {
  if (!raw || typeof raw !== 'object') return null;
  const plan = sanitizeShortText(raw.plan, 24).toUpperCase();
  const updatedText = sanitizeShortText(raw.updatedText, 48);
  const current = raw.current && typeof raw.current === 'object'
    ? {
        label: sanitizeShortText(raw.current.label, 64),
        percent: Number.isFinite(Number(raw.current.percent))
          ? Math.min(100, Math.max(0, Number(raw.current.percent)))
          : null,
        remainingPercent: Number.isFinite(Number(raw.current.remainingPercent))
          ? Math.min(100, Math.max(0, Number(raw.current.remainingPercent)))
          : null,
        usedText: sanitizeShortText(raw.current.usedText, 64),
        resetText: sanitizeShortText(raw.current.resetText, 80),
      }
    : parseUsageCardText(raw.currentRaw, 'Current');
  const weekly = raw.weekly && typeof raw.weekly === 'object'
    ? {
        label: sanitizeShortText(raw.weekly.label, 64),
        percent: Number.isFinite(Number(raw.weekly.percent))
          ? Math.min(100, Math.max(0, Number(raw.weekly.percent)))
          : null,
        remainingPercent: Number.isFinite(Number(raw.weekly.remainingPercent))
          ? Math.min(100, Math.max(0, Number(raw.weekly.remainingPercent)))
          : null,
        usedText: sanitizeShortText(raw.weekly.usedText, 64),
        resetText: sanitizeShortText(raw.weekly.resetText, 80),
      }
    : parseUsageCardText(raw.weeklyRaw, 'Weekly');

  const extras = [];
  if (Array.isArray(raw.extras)) {
    for (const item of raw.extras.slice(0, 4)) {
      if (item && typeof item === 'object') {
        const text = sanitizeShortText(item.text || item.usedText, 80);
        const label = sanitizeShortText(item.label, 48);
        if (label || text) extras.push({label, text});
      }
    }
  } else if (Array.isArray(raw.extraRaws)) {
    for (const text of raw.extraRaws.slice(0, 4)) {
      const parsed = parseUsageCardText(text, '');
      if (parsed && (parsed.label || parsed.usedText)) {
        extras.push({label: parsed.label, text: parsed.usedText || parsed.resetText});
      }
    }
  }

  if (!current && !weekly && extras.length === 0) return null;
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0
    ? Math.round(Number(raw.updatedAt))
    : Date.now();
  return {
    accountPrefix: String(accountPrefix || ''),
    usageUrl: `https://gemini.google.com${accountPrefix || ''}/usage`,
    plan,
    updatedText,
    current,
    weekly,
    extras,
    updatedAt,
  };
}

function readUsageDiskCache() {
  try {
    const raw = fs.readFileSync(usageCacheFile(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {}
  return {};
}

function writeUsageDiskCache(accountPrefix, snapshot) {
  const key = accountPrefix || 'default';
  try {
    const store = readUsageDiskCache();
    store[key] = snapshot;
    const filename = usageCacheFile();
    fs.mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
    const tmp = `${filename}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, {mode: 0o600});
    fs.renameSync(tmp, filename);
  } catch {}
}

function getCachedUsageSnapshot(accountPrefix) {
  const key = accountPrefix || 'default';
  if (usageMemoryCache.has(key)) return usageMemoryCache.get(key);
  const disk = readUsageDiskCache();
  const normalized = normalizeUsageSnapshot(disk[key], accountPrefix);
  if (normalized) {
    usageMemoryCache.set(key, normalized);
    return normalized;
  }
  return null;
}

function reportUsageSnapshot(rawSnapshot, senderUrl = '') {
  const prefix = resolveUsageAccountPrefix(senderUrl || findMainWebContents()?.getURL?.() || '');
  const normalized = normalizeUsageSnapshot(rawSnapshot, prefix);
  if (!normalized) return null;
  const key = prefix || 'default';
  usageMemoryCache.set(key, normalized);
  usageLastFetchAt.set(key, normalized.updatedAt);
  usageLastErrorAt.delete(key);
  writeUsageDiskCache(prefix, normalized);
  return normalized;
}

const USAGE_PAGE_EXTRACT_SCRIPT = `(() => {
  const curEl = document.querySelector('[data-testid="current-usage"]');
  const weekEl = document.querySelector('[data-testid="weekly-usage"]');
  const updatedEl = document.querySelector('[data-testid="usage-updated"]');
  const sec = (curEl || weekEl || updatedEl)?.closest('section') || null;
  if (!curEl && !weekEl) return null;

  let plan = '';
  const header = sec?.querySelector('header');
  if (header) {
    const h1 = header.querySelector('h1');
    const spans = Array.from(header.querySelectorAll('span'))
      .map(el => (el.innerText || '').trim())
      .filter(t => t && t.length <= 24 && t !== (h1?.innerText || '').trim());
    const badge = spans.find(t => /^(?:FREE|PLUS|PRO|ULTRA|AI\\s+(?:PLUS|PRO|ULTRA)|WORKSPACE|ENTERPRISE)$/i.test(t));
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

  return {
    plan,
    updatedText: (updatedEl?.innerText || '').trim(),
    currentRaw: (curEl?.innerText || '').trim(),
    weeklyRaw: (weekEl?.innerText || '').trim(),
    extraRaws,
    updatedAt: Date.now(),
  };
})()`;

async function fetchUsageFromHiddenWindow(accountPrefix) {
  if (quitting || typeof BrowserWindow !== 'function') {
    throw new Error('BrowserWindow unavailable');
  }
  const usageUrl = `https://gemini.google.com${accountPrefix || ''}/usage`;
  return new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let timeoutTimer = null;
    let win = null;

    const cleanup = () => {
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (win) {
        activeUsageWindows.delete(win);
        try {
          if (!win.isDestroyed()) win.destroy();
        } catch {}
        win = null;
      }
    };

    const finishOk = snap => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(snap);
    };

    const finishErr = err => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err || 'usage_fetch_failed')));
    };

    try {
      isCreatingUsageWindow = true;
      try {
        win = new BrowserWindow({
          show: false,
          width: 1100,
          height: 820,
          skipTaskbar: true,
          focusable: false,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            backgroundThrottling: false,
          },
        });
        activeUsageWindows.add(win);
      } finally {
        isCreatingUsageWindow = false;
      }
    } catch (err) {
      finishErr(err);
      return;
    }

    const wc = win.webContents;
    activeUsageWebContents.add(wc);
    try { wc.setAudioMuted(true); } catch {}
    try { wc.setWindowOpenHandler(() => ({action: 'deny'})); } catch {}
    wc.on('will-navigate', (ev, targetUrl) => {
      try {
        const parsed = new URL(targetUrl);
        if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'gemini.google.com') {
          ev.preventDefault();
          finishErr(new Error('not_signed_in'));
        }
      } catch {
        ev.preventDefault();
      }
    });
    wc.on('did-fail-load', (_ev, code, desc, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) {
        finishErr(new Error(`load_failed:${code}:${desc || ''}`));
      }
    });
    wc.on('render-process-gone', () => finishErr(new Error('renderer_gone')));
    win.on('closed', () => {
      if (!settled) finishErr(new Error('window_closed'));
    });

    let attempts = 0;
    const pollDom = async () => {
      if (settled || !win || win.isDestroyed() || wc.isDestroyed()) return;
      attempts += 1;
      try {
        const currentUrl = wc.getURL();
        if (!currentUrl.startsWith('https://gemini.google.com/')) {
          finishErr(new Error('not_signed_in'));
          return;
        }
        const raw = await wc.executeJavaScript(USAGE_PAGE_EXTRACT_SCRIPT, true);
        const snap = normalizeUsageSnapshot(raw, accountPrefix);
        if (snap) {
          finishOk(snap);
          return;
        }
      } catch {}
      if (attempts >= USAGE_POLL_MAX_ATTEMPTS) {
        finishErr(new Error('usage_unavailable'));
        return;
      }
      pollTimer = setTimeout(pollDom, USAGE_POLL_INTERVAL_MS);
      pollTimer.unref?.();
    };

    wc.on('did-finish-load', () => {
      if (settled) return;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      attempts = 0;
      pollTimer = setTimeout(pollDom, USAGE_POLL_INTERVAL_MS);
      pollTimer.unref?.();
    });

    timeoutTimer = setTimeout(() => finishErr(new Error('timeout')), USAGE_FETCH_TIMEOUT_MS);
    timeoutTimer.unref?.();

    Promise.resolve(wc.loadURL(usageUrl)).catch(err => {
      if (!settled) finishErr(err);
    });
  });
}

async function getUsageSnapshot(opts = {}, senderUrl = '') {
  const force = Boolean(opts && opts.force);
  const cacheOnly = Boolean(opts && opts.cacheOnly);
  const prefix = resolveUsageAccountPrefix(senderUrl || findMainWebContents()?.getURL?.() || '');
  const key = prefix || 'default';
  const cached = getCachedUsageSnapshot(prefix);
  const now = Date.now();
  const lastFetch = usageLastFetchAt.get(key) || (cached ? cached.updatedAt : 0);
  const ageMs = lastFetch > 0 ? Math.max(0, now - lastFetch) : Infinity;

  if (cacheOnly) {
    return {
      ok: Boolean(cached),
      cached: true,
      snapshot: cached,
      usageUrl: `https://gemini.google.com${prefix}/usage`,
    };
  }

  if (usageInFlight.has(key)) {
    return usageInFlight.get(key);
  }

  if (force && ageMs < USAGE_MANUAL_COOLDOWN_MS) {
    return {
      ok: Boolean(cached),
      cached: true,
      throttled: true,
      retryAfterMs: USAGE_MANUAL_COOLDOWN_MS - ageMs,
      snapshot: cached,
      usageUrl: `https://gemini.google.com${prefix}/usage`,
    };
  }

  if (!force && cached && ageMs < USAGE_AUTO_COOLDOWN_MS) {
    return {
      ok: true,
      cached: true,
      snapshot: cached,
      usageUrl: `https://gemini.google.com${prefix}/usage`,
    };
  }

  const lastErr = usageLastErrorAt.get(key) || 0;
  if (!force && lastErr > 0 && now - lastErr < USAGE_ERROR_BACKOFF_MS) {
    return {
      ok: Boolean(cached),
      cached: true,
      backoff: true,
      snapshot: cached,
      usageUrl: `https://gemini.google.com${prefix}/usage`,
    };
  }

  const task = (async () => {
    try {
      const snap = await fetchUsageFromHiddenWindow(prefix);
      usageMemoryCache.set(key, snap);
      usageLastFetchAt.set(key, snap.updatedAt);
      usageLastErrorAt.delete(key);
      writeUsageDiskCache(prefix, snap);
      return {
        ok: true,
        cached: false,
        snapshot: snap,
        usageUrl: snap.usageUrl,
      };
    } catch (err) {
      usageLastErrorAt.set(key, Date.now());
      return {
        ok: false,
        cached: Boolean(cached),
        error: err?.message || 'usage_fetch_failed',
        snapshot: cached,
        usageUrl: `https://gemini.google.com${prefix}/usage`,
      };
    } finally {
      usageInFlight.delete(key);
    }
  })();

  usageInFlight.set(key, task);
  return task;
}

// --- Persistent UI Zoom Factor (applies immediately across views) ---

const UI_ZOOM_MIN = 0.75;
const UI_ZOOM_MAX = 2.0;
const UI_ZOOM_DEFAULT = 1.0;
const UI_ZOOM_STEPS = [0.75, 0.8, 0.9, 1.0, 1.1, 1.15, 1.2, 1.25, 1.33, 1.5, 1.75, 2.0];
let uiZoomInitialized = false;
let cachedUiZoomFactor = null;

function normalizeUiZoomFactor(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return UI_ZOOM_DEFAULT;
  const clamped = Math.min(UI_ZOOM_MAX, Math.max(UI_ZOOM_MIN, num));
  return Math.round(clamped * 100) / 100;
}

function loadSavedUiZoomFactor() {
  if (cachedUiZoomFactor !== null) return cachedUiZoomFactor;
  try {
    const raw = fs.readFileSync(uiZoomConfigFile(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && parsed.zoomFactor !== undefined) {
      cachedUiZoomFactor = normalizeUiZoomFactor(parsed.zoomFactor);
      return cachedUiZoomFactor;
    }
  } catch {}
  cachedUiZoomFactor = UI_ZOOM_DEFAULT;
  return cachedUiZoomFactor;
}

function getUiZoomState() {
  const savedZoomFactor = loadSavedUiZoomFactor();
  const envRaw = String(process.env.GEMINI_ZOOM_FACTOR || '').trim();
  const envNum = envRaw ? Number(envRaw) : NaN;
  const envForced = Number.isFinite(envNum) && envNum > 0;
  const zoomFactor = envForced ? normalizeUiZoomFactor(envNum) : savedZoomFactor;
  return {
    ok: true,
    zoomFactor,
    savedZoomFactor,
    envForced,
  };
}

function applyUiZoomToWebContents(wc, factor) {
  if (!wc || wc.isDestroyed?.() || typeof wc.setZoomFactor !== 'function') return false;
  if (wc.getType?.() === 'devtools' || activeUsageWebContents.has(wc)) return false;
  try {
    wc.setZoomFactor(normalizeUiZoomFactor(factor));
    return true;
  } catch {
    return false;
  }
}

function applyUiZoomToAll(factor) {
  const target = normalizeUiZoomFactor(factor);
  let count = 0;
  try {
    const list = webContents?.getAllWebContents?.() || [];
    for (const wc of list) {
      if (applyUiZoomToWebContents(wc, target)) count += 1;
    }
  } catch {}
  return count;
}

function setUiZoomFactor(rawValue) {
  const num = Number(rawValue);
  if (!Number.isFinite(num) || num <= 0) {
    return {ok: false, error: 'Invalid zoom factor.', ...getUiZoomState()};
  }
  const normalized = normalizeUiZoomFactor(num);
  const filename = uiZoomConfigFile();
  try {
    fs.mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
    const tmp = `${filename}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({zoomFactor: normalized}, null, 2)}\n`, {mode: 0o600});
    fs.renameSync(tmp, filename);
    cachedUiZoomFactor = normalized;
  } catch (error) {
    console.error('[linux] Cannot save UI zoom factor:', error.message);
    return {ok: false, error: error.message, ...getUiZoomState()};
  }
  const state = getUiZoomState();
  applyUiZoomToAll(state.zoomFactor);
  return {ok: true, ...state};
}

function stepUiZoomFactor(direction) {
  const curState = getUiZoomState();
  if (curState.envForced) {
    return {ok: false, envForced: true, ...curState};
  }
  const dir = Number(direction);
  if (!Number.isFinite(dir) || dir === 0) {
    return setUiZoomFactor(UI_ZOOM_DEFAULT);
  }
  const current = curState.zoomFactor;
  let target = current;
  if (dir > 0) {
    target = UI_ZOOM_MAX;
    for (const step of UI_ZOOM_STEPS) {
      if (step > current + 0.005) {
        target = step;
        break;
      }
    }
  } else {
    target = UI_ZOOM_MIN;
    for (let i = UI_ZOOM_STEPS.length - 1; i >= 0; i--) {
      if (UI_ZOOM_STEPS[i] < current - 0.005) {
        target = UI_ZOOM_STEPS[i];
        break;
      }
    }
  }
  return setUiZoomFactor(target);
}

function handleWebContentsShortcutInput(wc, input) {
  if (!wc || wc.isDestroyed?.() || !input || input.type !== 'keyDown') return false;
  if (wc.getType?.() === 'devtools' || activeUsageWebContents.has(wc)) return false;

  const key = String(input.key || '');
  const code = String(input.code || '');
  const mod = Boolean(input.control || input.meta);
  const alt = Boolean(input.alt);
  const shift = Boolean(input.shift);

  // DevTools keyboard shortcuts (F12 or Ctrl/Cmd+Shift+I) when DevTools menu is enabled
  if (!input.isAutoRepeat && isDevToolsMenuEnabled()) {
    const isF12 = key === 'F12' && !mod && !alt && !shift;
    const isInspectCombo = mod && shift && !alt && key.toLowerCase() === 'i';
    if (isF12 || isInspectCombo) {
      return openDevTools(wc);
    }
  }

  // Persistent UI zoom shortcuts (skip internal settings/whats-new dialogs so main UI zoom stays intuitive)
  if (mod && !alt && !isInternalOverlayUrl(String(wc.getURL?.() || ''))) {
    if (key === '=' || key === '+' || code === 'NumpadAdd') {
      stepUiZoomFactor(1);
      return true;
    }
    if (!shift && (key === '-' || code === 'NumpadSubtract')) {
      stepUiZoomFactor(-1);
      return true;
    }
    if (!shift && (key === '0' || code === 'Numpad0')) {
      stepUiZoomFactor(0);
      return true;
    }
  }
  return false;
}

function initUiZoom() {
  if (uiZoomInitialized) return;
  uiZoomInitialized = true;
  const syncWc = wc => {
    const {zoomFactor} = getUiZoomState();
    applyUiZoomToWebContents(wc, zoomFactor);
  };
  app.on?.('web-contents-created', (_ev, wc) => {
    if (!wc || wc.isDestroyed?.()) return;
    syncWc(wc);
    wc.on?.('dom-ready', () => syncWc(wc));
    wc.on?.('did-finish-load', () => syncWc(wc));
    wc.on?.('before-input-event', (event, input) => {
      if (handleWebContentsShortcutInput(wc, input)) {
        event?.preventDefault?.();
      }
    });
  });
}

// --- Persistent Default Model Selection ---

const DEFAULT_MODEL_PRESETS = ['Neon', 'Hydrogen', 'Pro', 'Thinking', 'Flash'];
const DEFAULT_MODEL_MAX_LEN = 64;
const DEFAULT_MODEL_MAX_KNOWN = 24;
let cachedDefaultModelData = null;

function normalizeDefaultModelName(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.slice(0, DEFAULT_MODEL_MAX_LEN);
}

function normalizeKnownModelsList(list, extra = []) {
  const seen = new Set();
  const out = [];
  const push = item => {
    const clean = normalizeDefaultModelName(item);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  if (Array.isArray(list)) {
    for (const m of list) push(m);
  }
  if (Array.isArray(extra)) {
    for (const m of extra) push(m);
  }
  for (const preset of DEFAULT_MODEL_PRESETS) {
    push(preset);
  }
  return out.slice(0, DEFAULT_MODEL_MAX_KNOWN);
}

function loadDefaultModelData() {
  if (cachedDefaultModelData !== null) return cachedDefaultModelData;
  let model = '';
  let knownModels = [];
  try {
    const raw = fs.readFileSync(defaultModelConfigFile(), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      model = normalizeDefaultModelName(parsed.model);
      if (Array.isArray(parsed.knownModels)) {
        knownModels = parsed.knownModels.map(normalizeDefaultModelName).filter(Boolean);
      }
    }
  } catch {}
  cachedDefaultModelData = {
    model,
    knownModels: normalizeKnownModelsList(knownModels, model ? [model] : []),
  };
  return cachedDefaultModelData;
}

function saveDefaultModelData(data) {
  const filename = defaultModelConfigFile();
  const payload = {
    model: normalizeDefaultModelName(data?.model),
    knownModels: normalizeKnownModelsList(data?.knownModels, data?.model ? [data.model] : []),
  };
  fs.mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
  const tmp = `${filename}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {mode: 0o600});
  fs.renameSync(tmp, filename);
  cachedDefaultModelData = payload;
  return payload;
}

function getDefaultModelState() {
  const saved = loadDefaultModelData();
  const envModel = normalizeDefaultModelName(process.env.GEMINI_DEFAULT_MODEL || '');
  const envForced = Boolean(envModel);
  const model = envForced ? envModel : saved.model;
  return {
    ok: true,
    model,
    savedModel: saved.model,
    knownModels: normalizeKnownModelsList(saved.knownModels, model ? [model] : []),
    envForced,
  };
}

function broadcastDefaultModelChanged(state) {
  try {
    const list = webContents?.getAllWebContents?.() || [];
    for (const wc of list) {
      if (!wc || wc.isDestroyed?.()) continue;
      if (wc.getType?.() === 'devtools' || activeUsageWebContents.has(wc)) continue;
      const url = typeof wc.getURL === 'function' ? wc.getURL() : '';
      if (!/^https:\/\/gemini\.google\.com(?:\/|$)/i.test(url)) continue;
      try {
        wc.send('linux:default-model-changed', state);
      } catch {}
    }
  } catch {}
}

function setDefaultModel(rawName) {
  const normalized = normalizeDefaultModelName(rawName);
  const prev = loadDefaultModelData();
  try {
    saveDefaultModelData({
      model: normalized,
      knownModels: prev.knownModels,
    });
  } catch (error) {
    console.error('[linux] Cannot save default model:', error.message);
    return {ok: false, error: error.message, ...getDefaultModelState()};
  }

  // Auto-enable built-in default-model.js when user selects a default model so it works out of the box.
  if (normalized) {
    try {
      const us = require('./linux-userscripts.cjs');
      const cfg = us.getConfig?.();
      if (cfg && (!Array.isArray(cfg.enabledBuiltins) || !cfg.enabledBuiltins.includes('default-model.js'))) {
        us.applyConfigPatch?.({toggleScript: {id: 'builtin:default-model.js', enabled: true}});
        void us.reloadAll?.({forceReload: true, cleanupWhenDisabled: false})?.catch?.(() => {});
      }
    } catch {}
  }

  const state = getDefaultModelState();
  broadcastDefaultModelChanged(state);
  return state;
}

function reportKnownModels(models) {
  if (!Array.isArray(models) || models.length === 0) return getDefaultModelState();
  const prev = loadDefaultModelData();
  const merged = normalizeKnownModelsList(models, prev.knownModels);
  const unchanged =
    merged.length === prev.knownModels.length &&
    merged.every((m, idx) => m === prev.knownModels[idx]);
  if (!unchanged) {
    try {
      saveDefaultModelData({
        model: prev.model,
        knownModels: merged,
      });
    } catch {}
  }
  return getDefaultModelState();
}

// --- Connected Folders File Search (for @file mentions) ---

const FILE_SEARCH_CACHE_TTL_MS = 15_000;
const FILE_SEARCH_MAX_DEPTH = 12;
const FILE_SEARCH_MAX_INDEX_PER_ROOT = 20_000;
const FILE_SEARCH_DEFAULT_LIMIT = 30;
const FILE_SEARCH_MAX_LIMIT = 50;
const FILE_SEARCH_CMD_TIMEOUT_MS = 4_000;
const FILE_SEARCH_IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.tmp',
  '.cache',
  'dist',
  'build',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.nuxt',
  '.idea',
  '.vscode',
  'vendor',
  '.gradle',
  '.parcel-cache',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.direnv',
]);
const FILE_SEARCH_RG_EXTRA_EXCLUDES = [
  '!.git',
  '!.git/**',
  '!.hg/**',
  '!.svn/**',
  '!node_modules/**',
  '!__pycache__/**',
  '!.venv/**',
  '!venv/**',
  '!.cache/**',
  '!.tmp/**',
  '!.idea/**',
  '!.pytest_cache/**',
  '!.mypy_cache/**',
  '!.ruff_cache/**',
  '!.tox/**',
  '!.direnv/**',
  '!*.o',
  '!*.obj',
  '!*.a',
  '!*.so',
  '!*.dll',
  '!*.dylib',
  '!*.exe',
  '!*.pyc',
  '!*.pyo',
  '!*.class',
  '!*.swp',
  '!*.swo',
  '!*~',
  '!.DS_Store',
  '!Thumbs.db',
];
const FILE_SEARCH_IGNORED_EXTS = new Set([
  '.o', '.obj', '.a', '.so', '.dll', '.dylib', '.exe',
  '.pyc', '.pyo', '.class', '.swp', '.swo',
]);
const FILE_SEARCH_IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db']);
const FILE_SEARCH_TMP_NOISE_RE = /^(?:systemd-private-|scoped_dir|plasma-|sddm-|ssh-|tmux-|hsperfdata_|dbus-|wayland-|pulse-|fcitx-|kio_|mozilla_|chromium|\.X11-unix|\.ICE-unix|\.font-unix|\.XIM-unix|gemini-spectacle-|gemini-grim-|gemini-pw-)/i;
const fileIndexCache = new Map(); // root -> { ts, files, truncated, engine }
const fileIndexInFlight = new Map(); // root -> Promise

let rgPathCache = null;
let fdPathCache = null;
let fzfPathCache = null;

function getRgPath() {
  if (rgPathCache === null) rgPathCache = findExecutableOnPath('rg');
  return rgPathCache;
}

function getFdPath() {
  if (fdPathCache === null) fdPathCache = findExecutableOnPath('fd') || findExecutableOnPath('fdfind');
  return fdPathCache;
}

function getFzfPath() {
  if (fzfPathCache === null) fzfPathCache = findExecutableOnPath('fzf');
  return fzfPathCache;
}

function isTmpRootDir(rootDir) {
  try {
    const tmpCanon = fs.realpathSync('/tmp');
    return rootDir === '/tmp' || rootDir === tmpCanon;
  } catch {
    return rootDir === '/tmp';
  }
}

function isIgnoredFileName(name, isTmpRoot = false) {
  if (!name || FILE_SEARCH_IGNORED_NAMES.has(name) || name.endsWith('~')) return true;
  const ext = path.extname(name).toLowerCase();
  if (ext && FILE_SEARCH_IGNORED_EXTS.has(ext)) return true;
  if (isTmpRoot && FILE_SEARCH_TMP_NOISE_RE.test(name)) return true;
  return false;
}

function buildFileItem(rootDir, rootName, relRaw, isDir = false) {
  const cleanRel = String(relRaw || '').replace(/^\.\//, '').replace(/\\/g, '/').replace(/\/+$/, '').trim();
  if (!cleanRel || cleanRel === '.') return null;
  const parts = cleanRel.split('/');
  const name = parts[parts.length - 1];
  if (!name) return null;
  const dirFlag = Boolean(isDir);
  const absJoined = path.join(rootDir, cleanRel);
  const relPath = dirFlag ? `${cleanRel}/` : cleanRel;
  const absPath = dirFlag ? (absJoined.endsWith('/') ? absJoined : `${absJoined}/`) : absJoined;
  return {
    name,
    relPath,
    absPath,
    root: rootDir,
    rootName,
    isDir: dirFlag,
    depth: Math.max(0, parts.length - 1),
    nameLower: name.toLowerCase(),
    relLower: relPath.toLowerCase(),
  };
}

function isIgnoredDirRelPath(relPath, isTmpRoot = false) {
  const clean = String(relPath || '').replace(/^\.\//, '').replace(/\\/g, '/').replace(/\/+$/, '').trim();
  if (!clean || clean === '.') return true;
  const segs = clean.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') return true;
    if (FILE_SEARCH_IGNORED_DIRS.has(seg)) return true;
    if (isTmpRoot && (seg.startsWith('.') || FILE_SEARCH_TMP_NOISE_RE.test(seg))) return true;
  }
  return false;
}

function collectAncestorDirItems(rootDir, rootName, fileItems, isTmpRoot = false, extraDirLines = []) {
  const seenDirs = new Set();
  const dirItems = [];
  const tryAddDir = (rawRel) => {
    const clean = String(rawRel || '').replace(/^\.\//, '').replace(/\\/g, '/').replace(/\/+$/, '').trim();
    if (!clean || clean === '.' || seenDirs.has(clean)) return;
    if (isIgnoredDirRelPath(clean, isTmpRoot)) return;
    seenDirs.add(clean);
    const item = buildFileItem(rootDir, rootName, clean, true);
    if (item) dirItems.push(item);
  };

  for (const fileItem of fileItems) {
    const clean = String(fileItem?.relPath || '').replace(/\/+$/, '');
    let idx = clean.indexOf('/');
    while (idx !== -1) {
      tryAddDir(clean.slice(0, idx));
      idx = clean.indexOf('/', idx + 1);
    }
  }
  for (const line of extraDirLines) {
    tryAddDir(line);
  }
  return dirItems;
}

function execFileWithLines(bin, args, cwd, maxLines, timeoutMs = FILE_SEARCH_CMD_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, {cwd, stdio: ['ignore', 'pipe', 'ignore']});
    const lines = [];
    let truncated = false;
    let buf = '';
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve({lines, truncated});
    };

    const timer = setTimeout(() => {
      truncated = true;
      try { proc.kill('SIGTERM'); } catch {}
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      if (truncated) return;
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line) continue;
        lines.push(line);
        if (lines.length >= maxLines) {
          truncated = true;
          try { proc.kill('SIGTERM'); } catch {}
          break;
        }
      }
    });
    proc.on('error', err => finish(err));
    proc.on('close', (code) => {
      if (!truncated && buf.trim()) {
        lines.push(buf.replace(/\r$/, ''));
      }
      // rg/fd exit 1 when directory has 0 matching files or some unreadable subdirs; treat as ok if not signal-error
      if (code === 0 || code === 1 || code === 2 || truncated) {
        finish(null);
      } else {
        finish(new Error(`${path.basename(bin)} exited with code ${code}`));
      }
    });
  });
}

function parseSimpleGitignore(dirPath) {
  let raw = '';
  try {
    raw = fs.readFileSync(path.join(dirPath, '.gitignore'), 'utf8');
  } catch {
    return [];
  }
  const rules = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const dirOnly = line.endsWith('/');
    let pat = dirOnly ? line.slice(0, -1) : line;
    const anchored = pat.startsWith('/');
    if (anchored) pat = pat.slice(1);
    if (!pat) continue;
    const escaped = pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
    const regex = anchored
      ? new RegExp(`^${escaped}(?:$|/)`)
      : pat.includes('/')
        ? new RegExp(`(?:^|/)${escaped}(?:$|/)`)
        : new RegExp(`(?:^|/)${escaped}(?:$|/)`);
    rules.push({regex, dirOnly});
  }
  return rules;
}

function indexRootFolderFallback(rootDir) {
  const rootName = path.basename(rootDir) || rootDir;
  const isTmpRoot = isTmpRootDir(rootDir);
  const files = [];
  let truncated = false;
  const rootRules = parseSimpleGitignore(rootDir);
  const queue = [{abs: rootDir, rel: '', depth: 0, rules: rootRules}];

  const matchesRules = (rules, relPath, isDir) => {
    for (const r of rules) {
      if (r.dirOnly && !isDir) continue;
      if (r.regex.test(relPath)) return true;
    }
    return false;
  };

  while (queue.length > 0) {
    if (files.length >= FILE_SEARCH_MAX_INDEX_PER_ROOT) {
      truncated = true;
      break;
    }
    const cur = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(cur.abs, {withFileTypes: true});
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of entries) {
      if (files.length >= FILE_SEARCH_MAX_INDEX_PER_ROOT) {
        truncated = true;
        break;
      }
      const name = dirent.name;
      if (!name || name === '.' || name === '..') continue;
      if (dirent.isSymbolicLink()) continue;
      const absPath = path.join(cur.abs, name);
      const relPath = cur.rel ? `${cur.rel}/${name}` : name;
      if (dirent.isDirectory()) {
        if (FILE_SEARCH_IGNORED_DIRS.has(name)) continue;
        if (isTmpRoot && (name.startsWith('.') || FILE_SEARCH_TMP_NOISE_RE.test(name))) continue;
        if (matchesRules(cur.rules, relPath, true)) continue;
        const dirItem = buildFileItem(rootDir, rootName, relPath, true);
        if (dirItem) files.push(dirItem);
        if (cur.depth + 1 <= FILE_SEARCH_MAX_DEPTH) {
          const subRules = parseSimpleGitignore(absPath);
          const nextRules = subRules.length > 0 ? cur.rules.concat(subRules) : cur.rules;
          queue.push({abs: absPath, rel: relPath, depth: cur.depth + 1, rules: nextRules});
        }
      } else if (dirent.isFile()) {
        if (isIgnoredFileName(name, isTmpRoot)) continue;
        if (isTmpRoot && name.startsWith('.')) continue;
        if (matchesRules(cur.rules, relPath, false)) continue;
        const item = buildFileItem(rootDir, rootName, relPath, false);
        if (item) files.push(item);
      }
    }
  }
  return {ts: Date.now(), files, truncated, engine: 'fs'};
}

async function listDirsWithFd(fdBin, rootDir, isTmpRoot) {
  if (!fdBin) return {lines: [], truncated: false};
  try {
    const args = [
      '--type', 'd',
      '--color', 'never',
      '--strip-cwd-prefix',
      '--no-require-git',
      '--max-depth', String(FILE_SEARCH_MAX_DEPTH),
    ];
    if (!isTmpRoot) args.push('--hidden');
    for (const dir of FILE_SEARCH_IGNORED_DIRS) {
      args.push('--exclude', dir);
    }
    return await execFileWithLines(fdBin, args, rootDir, Math.floor(FILE_SEARCH_MAX_INDEX_PER_ROOT / 2));
  } catch {
    return {lines: [], truncated: false};
  }
}

async function indexRootFolderInternal(rootDir) {
  const rootName = path.basename(rootDir) || rootDir;
  const isTmpRoot = isTmpRootDir(rootDir);

  const rgBin = getRgPath();
  const fdBin = getFdPath();
  if (rgBin) {
    try {
      const args = [
        '--files',
        '--no-require-git',
        '--color', 'never',
        '--no-messages',
        '--max-depth', String(FILE_SEARCH_MAX_DEPTH),
      ];
      if (!isTmpRoot) args.push('--hidden');
      for (const glob of FILE_SEARCH_RG_EXTRA_EXCLUDES) {
        args.push('--glob', glob);
      }
      const [fileRes, dirRes] = await Promise.all([
        execFileWithLines(rgBin, args, rootDir, FILE_SEARCH_MAX_INDEX_PER_ROOT),
        listDirsWithFd(fdBin, rootDir, isTmpRoot),
      ]);
      const fileItems = [];
      for (const line of fileRes.lines) {
        const item = buildFileItem(rootDir, rootName, line, false);
        if (!item) continue;
        if (isTmpRoot && (item.relPath.split('/').some(seg => FILE_SEARCH_TMP_NOISE_RE.test(seg)) || isIgnoredFileName(item.name, true))) {
          continue;
        }
        fileItems.push(item);
      }
      const dirItems = collectAncestorDirItems(rootDir, rootName, fileItems, isTmpRoot, dirRes.lines);
      return {
        ts: Date.now(),
        files: dirItems.concat(fileItems),
        truncated: fileRes.truncated || dirRes.truncated,
        engine: fdBin ? 'rg+fd' : 'rg',
      };
    } catch {}
  }

  if (fdBin) {
    try {
      const args = [
        '--type', 'f',
        '--color', 'never',
        '--strip-cwd-prefix',
        '--no-require-git',
        '--max-depth', String(FILE_SEARCH_MAX_DEPTH),
      ];
      if (!isTmpRoot) args.push('--hidden');
      for (const dir of FILE_SEARCH_IGNORED_DIRS) {
        args.push('--exclude', dir);
      }
      const [fileRes, dirRes] = await Promise.all([
        execFileWithLines(fdBin, args, rootDir, FILE_SEARCH_MAX_INDEX_PER_ROOT),
        listDirsWithFd(fdBin, rootDir, isTmpRoot),
      ]);
      const fileItems = [];
      for (const line of fileRes.lines) {
        const item = buildFileItem(rootDir, rootName, line, false);
        if (!item) continue;
        if (isIgnoredFileName(item.name, isTmpRoot)) continue;
        if (isTmpRoot && item.relPath.split('/').some(seg => FILE_SEARCH_TMP_NOISE_RE.test(seg))) continue;
        fileItems.push(item);
      }
      const dirItems = collectAncestorDirItems(rootDir, rootName, fileItems, isTmpRoot, dirRes.lines);
      return {
        ts: Date.now(),
        files: dirItems.concat(fileItems),
        truncated: fileRes.truncated || dirRes.truncated,
        engine: 'fd',
      };
    } catch {}
  }

  return indexRootFolderFallback(rootDir);
}

async function indexRootFolder(rootDir, forceRefresh = false) {
  const now = Date.now();
  const cached = fileIndexCache.get(rootDir);
  if (!forceRefresh && cached && now - cached.ts < FILE_SEARCH_CACHE_TTL_MS) {
    return cached;
  }
  if (!forceRefresh && fileIndexInFlight.has(rootDir)) {
    return fileIndexInFlight.get(rootDir);
  }
  const promise = indexRootFolderInternal(rootDir)
    .then(record => {
      fileIndexCache.set(rootDir, record);
      return record;
    })
    .finally(() => {
      if (fileIndexInFlight.get(rootDir) === promise) {
        fileIndexInFlight.delete(rootDir);
      }
    });
  fileIndexInFlight.set(rootDir, promise);
  return promise;
}

function extractChatIdFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl);
    const parts = parsed.pathname.split('/').filter(Boolean);
    // Strip optional /u/<n> prefix
    let idx = 0;
    if (parts[0] === 'u' && /^\d+$/.test(parts[1] || '')) idx = 2;
    const seg = parts[idx] || '';
    if (seg === 'app' && parts[idx + 1]) {
      return parts[idx + 1].trim();
    }
    if (seg === 'gem' && parts[idx + 2]) {
      return parts[idx + 2].trim();
    }
    return '';
  } catch {
    return '';
  }
}

function normalizeConnectorChatId(chatId) {
  if (typeof chatId !== 'string') return '';
  const clean = chatId.trim();
  if (!clean) return '';
  return clean.startsWith('c_') ? clean : `c_${clean}`;
}

function normalizeExistingFolders(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const seen = new Set();
  const folders = [];
  for (const dir of rawList) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    try {
      const resolved = fs.realpathSync(dir.trim());
      if (seen.has(resolved)) continue;
      if (fs.statSync(resolved).isDirectory()) {
        seen.add(resolved);
        folders.push(resolved);
      }
    } catch {}
  }
  return folders;
}

function readConnectedFoldersForChat(chatId = '') {
  const cleanChat = typeof chatId === 'string' ? chatId.trim() : '';
  if (!cleanChat) {
    return {folders: [], scope: 'none'};
  }
  const storePath = path.join(dataDir(), 'connected_folders.json');
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  } catch {
    return {folders: [], scope: 'none'};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      !parsed.accounts || typeof parsed.accounts !== 'object' || Array.isArray(parsed.accounts)) {
    return {folders: [], scope: 'none'};
  }

  const chatCandidates = [cleanChat];
  if (cleanChat.startsWith('c_')) {
    chatCandidates.push(cleanChat.slice(2));
  } else {
    chatCandidates.push(`c_${cleanChat}`);
  }

  const chatDirs = [];
  const preferredAcct = cachedAuth?.accountKey || '';
  const entries = Object.entries(parsed.accounts);
  // Put preferred account first if known
  if (preferredAcct) {
    entries.sort((a, b) => (a[0] === preferredAcct ? -1 : b[0] === preferredAcct ? 1 : 0));
  }

  for (const [, entry] of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || entry.pendingPurge === true) {
      continue;
    }
    if (entry.byChat && typeof entry.byChat === 'object') {
      for (const cid of chatCandidates) {
        const list = entry.byChat[cid];
        if (Array.isArray(list) && list.length > 0) {
          for (const dir of list) {
            if (typeof dir === 'string' && dir.trim()) chatDirs.push(dir.trim());
          }
        }
      }
    }
  }

  const folders = normalizeExistingFolders(chatDirs);
  return {folders, scope: folders.length > 0 ? 'chat' : 'none'};
}

function matchFileQuery(item, queryLower) {
  if (!queryLower) {
    const tmpPenalty = isTmpRootDir(item.root) ? 40 : 0;
    const dirBonus = item.isDir ? 2 : 0;
    return Math.max(1, 100 - item.depth * 8 - tmpPenalty + dirBonus);
  }
  const {nameLower, relLower, relPath, isDir} = item;
  const queryTrimmed = queryLower.replace(/\/+$/, '');
  if (nameLower === queryLower || (isDir && queryTrimmed && nameLower === queryTrimmed)) return 1000;
  if (relLower === queryLower || (isDir && queryTrimmed && relLower.replace(/\/+$/, '') === queryTrimmed)) return 980;
  if (nameLower.startsWith(queryLower) || (isDir && queryTrimmed && nameLower.startsWith(queryTrimmed))) {
    return 850 - Math.min(80, nameLower.length - (queryTrimmed || queryLower).length);
  }
  const nameIdx = nameLower.indexOf(queryLower);
  if (nameIdx !== -1) {
    const boundary = nameIdx === 0 || /[-_.\s]/.test(nameLower[nameIdx - 1]);
    return (boundary ? 720 : 640) - Math.min(60, nameIdx);
  }
  const relIdx = relLower.indexOf(queryLower);
  if (relIdx !== -1) {
    const boundary = relIdx === 0 || /[\/\-_.\s]/.test(relLower[relIdx - 1]);
    return (boundary ? 560 : 480) - Math.min(80, relIdx);
  }
  // Subsequence fuzzy match against relLower with path & camelCase boundary bonuses
  let qi = 0;
  let score = 200;
  let consecutive = 0;
  const orig = typeof relPath === 'string' ? relPath : relLower;
  for (let i = 0; i < relLower.length && qi < queryLower.length; i++) {
    if (relLower[i] === queryLower[qi]) {
      const prev = i > 0 ? orig[i - 1] : '';
      const cur = orig[i] || '';
      const sepBoundary = i === 0 || /[\/\-_.\s]/.test(prev);
      const camelBoundary = i > 0 && prev >= 'a' && prev <= 'z' && cur >= 'A' && cur <= 'Z';
      if (sepBoundary) score += 20;
      else if (camelBoundary) score += 16;
      if (consecutive > 0) score += 14;
      consecutive += 1;
      qi += 1;
    } else {
      consecutive = 0;
    }
  }
  if (qi < queryLower.length) return 0;
  return Math.max(1, score - Math.min(120, relLower.length - queryLower.length));
}

const FILE_QUERY_LINE_SUFFIX_RE = /^(.+?)(:\d*(?:[-:]\d*)?|#L?\d*(?:-L?\d*)?)$/i;
const fzfPayloadCache = new WeakMap();

function parseFileQueryLineSuffix(rawQuery) {
  const trimmed = typeof rawQuery === 'string' ? rawQuery.trim() : '';
  if (!trimmed) return {pathQuery: '', lineSuffix: ''};
  const m = trimmed.match(FILE_QUERY_LINE_SUFFIX_RE);
  if (!m) return {pathQuery: trimmed, lineSuffix: ''};
  const pathPart = m[1].trim();
  if (!pathPart) return {pathQuery: trimmed, lineSuffix: ''};
  const rawSuffix = m[2] || '';
  const lineSuffix = /\d/.test(rawSuffix) ? rawSuffix : '';
  return {pathQuery: pathPart, lineSuffix};
}

function getCachedFzfSingleBuffer(indexRecord) {
  if (!indexRecord || !Array.isArray(indexRecord.files)) return null;
  let buf = fzfPayloadCache.get(indexRecord);
  if (!buf) {
    const files = indexRecord.files;
    const lines = new Array(files.length);
    for (let i = 0; i < files.length; i++) {
      lines[i] = `${i}\t${files[i].relPath}`;
    }
    buf = Buffer.from(lines.join('\n') + '\n', 'utf8');
    fzfPayloadCache.set(indexRecord, buf);
  }
  return buf;
}

function boostBasenameMatches(candidates, queryLower, limit) {
  if (!Array.isArray(candidates) || candidates.length <= 1 || !queryLower || queryLower.includes('/')) {
    return candidates.slice(0, limit);
  }
  const qClean = queryLower.replace(/\/+$/, '');
  if (!qClean) return candidates.slice(0, limit);
  const decorated = candidates.map((item, rank) => {
    const nl = item.nameLower || '';
    let tier = 0;
    if (nl === qClean) tier = 3;
    else if (nl.startsWith(qClean)) tier = 2;
    else if (nl.includes(qClean)) tier = 1;
    return {item, tier, rank};
  });
  decorated.sort((a, b) => {
    if (b.tier !== a.tier) return b.tier - a.tier;
    if (a.tier >= 2 && a.item.nameLower.length !== b.item.nameLower.length) {
      return a.item.nameLower.length - b.item.nameLower.length;
    }
    return a.rank - b.rank;
  });
  return decorated.slice(0, limit).map(d => d.item);
}

function rankFilesWithFzf(items, query, limit, multiRoot, singleIndexRecord = null) {
  const fzfBin = getFzfPath();
  if (!fzfBin || items.length === 0) return Promise.resolve(null);
  const candidatePool = Math.max(limit * 2, 60);
  return new Promise(resolve => {
    const args = [
      `--filter=${query}`,
      '--scheme=path',
      '--delimiter=\t',
      '--with-nth=2',
      '--tiebreak=length,end,index',
    ];
    const proc = spawn(fzfBin, args, {stdio: ['pipe', 'pipe', 'ignore']});
    let out = '';
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => {
      try { proc.kill('SIGTERM'); } catch {}
      finish(null);
    }, 2_500);
    timer.unref?.();

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      // We only need up to `candidatePool` lines; collect bounded buffer to keep memory small
      if (out.length < 512 * 1024) out += chunk;
    });
    proc.on('error', () => finish(null));
    proc.on('close', code => {
      // fzf --filter exits 0 (matched) or 1 (no matches); any other code falls back to JS matcher
      if (code !== 0 && code !== 1) {
        finish(null);
        return;
      }
      if (code === 1 || !out.trim()) {
        finish([]);
        return;
      }
      const picked = [];
      const lines = out.split('\n');
      for (const line of lines) {
        if (!line) continue;
        const tab = line.indexOf('\t');
        if (tab <= 0) continue;
        const idx = Number(line.slice(0, tab));
        if (Number.isInteger(idx) && idx >= 0 && idx < items.length) {
          picked.push(items[idx]);
          if (picked.length >= candidatePool) break;
        }
      }
      finish(boostBasenameMatches(picked, query.toLowerCase(), limit));
    });
    try {
      const payload = (!multiRoot && singleIndexRecord)
        ? getCachedFzfSingleBuffer(singleIndexRecord)
        : (items.map((item, idx) => `${idx}\t${multiRoot ? `${item.rootName}/${item.relPath}` : item.relPath}`).join('\n') + '\n');
      proc.stdin.on('error', () => {});
      proc.stdin.end(payload);
    } catch {
      finish(null);
    }
  });
}

async function searchConnectedFiles(opts = {}, senderUrl = '', explicitFolders = null) {
  const queryRaw = typeof opts?.query === 'string' ? opts.query.trim() : '';
  const {pathQuery, lineSuffix} = parseFileQueryLineSuffix(queryRaw);
  const queryNormalized = pathQuery.replace(/\\/g, '/');
  const queryLower = queryNormalized.toLowerCase();
  const limitRaw = Number(opts?.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0
    ? Math.min(FILE_SEARCH_MAX_LIMIT, Math.max(1, Math.trunc(limitRaw)))
    : FILE_SEARCH_DEFAULT_LIMIT;
  const forceRefresh = opts?.refresh === true;
  const chatId = (typeof opts?.chatId === 'string' && opts.chatId.trim())
    ? opts.chatId.trim()
    : extractChatIdFromUrl(senderUrl);

  let folders;
  let scope;
  if (Array.isArray(explicitFolders)) {
    folders = normalizeExistingFolders(explicitFolders);
    scope = folders.length > 0 ? 'chat' : 'none';
  } else {
    ({folders, scope} = readConnectedFoldersForChat(chatId));
  }
  if (folders.length === 0) {
    return {ok: true, scope, folders: [], files: [], lineSuffix, truncated: false, engine: 'none'};
  }

  // Index connected roots concurrently without blocking Electron's event loop
  const indexed = await Promise.all(folders.map(rootDir => indexRootFolder(rootDir, forceRefresh)));
  let allItems;
  let truncated = false;
  const indexEngines = new Set();
  if (indexed.length === 1) {
    truncated = Boolean(indexed[0].truncated);
    if (indexed[0].engine) indexEngines.add(indexed[0].engine);
    allItems = indexed[0].files;
  } else {
    allItems = [];
    for (const idx of indexed) {
      if (idx.truncated) truncated = true;
      if (idx.engine) indexEngines.add(idx.engine);
      for (const item of idx.files) allItems.push(item);
    }
  }

  const indexEngine = [...indexEngines].join(',') || 'fs';
  let chosenItems = null;
  let matchEngine = 'builtin';

  if (queryNormalized) {
    const fzfMatched = await rankFilesWithFzf(
      allItems,
      queryNormalized,
      limit,
      folders.length > 1,
      indexed.length === 1 ? indexed[0] : null
    );
    if (Array.isArray(fzfMatched)) {
      chosenItems = fzfMatched;
      matchEngine = 'fzf';
    }
  }

  if (chosenItems === null) {
    const scored = [];
    for (const item of allItems) {
      const score = matchFileQuery(item, queryLower);
      if (score > 0) scored.push({score, item});
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.item.depth !== b.item.depth) return a.item.depth - b.item.depth;
      if (a.item.relPath.length !== b.item.relPath.length) {
        return a.item.relPath.length - b.item.relPath.length;
      }
      return a.item.relPath.localeCompare(b.item.relPath);
    });
    chosenItems = scored.slice(0, limit).map(({item}) => item);
  }

  const files = chosenItems.map(item => ({
    name: item.name,
    relPath: item.relPath,
    absPath: item.absPath,
    root: item.root,
    rootName: item.rootName,
    isDir: Boolean(item.isDir),
    type: item.isDir ? 'dir' : 'file',
  }));

  return {
    ok: true,
    scope,
    folders,
    files,
    lineSuffix,
    truncated,
    engine: `${indexEngine}+${matchEngine}`,
  };
}

// --- Local MCP Image Preview Bridge (Read-only within <dataDir>/mcp-images) ---

const MCP_IMAGE_NAME_RE = /^[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif)$/i;
const MCP_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const MCP_IMAGE_DEFAULT_LIMIT = 40;
const MCP_IMAGE_MAX_LIMIT = 100;

function mcpImagesDir(customBaseDir) {
  if (typeof customBaseDir === 'string' && customBaseDir.trim()) {
    return path.resolve(customBaseDir.trim());
  }
  return path.join(dataDir(), 'mcp-images');
}

function inferImageMimeFromName(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

function resolveSafeMcpImagePath(fileName, customBaseDir) {
  if (typeof fileName !== 'string') return {ok: false, error: 'invalid_name'};
  const clean = fileName.trim();
  if (!clean || !MCP_IMAGE_NAME_RE.test(clean) || clean.includes('..') || clean.includes('/') || clean.includes('\\')) {
    return {ok: false, error: 'invalid_name'};
  }
  const root = mcpImagesDir(customBaseDir);
  const resolved = path.resolve(root, clean);
  if (resolved !== path.join(root, clean) || !resolved.startsWith(root + path.sep)) {
    return {ok: false, error: 'invalid_path'};
  }
  let st;
  try {
    st = fs.lstatSync(resolved);
  } catch {
    return {ok: false, error: 'not_found'};
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {ok: false, error: 'invalid_file'};
  }
  if (st.size <= 0 || st.size > MCP_IMAGE_MAX_BYTES) {
    return {ok: false, error: 'invalid_size'};
  }
  return {
    ok: true,
    fileName: clean,
    filePath: resolved,
    size: st.size,
    mimeType: inferImageMimeFromName(clean),
  };
}

function normalizeChatIdSet(chatId) {
  const set = new Set();
  const raw = typeof chatId === 'string' ? chatId.trim() : '';
  if (!raw) return set;
  set.add(raw);
  if (raw.startsWith('c_')) {
    set.add(raw.slice(2));
  } else {
    set.add(`c_${raw}`);
  }
  return set;
}

function listMcpImages(opts = {}, senderUrl = '', customBaseDir) {
  const root = mcpImagesDir(customBaseDir);
  const indexPath = path.join(root, 'index.json');
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  } catch {
    return {ok: true, chatId: '', images: []};
  }
  const rawList = Array.isArray(parsed?.images) ? parsed.images : [];
  const requestedChat = (typeof opts?.chatId === 'string' && opts.chatId.trim())
    || extractChatIdFromUrl(senderUrl);
  const chatSet = normalizeChatIdSet(requestedChat);
  const nameFilter = Array.isArray(opts?.names)
    ? new Set(opts.names.filter(n => typeof n === 'string' && MCP_IMAGE_NAME_RE.test(n.trim())).map(n => n.trim()))
    : null;
  const since = typeof opts?.since === 'number' && Number.isFinite(opts.since) ? opts.since : 0;
  const rawLimit = typeof opts?.limit === 'number' && Number.isFinite(opts.limit)
    ? Math.floor(opts.limit)
    : MCP_IMAGE_DEFAULT_LIMIT;
  const limit = Math.max(1, Math.min(MCP_IMAGE_MAX_LIMIT, rawLimit));

  const matched = [];
  const seenFiles = new Set();
  for (const rec of rawList) {
    if (!rec || typeof rec !== 'object') continue;
    const fn = typeof rec.fileName === 'string' ? rec.fileName.trim() : '';
    if (!fn || !MCP_IMAGE_NAME_RE.test(fn) || seenFiles.has(fn)) continue;
    const createdAt = typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0;
    if (since > 0 && createdAt < since) continue;

    const matchesName = Boolean(nameFilter && nameFilter.has(fn));
    let matchesChat = false;
    if (chatSet.size > 0) {
      const recChat = typeof rec.chatId === 'string' ? rec.chatId.trim() : '';
      const recMatchesChat = chatSet.has(recChat) ||
        (recChat.startsWith('c_') && chatSet.has(recChat.slice(2))) ||
        (recChat && chatSet.has(`c_${recChat}`));
      const recentDefaultFallback = (!recChat || recChat === 'default') && (Date.now() - createdAt <= 10 * 60 * 1000);
      matchesChat = recMatchesChat || recentDefaultFallback;
    }

    if (nameFilter && nameFilter.size > 0 && chatSet.size > 0) {
      if (!matchesName && !matchesChat) continue;
    } else if (nameFilter && nameFilter.size > 0) {
      if (!matchesName) continue;
    } else if (chatSet.size > 0) {
      if (!matchesChat) continue;
    }

    const check = resolveSafeMcpImagePath(fn, customBaseDir);
    if (!check.ok) continue;

    seenFiles.add(fn);
    matched.push({
      id: typeof rec.id === 'string' && rec.id ? rec.id : fn,
      fileName: fn,
      chatId: typeof rec.chatId === 'string' ? rec.chatId : '',
      server: typeof rec.server === 'string' ? rec.server : '',
      tool: typeof rec.tool === 'string' ? rec.tool : '',
      mimeType: typeof rec.mimeType === 'string' && rec.mimeType ? rec.mimeType : check.mimeType,
      size: check.size,
      createdAt,
    });
  }

  // Also resolve any explicitly referenced cached filenames that exist on disk even if missing from index.json.
  if (nameFilter && nameFilter.size > 0) {
    for (const fn of nameFilter) {
      if (seenFiles.has(fn)) continue;
      const check = resolveSafeMcpImagePath(fn, customBaseDir);
      if (!check.ok) continue;
      seenFiles.add(fn);
      matched.push({
        id: fn,
        fileName: fn,
        chatId: requestedChat,
        server: '',
        tool: '',
        mimeType: check.mimeType,
        size: check.size,
        createdAt: 0,
      });
    }
  }

  matched.sort((a, b) => a.createdAt - b.createdAt);
  const sliced = matched.length > limit ? matched.slice(matched.length - limit) : matched;
  return {
    ok: true,
    chatId: requestedChat,
    images: sliced,
  };
}

function readMcpImage(fileName, customBaseDir) {
  const resolved = resolveSafeMcpImagePath(fileName, customBaseDir);
  if (!resolved.ok) {
    return {ok: false, error: resolved.error};
  }
  try {
    const buf = fs.readFileSync(resolved.filePath);
    if (buf.length === 0 || buf.length > MCP_IMAGE_MAX_BYTES) {
      return {ok: false, error: 'invalid_size'};
    }
    return {
      ok: true,
      fileName: resolved.fileName,
      mimeType: resolved.mimeType,
      size: buf.length,
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    };
  } catch {
    return {ok: false, error: 'read_failed'};
  }
}

async function saveMcpImage(fileName, customBaseDir) {
  const resolved = resolveSafeMcpImagePath(fileName, customBaseDir);
  if (!resolved.ok) {
    return {ok: false, error: resolved.error};
  }
  let electron;
  try {
    electron = require('electron');
  } catch {
    return {ok: false, error: 'electron_unavailable'};
  }
  const dialog = electron?.dialog;
  if (!dialog || typeof dialog.showSaveDialog !== 'function') {
    return {ok: false, error: 'dialog_unavailable'};
  }
  const ext = path.extname(resolved.fileName).replace(/^\./, '') || 'png';
  const defaultDir = electron?.app?.getPath?.('pictures') || electron?.app?.getPath?.('downloads') || os.homedir();
  const parentWin = electron?.BrowserWindow?.getFocusedWindow?.() || null;
  const result = await dialog.showSaveDialog(parentWin, {
    defaultPath: path.join(defaultDir, resolved.fileName),
    filters: [{name: 'Images', extensions: [ext, 'png', 'jpg', 'jpeg', 'webp', 'gif']}],
  });
  if (!result || result.canceled || !result.filePath) {
    return {ok: false, canceled: true};
  }
  try {
    fs.copyFileSync(resolved.filePath, result.filePath);
    return {ok: true, savedPath: result.filePath};
  } catch (err) {
    return {ok: false, error: err?.message || 'save_failed'};
  }
}

const draftDefaultFolderCustomized = new Set();
const draftNavLastChatId = new Map();
const pendingDraftFolders = new Map();
const PENDING_DRAFT_FOLDER_TTL_MS = 20_000;
let draftFolderController = null;

function registerDraftFolderController(fn) {
  if (typeof fn === 'function') {
    draftFolderController = fn;
  }
}

function normalizeTrackedChatId(chatId) {
  if (typeof chatId !== 'string') return '';
  const clean = chatId.trim();
  if (!clean) return '';
  return clean.startsWith('c_') ? clean.slice(2) : clean;
}

function normalizeFolderDirPath(rawPath, {requireExists = false} = {}) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  try {
    const resolved = fs.realpathSync(trimmed);
    if (fs.statSync(resolved).isDirectory()) {
      return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
    }
    return '';
  } catch {
    if (requireExists) return '';
    return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
  }
}

function defaultTaskFolder() {
  const raw = process.env.GEMINI_DEFAULT_TASK_FOLDER;
  let candidate = '/tmp';
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed || lower === 'none' || lower === 'off' || lower === 'false' || lower === '0') {
      return '';
    }
    candidate = trimmed;
  }
  try {
    const resolved = fs.realpathSync(candidate);
    if (fs.statSync(resolved).isDirectory()) return resolved;
  } catch {}
  return '';
}

function connectorWorkingDirArgs() {
  const dir = defaultTaskFolder();
  return dir ? [`--working_dir=${dir}`] : [];
}

function matchMountedEntry(mountedList, targetPath) {
  if (!targetPath || !Array.isArray(mountedList)) return '';
  const normTarget = targetPath.length > 1 ? targetPath.replace(/\/+$/, '') : targetPath;
  const match = mountedList.find(entry => {
    const p = typeof entry === 'string'
      ? entry.trim()
      : (typeof entry?.path === 'string' ? entry.path.trim() : '');
    if (!p) return false;
    const normEntry = p.length > 1 ? p.replace(/\/+$/, '') : p;
    return normEntry === normTarget;
  });
  if (!match) return '';
  return typeof match === 'string' ? match : match.path;
}

function setPendingDraftFolder(webContentsId, folderPath) {
  if (webContentsId === undefined || webContentsId === null) {
    return {ok: false, error: 'invalid_webcontents'};
  }
  const resolved = normalizeFolderDirPath(folderPath, {requireExists: true});
  if (!resolved) {
    return {ok: false, error: 'folder_not_found'};
  }
  pendingDraftFolders.set(webContentsId, {
    path: resolved,
    expiresAt: Date.now() + PENDING_DRAFT_FOLDER_TTL_MS,
  });
  draftDefaultFolderCustomized.delete(webContentsId);
  return {ok: true, folderPath: resolved};
}

function prepareDraftFolderForWebContents(wc, folderPath) {
  if (!wc || wc.isDestroyed?.()) {
    return {ok: false, error: 'webcontents_unavailable'};
  }
  const res = setPendingDraftFolder(wc.id, folderPath);
  if (!res.ok) return res;

  let appliedImmediately = false;
  try {
    const url = typeof wc.getURL === 'function' ? wc.getURL() : '';
    const curChat = extractChatIdFromUrl(url);
    if (!curChat && typeof draftFolderController === 'function') {
      appliedImmediately = draftFolderController(wc, res.folderPath) === true;
      if (appliedImmediately) {
        pendingDraftFolders.delete(wc.id);
      }
    }
  } catch {}

  return {ok: true, folderPath: res.folderPath, appliedImmediately};
}

function resolveDefaultDraftFolder(webContentsId, mountedList) {
  const pending = pendingDraftFolders.get(webContentsId);
  if (pending) {
    if (Date.now() <= pending.expiresAt) {
      const matchedPending = matchMountedEntry(mountedList, pending.path);
      if (matchedPending) {
        pendingDraftFolders.delete(webContentsId);
        return matchedPending;
      }
    } else {
      pendingDraftFolders.delete(webContentsId);
    }
  }
  if (draftDefaultFolderCustomized.has(webContentsId)) return '';
  const defDir = defaultTaskFolder();
  if (!defDir || !Array.isArray(mountedList)) return '';
  return matchMountedEntry(mountedList, defDir);
}

function markDraftDefaultFolderCustomized(webContentsId) {
  if (webContentsId !== undefined && webContentsId !== null) {
    draftDefaultFolderCustomized.add(webContentsId);
    pendingDraftFolders.delete(webContentsId);
  }
}

function resetDraftDefaultFolder(webContentsId, clearNav = false) {
  if (webContentsId !== undefined && webContentsId !== null) {
    draftDefaultFolderCustomized.delete(webContentsId);
    if (clearNav) {
      draftNavLastChatId.delete(webContentsId);
      pendingDraftFolders.delete(webContentsId);
    }
  }
}

function noteConversationLoaded(webContentsId, chatId) {
  if (webContentsId === undefined || webContentsId === null) return;
  const norm = normalizeTrackedChatId(chatId);
  if (norm) {
    draftNavLastChatId.set(webContentsId, norm);
  }
}

function handleDraftInPageNavigation(webContentsId, rawUrl) {
  if (webContentsId === undefined || webContentsId === null) {
    return {enteredNewDraft: false};
  }
  const nextChat = normalizeTrackedChatId(extractChatIdFromUrl(rawUrl));
  const prevChat = draftNavLastChatId.get(webContentsId) || '';
  draftNavLastChatId.set(webContentsId, nextChat);

  if (nextChat) {
    if (nextChat !== prevChat) {
      draftDefaultFolderCustomized.delete(webContentsId);
    }
    return {enteredNewDraft: false};
  }
  if (prevChat) {
    draftDefaultFolderCustomized.delete(webContentsId);
    return {enteredNewDraft: true};
  }
  return {enteredNewDraft: false};
}

function resetAllDraftDefaultFolders() {
  draftDefaultFolderCustomized.clear();
  draftNavLastChatId.clear();
  pendingDraftFolders.clear();
}

const CHAT_FOLDERS_VERSION = 1;
const MAX_VIRTUAL_FOLDERS = 100;
const MAX_VIRTUAL_FOLDER_CHATS = 500;
const MAX_CHAT_INDEX_ENTRIES = 1200;
const MAX_FOLDER_ALIAS_LEN = 80;
const MAX_CHAT_TITLE_LEN = 200;
const SAFE_CHAT_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

function sanitizeBareChatId(raw) {
  const bare = normalizeTrackedChatId(raw);
  return SAFE_CHAT_ID_RE.test(bare) ? bare : '';
}

function createEmptyFolderPrefs() {
  return {
    sectionCollapsed: false,
    nativeSectionCollapsed: false,
    autoInjectMemory: true,
    pinnedLocal: [],
    hiddenLocal: [],
    collapsed: {},
    aliases: {},
    virtualFolders: [],
    chatIndex: {},
  };
}

function sanitizeAccountFolderPrefs(raw) {
  const out = createEmptyFolderPrefs();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;

  if (typeof raw.sectionCollapsed === 'boolean') out.sectionCollapsed = raw.sectionCollapsed;
  if (typeof raw.nativeSectionCollapsed === 'boolean') out.nativeSectionCollapsed = raw.nativeSectionCollapsed;
  if (typeof raw.autoInjectMemory === 'boolean') out.autoInjectMemory = raw.autoInjectMemory;

  const dedupPaths = (arr, max = 200) => {
    const res = [];
    const seen = new Set();
    if (!Array.isArray(arr)) return res;
    for (const item of arr) {
      const p = normalizeFolderDirPath(item, {requireExists: false});
      if (!p || seen.has(p)) continue;
      seen.add(p);
      res.push(p);
      if (res.length >= max) break;
    }
    return res;
  };

  out.pinnedLocal = dedupPaths(raw.pinnedLocal);
  out.hiddenLocal = dedupPaths(raw.hiddenLocal);

  if (raw.collapsed && typeof raw.collapsed === 'object' && !Array.isArray(raw.collapsed)) {
    let count = 0;
    for (const [k, v] of Object.entries(raw.collapsed)) {
      if (typeof k !== 'string' || !k || k.length > 512 || typeof v !== 'boolean') continue;
      out.collapsed[k] = v;
      if (++count >= 400) break;
    }
  }

  if (raw.aliases && typeof raw.aliases === 'object' && !Array.isArray(raw.aliases)) {
    let count = 0;
    for (const [k, v] of Object.entries(raw.aliases)) {
      const p = normalizeFolderDirPath(k, {requireExists: false});
      if (!p || typeof v !== 'string') continue;
      const cleanAlias = v.trim().slice(0, MAX_FOLDER_ALIAS_LEN);
      if (!cleanAlias) continue;
      out.aliases[p] = cleanAlias;
      if (++count >= 200) break;
    }
  }

  if (Array.isArray(raw.virtualFolders)) {
    const seenIds = new Set();
    for (const vf of raw.virtualFolders) {
      if (!vf || typeof vf !== 'object' || Array.isArray(vf)) continue;
      const id = typeof vf.id === 'string' && /^[a-zA-Z0-9_-]{2,64}$/.test(vf.id.trim())
        ? vf.id.trim()
        : `vf_${crypto.randomBytes(4).toString('hex')}`;
      if (seenIds.has(id)) continue;
      const name = typeof vf.name === 'string' ? vf.name.trim().slice(0, MAX_FOLDER_ALIAS_LEN) : '';
      if (!name) continue;
      seenIds.add(id);
      const chatIds = [];
      const seenChats = new Set();
      if (Array.isArray(vf.chatIds)) {
        for (const cid of vf.chatIds) {
          const cleanCid = sanitizeBareChatId(cid);
          if (!cleanCid || seenChats.has(cleanCid)) continue;
          seenChats.add(cleanCid);
          chatIds.push(cleanCid);
          if (chatIds.length >= MAX_VIRTUAL_FOLDER_CHATS) break;
        }
      }
      out.virtualFolders.push({
        id,
        name,
        pinned: vf.pinned === true,
        chatIds,
      });
      if (out.virtualFolders.length >= MAX_VIRTUAL_FOLDERS) break;
    }
  }

  if (raw.chatIndex && typeof raw.chatIndex === 'object' && !Array.isArray(raw.chatIndex)) {
    const entries = [];
    for (const [cid, info] of Object.entries(raw.chatIndex)) {
      const cleanCid = sanitizeBareChatId(cid);
      if (!cleanCid || !info || typeof info !== 'object' || Array.isArray(info)) continue;
      const title = typeof info.title === 'string' ? info.title.trim().slice(0, MAX_CHAT_TITLE_LEN) : '';
      if (!title) continue;
      const href = typeof info.href === 'string' && /^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]+/.test(info.href.trim())
        ? info.href.trim().slice(0, 256)
        : `/app/${cleanCid}`;
      const updatedAt = typeof info.updatedAt === 'number' && Number.isFinite(info.updatedAt)
        ? Math.max(0, Math.floor(info.updatedAt))
        : 0;
      entries.push([cleanCid, {title, href, updatedAt}]);
    }
    if (entries.length > MAX_CHAT_INDEX_ENTRIES) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      entries.length = MAX_CHAT_INDEX_ENTRIES;
    }
    for (const [cid, val] of entries) {
      out.chatIndex[cid] = val;
    }
  }

  return out;
}

function readConnectedFoldersSnapshot(customDataDir = '') {
  const baseDataDir = typeof customDataDir === 'string' && customDataDir.trim() ? customDataDir.trim() : dataDir();
  const storePath = path.join(baseDataDir, 'connected_folders.json');
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  } catch {}

  const preferredAcct = cachedAuth?.accountKey || '';
  let accountKey = preferredAcct || '';
  const mounted = [];
  const mountedSeen = new Set();
  const byChat = {};

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
      parsed.accounts && typeof parsed.accounts === 'object' && !Array.isArray(parsed.accounts)) {
    const entries = Object.entries(parsed.accounts).filter(([, entry]) => (
      entry && typeof entry === 'object' && !Array.isArray(entry) && entry.pendingPurge !== true
    ));

    let chosen = null;
    if (preferredAcct) {
      chosen = entries.find(([k]) => k === preferredAcct) || null;
    }
    if (!chosen) {
      // Pick first non-default account with mounted or byChat data, otherwise fall back to any entry
      chosen = entries.find(([k, e]) => k !== 'default' && ((Array.isArray(e.mounted) && e.mounted.length > 0) || (e.byChat && Object.keys(e.byChat).length > 0)))
        || entries.find(([k]) => k !== 'default')
        || entries[0]
        || null;
    }

    if (chosen) {
      accountKey = chosen[0];
      const entry = chosen[1];
      if (Array.isArray(entry.mounted)) {
        for (const dir of entry.mounted) {
          const norm = normalizeFolderDirPath(dir, {requireExists: true});
          if (!norm || mountedSeen.has(norm)) continue;
          mountedSeen.add(norm);
          mounted.push(norm);
        }
      }
      if (entry.byChat && typeof entry.byChat === 'object' && !Array.isArray(entry.byChat)) {
        for (const [rawCid, list] of Object.entries(entry.byChat)) {
          const bareCid = sanitizeBareChatId(rawCid);
          if (!bareCid || !Array.isArray(list)) continue;
          const dirs = [];
          const dirSeen = new Set();
          for (const dir of list) {
            const norm = normalizeFolderDirPath(dir, {requireExists: false});
            if (!norm || dirSeen.has(norm)) continue;
            dirSeen.add(norm);
            dirs.push(norm);
          }
          if (dirs.length > 0) {
            if (!byChat[bareCid]) {
              byChat[bareCid] = dirs;
            } else {
              for (const d of dirs) {
                if (!byChat[bareCid].includes(d)) byChat[bareCid].push(d);
              }
            }
          }
        }
      }
    }
  }

  return {
    accountKey: accountKey || 'default',
    mounted,
    byChat,
  };
}

function readChatFoldersStore(customConfigFile = '') {
  const filePath = customConfigFile || chatFoldersConfigFile();
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
        parsed.accounts && typeof parsed.accounts === 'object' && !Array.isArray(parsed.accounts)) {
      return {
        version: CHAT_FOLDERS_VERSION,
        accounts: parsed.accounts,
      };
    }
  } catch {}
  return {
    version: CHAT_FOLDERS_VERSION,
    accounts: {},
  };
}

function writeChatFoldersStore(store, customConfigFile = '') {
  const filePath = customConfigFile || chatFoldersConfigFile();
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const payload = JSON.stringify({
    version: CHAT_FOLDERS_VERSION,
    accounts: store.accounts || {},
  }, null, 2) + '\n';
  fs.writeFileSync(tmpPath, payload, {mode: 0o600});
  fs.renameSync(tmpPath, filePath);
}

function broadcastChatFoldersChanged(excludeWebContentsId = null) {
  try {
    const list = typeof webContents?.getAllWebContents === 'function' ? webContents.getAllWebContents() : [];
    for (const wc of list) {
      if (!wc || wc.isDestroyed?.()) continue;
      if (excludeWebContentsId !== null && wc.id === excludeWebContentsId) continue;
      try {
        const u = typeof wc.getURL === 'function' ? wc.getURL() : '';
        if (u && u.includes('gemini.google.com')) {
          wc.send('linux:folders-changed');
        }
      } catch {}
    }
  } catch {}
}

function getChatFoldersState(opts = {}) {
  const snap = readConnectedFoldersSnapshot(opts.dataDir || '');
  const store = readChatFoldersStore(opts.configFile || '');
  const prefs = sanitizeAccountFolderPrefs(store.accounts[snap.accountKey]);
  return {
    ok: true,
    accountKey: snap.accountKey,
    mounted: snap.mounted,
    byChat: snap.byChat,
    prefs,
  };
}

function saveChatFoldersState(patch = {}, opts = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return {ok: false, error: 'invalid_patch'};
  }
  const snap = readConnectedFoldersSnapshot(opts.dataDir || '');
  const store = readChatFoldersStore(opts.configFile || '');
  const current = sanitizeAccountFolderPrefs(store.accounts[snap.accountKey]);

  const mergedRaw = {...current};
  const allowedKeys = [
    'sectionCollapsed',
    'nativeSectionCollapsed',
    'autoInjectMemory',
    'pinnedLocal',
    'hiddenLocal',
    'collapsed',
    'aliases',
    'virtualFolders',
    'chatIndex',
  ];
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      mergedRaw[key] = patch[key];
    }
  }

  const nextPrefs = sanitizeAccountFolderPrefs(mergedRaw);
  store.accounts[snap.accountKey] = nextPrefs;
  try {
    writeChatFoldersStore(store, opts.configFile || '');
  } catch (err) {
    return {ok: false, error: err?.message || 'write_failed'};
  }
  if (!opts.silent) {
    broadcastChatFoldersChanged(opts.senderId ?? null);
  }
  return {
    ok: true,
    accountKey: snap.accountKey,
    mounted: snap.mounted,
    byChat: snap.byChat,
    prefs: nextPrefs,
  };
}

function syncChatFolderIndex(items = [], opts = {}) {
  if (!Array.isArray(items) || items.length === 0) return {ok: true, updated: 0};
  const snap = readConnectedFoldersSnapshot(opts.dataDir || '');
  const store = readChatFoldersStore(opts.configFile || '');
  const current = sanitizeAccountFolderPrefs(store.accounts[snap.accountKey]);
  const index = {...current.chatIndex};
  const now = Date.now();
  let updated = 0;

  for (const raw of items.slice(0, 300)) {
    if (!raw || typeof raw !== 'object') continue;
    const cid = sanitizeBareChatId(raw.chatId);
    const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, MAX_CHAT_TITLE_LEN) : '';
    if (!cid || !title) continue;
    const href = typeof raw.href === 'string' && /^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]+/.test(raw.href.trim())
      ? raw.href.trim().slice(0, 256)
      : `/app/${cid}`;
    const prev = index[cid];
    if (!prev || prev.title !== title || prev.href !== href) {
      index[cid] = {title, href, updatedAt: now};
      updated += 1;
    }
  }

  if (updated === 0) return {ok: true, updated: 0};
  current.chatIndex = index;
  store.accounts[snap.accountKey] = sanitizeAccountFolderPrefs(current);
  try {
    writeChatFoldersStore(store, opts.configFile || '');
    return {ok: true, updated};
  } catch (err) {
    return {ok: false, error: err?.message || 'write_failed'};
  }
}

async function openFolderInFileManager(folderPath) {
  const resolved = normalizeFolderDirPath(folderPath, {requireExists: true});
  if (!resolved) {
    return {ok: false, error: 'folder_not_found'};
  }
  try {
    const errText = await shell.openPath(resolved);
    if (errText) return {ok: false, error: errText};
    return {ok: true, path: resolved};
  } catch (err) {
    return {ok: false, error: err?.message || 'open_failed'};
  }
}

const MAX_PROJECT_MEMORY_ENTRIES = 200;
const MAX_PROJECT_MEMORY_TITLE_LEN = 120;
const MAX_PROJECT_MEMORY_DESC_LEN = 240;
const MAX_PROJECT_MEMORY_BODY_LEN = 16000;
const MAX_PROJECT_MEMORY_FILE_BYTES = 256 * 1024;

function normalizeMemoryScopeKey(rawKey) {
  if (typeof rawKey !== 'string') return '';
  const trimmed = rawKey.trim();
  if (trimmed === 'global') return 'global';
  if (trimmed.startsWith('local:')) {
    const p = normalizeFolderDirPath(trimmed.slice(6), {requireExists: false});
    return p ? `local:${p}` : '';
  }
  if (trimmed.startsWith('virtual:')) {
    const id = trimmed.slice(8).trim();
    return /^[a-zA-Z0-9_-]{2,64}$/.test(id) ? `virtual:${id}` : '';
  }
  return '';
}

function resolveMemoryRoot(opts = {}) {
  if (typeof opts.memoryRoot === 'string' && opts.memoryRoot.trim()) {
    return path.resolve(opts.memoryRoot.trim());
  }
  if (typeof opts.dataDir === 'string' && opts.dataDir.trim()) {
    return path.join(path.resolve(opts.dataDir.trim()), 'memory');
  }
  return memoryDir();
}

function resolveLegacyBasicMemoryRoot(opts = {}) {
  if (typeof opts.legacyBasicMemoryRoot === 'string' && opts.legacyBasicMemoryRoot.trim()) {
    return path.resolve(opts.legacyBasicMemoryRoot.trim());
  }
  if (typeof opts.basicMemoryRoot === 'string' && opts.basicMemoryRoot.trim()) {
    return path.resolve(opts.basicMemoryRoot.trim());
  }
  const envRoot = (process.env.GEMINI_BASIC_MEMORY_ROOT || '').trim();
  if (envRoot) return path.resolve(envRoot);
  const cfgPath = path.join(os.homedir(), '.basic-memory', 'config.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const defName = typeof parsed?.default_project === 'string' && parsed.default_project.trim()
      ? parsed.default_project.trim()
      : 'main';
    const projCfg = parsed?.projects?.[defName];
    const projPath = typeof projCfg === 'string'
      ? projCfg
      : (typeof projCfg?.path === 'string' ? projCfg.path : '');
    if (projPath && projPath.trim()) {
      return path.resolve(projPath.trim());
    }
  } catch {}
  return path.join(os.homedir(), 'basic-memory');
}

function truncateRunes(str, maxRunes) {
  const s = String(str || '');
  if (maxRunes <= 0) return '';
  const arr = Array.from(s);
  return arr.length <= maxRunes ? s : arr.slice(0, maxRunes).join('');
}

function sanitizeMemorySlug(raw, fallback = 'note', maxRunes = 64) {
  const s = String(raw || '').trim();
  let out = '';
  let prevDash = false;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (code >= 0x41 && code <= 0x5a) {
      out += String.fromCodePoint(code + 32);
      prevDash = false;
    } else if (code < 0x20 || /\s/.test(ch) || '/\\:*?"<>|[]'.includes(ch)) {
      if (!prevDash && out.length > 0) {
        out += '-';
        prevDash = true;
      }
    } else if (ch === '-') {
      if (!prevDash && out.length > 0) {
        out += '-';
        prevDash = true;
      }
    } else {
      out += ch;
      prevDash = false;
    }
  }
  out = out.replace(/^[-.]+|[-.]+$/g, '');
  out = truncateRunes(out, maxRunes);
  out = out.replace(/^[-.]+|[-.]+$/g, '');
  if (!out || out === '.' || out === '..') return fallback;
  return out;
}

function sanitizeMemoryEntryId(raw, fallback = 'note') {
  let s = String(raw || '').trim();
  if (s.length > 3 && s.toLowerCase().endsWith('.md')) {
    s = s.slice(0, -3);
  }
  return sanitizeMemorySlug(s, fallback, 64);
}

function resolveGitFileRoot(dir, gitFilePath) {
  let raw = '';
  try {
    const buf = fs.readFileSync(gitFilePath);
    raw = buf.subarray(0, 4096).toString('utf8');
  } catch {
    return '';
  }
  let gitDir = '';
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 7 && trimmed.slice(0, 7).toLowerCase() === 'gitdir:') {
      gitDir = trimmed.slice(7).trim();
      break;
    }
  }
  if (!gitDir) return '';
  if (!path.isAbsolute(gitDir)) {
    gitDir = path.resolve(dir, gitDir);
  } else {
    gitDir = path.resolve(gitDir);
  }
  try { gitDir = fs.realpathSync(gitDir); } catch {}

  try {
    const commonRel = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
    if (commonRel) {
      let commonDir = path.isAbsolute(commonRel) ? path.resolve(commonRel) : path.resolve(gitDir, commonRel);
      try { commonDir = fs.realpathSync(commonDir); } catch {}
      if (path.basename(commonDir) === '.git') {
        const mainRoot = path.dirname(commonDir);
        if (mainRoot && mainRoot !== '/') return mainRoot;
      }
    }
  } catch {}

  const slashed = gitDir.replace(/\\/g, '/');
  const idx = slashed.indexOf('/.git/worktrees/');
  if (idx > 0) {
    let mainRoot = slashed.slice(0, idx);
    try { mainRoot = fs.realpathSync(mainRoot); } catch {}
    return mainRoot;
  }
  return '';
}

function resolveProjectCanonicalRoot(dirPath) {
  const norm = normalizeFolderDirPath(dirPath, {requireExists: false});
  if (!norm) return '';
  let cur = norm;
  try { cur = fs.realpathSync(cur); } catch {}
  const orig = cur;
  for (let depth = 0; depth < 64; depth++) {
    const gitPath = path.join(cur, '.git');
    try {
      const st = fs.lstatSync(gitPath);
      if (st.isDirectory()) return cur;
      if (st.isFile()) {
        const root = resolveGitFileRoot(cur, gitPath);
        return root || cur;
      }
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return orig;
}

function computeProjectKey(canonicalRoot) {
  const clean = path.resolve(String(canonicalRoot || ''));
  const base = clean === '/' ? 'root' : path.basename(clean);
  const slug = sanitizeMemorySlug(base, 'workspace', 48);
  const hash8 = crypto.createHash('sha256').update(clean).digest('hex').slice(0, 8);
  return `${slug}-${hash8}`;
}

function resolveMemoryScopeDir(scopeKey, memoryRoot) {
  const normKey = normalizeMemoryScopeKey(scopeKey);
  if (!normKey) return null;
  if (normKey === 'global') {
    return {
      scopeKey: 'global',
      layer: 'global',
      kind: 'global',
      folderPath: '',
      canonicalRoot: '',
      projectKey: '',
      sharedWithGitRoot: false,
      dirPath: path.join(memoryRoot, 'global'),
    };
  }
  if (normKey.startsWith('local:')) {
    const folderPath = normKey.slice(6);
    const canonicalRoot = resolveProjectCanonicalRoot(folderPath);
    const projectKey = computeProjectKey(canonicalRoot);
    return {
      scopeKey: normKey,
      layer: 'project',
      kind: 'local',
      folderPath,
      canonicalRoot,
      projectKey,
      sharedWithGitRoot: Boolean(canonicalRoot && canonicalRoot !== folderPath),
      dirPath: path.join(memoryRoot, 'projects', projectKey),
    };
  }
  const id = normKey.slice(8);
  const slug = sanitizeMemorySlug(id, 'group', 64);
  return {
    scopeKey: normKey,
    layer: 'virtual',
    kind: 'virtual',
    folderPath: '',
    canonicalRoot: '',
    projectKey: slug,
    sharedWithGitRoot: false,
    dirPath: path.join(memoryRoot, 'groups', slug),
  };
}

function collapseSingleLine(str) {
  return String(str || '').replace(/\r\n/g, '\n').trim().replace(/\s+/g, ' ');
}

function deriveMemoryDescription(body, fallback) {
  for (const line of String(body || '').replace(/\r\n/g, '\n').split('\n')) {
    const clean = line.trim().replace(/^[#>*•\-\s]+/, '').trim();
    if (clean) return truncateRunes(collapseSingleLine(clean), 140);
  }
  return truncateRunes(collapseSingleLine(fallback), 140);
}

function parseFrontmatterScalar(raw) {
  const s = String(raw || '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseKettuMemoryMarkdown(rawText, fallbackId, layer, stat = null) {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const mtimeMs = Math.floor(stat?.mtimeMs || Date.now());
  const ctimeMs = Math.floor(stat?.birthtimeMs || mtimeMs);
  let title = fallbackId;
  let description = '';
  let source = 'user';
  let pinned = false;
  let createdAtIso = new Date(ctimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  let updatedAtIso = new Date(mtimeMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  let body = text;

  const fmMatch = text.match(/^---\n([\s\S]*?)\n---(?:\n([\s\S]*))?$/);
  if (fmMatch) {
    const fmBlock = fmMatch[1];
    body = fmMatch[2] || '';
    for (const line of fmBlock.split('\n')) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const k = line.slice(0, colon).trim().toLowerCase();
      const v = parseFrontmatterScalar(line.slice(colon + 1));
      if (k === 'title' && v) title = v;
      else if (k === 'description' && v) description = v;
      else if (k === 'source' && (v === 'user' || v === 'assistant')) source = v;
      else if (k === 'pinned') pinned = v.toLowerCase() === 'true' || v === '1';
      else if (k === 'created_at' && v) createdAtIso = v;
      else if (k === 'updated_at' && v) updatedAtIso = v;
    }
  } else {
    const h1 = text.match(/^\s*#\s+(.+)\n?/);
    if (h1 && h1[1].trim()) title = h1[1].trim();
  }

  const cleanBody = truncateRunes(body.trim(), MAX_PROJECT_MEMORY_BODY_LEN);
  const cleanTitle = truncateRunes(String(title || fallbackId || 'Untitled').trim(), MAX_PROJECT_MEMORY_TITLE_LEN) || fallbackId;
  const cleanDesc = truncateRunes(collapseSingleLine(description), MAX_PROJECT_MEMORY_DESC_LEN) || deriveMemoryDescription(cleanBody, cleanTitle);

  const parsedCreated = Date.parse(createdAtIso);
  const parsedUpdated = Date.parse(updatedAtIso);

  return {
    id: fallbackId,
    fileName: `${fallbackId}.md`,
    layer,
    title: cleanTitle,
    description: cleanDesc,
    content: cleanBody,
    source,
    pinned,
    createdAt: Number.isFinite(parsedCreated) ? parsedCreated : ctimeMs,
    updatedAt: Number.isFinite(parsedUpdated) ? parsedUpdated : mtimeMs,
    createdAtIso,
    updatedAtIso,
  };
}

function formatKettuMemoryMarkdown(entry) {
  const quote = v => JSON.stringify(collapseSingleLine(v));
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const lines = [
    '---',
    `id: ${quote(entry.id)}`,
    `title: ${quote(entry.title)}`,
    `description: ${quote(entry.description || deriveMemoryDescription(entry.content, entry.title))}`,
    `source: ${quote(entry.source === 'assistant' ? 'assistant' : 'user')}`,
    `pinned: ${entry.pinned === true ? 'true' : 'false'}`,
    `created_at: ${quote(entry.createdAtIso || nowIso)}`,
    `updated_at: ${quote(entry.updatedAtIso || nowIso)}`,
    '---',
    '',
  ];
  const trimmedBody = String(entry.content || '').trim();
  if (trimmedBody) lines.push(trimmedBody, '');
  return lines.join('\n');
}

function readMemoryDirEntries(dirPath, layer) {
  let dirents;
  try {
    dirents = fs.readdirSync(dirPath, {withFileTypes: true});
  } catch {
    return {entries: [], latestMtime: 0};
  }
  const entries = [];
  let latestMtime = 0;
  for (const d of dirents) {
    if (d.name.startsWith('.') || !d.isFile() || !d.name.toLowerCase().endsWith('.md')) continue;
    const abs = path.join(dirPath, d.name);
    let stat;
    let raw;
    try {
      stat = fs.statSync(abs);
      if (stat.size > MAX_PROJECT_MEMORY_FILE_BYTES) continue;
      raw = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const id = d.name.slice(0, -3);
    const parsed = parseKettuMemoryMarkdown(raw, id, layer, stat);
    if (!parsed.content && !parsed.title) continue;
    if (parsed.updatedAt > latestMtime) latestMtime = parsed.updatedAt;
    entries.push(parsed);
    if (entries.length >= MAX_PROJECT_MEMORY_ENTRIES) break;
  }
  entries.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  });
  return {entries, latestMtime};
}

function listLegacyBasicMemoryFiles(scopeKey, opts = {}) {
  const normKey = normalizeMemoryScopeKey(scopeKey);
  if (!normKey || normKey === 'global') return {dirPath: '', files: []};
  const legacyRoot = resolveLegacyBasicMemoryRoot(opts);
  const candidates = [];
  if (normKey.startsWith('local:')) {
    const folderPath = normKey.slice(6);
    const base = folderPath === '/' ? 'root' : path.basename(folderPath);
    const baseSlug = String(base || 'workspace').trim().replace(/[\/\\:*?"<>|\x00-\x1f]+/g, '-').replace(/\s+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'workspace';
    const hash6 = crypto.createHash('sha1').update(folderPath).digest('hex').slice(0, 6);
    candidates.push(path.join(legacyRoot, 'projects', `${baseSlug.slice(0, 57)}-${hash6}`));
    candidates.push(path.join(legacyRoot, 'projects', baseSlug));
  } else if (normKey.startsWith('virtual:')) {
    const id = normKey.slice(8);
    const slug = sanitizeMemorySlug(id, 'group', 64);
    candidates.push(path.join(legacyRoot, 'groups', slug));
  }

  for (const dirPath of candidates) {
    try {
      if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) continue;
      const files = [];
      const walk = (cur, relPrefix, depth) => {
        let dirents;
        try { dirents = fs.readdirSync(cur, {withFileTypes: true}); } catch { return; }
        for (const d of dirents) {
          if (d.name.startsWith('.')) continue;
          const abs = path.join(cur, d.name);
          const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
          if (d.isDirectory() && depth < 2) walk(abs, rel, depth + 1);
          else if (d.isFile() && d.name.toLowerCase().endsWith('.md')) files.push({abs, rel, name: d.name});
        }
      };
      walk(dirPath, '', 0);
      if (files.length > 0) return {dirPath, files};
    } catch {}
  }
  return {dirPath: '', files: []};
}

function safeResolveMemoryFile(scopeDir, rawIdOrFile) {
  let clean = String(rawIdOrFile || '').trim().replace(/\\/g, '/');
  if (!clean || clean.includes('..') || clean.includes('/') || clean.includes('\0') || clean.startsWith('.')) {
    return null;
  }
  if (clean.toLowerCase().endsWith('.md')) clean = clean.slice(0, -3);
  if (!clean || clean.startsWith('.')) return null;
  const abs = path.resolve(scopeDir, `${clean}.md`);
  const baseWithSep = scopeDir.endsWith(path.sep) ? scopeDir : scopeDir + path.sep;
  if (!abs.startsWith(baseWithSep)) return null;
  return {id: clean, abs};
}

function writeScopeMetadataFile(info, label) {
  if (!info || info.kind === 'global') return;
  try {
    fs.mkdirSync(info.dirPath, {recursive: true, mode: 0o700});
    const metaPath = path.join(info.dirPath, '.scope.json');
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {}
    const folders = Array.isArray(prev?.folders) ? [...prev.folders] : [];
    const targetFolder = info.canonicalRoot || info.folderPath;
    if (targetFolder && !folders.includes(targetFolder)) folders.push(targetFolder);
    if (info.folderPath && !folders.includes(info.folderPath)) folders.push(info.folderPath);
    const meta = {
      scopeKey: info.scopeKey,
      ...(info.canonicalRoot ? {canonicalRoot: info.canonicalRoot} : {}),
      ...(info.projectKey ? {projectKey: info.projectKey} : {}),
      label: label || prev?.label || '',
      ...(folders.length > 0 ? {folders} : {}),
    };
    const tmp = `${metaPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(meta, null, 2) + '\n', {mode: 0o600});
    fs.renameSync(tmp, metaPath);
  } catch {}
}

function getProjectMemoryState(opts = {}) {
  const snap = readConnectedFoldersSnapshot(opts.dataDir || '');
  const folderStore = readChatFoldersStore(opts.configFile || '');
  const prefs = sanitizeAccountFolderPrefs(folderStore.accounts[snap.accountKey]);
  const rootDir = resolveMemoryRoot(opts);

  const globalInfo = resolveMemoryScopeDir('global', rootDir);
  const globalData = readMemoryDirEntries(globalInfo.dirPath, 'global');
  const globalScope = {
    scopeKey: 'global',
    layer: 'global',
    kind: 'global',
    label: 'Global',
    memoryDir: globalInfo.dirPath,
    entries: globalData.entries,
    updatedAt: globalData.latestMtime,
  };

  const scopes = {};
  const scopeMeta = {
    global: {
      layer: 'global',
      memoryDir: globalInfo.dirPath,
    },
  };

  const inspectScope = (scopeKey, label) => {
    const info = resolveMemoryScopeDir(scopeKey, rootDir);
    if (!info) return;
    const legacy = listLegacyBasicMemoryFiles(scopeKey, opts);
    scopeMeta[scopeKey] = {
      layer: info.layer,
      memoryDir: info.dirPath,
      ...(info.canonicalRoot ? {canonicalRoot: info.canonicalRoot} : {}),
      ...(info.projectKey ? {projectKey: info.projectKey} : {}),
      sharedWithGitRoot: info.sharedWithGitRoot,
      legacyBasicMemoryCount: legacy.files.length,
      ...(legacy.dirPath ? {legacyBasicMemoryDir: legacy.dirPath} : {}),
    };
    const data = readMemoryDirEntries(info.dirPath, info.layer);
    if (data.entries.length > 0) {
      scopes[scopeKey] = {
        scopeKey,
        layer: info.layer,
        kind: info.kind,
        label: label || (info.kind === 'local' ? (info.folderPath === '/' ? '/' : path.basename(info.folderPath)) : scopeKey.slice(8)),
        ...(info.folderPath ? {folderPath: info.folderPath} : {}),
        ...(info.canonicalRoot ? {canonicalRoot: info.canonicalRoot} : {}),
        ...(info.projectKey ? {projectKey: info.projectKey} : {}),
        sharedWithGitRoot: info.sharedWithGitRoot,
        memoryDir: info.dirPath,
        entries: data.entries,
        updatedAt: data.latestMtime,
      };
    }
  };

  for (const dir of snap.mounted) {
    const label = prefs.aliases[dir] || (dir === '/' ? '/' : path.basename(dir));
    inspectScope(`local:${dir}`, label);
  }
  for (const vf of prefs.virtualFolders) {
    inspectScope(`virtual:${vf.id}`, vf.name);
  }

  return {
    ok: true,
    accountKey: snap.accountKey,
    backend: 'kettu-markdown',
    memoryRoot: rootDir,
    autoInjectOnFirstMessage: prefs.autoInjectMemory !== false,
    global: globalScope,
    scopes,
    scopeMeta,
  };
}

function saveProjectMemoryScope(payload = {}, opts = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {ok: false, error: 'invalid_payload'};
  }
  const scopeKey = normalizeMemoryScopeKey(payload.scopeKey || '');
  if (!scopeKey) {
    return {ok: false, error: 'invalid_scope_key'};
  }
  const rootDir = resolveMemoryRoot(opts);
  const info = resolveMemoryScopeDir(scopeKey, rootDir);
  if (!info) return {ok: false, error: 'invalid_scope'};

  const label = typeof payload.label === 'string' && payload.label.trim()
    ? payload.label.trim().slice(0, MAX_FOLDER_ALIAS_LEN)
    : (info.kind === 'global'
      ? 'Global'
      : (info.kind === 'local' ? path.basename(info.folderPath) : scopeKey.slice(8)));

  try {
    const keptAbs = new Set();
    const entriesList = Array.isArray(payload.entries) ? payload.entries : [];

    // Optional backward compatibility if a caller passes legacy `notes` string without entries
    if (typeof payload.notes === 'string') {
      const notesClean = payload.notes.trim().slice(0, MAX_PROJECT_MEMORY_BODY_LEN);
      const overviewAbs = path.join(info.dirPath, 'project-overview.md');
      if (notesClean) {
        fs.mkdirSync(info.dirPath, {recursive: true, mode: 0o700});
        const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
        let createdAtIso = nowIso;
        let shouldWrite = true;
        if (fs.existsSync(overviewAbs)) {
          try {
            const st = fs.statSync(overviewAbs);
            const cur = parseKettuMemoryMarkdown(fs.readFileSync(overviewAbs, 'utf8'), 'project-overview', info.layer, st);
            createdAtIso = cur.createdAtIso || nowIso;
            if (cur.content === notesClean) shouldWrite = false;
          } catch {}
        }
        keptAbs.add(overviewAbs);
        if (shouldWrite) {
          const md = formatKettuMemoryMarkdown({
            id: 'project-overview',
            title: `${label} Overview`,
            description: deriveMemoryDescription(notesClean, `${label} Overview`),
            content: notesClean,
            source: 'user',
            pinned: true,
            createdAtIso,
            updatedAtIso: nowIso,
          });
          const tmp = `${overviewAbs}.tmp.${process.pid}.${Date.now()}`;
          fs.writeFileSync(tmp, md, {mode: 0o600});
          fs.renameSync(tmp, overviewAbs);
          writeScopeMetadataFile(info, label);
        }
      } else if (fs.existsSync(overviewAbs) && !entriesList.some(e => e && (e.id === 'project-overview' || e.fileName === 'project-overview.md'))) {
        try { fs.unlinkSync(overviewAbs); } catch {}
      }
    }

    if (entriesList.length > 0) {
      fs.mkdirSync(info.dirPath, {recursive: true, mode: 0o700});
      const usedIds = new Set();
      let wroteAny = false;

      for (const item of entriesList.slice(0, MAX_PROJECT_MEMORY_ENTRIES)) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const title = truncateRunes(String(item.title || '').trim(), MAX_PROJECT_MEMORY_TITLE_LEN);
        const content = truncateRunes(String(item.content ?? item.body ?? '').trim(), MAX_PROJECT_MEMORY_BODY_LEN);
        if (!title || !content) continue;
        const description = truncateRunes(collapseSingleLine(item.description || ''), MAX_PROJECT_MEMORY_DESC_LEN) ||
          deriveMemoryDescription(content, title);
        const pinned = item.pinned === true;
        const source = item.source === 'assistant' ? 'assistant' : 'user';

        let resolved = null;
        const rawExisting = typeof item.fileName === 'string' && item.fileName.trim()
          ? item.fileName.trim()
          : (typeof item.id === 'string' && item.id.trim() && !item.id.startsWith('mem_') ? item.id.trim() : '');
        if (rawExisting) {
          resolved = safeResolveMemoryFile(info.dirPath, rawExisting);
        }
        if (!resolved) {
          const baseSlug = sanitizeMemoryEntryId(title, `mem-${crypto.randomBytes(3).toString('hex')}`);
          let candId = baseSlug;
          let suffix = 2;
          while (usedIds.has(candId) || fs.existsSync(path.join(info.dirPath, `${candId}.md`))) {
            candId = `${truncateRunes(baseSlug, 56)}-${suffix++}`;
          }
          resolved = safeResolveMemoryFile(info.dirPath, candId);
        }
        if (!resolved) continue;

        usedIds.add(resolved.id);
        keptAbs.add(resolved.abs);

        const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
        let createdAtIso = nowIso;
        let shouldWrite = true;
        if (fs.existsSync(resolved.abs)) {
          try {
            const st = fs.statSync(resolved.abs);
            const cur = parseKettuMemoryMarkdown(fs.readFileSync(resolved.abs, 'utf8'), resolved.id, info.layer, st);
            createdAtIso = cur.createdAtIso || nowIso;
            if (
              cur.title === title &&
              cur.description === description &&
              cur.content === content &&
              cur.pinned === pinned
            ) {
              shouldWrite = false;
            }
          } catch {}
        }

        if (shouldWrite) {
          const md = formatKettuMemoryMarkdown({
            id: resolved.id,
            title,
            description,
            content,
            source,
            pinned,
            createdAtIso,
            updatedAtIso: nowIso,
          });
          const tmp = `${resolved.abs}.tmp.${process.pid}.${Date.now()}`;
          fs.writeFileSync(tmp, md, {mode: 0o600});
          fs.renameSync(tmp, resolved.abs);
          wroteAny = true;
        }
      }
      if (wroteAny) writeScopeMetadataFile(info, label);
    }

    // Explicitly deleted files/IDs only (never remove unseen concurrent AI notes or >256KB files)
    const toDelete = [
      ...(Array.isArray(payload.deletedFiles) ? payload.deletedFiles : []),
      ...(Array.isArray(payload.deletedIds) ? payload.deletedIds : []),
    ];
    for (const rawDel of toDelete.slice(0, MAX_PROJECT_MEMORY_ENTRIES)) {
      if (typeof rawDel !== 'string') continue;
      const resolved = safeResolveMemoryFile(info.dirPath, rawDel);
      if (!resolved || keptAbs.has(resolved.abs)) continue;
      try { fs.unlinkSync(resolved.abs); } catch {}
    }
  } catch (err) {
    return {ok: false, error: err?.message || 'write_failed'};
  }

  if (!opts.silent) {
    broadcastChatFoldersChanged(opts.senderId ?? null);
  }
  return getProjectMemoryState(opts);
}

function importLegacyBasicMemoryScope(payload = {}, opts = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {ok: false, error: 'invalid_payload'};
  }
  const scopeKey = normalizeMemoryScopeKey(payload.scopeKey || '');
  if (!scopeKey || scopeKey === 'global') {
    return {ok: false, error: 'invalid_scope_key'};
  }
  const rootDir = resolveMemoryRoot(opts);
  const info = resolveMemoryScopeDir(scopeKey, rootDir);
  if (!info) return {ok: false, error: 'invalid_scope'};

  const legacy = listLegacyBasicMemoryFiles(scopeKey, opts);
  if (!legacy.files.length) {
    return {ok: true, importedCount: 0, skippedCount: 0, state: getProjectMemoryState(opts)};
  }

  let importedCount = 0;
  let skippedCount = 0;
  try {
    fs.mkdirSync(info.dirPath, {recursive: true, mode: 0o700});
    for (const f of legacy.files.slice(0, MAX_PROJECT_MEMORY_ENTRIES)) {
      let stat;
      let raw;
      try {
        stat = fs.statSync(f.abs);
        if (stat.size > MAX_PROJECT_MEMORY_FILE_BYTES) continue;
        raw = fs.readFileSync(f.abs, 'utf8');
      } catch {
        continue;
      }
      const isIndex = f.rel.toLowerCase() === 'index.md';
      const rawStem = isIndex ? 'project-overview' : f.rel.replace(/\.md$/i, '').replace(/\//g, '-');
      const targetId = sanitizeMemoryEntryId(rawStem, `imported-${crypto.randomBytes(2).toString('hex')}`);
      const resolved = safeResolveMemoryFile(info.dirPath, targetId);
      if (!resolved) continue;
      if (fs.existsSync(resolved.abs)) {
        skippedCount += 1;
        continue;
      }
      const parsed = parseKettuMemoryMarkdown(raw, resolved.id, info.layer, stat);
      if (!parsed.content) continue;
      const md = formatKettuMemoryMarkdown({
        id: resolved.id,
        title: isIndex ? `${parsed.title || 'Project'} Overview` : parsed.title,
        description: parsed.description,
        content: parsed.content,
        source: parsed.source,
        pinned: isIndex ? true : parsed.pinned,
        createdAtIso: parsed.createdAtIso,
        updatedAtIso: parsed.updatedAtIso,
      });
      const tmp = `${resolved.abs}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, md, {mode: 0o600});
      fs.renameSync(tmp, resolved.abs);
      importedCount += 1;
    }
    if (importedCount > 0) {
      const label = typeof payload.label === 'string' && payload.label.trim()
        ? payload.label.trim()
        : (info.kind === 'local' ? path.basename(info.folderPath) : scopeKey.slice(8));
      writeScopeMetadataFile(info, label);
    }
  } catch (err) {
    return {ok: false, error: err?.message || 'import_failed'};
  }

  if (!opts.silent && importedCount > 0) {
    broadcastChatFoldersChanged(opts.senderId ?? null);
  }
  return {
    ok: true,
    importedCount,
    skippedCount,
    state: getProjectMemoryState(opts),
  };
}

function setProjectMemorySettings(patch = {}, opts = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return {ok: false, error: 'invalid_patch'};
  }
  if (typeof patch.autoInjectOnFirstMessage === 'boolean') {
    const res = saveChatFoldersState(
      {autoInjectMemory: patch.autoInjectOnFirstMessage},
      {
        dataDir: opts.dataDir || '',
        configFile: opts.configFile || '',
        senderId: opts.senderId ?? null,
        silent: opts.silent === true,
      }
    );
    if (!res.ok) return res;
  }
  return getProjectMemoryState(opts);
}

module.exports = {
  start,
  send,
  stop,
  finishQuit,
  closeToTray,
  computeLayoutBounds,
  isWaylandSession,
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
  defaultTaskFolder,
  connectorWorkingDirArgs,
  registerDraftFolderController,
  setPendingDraftFolder,
  prepareDraftFolderForWebContents,
  resolveDefaultDraftFolder,
  markDraftDefaultFolderCustomized,
  resetDraftDefaultFolder,
  noteConversationLoaded,
  handleDraftInPageNavigation,
  resetAllDraftDefaultFolders,
  getChatFoldersState,
  saveChatFoldersState,
  syncChatFolderIndex,
  openFolderInFileManager,
  getProjectMemoryState,
  saveProjectMemoryScope,
  importLegacyBasicMemoryScope,
  setProjectMemorySettings,
  resolveProjectCanonicalRoot,
  computeProjectKey,
  extractChatIdFromUrl,
  normalizeConnectorChatId,
  autostartStatus,
  updates,
  openSettings,
  offlinePurgeAccount,
  openDevTools,
  reloadMainWindow,
  isDevToolsMenuEnabled,
  attachMinichatContextMenu,
  refreshTrayMenu,
  initConnectorAuth,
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
  trackMainWindowBounds,
  attachWindowRenderThrottle,
  _buildRenderThrottleBootstrap: buildRenderThrottleBootstrap,
  hideMainWindow,
  showMainWindow,
  isMainWindowFocused,
  applyWaylandMainBounds,
  toggleMainWindow,
  trackMinichatBounds,
  syncMinichatMouseEvents,
  listWindowSources,
  captureWindowSource,
  stopPortalDaemon,
  _createActionCardPng: createActionCardPng,
  getUsageSnapshot,
  reportUsageSnapshot,
  isInternalUsageWindow,
  getUiZoomState,
  setUiZoomFactor,
  stepUiZoomFactor,
  handleWebContentsShortcutInput,
  normalizeUiZoomFactor,
  getDefaultModelState,
  setDefaultModel,
  reportKnownModels,
  normalizeDefaultModelName,
  searchConnectedFiles,
  listMcpImages,
  readMcpImage,
  saveMcpImage,
  _resolveSafeMcpImagePath: resolveSafeMcpImagePath,
  _extractChatIdFromUrl: extractChatIdFromUrl,
  _matchFileQuery: matchFileQuery,
  _parseFileQueryLineSuffix: parseFileQueryLineSuffix,
  _parseUsageCardText: parseUsageCardText,
  _normalizeUsageSnapshot: normalizeUsageSnapshot,
  _resolveUsageAccountPrefix: resolveUsageAccountPrefix,
};
