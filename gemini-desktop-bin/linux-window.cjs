// SPDX-License-Identifier: MIT
'use strict';

const defaultFs = require('node:fs');
const defaultOs = require('node:os');
const defaultPath = require('node:path');

/**
 * Create the Linux window management, hidden `/usage` quota reader, UI zoom,
 * and default-model manager.
 *
 * @param {object} [deps]
 * @param {object} [deps.electron] Electron module or subset `{ app, BaseWindow, BrowserWindow, Menu, webContents }`
 * @param {object} [deps.fs] `node:fs` module (defaults to `require('node:fs')`)
 * @param {object} [deps.path] `node:path` module (defaults to `require('node:path')`)
 * @param {object} [deps.os] `node:os` module (defaults to `require('node:os')`)
 * @param {() => string} [deps.cacheDir] Returns cache directory (used for `usage-cache.json`)
 * @param {() => string} [deps.configDir] Returns config directory (used for `ui-zoom.json` and `default-model.json`)
 * @param {() => string} [deps.usageCacheFile] Optional override for `usage-cache.json` path
 * @param {() => string} [deps.uiZoomConfigFile] Optional override for `ui-zoom.json` path
 * @param {() => string} [deps.defaultModelConfigFile] Optional override for `default-model.json` path
 * @param {() => ((msg: object) => void) | null | undefined} [deps.getEmit] Returns active pipe emit callback
 * @param {() => ((key: string, defaultValue?: any) => any) | null | undefined} [deps.getSetting] Returns active settings getter
 * @param {() => boolean} [deps.getCloseToTraySetting] Optional explicit getter for `closeToTray` boolean setting
 * @param {() => object | null | undefined} [deps.getTray] Returns active Electron `Tray` instance
 * @param {() => boolean} [deps.getQuitting] Returns whether app shutdown is in progress
 * @param {() => boolean} [deps.isDevToolsMenuEnabled] Returns whether DevTools menu/shortcuts are enabled
 * @param {() => void} [deps.onQuitRequested] Optional callback when `closeToTray` requests quit (defaults to `emit({cmd: 'QUIT'})`)
 * @param {(win: object) => void} [deps.onMainWindowTracked] Optional hook called when `trackMainWindowBounds` attaches (defaults to `linux-whats-new.cjs`)
 * @param {() => object | null} [deps.getUserscripts] Optional lazy getter for `linux-userscripts.cjs` (used by `setDefaultModel`)
 */
function createWindowManager(deps = {}) {
  const electron = deps.electron || require('electron');
  const {app, BaseWindow, BrowserWindow, Menu, webContents} = electron;
  const fs = deps.fs || defaultFs;
  const path = deps.path || defaultPath;
  const os = deps.os || defaultOs;

  const cacheDir = typeof deps.cacheDir === 'function'
    ? deps.cacheDir
    : () => path.join((process.env.XDG_CACHE_HOME || '').trim() || path.join(os.homedir(), '.cache'), 'gemini-desktop');
  const configDir = typeof deps.configDir === 'function'
    ? deps.configDir
    : () => path.join((process.env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config'), 'gemini-desktop');

  const usageCacheFile = typeof deps.usageCacheFile === 'function'
    ? deps.usageCacheFile
    : () => path.join(cacheDir(), 'usage-cache.json');
  const uiZoomConfigFile = typeof deps.uiZoomConfigFile === 'function'
    ? deps.uiZoomConfigFile
    : () => path.join(configDir(), 'ui-zoom.json');
  const defaultModelConfigFile = typeof deps.defaultModelConfigFile === 'function'
    ? deps.defaultModelConfigFile
    : () => path.join(configDir(), 'default-model.json');

  const getEmit = typeof deps.getEmit === 'function' ? deps.getEmit : () => null;
  const getSetting = typeof deps.getSetting === 'function' ? deps.getSetting : () => null;
  const getTray = typeof deps.getTray === 'function' ? deps.getTray : () => null;
  const getQuitting = typeof deps.getQuitting === 'function' ? deps.getQuitting : () => false;
  const isDevToolsMenuEnabled = typeof deps.isDevToolsMenuEnabled === 'function'
    ? deps.isDevToolsMenuEnabled
    : () => false;
  const isInternalBtwWebContents = typeof deps.isInternalBtwWebContents === 'function'
    ? deps.isInternalBtwWebContents
    : wc => Boolean(wc && wc.__geminiInternalBtwView === true);
  const getBtwDrawerWidth = typeof deps.getBtwDrawerWidth === 'function'
    ? deps.getBtwDrawerWidth
    : () => 0;
  const onToggleBtw = typeof deps.onToggleBtw === 'function' ? deps.onToggleBtw : null;

  // --- Window Lookup, Overlays, DevTools, Reload, Context Menu, Tray Close & Layout ---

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
      .filter(wc => wc && !wc.isDestroyed() && !isInternalBtwWebContents(wc) && !isInternalUsageWebContents(wc));

    const fromChildGemini = childWcs.find(wc => isGeminiMainPageUrl(wc.getURL?.()));
    if (fromChildGemini) return fromChildGemini;

    const allWcs = (webContents?.getAllWebContents?.() || []).filter(wc =>
      wc && !wc.isDestroyed() && wc.getType?.() !== 'devtools' && !isInternalBtwWebContents(wc) && !isInternalUsageWebContents(wc)
    );
    const fromAllMain = allWcs.find(wc => isGeminiMainPageUrl(wc.getURL?.()));
    if (fromAllMain) return fromAllMain;

    const fromAllGemini = allWcs.find(wc => String(wc.getURL?.() || '').startsWith('https://gemini.google.com/'));
    if (fromAllGemini) return fromAllGemini;

    return childWcs.find(wc => wc.getType?.() !== 'devtools' && !isInternalOverlayUrl(wc.getURL?.())) || null;
  }

  function openDevTools(targetWc) {
    const emit = getEmit();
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
    const emit = getEmit();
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
    const emit = getEmit();
    if (getQuitting() || !emit) return false;
    const setting = getSetting();
    const minimizeToTray = typeof deps.getCloseToTraySetting === 'function'
      ? deps.getCloseToTraySetting() !== false
      : (typeof setting === 'function' ? setting('closeToTray', true) !== false : true);
    if (!minimizeToTray) {
      event?.preventDefault?.();
      if (typeof deps.onQuitRequested === 'function') {
        deps.onQuitRequested();
      } else {
        emit({cmd: 'QUIT'});
      }
      return true;
    }
    const tray = getTray();
    if (!tray || tray.isDestroyed()) return false;
    event?.preventDefault?.();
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
    const rawBtwW = Math.max(0, Math.round(Number(getBtwDrawerWidth(width)) || 0));
    const btwWidth = rawBtwW > 0 && rawBtwW < width ? rawBtwW : 0;
    const mainWidth = Math.max(0, width - btwWidth);
    return {
      topBar: {x: 0, y: 0, width, height: topBarActualHeight},
      backBar: {x: 0, y: topBarActualHeight, width: mainWidth, height: Math.min(Math.max(0, height - topBarActualHeight), extra)},
      content: {x: 0, y: contentY, width: mainWidth, height: Math.max(0, height - contentY)},
      btw: {x: mainWidth, y: topBarActualHeight, width: btwWidth, height: Math.max(0, height - topBarActualHeight)},
    };
  }

  const windowBoundsState = new WeakMap();
  const mainBoundsTracked = new WeakSet();
  const minichatBoundsTracked = new WeakSet();

  // Chromium's native backgroundThrottling handles hidden/occluded windows safely;
  // custom rAF/CSS blur throttling broke Angular NgZone and foreground animations.
  function attachWindowRenderThrottle() {
    return false;
  }

  // --- Wayland/X11 Window Bounds, Show/Hide/Toggle & MiniChat Tracking ---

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
    if (typeof deps.onMainWindowTracked === 'function') {
      try { deps.onMainWindowTracked(win); } catch {}
    } else {
      try { require('./linux-whats-new.cjs').trackMainWindow(win); } catch {}
    }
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

  function focusWebContentsIfWindowFocused(win, target) {
    if (!win || win.isDestroyed?.()) return false;
    if (typeof win.isVisible === 'function' && !win.isVisible()) return false;
    if (typeof win.isMinimized === 'function' && win.isMinimized()) return false;
    if (typeof win.isFocused === 'function' && !win.isFocused()) return false;
    const wc = target && typeof target.focus === 'function' ? target : target?.webContents;
    if (!wc || wc.isDestroyed?.()) return false;
    if (typeof wc.isFocused === 'function' && wc.isFocused()) return false;
    wc.focus();
    return true;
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
  let creatingUsageWindowCount = 0;
  let usageWebContentsGuardRegistered = false;

  function markInternalUsageWebContents(wc) {
    if (!wc || typeof wc !== 'object') return false;
    activeUsageWebContents.add(wc);
    try {
      if (wc.__geminiInternalUsageWindow !== true) {
        Object.defineProperty(wc, '__geminiInternalUsageWindow', {
          value: true,
          configurable: true,
          writable: false,
          enumerable: false,
        });
      }
    } catch {
      try { wc.__geminiInternalUsageWindow = true; } catch {}
    }
    return true;
  }

  function isInternalUsageWebContents(wc) {
    if (!wc || typeof wc !== 'object') return false;
    return Boolean(activeUsageWebContents.has(wc) || wc.__geminiInternalUsageWindow === true);
  }

  function ensureUsageWebContentsGuard() {
    if (usageWebContentsGuardRegistered) return;
    const onWebContentsCreated = (_ev, wc) => {
      if (creatingUsageWindowCount > 0 && wc) {
        markInternalUsageWebContents(wc);
      }
    };
    if (typeof app?.prependListener === 'function') {
      usageWebContentsGuardRegistered = true;
      app.prependListener('web-contents-created', onWebContentsCreated);
    } else if (typeof app?.on === 'function') {
      usageWebContentsGuardRegistered = true;
      app.on('web-contents-created', onWebContentsCreated);
    }
  }

  function isInternalUsageWindow(win) {
    return Boolean(creatingUsageWindowCount > 0 || (win && activeUsageWindows.has(win)));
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

  const USAGE_BLOCKED_RESOURCE_TYPES = new Set(['image', 'font', 'media']);
  const usageBlockedBySession = new Map(); // session -> Set<webContentsId>

  function attachUsageRequestFilter(wc) {
    const sess = wc?.session;
    const wcId = wc?.id;
    if (!sess?.webRequest || typeof sess.webRequest.onBeforeRequest !== 'function' || typeof wcId !== 'number') {
      return () => {};
    }
    let idSet = usageBlockedBySession.get(sess);
    if (!idSet) {
      idSet = new Set();
      usageBlockedBySession.set(sess, idSet);
      try {
        sess.webRequest.onBeforeRequest({urls: ['*://*/*']}, (details, callback) => {
          const cancel = Boolean(
            idSet.has(details?.webContentsId) &&
            USAGE_BLOCKED_RESOURCE_TYPES.has(details?.resourceType)
          );
          callback({cancel});
        });
      } catch {
        usageBlockedBySession.delete(sess);
        return () => {};
      }
    }
    idSet.add(wcId);
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      idSet.delete(wcId);
      if (idSet.size === 0 && usageBlockedBySession.get(sess) === idSet) {
        usageBlockedBySession.delete(sess);
        try {
          sess.webRequest.onBeforeRequest(null);
        } catch {}
      }
    };
  }

  async function fetchUsageFromHiddenWindow(accountPrefix) {
    if (getQuitting() || typeof BrowserWindow !== 'function') {
      throw new Error('BrowserWindow unavailable');
    }
    const usageUrl = `https://gemini.google.com${accountPrefix || ''}/usage`;
    return new Promise((resolve, reject) => {
      let settled = false;
      let pollTimer = null;
      let timeoutTimer = null;
      let win = null;
      let detachRequestFilter = null;

      const cleanup = () => {
        if (pollTimer) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (detachRequestFilter) {
          try { detachRequestFilter(); } catch {}
          detachRequestFilter = null;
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

      ensureUsageWebContentsGuard();
      try {
        creatingUsageWindowCount += 1;
        try {
          win = new BrowserWindow({
            show: false,
            width: 480,
            height: 360,
            skipTaskbar: true,
            focusable: false,
            paintWhenInitiallyHidden: false,
            webPreferences: {
              nodeIntegration: false,
              contextIsolation: true,
              sandbox: true,
              backgroundThrottling: false,
            },
          });
          activeUsageWindows.add(win);
          if (win.webContents) {
            markInternalUsageWebContents(win.webContents);
          }
        } finally {
          creatingUsageWindowCount = Math.max(0, creatingUsageWindowCount - 1);
        }
      } catch (err) {
        finishErr(err);
        return;
      }

      const wc = win.webContents;
      markInternalUsageWebContents(wc);
      detachRequestFilter = attachUsageRequestFilter(wc);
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
    if (wc.getType?.() === 'devtools' || isInternalUsageWebContents(wc)) return false;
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
    if (wc.getType?.() === 'devtools' || isInternalUsageWebContents(wc)) return false;

    const key = String(input.key || '');
    const code = String(input.code || '');
    const mod = Boolean(input.control || input.meta);
    const alt = Boolean(input.alt);
    const shift = Boolean(input.shift);

    // DevTools keyboard shortcuts (F12 or Ctrl/Cmd+Shift+I) when DevTools menu is enabled
    if (!input.isAutoRepeat) {
      const isF12 = key === 'F12' && !mod && !alt && !shift;
      const isInspectCombo = mod && shift && !alt && key.toLowerCase() === 'i';
      if ((isF12 || isInspectCombo) && isDevToolsMenuEnabled()) {
        return openDevTools(wc);
      }
    }

    // BTW side-question drawer toggle shortcut (Alt+B)
    if (!input.isAutoRepeat && alt && !mod && !shift && key.toLowerCase() === 'b' && !isInternalOverlayUrl(String(wc.getURL?.() || ''))) {
      if (onToggleBtw) {
        onToggleBtw({senderUrl: String(wc.getURL?.() || '')});
        return true;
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
    ensureUsageWebContentsGuard();
    const syncWc = wc => {
      const {zoomFactor} = getUiZoomState();
      applyUiZoomToWebContents(wc, zoomFactor);
    };
    app.on?.('web-contents-created', (_ev, wc) => {
      if (!wc || wc.isDestroyed?.()) return;
      if (creatingUsageWindowCount > 0) {
        markInternalUsageWebContents(wc);
        return;
      }
      if (isInternalUsageWebContents(wc)) return;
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
        if (wc.getType?.() === 'devtools' || isInternalUsageWebContents(wc)) continue;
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
        const us = typeof deps.getUserscripts === 'function'
          ? deps.getUserscripts()
          : require('./linux-userscripts.cjs');
        const cfg = us?.getConfig?.();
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

  return {
    // Window & tray helpers
    mainWindow,
    isMainWindowFocused,
    isGeminiMainPageUrl,
    isInternalOverlayUrl,
    findMainWebContents,
    openDevTools,
    reloadMainWindow,
    attachMinichatContextMenu,
    closeToTray,
    computeLayoutBounds,
    attachWindowRenderThrottle,
    isWaylandSession,
    isValidBounds,
    boundsCloseEnough,
    isNormalWindow,
    getBoundsState,
    clearRestoreTimer,
    wrapSetBounds,
    trackMainWindowBounds,
    hideMainWindow,
    applyWaylandMainBounds,
    showMainWindow,
    toggleMainWindow,
    focusWebContentsIfWindowFocused,
    syncMinichatMouseEvents,
    trackMinichatBounds,

    // Hidden /usage quota reader
    markInternalUsageWebContents,
    isInternalUsageWebContents,
    ensureUsageWebContentsGuard,
    isInternalUsageWindow,
    destroyActiveUsageWindows,
    resolveUsageAccountPrefix,
    sanitizeShortText,
    parseUsageCardText,
    normalizeUsageSnapshot,
    readUsageDiskCache,
    writeUsageDiskCache,
    getCachedUsageSnapshot,
    reportUsageSnapshot,
    fetchUsageFromHiddenWindow,
    getUsageSnapshot,
    _parseUsageCardText: parseUsageCardText,
    _normalizeUsageSnapshot: normalizeUsageSnapshot,
    _resolveUsageAccountPrefix: resolveUsageAccountPrefix,

    // UI zoom & shortcut handling
    normalizeUiZoomFactor,
    loadSavedUiZoomFactor,
    getUiZoomState,
    applyUiZoomToWebContents,
    applyUiZoomToAll,
    setUiZoomFactor,
    stepUiZoomFactor,
    handleWebContentsShortcutInput,
    initUiZoom,

    // Default model state
    normalizeDefaultModelName,
    normalizeKnownModelsList,
    loadDefaultModelData,
    saveDefaultModelData,
    getDefaultModelState,
    broadcastDefaultModelChanged,
    setDefaultModel,
    reportKnownModels,
  };
}

module.exports = {createWindowManager};
