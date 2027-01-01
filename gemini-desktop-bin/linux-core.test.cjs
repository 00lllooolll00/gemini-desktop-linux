// SPDX-License-Identifier: MIT
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const REPO_TMP_ROOT = path.join(__dirname, '..', '.tmp');

function makeTempDir(t, prefix) {
  fs.mkdirSync(REPO_TMP_ROOT, {recursive: true});
  const dir = fs.mkdtempSync(path.join(REPO_TMP_ROOT, prefix));
  t.after(() => {
    try { fs.rmSync(dir, {recursive: true, force: true}); } catch {}
  });
  return dir;
}

function loadLinuxWithMocks(t, {extraEnv = {}, electronOverrides = {}, nativeAddon = null} = {}) {
  const linuxPath = path.join(__dirname, 'linux.cjs');
  const nativePath = path.join(__dirname, 'gemini_native.node');
  const origLoad = Module._load;
  const savedEnv = {};

  for (const k of Object.keys(extraEnv)) {
    savedEnv[k] = process.env[k];
    if (extraEnv[k] === undefined) delete process.env[k];
    else process.env[k] = extraEnv[k];
  }

  const appEmitter = new EventEmitter();
  appEmitter.setDesktopName = () => {};
  appEmitter.commandLine = {
    getSwitchValue: () => '',
    appendSwitch: () => {},
    hasSwitch: () => false,
  };
  appEmitter.setPath = () => {};
  appEmitter.getPath = name => path.join(REPO_TMP_ROOT, `mock-${name}`);
  appEmitter.getLocale = () => 'en-US';
  appEmitter.isReady = () => true;
  appEmitter.whenReady = async () => {};

  const mockTrayInstances = [];
  class MockTray extends EventEmitter {
    constructor(icon) {
      super();
      this.icon = icon;
      this.destroyed = false;
      this.menu = null;
      mockTrayInstances.push(this);
    }
    setToolTip(tip) { this.tooltip = tip; }
    setContextMenu(menu) { this.menu = menu; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }

  const mockElectron = {
    app: appEmitter,
    BaseWindow: {getAllWindows: () => []},
    Menu: {buildFromTemplate: tpl => ({template: tpl, popup() {}})},
    Tray: MockTray,
    clipboard: {writeText: () => {}},
    desktopCapturer: {getSources: async () => []},
    globalShortcut: {
      register: () => true,
      unregister() {},
      unregisterAll() {},
      isRegistered: () => false,
    },
    nativeImage: {createFromPath: () => ({resize: () => ({})})},
    Notification: class MockNotification {
      static isSupported() { return true; }
      constructor(opts) { this.opts = opts; }
      show() {}
    },
    screen: {getAllDisplays: () => []},
    shell: {},
    dialog: {},
    webContents: {getAllWebContents: () => []},
    ...electronOverrides,
  };

  if (electronOverrides.app) {
    mockElectron.app = Object.assign(appEmitter, electronOverrides.app);
  }

  delete require.cache[linuxPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    if (nativeAddon !== null && (request === './gemini_native.node' || request === nativePath)) {
      if (nativeAddon instanceof Error) throw nativeAddon;
      return nativeAddon;
    }
    return origLoad.call(this, request, parent, isMain);
  };

  let mod;
  try {
    mod = require(linuxPath);
  } catch (err) {
    Module._load = origLoad;
    throw err;
  } finally {
    if (nativeAddon === null) {
      Module._load = origLoad;
    }
  }

  t.after(() => {
    Module._load = origLoad;
    try { mod.stop?.(); } catch {}
    delete require.cache[linuxPath];
    for (const k of Object.keys(extraEnv)) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  return {linux: mod, mockElectron, appEmitter, mockTrayInstances};
}

test('resolveAutostartExec honors sanitized GEMINI_DESKTOP_EXEC and non-FHS fallback', t => {
  const {linux} = loadLinuxWithMocks(t);

  assert.equal(
    linux.resolveAutostartExec('  /nix/store/abc/bin/gemini-desktop\n', () => true),
    '/nix/store/abc/bin/gemini-desktop',
  );
  assert.equal(
    linux.resolveAutostartExec('/opt/gemini\nExec=evil', () => true),
    '/usr/bin/gemini-desktop',
  );
  assert.equal(
    linux.resolveAutostartExec('/opt/gemini\rExec=evil', () => false),
    'gemini-desktop',
  );
  assert.equal(
    linux.resolveAutostartExec('   \r\n  ', () => true),
    '/usr/bin/gemini-desktop',
  );
  assert.equal(
    linux.resolveAutostartExec('', () => false),
    'gemini-desktop',
  );
  assert.equal(
    linux.resolveAutostartExec(undefined, p => p === '/usr/bin/gemini-desktop'),
    '/usr/bin/gemini-desktop',
  );
});

test('setAutostart writes desktop entry with GEMINI_DESKTOP_EXEC and removes it on disable', t => {
  const xdgConfig = makeTempDir(t, 'test-autostart-');
  const {linux} = loadLinuxWithMocks(t, {
    extraEnv: {
      XDG_CONFIG_HOME: xdgConfig,
      GEMINI_DESKTOP_EXEC: '  /run/current-system/sw/bin/gemini-desktop  ',
    },
  });

  assert.equal(linux.setAutostart(true), true);
  assert.equal(linux.autostartStatus(), true);
  const desktopPath = path.join(xdgConfig, 'autostart', 'com.google.Gemini.desktop');
  const content = fs.readFileSync(desktopPath, 'utf8');
  assert.match(content, /^Exec=\/run\/current-system\/sw\/bin\/gemini-desktop --hide$/m);
  assert.match(content, /^TryExec=\/run\/current-system\/sw\/bin\/gemini-desktop$/m);

  assert.equal(linux.setAutostart(false), true);
  assert.equal(linux.autostartStatus(), false);
  assert.equal(fs.existsSync(desktopPath), false);
});

function loadAuthWithMocks(t, {electronMock = null} = {}) {
  const authPath = path.join(__dirname, 'linux-auth.cjs');
  const origLoad = Module._load;

  delete require.cache[authPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') {
      if (electronMock === null) {
        const err = new Error('Cannot find module electron');
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      return electronMock;
    }
    return origLoad.call(this, request, parent, isMain);
  };

  let auth;
  try {
    auth = require(authPath);
  } finally {
    // Keep patched _load active only while test calls lazy getElectron()
  }

  t.after(() => {
    Module._load = origLoad;
    delete require.cache[authPath];
  });

  return auth;
}

test('fetchWithTimeout uses electron.net.fetch with credentials: omit when ready', async t => {
  const calls = [];
  const auth = loadAuthWithMocks(t, {
    electronMock: {
      app: {isReady: () => true, whenReady: async () => {}},
      net: {
        async fetch(url, opts) {
          calls.push({url, opts});
          return {ok: true, status: 200, text: async () => 'ok'};
        },
      },
    },
  });

  const resp = await auth.fetchWithTimeout('https://example.test/token', {method: 'POST'}, 500);
  assert.equal(resp.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example.test/token');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.credentials, 'omit');
  assert.ok(calls[0].opts.signal instanceof AbortSignal);
  assert.equal(calls[0].opts.signal.aborted, false);
});

test('fetchWithTimeout awaits app.whenReady() before starting the request timeout timer', async t => {
  let ready = false;
  const calls = [];
  const auth = loadAuthWithMocks(t, {
    electronMock: {
      app: {
        isReady: () => ready,
        whenReady: () => new Promise(resolve => {
          setTimeout(() => {
            ready = true;
            resolve();
          }, 70);
        }),
      },
      net: {
        fetch(url, opts) {
          calls.push({url, opts});
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve({ok: true, status: 200}), 50);
            opts.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            }, {once: true});
          });
        },
      },
    },
  });

  // Total time ~120ms > 90ms timeoutMs, so this only passes if timeout starts AFTER whenReady()
  const resp = await auth.fetchWithTimeout('https://example.test/ready', {}, 90);
  assert.equal(resp.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.credentials, 'omit');
});

test('fetchWithTimeout aborts electron.net.fetch when request exceeds timeoutMs', async t => {
  let aborted = false;
  const auth = loadAuthWithMocks(t, {
    electronMock: {
      app: {isReady: () => true, whenReady: async () => {}},
      net: {
        fetch(_url, opts) {
          return new Promise((_resolve, reject) => {
            opts.signal.addEventListener('abort', () => {
              aborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            }, {once: true});
          });
        },
      },
    },
  });

  await assert.rejects(
    () => auth.fetchWithTimeout('https://example.test/slow', {}, 40),
    err => err && err.name === 'AbortError',
  );
  assert.equal(aborted, true);
});

test('fetchWithTimeout bounds hanging whenReady() and falls back to global fetch', async t => {
  const origFetch = globalThis.fetch;
  const globalCalls = [];
  globalThis.fetch = async (url, opts) => {
    globalCalls.push({url, opts});
    return {ok: true, status: 200};
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const auth = loadAuthWithMocks(t, {
    electronMock: {
      app: {
        isReady: () => false,
        whenReady: () => new Promise(() => {}),
      },
      net: {
        fetch: async () => { throw new Error('should not call net.fetch while not ready'); },
      },
    },
  });

  const resp = await auth.fetchWithTimeout('https://example.test/hang-ready', {method: 'GET'}, 40);
  assert.equal(resp.ok, true);
  assert.equal(globalCalls.length, 1);
  assert.equal(globalCalls[0].url, 'https://example.test/hang-ready');
  assert.ok(globalCalls[0].opts.signal instanceof AbortSignal);
});

test('fetchWithTimeout falls back to global fetch outside Electron and enforces timeout', async t => {
  const origFetch = globalThis.fetch;
  const globalCalls = [];
  globalThis.fetch = (url, opts) => {
    globalCalls.push({url, opts});
    if (url.endsWith('/ok')) {
      return Promise.resolve({ok: true, status: 200});
    }
    return new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      }, {once: true});
    });
  };
  t.after(() => { globalThis.fetch = origFetch; });

  const auth = loadAuthWithMocks(t, {electronMock: null});

  const okResp = await auth.fetchWithTimeout('https://example.test/ok', {method: 'GET'}, 200);
  assert.equal(okResp.ok, true);
  assert.equal(globalCalls.length, 1);
  assert.equal(globalCalls[0].opts.credentials, undefined);

  await assert.rejects(
    () => auth.fetchWithTimeout('https://example.test/timeout', {}, 35),
    err => err && err.name === 'AbortError',
  );
});

test('linux.cjs delegates OAuth refresh and connector auth status to linux-auth.cjs via electron.net.fetch', async t => {
  const xdgConfig = makeTempDir(t, 'test-proxy-refresh-');
  const authDir = path.join(xdgConfig, 'gemini-desktop');
  fs.mkdirSync(authDir, {recursive: true});
  const requiredScopes = [
    'openid',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/assistant',
    'https://www.googleapis.com/auth/experimentsandconfigs',
    'https://www.googleapis.com/auth/cclog',
    'https://www.googleapis.com/auth/supportcontent',
    'https://www.googleapis.com/auth/drive',
  ];
  fs.writeFileSync(path.join(authDir, 'accounts.json'), JSON.stringify({
    version: 1,
    activeUserAlias: 'user1',
    accounts: [{
      userAlias: 'user1',
      credentialContext: 1,
      gaiaId: 'gaia-delegate-1',
      email: 'user@example.test',
      refreshToken: 'rt-test',
      accessToken: '',
      accessTokenExpirationTimeMs: 0,
      hasSigninCookies: false,
      signinCookiesExpirationTimeMs: 0,
      scopes: requiredScopes,
    }],
  }));

  const netCalls = [];
  const origLoad = Module._load;
  const authPath = path.join(__dirname, 'linux-auth.cjs');
  const linuxPath = path.join(__dirname, 'linux.cjs');

  const mockElectron = {
    app: Object.assign(new EventEmitter(), {
      setDesktopName() {},
      commandLine: {getSwitchValue: () => '', appendSwitch() {}, hasSwitch: () => false},
      setPath() {},
      getPath: name => path.join(REPO_TMP_ROOT, `mock-${name}`),
      getLocale: () => 'en-US',
      isReady: () => true,
      whenReady: async () => {},
    }),
    net: {
      async fetch(url, opts) {
        netCalls.push({url, opts});
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            access_token: 'new-token',
            expires_in: 3600,
            scope: requiredScopes.join(' '),
          }),
        };
      },
    },
    BaseWindow: {getAllWindows: () => []},
    Menu: {buildFromTemplate: () => ({popup() {}})},
    Tray: class {},
    clipboard: {writeText() {}},
    desktopCapturer: {getSources: async () => []},
    globalShortcut: {register: () => true, unregister() {}, unregisterAll() {}, isRegistered: () => false},
    nativeImage: {createFromPath: () => ({resize: () => ({})})},
    screen: {getAllDisplays: () => []},
    shell: {},
    dialog: {},
    webContents: {getAllWebContents: () => []},
  };

  const savedXdg = process.env.XDG_CONFIG_HOME;
  const savedAccessToken = process.env.GEMINI_ACCESS_TOKEN;
  const savedDisableNative = process.env.GEMINI_DISABLE_NATIVE_SIGN_IN;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.GEMINI_DISABLE_NATIVE_SIGN_IN = '1';
  delete process.env.GEMINI_ACCESS_TOKEN;

  delete require.cache[authPath];
  delete require.cache[linuxPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    return origLoad.call(this, request, parent, isMain);
  };

  t.after(() => {
    Module._load = origLoad;
    delete require.cache[authPath];
    delete require.cache[linuxPath];
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    if (savedAccessToken === undefined) delete process.env.GEMINI_ACCESS_TOKEN;
    else process.env.GEMINI_ACCESS_TOKEN = savedAccessToken;
    if (savedDisableNative === undefined) delete process.env.GEMINI_DISABLE_NATIVE_SIGN_IN;
    else process.env.GEMINI_DISABLE_NATIVE_SIGN_IN = savedDisableNative;
  });

  const linux = require(linuxPath);
  const auth = require(authPath);
  const pushedTokens = [];
  const clearedAccounts = [];
  let tokenRequestHandler = null;
  let authed = false;

  linux.initConnectorAuth({
    setToken(tok, exp, acctKey) {
      pushedTokens.push({tok, exp, acctKey});
      authed = Boolean(tok);
    },
    clearAccount(acctKey) {
      clearedAccounts.push(acctKey);
      authed = false;
    },
    onTokenRequest(cb) { tokenRequestHandler = cb; },
    isAuthenticated: () => authed,
    onAuthChanged() {},
  });

  assert.equal(typeof tokenRequestHandler, 'function');
  const ok = await linux.refreshConnectorToken(true);
  assert.equal(ok, true);
  assert.equal(netCalls.length, 1);
  assert.equal(netCalls[0].url, 'https://www.googleapis.com/oauth2/v4/token');
  assert.equal(netCalls[0].opts.credentials, 'omit');
  assert.ok(netCalls[0].opts.signal instanceof AbortSignal);

  const activeKey = auth.getActiveAccountKey();
  assert.match(activeKey, /^[0-9a-f]{64}$/);
  assert.ok(pushedTokens.some(p => p.tok === 'new-token' && p.acctKey === activeKey));
  assert.equal(linux.hasConnectorAuth(), true);
  assert.deepEqual(linux.connectorAuthStatus(), {authorized: true, email: 'user@example.test'});
  const fields = linux.connectorAuthFields();
  assert.equal(fields.tasksAuthorized, true);
  assert.equal(fields.tasksAccountEmail, 'user@example.test');
  assert.equal(fields.tasksNativeSignIn, undefined);

  // Clearing auth in non-native mode clears active account & notifies connector hooks
  linux.clearConnectorAuth();
  assert.deepEqual(clearedAccounts, [activeKey]);
  assert.equal(auth.getActiveAccountKey(), '');
  assert.equal(linux.hasConnectorAuth(), false);
});

test('sanitizeDownloadFilename strips path traversal, control chars, invalid chars, and clamps UTF-8 length', t => {
  const {linux} = loadLinuxWithMocks(t);

  assert.equal(linux.sanitizeDownloadFilename(''), 'download');
  assert.equal(linux.sanitizeDownloadFilename('.'), 'download');
  assert.equal(linux.sanitizeDownloadFilename('..'), 'download');
  assert.equal(linux.sanitizeDownloadFilename('   ...   '), 'download');
  assert.equal(linux.sanitizeDownloadFilename('../../../etc/passwd'), 'passwd');
  assert.equal(linux.sanitizeDownloadFilename('C:\\Users\\alice\\Gemini_Image.webp'), 'Gemini_Image.webp');
  assert.equal(linux.sanitizeDownloadFilename('bad\x00name\nwith:chars?.png'), 'badnamewith_chars_.png');

  const longAscii = `${'a'.repeat(300)}.png`;
  const cleanAscii = linux.sanitizeDownloadFilename(longAscii);
  assert.ok(Buffer.byteLength(cleanAscii, 'utf8') <= 240);
  assert.ok(cleanAscii.endsWith('.png'));

  const longUtf8 = `${'图'.repeat(100)}.webp`;
  const cleanUtf8 = linux.sanitizeDownloadFilename(longUtf8);
  assert.ok(Buffer.byteLength(cleanUtf8, 'utf8') <= 240);
  assert.ok(cleanUtf8.endsWith('.webp'));
});

test('resolveUniqueDownloadPath deduplicates existing files and broken symlinks', t => {
  const dir = makeTempDir(t, 'test-dl-dedup-');
  const {linux} = loadLinuxWithMocks(t);

  const first = linux.resolveUniqueDownloadPath(dir, 'image.png');
  assert.equal(first, path.join(dir, 'image.png'));

  fs.writeFileSync(first, '1');
  const second = linux.resolveUniqueDownloadPath(dir, 'image.png');
  assert.equal(second, path.join(dir, 'image_1.png'));

  // Broken symlink at image_1.png must also be avoided
  fs.symlinkSync(path.join(dir, 'missing-target'), second);
  const third = linux.resolveUniqueDownloadPath(dir, 'image.png');
  assert.equal(third, path.join(dir, 'image_2.png'));
});

test('handleWillDownload creates downloads dir, calls setSavePath synchronously, and notifies only on real failure', t => {
  const baseDir = makeTempDir(t, 'test-will-dl-');
  const downloadsDir = path.join(baseDir, 'nested', 'Downloads');
  const shownNotifications = [];

  class TrackingNotification {
    static isSupported() { return true; }
    constructor(opts) { this.opts = opts; }
    show() { shownNotifications.push(this.opts); }
  }

  const {linux} = loadLinuxWithMocks(t, {
    electronOverrides: {
      app: {getPath: name => (name === 'downloads' ? downloadsDir : baseDir)},
      Notification: TrackingNotification,
    },
  });

  const makeItem = (filename, url = 'blob:null/12345678-1234-1234-1234-1234567890ab') => {
    const item = new EventEmitter();
    let savedPath = '';
    item.setSavePathCalls = [];
    item.cancelled = false;
    item.getURL = () => url;
    item.getFilename = () => filename;
    item.setSavePath = p => {
      savedPath = p;
      item.setSavePathCalls.push(p);
    };
    item.getSavePath = () => savedPath;
    item.cancel = () => { item.cancelled = true; };
    return item;
  };

  const logs = {info: [], warn: []};
  const logger = {
    info: (...args) => logs.info.push(args),
    warn: (...args) => logs.warn.push(args),
  };

  // 1. Directory does not exist yet -> created synchronously, setSavePath called synchronously
  assert.equal(fs.existsSync(downloadsDir), false);
  const item1 = makeItem('generated.webp');
  const savePath1 = linux.handleWillDownload({}, item1, {log: logger, formatUrl: u => u});
  assert.equal(fs.existsSync(downloadsDir), true);
  assert.equal(savePath1, path.join(downloadsDir, 'generated.webp'));
  assert.deepEqual(item1.setSavePathCalls, [savePath1]);

  // Simulate completed download -> no failure notification
  fs.writeFileSync(savePath1, 'img-bytes');
  item1.emit('done', {}, 'completed');
  assert.equal(shownNotifications.length, 0);

  // 2. Second download with same filename -> deduplicated to generated_1.webp; cancelled -> no notification
  const item2 = makeItem('generated.webp');
  const savePath2 = linux.handleWillDownload({}, item2, {log: logger});
  assert.equal(savePath2, path.join(downloadsDir, 'generated_1.webp'));
  assert.deepEqual(item2.setSavePathCalls, [savePath2]);
  item2.emit('done', {}, 'cancelled');
  assert.equal(shownNotifications.length, 0);

  // 3. Interrupted failure -> warns and shows desktop notification
  const item3 = makeItem('broken.png');
  linux.handleWillDownload({}, item3, {log: logger});
  item3.emit('done', {}, 'interrupted');
  assert.equal(shownNotifications.length, 1);
  assert.equal(shownNotifications[0].title, 'Download failed');
  assert.match(shownNotifications[0].body, /broken\.png/);
  assert.match(shownNotifications[0].body, /interrupted/);
  assert.ok(logs.warn.some(args => args.join(' ').includes('Download failed')));
});

test('closeToTray hides when enabled, emits QUIT when disabled, and returns false while quitting', t => {
  const xdgConfig = makeTempDir(t, 'test-close-to-tray-');
  const {linux, appEmitter, mockTrayInstances} = loadLinuxWithMocks(t, {
    extraEnv: {XDG_CONFIG_HOME: xdgConfig},
  });

  const events = [];
  const settings = {openAtLogin: false};
  const getSetting = (key, def) => (Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : def);
  linux.start(msg => events.push(msg), getSetting, k => k);
  events.length = 0;

  const makeCloseEvent = () => {
    const ev = {prevented: false, preventDefault() { this.prevented = true; }};
    return ev;
  };

  // Default (unset) -> closeToTray defaults to true -> HIDE
  const evDefault = makeCloseEvent();
  assert.equal(linux.closeToTray(evDefault), true);
  assert.equal(evDefault.prevented, true);
  assert.deepEqual(events, [{cmd: 'HIDE'}]);

  // Explicit closeToTray = true -> HIDE
  events.length = 0;
  settings.closeToTray = true;
  const evTrue = makeCloseEvent();
  assert.equal(linux.closeToTray(evTrue), true);
  assert.equal(evTrue.prevented, true);
  assert.deepEqual(events, [{cmd: 'HIDE'}]);

  // Explicit closeToTray = false -> emits QUIT (critical so upstream MiniChat / !rw && EP() do not block exit)
  events.length = 0;
  settings.closeToTray = false;
  const evFalse = makeCloseEvent();
  assert.equal(linux.closeToTray(evFalse), true);
  assert.equal(evFalse.prevented, true);
  assert.deepEqual(events, [{cmd: 'QUIT'}]);

  // Even when tray is destroyed, closeToTray = false still emits QUIT
  events.length = 0;
  mockTrayInstances[0].destroy();
  const evFalseNoTray = makeCloseEvent();
  assert.equal(linux.closeToTray(evFalseNoTray), true);
  assert.equal(evFalseNoTray.prevented, true);
  assert.deepEqual(events, [{cmd: 'QUIT'}]);

  // When closeToTray = true and tray is destroyed -> returns false
  events.length = 0;
  settings.closeToTray = true;
  const evTrueNoTray = makeCloseEvent();
  assert.equal(linux.closeToTray(evTrueNoTray), false);
  assert.equal(evTrueNoTray.prevented, false);
  assert.deepEqual(events, []);

  // Once app emits before-quit -> quitting=true -> returns false without preventing close
  events.length = 0;
  settings.closeToTray = false;
  appEmitter.emit('before-quit');
  const evQuitting = makeCloseEvent();
  assert.equal(linux.closeToTray(evQuitting), false);
  assert.equal(evQuitting.prevented, false);
  assert.deepEqual(events, []);
});

test('settingsMessages exposes localized close-to-tray strings for all supported locales', t => {
  for (const locale of ['en-US', 'zh-CN', 'zh-TW', 'ja-JP', 'ko-KR']) {
    const {linux} = loadLinuxWithMocks(t, {
      electronOverrides: {app: {getLocale: () => locale}},
    });
    const msgs = linux.settingsMessages();
    assert.ok(typeof msgs.linux_close_to_tray_label === 'string' && msgs.linux_close_to_tray_label.length > 0, locale);
    assert.ok(typeof msgs.linux_close_to_tray_desc === 'string' && msgs.linux_close_to_tray_desc.length > 0, locale);
  }
});

test('registerStcShortcut honors speakToWindowEnabled setting and GEMINI_ENABLE_SPEAK_TO_WINDOW overrides', t => {
  const makeMockShortcut = () => {
    const callbacks = new Map();
    const registered = [];
    const unregistered = [];
    return {
      callbacks,
      registered,
      unregistered,
      api: {
        register(accel, cb) {
          registered.push(accel);
          callbacks.set(accel, cb);
          return true;
        },
        unregister(accel) {
          unregistered.push(accel);
          callbacks.delete(accel);
        },
        unregisterAll() { callbacks.clear(); },
        isRegistered: accel => callbacks.has(accel),
      },
    };
  };

  // 1. Env unset + speakToWindowEnabled=true -> registers Alt+Shift+D and reacts to CONFIG_CHANGED toggle
  {
    const xdgConfig = makeTempDir(t, 'test-stc-setting-');
    const sc = makeMockShortcut();
    const {linux} = loadLinuxWithMocks(t, {
      extraEnv: {
        XDG_CONFIG_HOME: xdgConfig,
        GEMINI_ENABLE_SPEAK_TO_WINDOW: undefined,
        WAYLAND_DISPLAY: 'wayland-0',
      },
      electronOverrides: {globalShortcut: sc.api},
    });
    const events = [];
    const settings = {openAtLogin: false, speakToWindowEnabled: true, stcShortcut: 'Alt+Shift+D'};
    const getSetting = (k, d) => (Object.prototype.hasOwnProperty.call(settings, k) ? settings[k] : d);

    linux.start(msg => events.push(msg), getSetting, k => k);
    assert.ok(sc.registered.includes('Alt+Shift+D'));
    assert.ok(events.some(e => e.cmd === 'HOTKEY_STATUS' && e.slot === 'stc' && e.registered === true));

    events.length = 0;
    sc.callbacks.get('Alt+Shift+D')?.();
    assert.deepEqual(events, [{cmd: 'STC_TRIGGER'}]);

    // Turning off via CONFIG_CHANGED unregisters
    settings.speakToWindowEnabled = false;
    linux.send({cmd: 'CONFIG_CHANGED', key: 'speakToWindowEnabled', value: false});
    assert.ok(sc.unregistered.includes('Alt+Shift+D'));
    assert.equal(sc.callbacks.has('Alt+Shift+D'), false);
  }

  // 2. GEMINI_ENABLE_SPEAK_TO_WINDOW=true overrides speakToWindowEnabled=false
  {
    const xdgConfig = makeTempDir(t, 'test-stc-env-true-');
    const sc = makeMockShortcut();
    const {linux} = loadLinuxWithMocks(t, {
      extraEnv: {
        XDG_CONFIG_HOME: xdgConfig,
        GEMINI_ENABLE_SPEAK_TO_WINDOW: 'true',
      },
      electronOverrides: {globalShortcut: sc.api},
    });
    const settings = {openAtLogin: false, speakToWindowEnabled: false, stcShortcut: 'Ctrl+Shift+D'};
    linux.start(() => {}, (k, d) => (Object.prototype.hasOwnProperty.call(settings, k) ? settings[k] : d), k => k);
    assert.ok(sc.registered.includes('Control+Shift+D'));
  }

  // 3. GEMINI_ENABLE_SPEAK_TO_WINDOW=false overrides speakToWindowEnabled=true
  {
    const xdgConfig = makeTempDir(t, 'test-stc-env-false-');
    const sc = makeMockShortcut();
    const {linux} = loadLinuxWithMocks(t, {
      extraEnv: {
        XDG_CONFIG_HOME: xdgConfig,
        GEMINI_ENABLE_SPEAK_TO_WINDOW: 'false',
      },
      electronOverrides: {globalShortcut: sc.api},
    });
    const settings = {openAtLogin: false, speakToWindowEnabled: true, stcShortcut: 'Alt+Shift+D'};
    linux.start(() => {}, (k, d) => (Object.prototype.hasOwnProperty.call(settings, k) ? settings[k] : d), k => k);
    assert.equal(sc.registered.includes('Alt+Shift+D'), false);
  }
});

test('writeStcFallbackClipboard prefers Wayland data-control native addon and falls back to electron.clipboard', async t => {
  await t.test('Wayland + native addon succeeds without calling Electron clipboard', async st => {
    const nativeWrites = [];
    const electronWrites = [];
    const {linux} = loadLinuxWithMocks(st, {
      extraEnv: {WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland'},
      electronOverrides: {clipboard: {writeText: txt => electronWrites.push(txt)}},
      nativeAddon: {
        writeClipboardTextExcluded(txt) {
          nativeWrites.push(txt);
          return {status: 'ok', sequence: 1};
        },
      },
    });
    const ok = await linux.writeStcFallbackClipboard('hello wayland');
    assert.equal(ok, true);
    assert.deepEqual(nativeWrites, ['hello wayland']);
    assert.deepEqual(electronWrites, []);
  });

  await t.test('Wayland + native addon returns failed -> falls back to Electron clipboard', async st => {
    const nativeWrites = [];
    const electronWrites = [];
    const {linux} = loadLinuxWithMocks(st, {
      extraEnv: {WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland'},
      electronOverrides: {clipboard: {writeText: txt => electronWrites.push(txt)}},
      nativeAddon: {
        writeClipboardTextExcluded(txt) {
          nativeWrites.push(txt);
          return {status: 'failed', sequence: 0};
        },
      },
    });
    const ok = await linux.writeStcFallbackClipboard('fallback text');
    assert.equal(ok, true);
    assert.deepEqual(nativeWrites, ['fallback text']);
    assert.deepEqual(electronWrites, ['fallback text']);
  });

  await t.test('Wayland + native addon throws -> falls back to Electron clipboard', async st => {
    const electronWrites = [];
    const {linux} = loadLinuxWithMocks(st, {
      extraEnv: {WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland'},
      electronOverrides: {clipboard: {writeText: txt => electronWrites.push(txt)}},
      nativeAddon: new Error('native addon load failure'),
    });
    const ok = await linux.writeStcFallbackClipboard('addon missing');
    assert.equal(ok, true);
    assert.deepEqual(electronWrites, ['addon missing']);
  });

  await t.test('X11 -> uses Electron clipboard directly without calling native data-control', async st => {
    const nativeWrites = [];
    const electronWrites = [];
    const {linux} = loadLinuxWithMocks(st, {
      extraEnv: {WAYLAND_DISPLAY: '', XDG_SESSION_TYPE: 'x11'},
      electronOverrides: {clipboard: {writeText: txt => electronWrites.push(txt)}},
      nativeAddon: {
        writeClipboardTextExcluded(txt) {
          nativeWrites.push(txt);
          return {status: 'ok', sequence: 1};
        },
      },
    });
    const ok = await linux.writeStcFallbackClipboard('hello x11');
    assert.equal(ok, true);
    assert.deepEqual(nativeWrites, []);
    assert.deepEqual(electronWrites, ['hello x11']);
  });
});

test('parseChromiumProxyString maps Chromium resolveProxy strings to Go-compatible proxy URLs', t => {
  const {linux} = loadLinuxWithMocks(t);
  assert.equal(linux.parseChromiumProxyString('DIRECT'), null);
  assert.equal(linux.parseChromiumProxyString('DIRECT; PROXY 127.0.0.1:7897'), null);
  assert.equal(linux.parseChromiumProxyString('PROXY 127.0.0.1:7897; DIRECT'), 'http://127.0.0.1:7897');
  assert.equal(linux.parseChromiumProxyString('HTTP [::1]:7897'), 'http://[::1]:7897');
  assert.equal(linux.parseChromiumProxyString('HTTPS proxy.example.com:8443'), 'https://proxy.example.com:8443');
  assert.equal(linux.parseChromiumProxyString('SOCKS5 127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(linux.parseChromiumProxyString('SOCKS 127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(linux.parseChromiumProxyString(''), null);
});

test('syncProxyEnvFromSystem propagates Chromium system proxy to env without overriding explicit vars', async t => {
  await t.test('populates proxy and default NO_PROXY when env has no proxy vars', async st => {
    const {linux} = loadLinuxWithMocks(st);
    const env = {};
    const url = await linux.syncProxyEnvFromSystem({
      env,
      resolveProxyFn: async () => 'PROXY 127.0.0.1:7897; DIRECT',
    });
    assert.equal(url, 'http://127.0.0.1:7897');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7897');
    assert.equal(env.https_proxy, 'http://127.0.0.1:7897');
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7897');
    assert.equal(env.http_proxy, 'http://127.0.0.1:7897');
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,::1');
    assert.equal(env.no_proxy, 'localhost,127.0.0.1,::1');
  });

  await t.test('preserves existing NO_PROXY when injecting resolved proxy', async st => {
    const {linux} = loadLinuxWithMocks(st);
    const env = {NO_PROXY: 'internal.local'};
    const url = await linux.syncProxyEnvFromSystem({
      env,
      resolveProxyFn: async () => 'SOCKS5 127.0.0.1:1080',
    });
    assert.equal(url, 'socks5://127.0.0.1:1080');
    assert.equal(env.HTTPS_PROXY, 'socks5://127.0.0.1:1080');
    assert.equal(env.NO_PROXY, 'internal.local');
    assert.equal(env.no_proxy, undefined);
  });

  await t.test('does not override explicit proxy env vars', async st => {
    const {linux} = loadLinuxWithMocks(st);
    let called = false;
    const env = {HTTPS_PROXY: 'http://127.0.0.1:8080'};
    const url = await linux.syncProxyEnvFromSystem({
      env,
      resolveProxyFn: async () => {
        called = true;
        return 'PROXY 127.0.0.1:7897';
      },
    });
    assert.equal(url, null);
    assert.equal(called, false);
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:8080');
  });

  await t.test('leaves env untouched on DIRECT or resolver error', async st => {
    const {linux} = loadLinuxWithMocks(st);
    const envDirect = {};
    assert.equal(await linux.syncProxyEnvFromSystem({env: envDirect, resolveProxyFn: async () => 'DIRECT'}), null);
    assert.deepEqual(envDirect, {});

    const envErr = {};
    assert.equal(await linux.syncProxyEnvFromSystem({
      env: envErr,
      resolveProxyFn: async () => { throw new Error('proxy query failed'); },
    }), null);
    assert.deepEqual(envErr, {});
  });
});

test('1.30.5 multi-account switch enters NEEDS_COOKIE_EXCHANGE and validates userAlias on completion', async t => {
  const xdgConfig = makeTempDir(t, 'test-auth-switch-');
  const authDir = path.join(xdgConfig, 'gemini-desktop');
  fs.mkdirSync(authDir, {recursive: true});
  const futureExp = Date.now() + 3600_000;
  const requiredScopes = [
    'openid',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/assistant',
    'https://www.googleapis.com/auth/experimentsandconfigs',
    'https://www.googleapis.com/auth/cclog',
    'https://www.googleapis.com/auth/supportcontent',
    'https://www.googleapis.com/auth/drive',
  ];
  fs.writeFileSync(path.join(authDir, 'accounts.json'), JSON.stringify({
    version: 1,
    activeUserAlias: 'user1',
    accounts: [
      {
        userAlias: 'user1',
        credentialContext: 1,
        gaiaId: 'gaia-1',
        email: 'one@example.test',
        refreshToken: 'rt-1',
        accessToken: 'at-1',
        accessTokenExpirationTimeMs: futureExp,
        hasSigninCookies: true,
        signinCookiesExpirationTimeMs: futureExp,
        scopes: requiredScopes,
      },
      {
        userAlias: 'user2',
        credentialContext: 1,
        gaiaId: 'gaia-2',
        email: 'two@example.test',
        refreshToken: 'rt-2',
        accessToken: 'at-2',
        accessTokenExpirationTimeMs: futureExp,
        hasSigninCookies: false,
        signinCookiesExpirationTimeMs: 0,
        scopes: requiredScopes,
      },
    ],
  }));

  const savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdgConfig;
  t.after(() => {
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
  });

  const auth = loadAuthWithMocks(t, {electronMock: null});
  await new Promise(resolve => auth.argoLib.initialize(() => resolve()));
  assert.equal(auth.argoLib.getRuntimeAuthInfo().signinStatus, auth.SigninStatus.SIGNIN_STATUS_SIGNED_IN);

  // Switching to an account with a valid accessToken but cleared cookies must require cookie exchange.
  assert.equal(auth.argoLib.setActiveAccount('user2'), true);
  assert.equal(auth.argoLib.getRuntimeAuthInfo().signinStatus, auth.SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE);

  // Completing cookie exchange for a stale userAlias must be ignored.
  auth.argoLib.reportCookieExchangeComplete(futureExp, 'user1');
  assert.equal(auth.argoLib.getRuntimeAuthInfo().signinStatus, auth.SigninStatus.SIGNIN_STATUS_NEEDS_COOKIE_EXCHANGE);

  // Completing cookie exchange for the active userAlias transitions back to SIGNED_IN.
  auth.argoLib.reportCookieExchangeComplete(futureExp, 'user2');
  assert.equal(auth.argoLib.getRuntimeAuthInfo().signinStatus, auth.SigninStatus.SIGNIN_STATUS_SIGNED_IN);
});

test('1.30.5 linux-patches.json preserves narrow settings sidebar width and wires CUA/Wayland fixes', () => {
  const rules = JSON.parse(fs.readFileSync(path.join(__dirname, 'linux-patches.json'), 'utf8'));
  const byId = new Map(rules.map(r => [r.id, r]));

  const narrowRule = byId.get('linux-narrow-settings-layout');
  assert.ok(narrowRule, 'missing linux-narrow-settings-layout');
  assert.match(narrowRule.fix, /@media \(max-width:560px\)\{.*\.sidebar\{width:100%;/);
  assert.doesNotMatch(narrowRule.fix, /max-width:760px/);

  assert.ok(byId.get('linux-connector-disconnect-cua-reset'), 'missing linux-connector-disconnect-cua-reset');
  assert.ok(byId.get('linux-minichat-wayland-plain-shape'), 'missing linux-minichat-wayland-plain-shape');
});

test('getProjectMemoryState excludes /tmp scopes and save/import reject ephemeral /tmp project memory', t => {
  const base = makeTempDir(t, 'memory-tmp-scope-');
  const dataDir = path.join(base, 'data');
  const configFile = path.join(base, 'chat-folders.json');
  const memoryRoot = path.join(dataDir, 'memory');
  const realProj = path.join(base, 'demo-proj');
  fs.mkdirSync(path.join(realProj, '.git'), {recursive: true});
  fs.mkdirSync(dataDir, {recursive: true});

  fs.writeFileSync(path.join(dataDir, 'connected_folders.json'), JSON.stringify({
    version: 2,
    accounts: {
      acct1: {
        mounted: ['/tmp', '/var/tmp', realProj],
        byChat: {},
      },
    },
  }));

  const {linux} = loadLinuxWithMocks(t);

  // Seed global and real project memories via public API.
  const saveGlobal = linux.saveProjectMemoryScope({
    scopeKey: 'global',
    entries: [{title: 'Global Pref', description: 'Use zh-CN', content: 'Always use Simplified Chinese.'}],
  }, {dataDir, configFile, memoryRoot, silent: true});
  assert.equal(saveGlobal.ok, true);

  const saveReal = linux.saveProjectMemoryScope({
    scopeKey: `local:${realProj}`,
    entries: [{title: 'Real Note', description: 'Run tests', content: 'Run make test.'}],
  }, {dataDir, configFile, memoryRoot, silent: true});
  assert.equal(saveReal.ok, true);

  // Reject saving or importing project memory for /tmp and /var/tmp.
  for (const tmpScope of ['local:/tmp', 'local:/var/tmp']) {
    const saveTmp = linux.saveProjectMemoryScope({
      scopeKey: tmpScope,
      entries: [{title: 'Bad Tmp', description: 'Should fail', content: 'Never persist /tmp project memory.'}],
    }, {dataDir, configFile, memoryRoot, silent: true});
    assert.equal(saveTmp.ok, false);
    assert.equal(saveTmp.error, 'ephemeral_tmp_scope_not_supported');

    const importTmp = linux.importLegacyBasicMemoryScope({
      scopeKey: tmpScope,
    }, {dataDir, configFile, memoryRoot, silent: true});
    assert.equal(importTmp.ok, false);
    assert.equal(importTmp.error, 'ephemeral_tmp_scope_not_supported');
  }

  // Even if stale /tmp project files exist on disk, getProjectMemoryState omits /tmp scopes completely.
  const tmpKeyHash = require('node:crypto').createHash('sha256').update(fs.realpathSync('/tmp')).digest('hex').slice(0, 8);
  const staleTmpDir = path.join(memoryRoot, 'projects', `tmp-${tmpKeyHash}`);
  fs.mkdirSync(staleTmpDir, {recursive: true});
  fs.writeFileSync(path.join(staleTmpDir, 'stale.md'), '---\nid: "stale"\ntitle: "Stale"\n---\n\nOld tmp note\n');

  const state = linux.getProjectMemoryState({dataDir, configFile, memoryRoot});
  assert.equal(state.ok, true);
  assert.equal(state.global.entries.length, 1);
  assert.ok(state.scopes[`local:${realProj}`]);
  assert.equal(state.scopes['local:/tmp'], undefined);
  assert.equal(state.scopes['local:/var/tmp'], undefined);
  assert.equal(state.scopeMeta['local:/tmp'], undefined);
  assert.equal(state.scopeMeta['local:/var/tmp'], undefined);
});

test('pending virtual draft group resets draft folder to /tmp, binds newly created chat, and skips existing chats', t => {
  const base = makeTempDir(t, 'virtual-draft-bind-');
  const dataDir = path.join(base, 'data');
  const configFile = path.join(base, 'chat-folders.json');
  const realProj = path.join(base, 'local-proj');
  fs.mkdirSync(dataDir, {recursive: true});
  fs.mkdirSync(realProj, {recursive: true});

  fs.writeFileSync(path.join(dataDir, 'connected_folders.json'), JSON.stringify({
    version: 2,
    accounts: {
      acct1: {
        mounted: ['/tmp', realProj],
        byChat: {},
      },
    },
  }));

  const {linux} = loadLinuxWithMocks(t);
  t.after(() => {
    linux.registerDraftFolderController(null);
    linux.resetAllDraftDefaultFolders();
  });

  const saved = linux.saveChatFoldersState({
    virtualFolders: [{id: 'vf_cfg', name: 'Router Config', pinned: false, chatIds: []}],
    chatIndex: {oldchat1: {title: 'Old Chat', href: '/app/oldchat1', updatedAt: 1000}},
  }, {dataDir, configFile, silent: true});
  assert.equal(saved.ok, true);

  const appliedDirs = [];
  linux.registerDraftFolderController((wc, fp) => {
    appliedDirs.push({id: wc.id, fp});
    return true;
  });

  const wc = {id: 77, isDestroyed: () => false, getURL: () => 'https://gemini.google.com/app'};

  // 1. Preparing a virtual project draft in blank /app switches draft folder to /tmp and stores pending group.
  const prep = linux.prepareDraftVirtualGroupForWebContents(wc, 'vf_cfg', {dataDir, configFile});
  assert.equal(prep.ok, true);
  assert.equal(prep.groupId, 'vf_cfg');
  assert.equal(prep.groupName, 'Router Config');
  assert.equal(prep.appliedImmediately, true);
  assert.equal(appliedDirs.length, 1);
  assert.equal(appliedDirs[0].fp, fs.realpathSync('/tmp'));

  const pendingNow = linux.getPendingDraftVirtualGroup(wc.id, {dataDir, configFile});
  assert.equal(pendingNow.groupId, 'vf_cfg');

  // 2. Navigating to a pre-existing chat in chatIndex consumes pending state WITHOUT mis-assigning the old chat.
  linux.handleDraftInPageNavigation(wc.id, 'https://gemini.google.com/app/oldchat1', {dataDir, configFile, silent: true});
  assert.equal(linux.getPendingDraftVirtualGroup(wc.id, {dataDir, configFile}).groupId, '');
  let st = linux.getChatFoldersState({dataDir, configFile});
  assert.deepEqual(st.prefs.virtualFolders[0].chatIds, []);

  // 3. Re-arming and receiving a brand-new chatId binds it immediately into chat-folders.json.
  assert.equal(linux.prepareDraftVirtualGroupForWebContents(wc, 'vf_cfg', {dataDir, configFile}).ok, true);
  linux.noteConversationLoaded(wc.id, 'c_newchat99', {dataDir, configFile, silent: true});
  assert.equal(linux.getPendingDraftVirtualGroup(wc.id, {dataDir, configFile}).groupId, '');
  st = linux.getChatFoldersState({dataDir, configFile});
  assert.deepEqual(st.prefs.virtualFolders[0].chatIds, ['newchat99']);

  // 4. Switching to a real local folder or customizing draft folder clears pending virtual group.
  assert.equal(linux.prepareDraftVirtualGroupForWebContents(wc, 'vf_cfg', {dataDir, configFile}).ok, true);
  linux.setPendingDraftFolder(wc.id, realProj);
  assert.equal(linux.getPendingDraftVirtualGroup(wc.id, {dataDir, configFile}).groupId, '');

  assert.equal(linux.prepareDraftVirtualGroupForWebContents(wc, 'vf_cfg', {dataDir, configFile}).ok, true);
  linux.markDraftDefaultFolderCustomized(wc.id);
  assert.equal(linux.getPendingDraftVirtualGroup(wc.id, {dataDir, configFile}).groupId, '');

  // 5. Clearing explicitly via empty groupId works cleanly.
  assert.equal(linux.prepareDraftVirtualGroupForWebContents(wc, 'vf_cfg', {dataDir, configFile}).ok, true);
  const cleared = linux.prepareDraftVirtualGroupForWebContents(wc, '', {dataDir, configFile});
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared, true);
  assert.equal(linux.getPendingDraftVirtualGroup(wc.id, {dataDir, configFile}).groupId, '');

  // 6. Verify preload patch exposes virtual draft IPC helpers.
  const rules = JSON.parse(fs.readFileSync(path.join(__dirname, 'linux-patches.json'), 'utf8'));
  const preloadRule = rules.find(r => r.id === 'linux-preload-early-userscripts');
  assert.ok(preloadRule);
  assert.match(preloadRule.fix, /prepareDraftVirtualGroup/);
  assert.match(preloadRule.fix, /getPendingDraftVirtualGroup/);
});

test('hidden /usage BrowserWindow synchronously marks webContents before userscripts & crashGuard', async t => {
  const xdgConfig = makeTempDir(t, 'usage-wc-guard-');
  const builtinDir = path.join(xdgConfig, 'empty-builtins');
  fs.mkdirSync(builtinDir, {recursive: true});

  const observedInOrder = [];
  let createdUsageWc = null;

  const {linux, appEmitter, mockElectron} = loadLinuxWithMocks(t, {
    extraEnv: {XDG_CONFIG_HOME: xdgConfig},
    electronOverrides: {
      BrowserWindow: class MockUsageBrowserWindow extends EventEmitter {
        constructor() {
          super();
          this._destroyed = false;
          const wc = new EventEmitter();
          wc.getType = () => 'window';
          wc.getURL = () => 'https://gemini.google.com/usage';
          wc.isDestroyed = () => this._destroyed;
          wc.setAudioMuted = () => {};
          wc.setWindowOpenHandler = () => {};
          wc.setZoomFactor = () => { observedInOrder.push('zoom-applied'); };
          wc.executeJavaScript = async () => {
            observedInOrder.push('exec-js');
            return {
              plan: 'PRO',
              updatedText: 'Just now',
              currentRaw: 'Current\n25% used\nResets 12:00',
              weeklyRaw: 'Weekly\n10% used\nResets Mon',
              extraRaws: [],
              updatedAt: Date.now(),
            };
          };
          wc.loadURL = async () => {
            queueMicrotask(() => wc.emit('did-finish-load'));
          };
          this.webContents = wc;
          createdUsageWc = wc;
          // Electron emits web-contents-created synchronously inside new BrowserWindow(...)
          appEmitter.emit('web-contents-created', {}, wc);
        }
        isDestroyed() { return this._destroyed; }
        destroy() {
          this._destroyed = true;
          this.webContents.emit('render-process-gone', {}, {reason: 'killed'});
          this.emit('closed');
        }
      },
    },
  });

  const userscripts = require('./linux-userscripts.cjs');
  const mgr = userscripts._createManagerForTests({
    env: {XDG_CONFIG_HOME: xdgConfig, LANG: 'en_US.UTF-8'},
    builtinDir,
    electron: mockElectron,
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());

  const userDir = mgr.userscriptsDir();
  fs.mkdirSync(userDir, {recursive: true});
  fs.writeFileSync(path.join(userDir, 'probe.js'), '// @run-at document-start\nwindow.__probe = 1;\n', 'utf8');
  mgr.saveConfig({enabled: true, autoReload: false, disabledScripts: []});

  // Register userscripts BEFORE linux usage guard to prove prependListener protects even worst-case ordering.
  mgr.init(mockElectron);

  let seenMarkedDuringCreate = false;
  appEmitter.on('web-contents-created', (_ev, wc) => {
    if (wc === createdUsageWc) {
      seenMarkedDuringCreate =
        wc.__geminiInternalUsageWindow === true &&
        linux.isInternalUsageWebContents(wc) === true;
    }
  });

  const res = await linux.getUsageSnapshot({force: true}, 'https://gemini.google.com/app');
  assert.equal(res.ok, true);
  assert.ok(createdUsageWc, 'expected hidden usage BrowserWindow to be created');
  assert.equal(seenMarkedDuringCreate, true, 'webContents must be marked synchronously inside web-contents-created');
  assert.equal(Object.keys(createdUsageWc).includes('__geminiInternalUsageWindow'), false, 'flag should be non-enumerable');
  assert.equal(mgr._trackedContents.has(createdUsageWc), false, 'userscripts must not track internal usage webContents');
  assert.equal(mgr.getEarlyScriptsPayload(createdUsageWc, 'https://gemini.google.com/usage'), null);
  const injectRes = await mgr.injectIntoWebContents(createdUsageWc);
  assert.equal(injectRes.skipped, true);
  assert.equal(injectRes.injected, 0);
  assert.equal(mgr.getState().crashGuard.paused, false, 'destroying hidden usage window must never trip crashGuard');
  assert.equal(observedInOrder.includes('zoom-applied'), false, 'zoom must not apply to internal usage webContents');
});

test('fileIndexCache enforces bounded LRU eviction and prunes expired entries with fzfPayloadCache', t => {
  const {linux} = loadLinuxWithMocks(t);
  const cache = linux._fileIndexCache;
  const fzfCache = linux._fzfPayloadCache;
  cache.clear();

  const maxRoots = linux._FILE_SEARCH_MAX_CACHED_ROOTS;
  assert.ok(maxRoots >= 8 && maxRoots <= 12);

  const now = 1_000_000;
  const records = [];
  for (let i = 0; i < maxRoots + 4; i++) {
    const rec = {
      ts: now,
      files: [{relPath: `file-${i}.txt`}],
      truncated: false,
      engine: 'fs',
    };
    records.push(rec);
    cache.set(`/fake/root-${i}`, rec);
    linux._getCachedFzfSingleBuffer(rec);
    assert.ok(fzfCache.has(rec));
  }

  linux._pruneFileIndexCache(now + 100);
  assert.equal(cache.size, maxRoots);
  // Oldest 4 evicted and their fzfPayloadCache entries cleared
  for (let i = 0; i < 4; i++) {
    assert.equal(cache.has(`/fake/root-${i}`), false);
    assert.equal(fzfCache.has(records[i]), false);
  }
  for (let i = 4; i < maxRoots + 4; i++) {
    assert.equal(cache.has(`/fake/root-${i}`), true);
    assert.equal(fzfCache.has(records[i]), true);
  }

  // Expired entries are pruned completely
  linux._pruneFileIndexCache(now + 20_000);
  assert.equal(cache.size, 0);
  for (const rec of records) {
    assert.equal(fzfCache.has(rec), false);
  }
});

test('rawCaptureSourceIds stays bounded and legacyCaptureWindowSource clears fullDataUrl on consume', async t => {
  let captureCounter = 0;
  const fakeImage = label => ({
    isEmpty: () => false,
    getSize: () => ({width: 100, height: 100}),
    toDataURL: () => `data:image/png;base64,${label}`,
    resize: () => ({
      isEmpty: () => false,
      getSize: () => ({width: 50, height: 50}),
      toDataURL: () => `data:image/png;base64,thumb-${label}`,
    }),
  });

  const {linux} = loadLinuxWithMocks(t, {
    electronOverrides: {
      desktopCapturer: {
        async getSources() {
          captureCounter += 1;
          return [{
            id: `screen:${captureCounter}:0`,
            name: `Screen ${captureCounter}`,
            thumbnail: fakeImage(`fresh-${captureCounter}`),
          }];
        },
      },
    },
  });

  const reg = linux._captureSourceRegistry;
  const rawMap = linux._rawCaptureSourceIds;
  const maxEntries = linux._CAPTURE_REGISTRY_MAX_ENTRIES;
  reg.clear();
  rawMap.clear();

  // Register > maxEntries distinct rawIds and prune to only the latest 2
  let lastTwo = [];
  for (let i = 0; i < maxEntries + 25; i++) {
    const item = linux._registerSyntheticSource({
      kind: 'desktop-capturer',
      rawId: `window:raw-${i}:0`,
      fullDataUrl: `data:image/png;base64,payload-${i}`,
      capturedAtMs: Date.now(),
      consumed: false,
    }, `Win ${i}`, 'data:image/png;base64,thumb');
    lastTwo = [lastTwo[1], item.id].filter(Boolean);
  }
  linux._pruneCaptureRegistry(new Set(lastTwo));
  assert.ok(reg.size <= maxEntries, `registry size ${reg.size} exceeded ${maxEntries}`);
  assert.ok(rawMap.size <= maxEntries, `rawCaptureSourceIds size ${rawMap.size} exceeded ${maxEntries}`);
  for (const [, exposedId] of rawMap) {
    assert.equal(reg.has(exposedId), true, 'rawCaptureSourceIds must not retain stale evicted IDs');
  }

  // First consume returns cached fullDataUrl and immediately clears it from memory
  const activeId = lastTwo[lastTwo.length - 1];
  const entry = reg.get(activeId);
  assert.ok(entry.fullDataUrl.length > 0);
  const firstPayload = await linux._legacyCaptureWindowSource(activeId);
  assert.match(firstPayload, /^data:image\/png;base64,payload-/);
  assert.equal(entry.consumed, true);
  assert.equal(entry.fullDataUrl, '', 'consumed entry must immediately clear fullDataUrl');

  // Second consume recaptures via desktopCapturer and also does not retain fullDataUrl on entry
  const secondPayload = await linux._legacyCaptureWindowSource(activeId);
  assert.match(secondPayload, /^data:image\/png;base64,fresh-/);
  assert.equal(entry.fullDataUrl, '', 'recaptured entry must not retain fullDataUrl');
});

test('handleWebContentsShortcutInput skips DevTools config checks on non-DevTools keys and userscripts config is cached', t => {
  const xdgConfig = makeTempDir(t, 'shortcut-io-cache-');
  const builtinDir = path.join(xdgConfig, 'empty-builtins');
  fs.mkdirSync(builtinDir, {recursive: true});

  let readCalls = 0;
  const wrappedFs = {
    ...fs,
    readFileSync(...args) {
      if (String(args[0] || '').endsWith('userscripts.json')) {
        readCalls += 1;
      }
      return fs.readFileSync(...args);
    },
  };

  const userscripts = require('./linux-userscripts.cjs');
  const mgr = userscripts._createManagerForTests({
    fs: wrappedFs,
    env: {XDG_CONFIG_HOME: xdgConfig},
    builtinDir,
  });

  // First call reads disk once; subsequent hot-path calls hit memory cache
  assert.equal(mgr.isDevToolsMenuEnabled(), false);
  assert.equal(readCalls, 1);
  for (let i = 0; i < 100; i++) {
    assert.equal(mgr.isDevToolsMenuEnabled(), false);
  }
  assert.equal(readCalls, 1, 'hot-path config reads must hit in-memory cache');

  // Write-through save updates cache without re-reading disk
  mgr.applyConfigPatch({showDevToolsMenu: true});
  assert.equal(mgr.isDevToolsMenuEnabled(), true);
  assert.equal(readCalls, 1);

  // Explicit cache invalidation re-reads disk once
  mgr.invalidateConfigCache();
  assert.equal(mgr.isDevToolsMenuEnabled(), true);
  assert.equal(readCalls, 2);

  // Now verify handleWebContentsShortcutInput does not touch userscripts.json on normal typing
  const {linux} = loadLinuxWithMocks(t, {extraEnv: {XDG_CONFIG_HOME: xdgConfig}});
  const origReadFileSync = fs.readFileSync;
  let shortcutConfigReads = 0;
  fs.readFileSync = function spyReadFileSync(...args) {
    if (String(args[0] || '').endsWith('userscripts.json')) {
      shortcutConfigReads += 1;
    }
    return origReadFileSync.apply(this, args);
  };
  t.after(() => { fs.readFileSync = origReadFileSync; });

  userscripts.invalidateConfigCache();
  const fakeWc = {
    isDestroyed: () => false,
    getType: () => 'window',
    getURL: () => 'https://gemini.google.com/app',
    isDevToolsOpened: () => false,
    openDevTools() {},
  };

  for (const key of ['a', 'b', 'Enter', 'Backspace', 'ArrowDown', 'i']) {
    assert.equal(linux.handleWebContentsShortcutInput(fakeWc, {type: 'keyDown', key}), false);
  }
  assert.equal(shortcutConfigReads, 0, 'non-DevTools keydowns must not check userscripts config');
});

test('isTmpRootDir caches resolved tmp realpaths and avoids sync syscalls in @file scoring loop', t => {
  const {linux} = loadLinuxWithMocks(t);
  const origRealpathSync = fs.realpathSync;
  let realpathCalls = 0;
  fs.realpathSync = function spyRealpathSync(...args) {
    realpathCalls += 1;
    return origRealpathSync.apply(this, args);
  };
  t.after(() => { fs.realpathSync = origRealpathSync; });

  assert.equal(linux._isTmpRootDir('/tmp'), true);
  assert.equal(linux._isTmpRootDir('/var/tmp'), true);
  assert.equal(linux._isTmpRootDir('/home/user/project'), false);
  const callsAfterWarmup = realpathCalls;
  assert.ok(callsAfterWarmup <= 3, `expected <= 3 realpathSync warmup calls, got ${callsAfterWarmup}`);

  // Simulate scoring 5,000 items on an empty @ query
  const tmpItem = {root: '/tmp', depth: 0, isDir: false, nameLower: 'a.txt', relLower: 'a.txt', relPath: 'a.txt'};
  const projItem = {root: '/home/user/project', depth: 0, isDir: false, nameLower: 'a.txt', relLower: 'a.txt', relPath: 'a.txt'};
  for (let i = 0; i < 2500; i++) {
    assert.equal(linux._matchFileQuery(tmpItem, ''), 60);
    assert.equal(linux._matchFileQuery(projItem, ''), 100);
  }
  assert.equal(realpathCalls, callsAfterWarmup, 'scoring loop must perform 0 fs.realpathSync calls');
});

test('linux.cjs facade wires extracted modules cleanly without duplicated OAuth loopback code', t => {
  const linuxSrc = fs.readFileSync(path.join(__dirname, 'linux.cjs'), 'utf8');
  assert.match(linuxSrc, /require\(['"]\.\/linux-window\.cjs['"]\)/);
  assert.match(linuxSrc, /require\(['"]\.\/linux-capture-mgr\.cjs['"]\)/);
  assert.match(linuxSrc, /require\(['"]\.\/linux-workspace\.cjs['"]\)/);
  assert.match(linuxSrc, /require\(['"]\.\/linux-memory\.cjs['"]\)/);
  assert.doesNotMatch(linuxSrc, /http\.createServer/, 'duplicated OAuth loopback server must be removed from linux.cjs');
  assert.doesNotMatch(linuxSrc, /OAUTH_TOKEN_ENDPOINT/, 'duplicated OAuth endpoints must be removed from linux.cjs');
  assert.doesNotMatch(linuxSrc, /connector-auth\.json/, 'duplicated legacy token store must be removed from linux.cjs');

  const {linux} = loadLinuxWithMocks(t);
  const undefinedExports = Object.entries(linux).filter(([, v]) => v === undefined).map(([k]) => k);
  assert.deepEqual(undefinedExports, []);
  assert.ok(Object.keys(linux).length >= 120);

  // Verify workspaceMgr selects the active account key reported by linux-auth.cjs
  const base = makeTempDir(t, 'facade-acct-key-');
  const dataDir = path.join(base, 'data');
  const configFile = path.join(base, 'chat-folders.json');
  const xdgConfig = path.join(base, 'config');
  const projA = path.join(base, 'proj-a');
  const projB = path.join(base, 'proj-b');
  fs.mkdirSync(path.join(xdgConfig, 'gemini-desktop'), {recursive: true});
  fs.mkdirSync(dataDir, {recursive: true});
  fs.mkdirSync(projA, {recursive: true});
  fs.mkdirSync(projB, {recursive: true});

  const savedXdg = process.env.XDG_CONFIG_HOME;
  const authPath = path.join(__dirname, 'linux-auth.cjs');
  process.env.XDG_CONFIG_HOME = xdgConfig;
  delete require.cache[authPath];
  t.after(() => {
    delete require.cache[authPath];
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
  });

  const futureExp = Date.now() + 3600_000;
  fs.writeFileSync(path.join(xdgConfig, 'gemini-desktop', 'accounts.json'), JSON.stringify({
    version: 1,
    activeUserAlias: 'user2',
    accounts: [{
      userAlias: 'user2',
      credentialContext: 1,
      gaiaId: 'gaia-2',
      email: 'two@example.test',
      refreshToken: 'rt-2',
      accessToken: 'at-2',
      accessTokenExpirationTimeMs: futureExp,
      hasSigninCookies: true,
      signinCookiesExpirationTimeMs: futureExp,
      scopes: [
        'https://www.googleapis.com/auth/userinfo.email',
        'https://www.googleapis.com/auth/userinfo.profile',
        'https://www.googleapis.com/auth/assistant',
        'https://www.googleapis.com/auth/experimentsandconfigs',
        'https://www.googleapis.com/auth/cclog',
        'https://www.googleapis.com/auth/supportcontent',
        'https://www.googleapis.com/auth/drive',
      ],
    }],
  }));

  const auth = require(authPath);
  auth.argoLib.initialize();
  const acct2Key = auth.getActiveAccountKey();
  assert.match(acct2Key, /^[0-9a-f]{64}$/);

  fs.writeFileSync(path.join(dataDir, 'connected_folders.json'), JSON.stringify({
    version: 2,
    accounts: {
      other_account_with_more_folders: {mounted: [projA, projB], byChat: {}},
      [acct2Key]: {mounted: [projB], byChat: {}},
    },
  }));

  const st = linux.getChatFoldersState({dataDir, configFile});
  assert.equal(st.ok, true);
  assert.equal(st.accountKey, acct2Key);
  assert.deepEqual(st.mounted, [fs.realpathSync(projB)]);
});

test('linux-btw.cjs manages split-pane drawer, temp-chat prompt formatting, idle teardown, Alt+B shortcut, and userscripts isolation', async t => {
  const {
    createBtwManager,
    computeBtwDrawerWidth,
    resolveBtwTargetUrl,
    formatBtwPrompt,
  } = require('./linux-btw.cjs');
  const {createWindowManager} = require('./linux-window.cjs');
  const userscripts = require('./linux-userscripts.cjs');

  // 1. Pure helpers
  assert.equal(computeBtwDrawerWidth(1400, 440, false), 0);
  assert.equal(computeBtwDrawerWidth(1400, 440, true), 440);
  assert.equal(computeBtwDrawerWidth(900, 640, true), 504);
  assert.equal(computeBtwDrawerWidth(400, 440, true), 0);
  assert.equal(resolveBtwTargetUrl('https://gemini.google.com/u/2/app/abc123'), 'https://gemini.google.com/u/2/app');
  assert.equal(resolveBtwTargetUrl('https://gemini.google.com/app/abc123'), 'https://gemini.google.com/app');

  const initialPrompt = formatBtwPrompt({
    question: 'BBR 和 Cubic 区别是什么？',
    contextMarkdown: '## User\n帮我优化 Linux 网络栈\n\n## Gemini\n可以开启 BBR。',
    mainTitle: 'Linux 网络调优',
    includeContext: true,
    isFollowUp: false,
    locale: 'zh_CN',
  });
  assert.match(initialPrompt, /旁路提问/);
  assert.match(initialPrompt, /Linux 网络调优/);
  assert.match(initialPrompt, /BBR 和 Cubic 区别是什么？/);

  assert.equal(
    formatBtwPrompt({question: '再举个例子', contextMarkdown: '## User\n...', includeContext: true, isFollowUp: true}),
    '再举个例子'
  );
  assert.equal(
    formatBtwPrompt({question: '独立问题', contextMarkdown: '## User\n...', includeContext: false, isFollowUp: false}),
    '独立问题'
  );

  // 2. Manager lifecycle + split-pane computeLayoutBounds + userscripts isolation + idle destroy
  const base = makeTempDir(t, 'btw-mgr-');
  const appEmitter = new EventEmitter();
  const childViews = [];
  const mainWc = new EventEmitter();
  mainWc.isDestroyed = () => false;
  mainWc.getURL = () => 'https://gemini.google.com/u/1/app/chat-main-1';
  mainWc.getType = () => 'window';
  mainWc.session = {id: 'shared-session'};
  mainWc.focus = () => {};
  mainWc.send = () => {};

  let relayoutCount = 0;
  let lastMainBounds = null;
  const hostWin = new EventEmitter();
  hostWin.isDestroyed = () => false;
  hostWin.isMinimized = () => false;
  hostWin.getTitle = () => 'Gemini';
  hostWin.getContentBounds = () => ({x: 0, y: 0, width: 1400, height: 900});
  hostWin.contentView = {
    children: childViews,
    addChildView(v) {
      if (!childViews.includes(v)) childViews.push(v);
    },
    removeChildView(v) {
      const idx = childViews.indexOf(v);
      if (idx >= 0) childViews.splice(idx, 1);
    },
  };
  childViews.push({webContents: mainWc});

  const createdViews = [];
  const execScripts = [];
  class FakeWebContentsView {
    constructor(opts) {
      this.opts = opts;
      this.bounds = null;
      const wc = new EventEmitter();
      wc._destroyed = false;
      wc._url = '';
      wc.isDestroyed = () => wc._destroyed;
      wc.getURL = () => wc._url;
      wc.getType = () => 'window';
      wc.isLoadingMainFrame = () => false;
      wc.loadURL = url => {
        wc._url = url;
        setImmediate(() => {
          wc.emit('dom-ready');
          wc.emit('did-finish-load');
        });
      };
      wc.setWindowOpenHandler = () => {};
      wc.focus = () => {};
      wc.send = () => {};
      wc.close = () => {
        if (!wc._destroyed) {
          wc._destroyed = true;
          wc.emit('destroyed');
        }
      };
      wc.executeJavaScript = async code => {
        execScripts.push(code);
        if (code.includes('temp-chat-button')) return {active: true, clicked: true};
        if (code.includes('findSendBtn')) return {ok: true, method: 'button'};
        return true;
      };
      this.webContents = wc;
      createdViews.push(this);
      appEmitter.emit('web-contents-created', {}, wc);
    }
    setBackgroundColor() {}
    setBounds(b) { this.bounds = b; }
  }

  let btwMgr;
  const fakeElectron = {
    app: appEmitter,
    BaseWindow: {getAllWindows: () => [hostWin]},
    BrowserWindow: class {},
    Menu: {buildFromTemplate: () => ({popup() {}})},
    WebContentsView: FakeWebContentsView,
    webContents: {getAllWebContents: () => [mainWc, ...createdViews.map(v => v.webContents)]},
    shell: {openExternal: async () => {}},
  };

  const windowMgr = createWindowManager({
    electron: fakeElectron,
    configDir: () => base,
    cacheDir: () => base,
    isInternalBtwWebContents: wc => Boolean(btwMgr?.isInternalBtwWebContents?.(wc)),
    getBtwDrawerWidth: totalW => btwMgr?.getDrawerWidth?.(totalW) || 0,
    onToggleBtw: opts => btwMgr?.toggle?.(opts),
  });

  btwMgr = createBtwManager({
    electron: fakeElectron,
    configDir: () => base,
    getMainWindow: windowMgr.mainWindow,
    findMainWebContents: windowMgr.findMainWebContents,
    resolveLocale: () => 'zh_CN',
    idleDestroyMs: 60,
  });

  btwMgr.ensureBtwWebContentsGuard();
  const usMgr = userscripts._createManagerForTests({
    env: {XDG_CONFIG_HOME: base},
    builtinDir: path.join(__dirname, '..', 'userscripts'),
    electron: {app: appEmitter, ipcMain: new EventEmitter()},
    console: {log() {}, warn() {}, error() {}},
  });
  usMgr.init();

  btwMgr.registerHost(hostWin, () => {
    relayoutCount += 1;
    lastMainBounds = windowMgr.computeLayoutBounds(hostWin.getContentBounds(), 36, 0).content;
  }, () => 36);

  // Ask opens drawer, splits layout, marks BTW wc so userscripts & findMainWebContents ignore it
  const askRes = await btwMgr.ask({
    question: '为什么 TCP 需要 TIME_WAIT？',
    contextMarkdown: '## User\n排查端口耗尽',
    mainTitle: '端口排查',
    mainChatId: 'chat-main-1',
    turnCount: 1,
    senderUrl: 'https://gemini.google.com/u/1/app/chat-main-1',
  });
  assert.equal(askRes.ok, true);
  assert.equal(askRes.open, true);
  assert.equal(askRes.tempChatActive, true);
  assert.equal(askRes.hasSentContext, true);
  assert.equal(createdViews.length, 1);
  assert.equal(createdViews[0].opts.webPreferences.session, mainWc.session);
  assert.equal(createdViews[0].webContents._url, 'https://gemini.google.com/u/1/app');
  assert.equal(btwMgr.isInternalBtwWebContents(createdViews[0].webContents), true);
  assert.equal(usMgr.isInternalUsageWebContents(createdViews[0].webContents), true);
  assert.equal(windowMgr.findMainWebContents(), mainWc, 'findMainWebContents must skip BTW view');

  // Split-pane bounds: main=960, btw=440
  assert.equal(lastMainBounds.width, 960);
  assert.deepEqual(createdViews[0].bounds, {x: 960, y: 36, width: 440, height: 864});
  assert.ok(relayoutCount >= 1);

  // Follow-up in same chat does NOT re-inject full context header
  const beforeFollowUpScripts = execScripts.length;
  await btwMgr.ask({
    question: '那 SO_REUSEADDR 呢？',
    contextMarkdown: '## User\n排查端口耗尽',
    mainTitle: '端口排查',
    mainChatId: 'chat-main-1',
    turnCount: 1,
  });
  const submitScript = execScripts.slice(beforeFollowUpScripts).find(s => s.includes('findSendBtn'));
  assert.ok(submitScript && submitScript.includes('那 SO_REUSEADDR 呢？'));
  assert.equal(submitScript.includes('旁路提问 / BTW'), false, 'follow-up in same chat must not resend full context header');

  // Alt+B shortcut toggles drawer closed and restores full 1400px width
  const handledAltB = windowMgr.handleWebContentsShortcutInput(mainWc, {type: 'keyDown', key: 'b', alt: true});
  assert.equal(handledAltB, true);
  assert.equal(btwMgr.getState().open, false);
  assert.equal(lastMainBounds.width, 1400);

  // Idle timeout destroys hidden BTW view to reclaim memory
  await new Promise(r => setTimeout(r, 110));
  assert.equal(createdViews[0].webContents.isDestroyed(), true, 'idle closed BTW view should be destroyed after timeout');
  assert.equal(btwMgr.getState().viewAlive, false);
});

test('linux-patches.json authorizes internal btwView for linux:btw-* IPC while preserving fo(ev) origin/frame checks and forwarding cycleWidth', () => {
  const patches = JSON.parse(fs.readFileSync(path.join(__dirname, 'linux-patches.json'), 'utf8'));
  const ipcRule = patches.find(p => p.id === 'linux-open-settings-ipc');
  assert.ok(ipcRule && typeof ipcRule.fix === 'string', 'linux-open-settings-ipc rule must exist');

  const btwChannels = [
    'linux:btw-get-state',
    'linux:btw-open',
    'linux:btw-close',
    'linux:btw-toggle',
    'linux:btw-reset',
    'linux:btw-set-options',
    'linux:btw-ask',
  ];
  for (const ch of btwChannels) {
    const idx = ipcRule.fix.indexOf(`"${ch}"`);
    assert.ok(idx >= 0, `expected IPC handler for ${ch}`);
    const snippet = ipcRule.fix.slice(idx, idx + 240);
    assert.match(
      snippet,
      /!B\(ev, J\)\s*&&\s*!require\("\.\/linux\.cjs"\)\.isInternalBtwWebContents\(ev\.sender\)\)\s*\|\|\s*!fo\(ev\)/,
      `${ch} must authorize main view OR internal btwView while still enforcing fo(ev)`
    );
  }

  const focusMainRule = patches.find(p => p.id === 'linux-focus-main-view-only-when-focused');
  assert.ok(focusMainRule, 'missing linux-focus-main-view-only-when-focused');
  assert.match(focusMainRule.fix, /focusWebContentsIfWindowFocused\(\$WIN, \$VIEW\)/);

  const preloadRule = patches.find(p => p.id === 'linux-preload-early-userscripts');
  assert.ok(preloadRule && typeof preloadRule.fix === 'string', 'linux-preload-early-userscripts rule must exist');
  assert.match(
    preloadRule.fix,
    /patch\.cycleWidth\s*===\s*!0\s*\?\s*\{\s*cycleWidth:\s*!0\s*\}\s*:\s*\{\}/,
    'preload geminiLinuxBtw.setOptions must forward cycleWidth: true'
  );
});

test('linux-btw.cjs width cycling produces distinct effective widths across narrow (960px/800px) and wide (1440px) windows, respects 0px topbar, and persists', t => {
  const {
    createBtwManager,
    computeBtwMaxWidth,
    computeBtwDrawerWidth,
    computeNextBtwCycleWidth,
    buildBtwChromeScript,
  } = require('./linux-btw.cjs');
  const {createWindowManager} = require('./linux-window.cjs');

  // Pure cycling check across narrow (800, 960) and wide (1440) windows
  for (const totalW of [800, 960, 1440]) {
    let cur = 440;
    const seen = [];
    for (let i = 0; i < 4; i++) {
      const next = computeNextBtwCycleWidth(totalW, cur);
      const prevEff = computeBtwDrawerWidth(totalW, cur, true);
      const nextEff = computeBtwDrawerWidth(totalW, next, true);
      assert.notEqual(nextEff, prevEff, `click ${i + 1} at totalW=${totalW} must change effective width (${prevEff} -> ${nextEff})`);
      assert.ok(nextEff <= computeBtwMaxWidth(totalW));
      seen.push(nextEff);
      cur = next;
    }
    const uniqueCount = new Set(seen).size;
    assert.ok(uniqueCount >= (totalW >= 900 ? 3 : 2), `expected distinct cycle widths at ${totalW}px, got ${JSON.stringify(seen)}`);
  }

  // Live manager test: verify relayout of BOTH main view and btwView, 0px topbar handling, and persistence to btw.json
  const base = makeTempDir(t, 'btw-width-cycle-');
  const appEmitter = new EventEmitter();
  let windowWidth = 960;
  let lastMainBounds = null;
  const childViews = [];
  const mainWc = new EventEmitter();
  mainWc.isDestroyed = () => false;
  mainWc.getURL = () => 'https://gemini.google.com/app';
  mainWc.getType = () => 'window';
  mainWc.focus = () => {};
  mainWc.send = () => {};

  const hostWin = new EventEmitter();
  hostWin.isDestroyed = () => false;
  hostWin.isMinimized = () => false;
  hostWin.getTitle = () => 'Gemini';
  hostWin.getContentBounds = () => ({x: 0, y: 0, width: windowWidth, height: 800});
  hostWin.contentView = {
    children: childViews,
    addChildView(v) { if (!childViews.includes(v)) childViews.push(v); },
    removeChildView(v) { const i = childViews.indexOf(v); if (i >= 0) childViews.splice(i, 1); },
  };
  childViews.push({webContents: mainWc});

  const views = [];
  class FakeWebContentsView {
    constructor() {
      this.bounds = null;
      const wc = new EventEmitter();
      wc.isDestroyed = () => false;
      wc.getURL = () => 'https://gemini.google.com/app';
      wc.getType = () => 'window';
      wc.isLoadingMainFrame = () => false;
      wc.loadURL = () => {};
      wc.setWindowOpenHandler = () => {};
      wc.focus = () => {};
      wc.send = () => {};
      wc.close = () => {};
      wc.executeJavaScript = async () => true;
      this.webContents = wc;
      views.push(this);
    }
    setBackgroundColor() {}
    setBounds(b) { this.bounds = b; }
  }

  let btwMgr;
  const fakeElectron = {
    app: appEmitter,
    BaseWindow: {getAllWindows: () => [hostWin]},
    WebContentsView: FakeWebContentsView,
    webContents: {getAllWebContents: () => [mainWc, ...views.map(v => v.webContents)]},
    shell: {openExternal: async () => {}},
  };
  const windowMgr = createWindowManager({
    electron: fakeElectron,
    configDir: () => base,
    cacheDir: () => base,
    isInternalBtwWebContents: wc => Boolean(btwMgr?.isInternalBtwWebContents?.(wc)),
    getBtwDrawerWidth: totalW => btwMgr?.getDrawerWidth?.(totalW) || 0,
  });
  btwMgr = createBtwManager({
    electron: fakeElectron,
    configDir: () => base,
    getMainWindow: windowMgr.mainWindow,
    findMainWebContents: windowMgr.findMainWebContents,
    resolveLocale: () => 'zh_CN',
  });
  btwMgr.registerHost(hostWin, () => {
    lastMainBounds = windowMgr.computeLayoutBounds(hostWin.getContentBounds(), 0, 0).content;
  }, () => 0);

  const openSt = btwMgr.open({focus: false});
  assert.equal(openSt.ok, true);
  assert.equal(openSt.effectiveWidth, 440);
  assert.equal(openSt.maxWidth, 537);
  assert.equal(views[0].bounds.y, 0, 'topBarHeight=0 must not fall back to 36px');
  assert.equal(views[0].bounds.height, 800);
  assert.equal(lastMainBounds.width + views[0].bounds.width, 960);

  // Cycle at 960px: 440 -> 537 -> 360 -> 460
  const st1 = btwMgr.setOptions({cycleWidth: true});
  assert.equal(st1.effectiveWidth, 537);
  assert.equal(views[0].bounds.width, 537);
  assert.equal(lastMainBounds.width, 960 - 537);

  const st2 = btwMgr.setOptions({cycleWidth: true});
  assert.equal(st2.effectiveWidth, 360);
  assert.equal(views[0].bounds.width, 360);
  assert.equal(lastMainBounds.width, 960 - 360);

  const st3 = btwMgr.setOptions({cycleWidth: true});
  assert.equal(st3.effectiveWidth, 460);
  assert.equal(views[0].bounds.width, 460);
  assert.equal(lastMainBounds.width, 960 - 460);

  // Verify persisted config on disk
  const saved = JSON.parse(fs.readFileSync(path.join(base, 'btw.json'), 'utf8'));
  assert.equal(saved.width, 460);

  // Switch to wide 1440px window and cycle: 460 -> 580 -> 360 -> 460
  windowWidth = 1440;
  const stW1 = btwMgr.setOptions({cycleWidth: true});
  assert.equal(stW1.maxWidth, 720);
  assert.equal(stW1.effectiveWidth, 580);
  assert.equal(views[0].bounds.width, 580);
  assert.equal(lastMainBounds.width, 1440 - 580);

  const stW2 = btwMgr.setOptions({cycleWidth: true});
  assert.equal(stW2.effectiveWidth, 360);
  assert.equal(views[0].bounds.width, 360);
  assert.equal(lastMainBounds.width, 1440 - 360);

  // Verify chrome script uses shared window.__gduBtwState, cycleWidth: true, and narrow-width media query
  const script = buildBtwChromeScript(stW2, 'zh_CN');
  assert.match(script, /window\.__gduBtwState/);
  assert.match(script, /cycleWidth:\s*true/);
  assert.match(script, /@media\s*\(max-width:\s*430px\)/);
});

function createFakeCommandLine(initialSwitches = {}) {
  const switches = new Map(Object.entries(initialSwitches).map(([k, v]) => [k, String(v)]));
  const appended = [];
  return {
    switches,
    appended,
    hasSwitch(name) {
      return switches.has(name);
    },
    getSwitchValue(name) {
      return switches.get(name) || '';
    },
    appendSwitch(name, value = '') {
      const strVal = value === undefined ? '' : String(value);
      switches.set(name, strVal);
      appended.push([name, strVal]);
    },
  };
}

test('applyMemoryCommandLineSwitches injects defaults on startup without overriding custom switches', t => {
  const cmdLine = createFakeCommandLine({'enable-features': 'WaylandWindowDecorations'});
  loadLinuxWithMocks(t, {
    extraEnv: {
      GEMINI_DISABLE_V8_MEM_FLAGS: undefined,
      GEMINI_MAX_OLD_SPACE_SIZE: undefined,
    },
    electronOverrides: {
      app: {commandLine: cmdLine},
    },
  });

  assert.equal(cmdLine.getSwitchValue('num-raster-threads'), '2');
  assert.equal(cmdLine.getSwitchValue('disk-cache-size'), '104857600');
  assert.equal(cmdLine.getSwitchValue('media-cache-size'), '33554432');
  assert.equal(cmdLine.getSwitchValue('js-flags'), '--max-old-space-size=512');
  assert.deepEqual(
    cmdLine.getSwitchValue('disable-features').split(','),
    ['BackForwardCache', 'MediaRouter', 'Translate', 'CalculateNativeWinOcclusion']
  );

  // User-supplied switches must never be overwritten
  const customCmdLine = createFakeCommandLine({
    'num-raster-threads': '4',
    'disk-cache-size': '52428800',
    'media-cache-size': '8388608',
    'js-flags': '--expose-gc',
    'enable-features': 'BackForwardCache:level/all,Translate',
    'disable-features': 'MediaRouter,CustomDisabledFeature',
  });
  const {linux} = loadLinuxWithMocks(t);
  const applied = linux.applyMemoryCommandLineSwitches(customCmdLine, {});

  assert.equal(applied['num-raster-threads'], undefined);
  assert.equal(applied['disk-cache-size'], undefined);
  assert.equal(applied['media-cache-size'], undefined);
  assert.equal(applied['js-flags'], undefined);
  assert.equal(customCmdLine.getSwitchValue('num-raster-threads'), '4');
  assert.equal(customCmdLine.getSwitchValue('disk-cache-size'), '52428800');
  assert.equal(customCmdLine.getSwitchValue('media-cache-size'), '8388608');
  assert.equal(customCmdLine.getSwitchValue('js-flags'), '--expose-gc');
  assert.deepEqual(
    customCmdLine.getSwitchValue('disable-features').split(','),
    ['MediaRouter', 'CustomDisabledFeature', 'CalculateNativeWinOcclusion']
  );

  // Duplicate entries in existing disable-features must not suppress appending missing defaults
  const dupCmdLine = createFakeCommandLine({
    'enable-features': 'BackForwardCache,Translate',
    'disable-features': 'MediaRouter,MediaRouter,MediaRouter',
  });
  const dupApplied = linux.applyMemoryCommandLineSwitches(dupCmdLine, {});
  assert.equal(dupApplied['disable-features'], 'MediaRouter,CalculateNativeWinOcclusion');
  assert.deepEqual(
    dupCmdLine.getSwitchValue('disable-features').split(','),
    ['MediaRouter', 'CalculateNativeWinOcclusion']
  );
});

test('applyMemoryCommandLineSwitches honors GEMINI_MAX_OLD_SPACE_SIZE bounds and GEMINI_DISABLE_V8_MEM_FLAGS', t => {
  const {linux} = loadLinuxWithMocks(t);

  const disabledCmd = createFakeCommandLine();
  linux.applyMemoryCommandLineSwitches(disabledCmd, {GEMINI_DISABLE_V8_MEM_FLAGS: '1'});
  assert.equal(disabledCmd.hasSwitch('js-flags'), false);

  const clampedCmd = createFakeCommandLine();
  linux.applyMemoryCommandLineSwitches(clampedCmd, {GEMINI_MAX_OLD_SPACE_SIZE: '128'});
  assert.equal(clampedCmd.getSwitchValue('js-flags'), '--max-old-space-size=256');

  const customCmd = createFakeCommandLine();
  linux.applyMemoryCommandLineSwitches(customCmd, {GEMINI_MAX_OLD_SPACE_SIZE: '768'});
  assert.equal(customCmd.getSwitchValue('js-flags'), '--max-old-space-size=768');

  for (const badVal of ['0', '-512', 'abc', '384.5', '']) {
    const fallbackCmd = createFakeCommandLine();
    linux.applyMemoryCommandLineSwitches(fallbackCmd, {GEMINI_MAX_OLD_SPACE_SIZE: badVal});
    assert.equal(fallbackCmd.getSwitchValue('js-flags'), '--max-old-space-size=512', `bad value ${JSON.stringify(badVal)} should fall back to 512`);
  }
});

test('configureDefaultSessionMemory disables spellchecker by default on app ready unless GEMINI_ENABLE_SPELLCHECK=1', async t => {
  const callsDefault = [];
  loadLinuxWithMocks(t, {
    extraEnv: {GEMINI_ENABLE_SPELLCHECK: undefined},
    electronOverrides: {
      session: {
        defaultSession: {
          setSpellCheckerEnabled(val) { callsDefault.push(val); },
          resolveProxy: async () => 'DIRECT',
        },
      },
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(callsDefault, [false]);

  const callsEnabled = [];
  const {linux} = loadLinuxWithMocks(t, {
    extraEnv: {GEMINI_ENABLE_SPELLCHECK: '1'},
    electronOverrides: {
      session: {
        defaultSession: {
          setSpellCheckerEnabled(val) { callsEnabled.push(val); },
          resolveProxy: async () => 'DIRECT',
        },
      },
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(callsEnabled, []);

  // Direct helper test
  const directCalls = [];
  const fakeSession = {setSpellCheckerEnabled(v) { directCalls.push(v); }};
  assert.equal(linux.configureDefaultSessionMemory(fakeSession, {GEMINI_ENABLE_SPELLCHECK: '1'}), false);
  assert.deepEqual(directCalls, []);
  assert.equal(linux.configureDefaultSessionMemory(fakeSession, {}), true);
  assert.deepEqual(directCalls, [false]);
});

test('start() unsubscribes linux-userscripts state listener on stop() to prevent listener leaks', t => {
  const userscriptsPath = path.join(__dirname, 'linux-userscripts.cjs');
  const whatsNewPath = path.join(__dirname, 'linux-whats-new.cjs');
  const origLoad = Module._load;
  const listeners = new Set();
  let unsubCalls = 0;

  const mockUserscripts = {
    onStateChanged(cb) {
      listeners.add(cb);
      return () => {
        unsubCalls += 1;
        listeners.delete(cb);
      };
    },
    isDevToolsMenuEnabled: () => false,
    hasAnyEnabledScripts: () => false,
  };
  const mockWhatsNew = {
    init() {},
    stop() {},
  };

  const {linux} = loadLinuxWithMocks(t, {
    extraEnv: {XDG_CONFIG_HOME: makeTempDir(t, 'start-stop-unsub-')},
  });

  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === './linux-userscripts.cjs' || request === userscriptsPath) return mockUserscripts;
    if (request === './linux-whats-new.cjs' || request === whatsNewPath) return mockWhatsNew;
    return origLoad.call(this, request, parent, isMain);
  };
  t.after(() => { Module._load = origLoad; });

  linux.start(() => {}, (_k, def) => def, k => k);
  assert.equal(listeners.size, 1);

  linux.stop();
  assert.equal(listeners.size, 0);
  assert.equal(unsubCalls, 1);

  // Restarting and stopping again must not accumulate stale listeners
  linux.start(() => {}, (_k, def) => def, k => k);
  assert.equal(listeners.size, 1);
  linux.stop();
  assert.equal(listeners.size, 0);
  assert.equal(unsubCalls, 2);
});

function applyAstGrepRulesToSnippet(t, ruleIds, sourceCode) {
  const {execFileSync} = require('node:child_process');
  const allRules = JSON.parse(fs.readFileSync(path.join(__dirname, 'linux-patches.json'), 'utf8'));
  const selected = ruleIds.map(id => {
    const rule = allRules.find(r => r.id === id);
    assert.ok(rule, `expected rule ${id} in linux-patches.json`);
    return rule;
  });
  const tmpDir = makeTempDir(t, 'ast-patch-test-');
  const targetDir = path.join(tmpDir, 'src');
  fs.mkdirSync(targetDir, {recursive: true});
  const targetFile = path.join(targetDir, 'main.js');
  fs.writeFileSync(targetFile, sourceCode, 'utf8');

  const inlineRules = selected.map(r => JSON.stringify(r)).join('\n---\n');
  const matchesJson = execFileSync('ast-grep', [
    'scan', '--inline-rules', inlineRules, '--json=compact', 'src/main.js',
  ], {cwd: tmpDir, encoding: 'utf8'});
  const matches = JSON.parse(matchesJson);
  const counts = new Map();
  for (const m of matches) counts.set(m.ruleId, (counts.get(m.ruleId) || 0) + 1);
  for (const rule of selected) {
    assert.equal(
      counts.get(rule.id) || 0,
      Number(rule.metadata.expectedMatches),
      `rule ${rule.id} expected ${rule.metadata.expectedMatches} match(es)`
    );
  }
  execFileSync('ast-grep', [
    'scan', '--inline-rules', inlineRules, '--update-all', 'src/main.js',
  ], {cwd: tmpDir, encoding: 'utf8'});
  return fs.readFileSync(targetFile, 'utf8');
}

function createFakeTimerHarness() {
  let nextId = 1;
  const timers = new Map();
  return {
    timers,
    setTimeout(fn, delay) {
      const id = nextId++;
      const handle = {id, fn, delay, unrefCalled: false, unref() { this.unrefCalled = true; return this; }};
      timers.set(id, handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle && typeof handle === 'object') timers.delete(handle.id);
    },
    fireAll() {
      const batch = [...timers.values()];
      for (const h of batch) {
        if (!timers.has(h.id)) continue;
        timers.delete(h.id);
        h.fn();
      }
    },
  };
}

test('linux-patches.json STC rules make stc_pill lazy-created, cancel idle destroy on reopen, and destroy after 60s idle', t => {
  const vm = require('node:vm');
  const upstreamSnippet = `
function vO(){if(_t&&!_t.isDestroyed())return _t;let t=$H.join(__dirname,"stc","stc_pill_preload.js");h.info("STC_WINDOW",\`Resolved preloadPath: \${Ve(t)}\`),fO=!0;try{_t=new ar.BrowserWindow({show:!1,webPreferences:{preload:t,partition:qH}})}finally{fO=!1}_g=!1,Ka=null;let e=_t;Tt(e.webContents),e.webContents.on("dom-ready",()=>{Qe(e.webContents)}),e.webContents.once("did-finish-load",()=>{_t!==e||e.isDestroyed()||(_g=!0,Ka&&(e.webContents.send("stc:update",Ka),Ka=null))}),e.webContents.on("render-process-gone",(i,r)=>{_t===e&&(h.error("STC_WINDOW",\`Pill render-process-gone: reason=\${r?.reason??"unknown"}\`),Vc(),hO?.())}),e.on("closed",()=>{_t===e&&(_t=null,_g=!1,Ka=null,Vi(DS),hO?.())});let n=Ae("stc","stc_pill.html");return h.info("STC_WINDOW",\`Loading HTML URL: \${K(n)}\`),_t.loadURL(n),_t}
function yO(t,e){pO=t;let n=vO();return n.webContents.setBackgroundThrottling?.(!1),gO(n,t,!!e?.showToast),typeof n.showInactive=="function"?n.showInactive():n.show(),Sr(DS),n}
function _O(){_t&&!_t.isDestroyed()&&(Ya({status:"hide"}),_t.hide(),_t.webContents.setBackgroundThrottling?.(!0)),Vi(DS)}
function Vc(){let t=_t;if(_t=null,_g=!1,Ka=null,t&&!t.isDestroyed()){try{t.webContents.send("stc:update",{status:"hide"})}catch{}t.hide(),t.close()}Vi(DS)}
function cG(t,e){Ds.reset(),wg=0,bO=t,WS=e?.s3EndpointOverride??null,mO(()=>{AO("aborted")});try{vO()}catch{}Ds.onIpc("stc:log",kZ),Ds.onIpc("stc:audio-data",LZ)}
`;

  const patched = applyAstGrepRulesToSnippet(t, [
    'linux-stc-lazy-create',
    'linux-stc-cancel-idle-on-reuse',
    'linux-stc-bind-destroy-hook',
    'linux-stc-idle-hide-destroy',
    'linux-stc-destroy-clear-timer',
  ], upstreamSnippet);

  const timers = createFakeTimerHarness();
  const createdWindows = [];
  let abortedCalls = 0;

  class FakeStcWindow extends EventEmitter {
    constructor() {
      super();
      this._destroyed = false;
      this._visible = false;
      this.closedCount = 0;
      const wc = new EventEmitter();
      wc.isDestroyed = () => this._destroyed;
      wc.setBackgroundThrottling = () => {};
      wc.send = () => {};
      this.webContents = wc;
      createdWindows.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    loadURL() {}
    show() { this._visible = true; this.emit('show'); }
    showInactive() { this._visible = true; this.emit('show'); }
    hide() { this._visible = false; }
    close() {
      this.closedCount += 1;
      this._destroyed = true;
      this._visible = false;
      this.emit('closed');
    }
  }

  const sandbox = {
    __dirname: '/app/src',
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    $H: path,
    h: {info() {}, error() {}},
    Ve: x => x,
    K: x => x,
    ar: {BrowserWindow: FakeStcWindow},
    qH: 'stc-pill',
    DS: 'stc_pill',
    _t: null,
    fO: false,
    hO: null,
    _g: false,
    Ka: null,
    pO: null,
    wg: 0,
    bO: null,
    WS: null,
    Tt() {},
    Qe() {},
    Ae: (...p) => p.join('/'),
    gO() {},
    Sr() {},
    Vi() {},
    Ya() {},
    mO(fn) { sandbox.hO = fn; },
    AO() { abortedCalls += 1; },
    Ds: {reset() {}, onIpc() {}},
    kZ() {},
    LZ() {},
  };
  vm.createContext(sandbox);
  new vm.Script(patched).runInContext(sandbox);

  // 1. cG() must NOT pre-create stc_pill window
  sandbox.cG(() => 'tok', {});
  assert.equal(createdWindows.length, 0, 'cG must be lazy and not create stc_pill at startup');

  // 2. First trigger via yO() creates window lazily
  const w1 = sandbox.yO({x: 0, y: 0}, {});
  assert.equal(createdWindows.length, 1);
  assert.equal(w1.isVisible(), true);

  // 3. Hiding schedules 60s unref'd destroy timer; reopening cancels it without destroying
  sandbox._O();
  assert.equal(w1.isVisible(), false);
  assert.equal(timers.timers.size, 1);
  assert.equal([...timers.timers.values()][0].delay, 60000);
  assert.equal([...timers.timers.values()][0].unrefCalled, true);

  const w1Reused = sandbox.yO({x: 0, y: 0}, {});
  assert.equal(w1Reused, w1);
  assert.equal(timers.timers.size, 0, 'reopening within 60s must cancel idle timer');
  assert.equal(w1.closedCount, 0);

  // 4. Hiding and letting 60s elapse destroys window cleanly without aborting active session
  sandbox._O();
  assert.equal(timers.timers.size, 1);
  timers.fireAll();
  assert.equal(w1.closedCount, 1);
  assert.equal(sandbox._t, null);
  assert.equal(abortedCalls, 0);

  // 5. Next trigger recreates a fresh window
  const w2 = sandbox.yO({x: 0, y: 0}, {});
  assert.notEqual(w2, w1);
  assert.equal(createdWindows.length, 2);

  // 6. Manual Vc() cancels any pending idle timer
  sandbox._O();
  assert.equal(timers.timers.size, 1);
  sandbox.Vc();
  assert.equal(timers.timers.size, 0);
  assert.equal(w2.closedCount, 1);
});

test('linux-patches.json find_bar and back_bar rules destroy hidden views after 30s idle and rebuild on reopen', t => {
  const vm = require('node:vm');
  const timers = createFakeTimerHarness();

  // --- find_bar ---
  const findBarUpstream = `
var be=null,Sx=!1,Cx=!1,pu=null,XC=null,fl=null;
function _V(){be=null,pu=null,XC=null,fl=null,Sx=!1,Cx=!1}
function wx(){let t=be;if(!t||!pu)return;if(!Sx){Sx=!0;let n=new SV.WebContentsView({webPreferences:{preload:CV.join(__dirname,"find_bar","find_bar_preload.js"),nodeIntegration:!1,contextIsolation:!0,sandbox:!0}});ts.trackView(n),n.setBackgroundColor("#00000000"),n.setVisible(!1),t.view=n,pu.contentView.addChildView(n),Tt(n.webContents),n.webContents.once("did-finish-load",()=>{n.webContents.isDestroyed()||(Cx=!0)}),n.webContents.loadURL(Ae("find_bar","find_bar.html"))}let e=t.view;if(!(!e||e.webContents.isDestroyed())){if(!t.visible){e.setVisible(!0),t.visible=!0;let{width:n}=pu.getContentBounds();e.setBounds(IE(n,Pi))}Cx&&(e.webContents.focus(),e.webContents.send(yV))}}
function JC(){!be||!be.visible||!pu||(be.view&&!be.view.webContents.isDestroyed()&&be.view.setVisible(!1),be.visible=!1,be.lastQuery="",XC?.stopFindInPage("clearSelection"),bn(pu,{attachedContentWc:XC,excludeView:be?.view,shouldSkipDeferredFocus:()=>dm()}))}
function dm(){return!!(be&&be.visible)}
`;
  const findBarPatched = applyAstGrepRulesToSnippet(t, [
    'linux-findbar-idle-reset',
    'linux-findbar-idle-open',
    'linux-findbar-idle-close',
  ], findBarUpstream);

  const createdFindViews = [];
  const trackedFindViews = new Set();
  const childFindViews = new Set();
  class FakeView {
    constructor() {
      this._destroyed = false;
      this.visible = false;
      this.closedCount = 0;
      const wc = new EventEmitter();
      wc.isDestroyed = () => this._destroyed;
      wc.loadURL = () => { wc.emit('did-finish-load'); };
      wc.focus = () => {};
      wc.send = () => {};
      wc.executeJavaScript = () => {};
      wc.close = () => { this.closedCount += 1; this._destroyed = true; };
      this.webContents = wc;
      createdFindViews.push(this);
    }
    setBackgroundColor() {}
    setVisible(v) { this.visible = v; }
    setBounds() {}
  }

  const fbCtx = {
    __dirname: '/app/src',
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    SV: {WebContentsView: FakeView},
    CV: path,
    ts: {
      trackView: v => trackedFindViews.add(v),
      untrackView: v => trackedFindViews.delete(v),
    },
    Tt() {},
    Ae: (...p) => p.join('/'),
    IE: w => ({x: 0, y: 0, width: w, height: 40}),
    Pi: 0,
    yV: 'findbar:focus',
    bn() {},
  };
  vm.createContext(fbCtx);
  new vm.Script(findBarPatched).runInContext(fbCtx);
  fbCtx.pu = {
    isDestroyed: () => false,
    getContentBounds: () => ({width: 1000, height: 700}),
    contentView: {
      addChildView: v => childFindViews.add(v),
      removeChildView: v => childFindViews.delete(v),
    },
  };
  fbCtx.XC = {stopFindInPage() {}};
  fbCtx.be = {view: null, visible: false, lastQuery: ''};

  fbCtx.wx();
  assert.equal(createdFindViews.length, 1);
  assert.equal(fbCtx.Sx, true);
  assert.equal(fbCtx.Cx, true);

  // Close schedules 30s idle destroy; reopen within 30s cancels and reuses same view
  fbCtx.JC();
  assert.equal(timers.timers.size, 1);
  assert.equal([...timers.timers.values()][0].delay, 30000);
  fbCtx.wx();
  assert.equal(timers.timers.size, 0);
  assert.equal(createdFindViews.length, 1);

  // Close and let 30s expire -> destroys view and resets Sx/Cx so next wx() recreates cleanly
  fbCtx.JC();
  timers.fireAll();
  assert.equal(createdFindViews[0].closedCount, 1);
  assert.equal(trackedFindViews.size, 0);
  assert.equal(childFindViews.size, 0);
  assert.equal(fbCtx.Sx, false);
  assert.equal(fbCtx.Cx, false);
  assert.equal(fbCtx.be.view, null);

  fbCtx.wx();
  assert.equal(createdFindViews.length, 2);
  assert.equal(fbCtx.Sx, true);
  fbCtx.JC();
  assert.equal(timers.timers.size, 1);
  fbCtx._V();
  assert.equal(timers.timers.size, 0, '_V reset must cancel pending idle timer');

  // --- back_bar ---
  const backBarUpstream = `
var fV=44,dl=null;
function mV(t,e,n){ul.reset(),hV();let i=()=>{if(!dl)return;let{width:a}=t.getContentBounds();dl.setBounds({x:0,y:Pi,width:a,height:fV})};ul.onWindowBoundsChange(t,i);let r=()=>{if(dl)return dl;let a=new pV.WebContentsView({webPreferences:{preload:gV.join(__dirname,"back_bar","back_bar_preload.js"),nodeIntegration:!1,contextIsolation:!0,sandbox:!0}});return dl=a,ul.trackView(a),a.setBackgroundColor("#00000000"),t.contentView.addChildView(a),a.setVisible(!1),Tt(a.webContents),i(),a.webContents.loadURL(Ae("back_bar","back_bar.html")),a.webContents.on("dom-ready",()=>{Qe(a.webContents);let l=JSON.stringify(v("back_to_gemini"));a.webContents.executeJavaScript(\`document.getElementById('label').textContent = \${l};\`) }),a},o=a=>{let l=!Pe(a)&&!_ne(a);if(!l&&!dl)return;let c=r();c.webContents.isDestroyed()||(c.setVisible(l),i(),n(l?fV:0))};return o;}
`;
  const backBarPatched = applyAstGrepRulesToSnippet(t, ['linux-backbar-idle-destroy'], backBarUpstream);
  const bbViews = [];
  const bbTracked = new Set();
  const bbChildren = new Set();
  const bbWinListeners = new Map();
  class FakeBackView extends FakeView {
    constructor() { super(); bbViews.push(this); }
  }
  const bbCtx = {
    __dirname: '/app/src',
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    pV: {WebContentsView: FakeBackView},
    gV: path,
    Pi: 0,
    ul: {
      reset() {},
      onWindowBoundsChange() {},
      trackView: v => bbTracked.add(v),
      untrackView: v => bbTracked.delete(v),
      onWindow(_w, ev, fn) { bbWinListeners.set(ev, fn); },
    },
    hV() { bbCtx.dl = null; },
    Tt() {},
    Qe() {},
    v: k => k,
    Ae: (...p) => p.join('/'),
    Pe: u => u.startsWith('https://gemini.google.com/'),
    _ne: u => u.startsWith('app://'),
  };
  vm.createContext(bbCtx);
  new vm.Script(backBarPatched).runInContext(bbCtx);
  const hostWin = {
    isDestroyed: () => false,
    getContentBounds: () => ({width: 1000, height: 700}),
    contentView: {
      addChildView: v => bbChildren.add(v),
      removeChildView: v => bbChildren.delete(v),
    },
  };
  const onNav = bbCtx.mV(hostWin, {}, () => {});

  // Gemini page does not create back_bar
  onNav('https://gemini.google.com/app');
  assert.equal(bbViews.length, 0);

  // External page creates & shows back_bar
  onNav('https://example.com/docs');
  assert.equal(bbViews.length, 1);
  assert.equal(bbViews[0].visible, true);

  // Return to Gemini hides and schedules 30s destroy; revisiting external page cancels it
  onNav('https://gemini.google.com/app');
  assert.equal(bbViews[0].visible, false);
  assert.equal(timers.timers.size, 1);
  assert.equal([...timers.timers.values()][0].delay, 30000);
  onNav('https://example.com/docs2');
  assert.equal(timers.timers.size, 0);
  assert.equal(bbViews.length, 1);

  // Return to Gemini and let 30s elapse -> destroys view cleanly and allows rebuild
  onNav('https://gemini.google.com/app');
  timers.fireAll();
  assert.equal(bbViews[0].closedCount, 1);
  assert.equal(bbTracked.size, 0);
  assert.equal(bbChildren.size, 0);
  assert.equal(bbCtx.dl, null);

  onNav('https://example.com/docs3');
  assert.equal(bbViews.length, 2);
  onNav('https://gemini.google.com/app');
  assert.equal(timers.timers.size, 1);
  bbWinListeners.get('closed')?.();
  assert.equal(timers.timers.size, 0, 'window closed must clear back_bar idle timer');
});

test('linux-patches.json disables upstream Crashpad and 60s getAppMetrics sampling on non-win32 platforms', t => {
  const vm = require('node:vm');
  const upstreamSnippet = `
var ew=null,io={},tw="",OV="",NV=!1,Nne=60000;
function Kf(){try{let t=io.getAppMetrics??(()=>Rx.app.getAppMetrics());t()}catch(t){NV||(NV=!0,Re.warn("memory_diagnostics","Failed to sample memory diagnostics metrics",t))}}
function PV(t={}){Ix(),io=t,Kf();let n=(t.setInterval??((i,r)=>setInterval(i,r)))(Kf,Nne);n.unref?.(),ew=n}
function Ix(){ew&&((io.clearInterval??clearInterval)(ew),ew=null)}
function gie(){try{W.crashReporter.start({productName:"GeminiWindows"});h.info("main","Electron Crashpad reporting initialized successfully")}catch(t){h.warn("main","Failed to initialize Electron Crashpad reporting",t)}}
`;

  const patched = applyAstGrepRulesToSnippet(t, [
    'linux-disable-crashpad',
    'linux-disable-memory-diagnostics-poll',
    'linux-disable-memory-diagnostics-sample',
  ], upstreamSnippet);

  let crashStartCalls = 0;
  let metricsCalls = 0;
  let intervalCalls = 0;
  const makeCtx = platform => {
    const ctx = {
      process: {platform},
      setInterval: () => { intervalCalls += 1; return {unref() {}}; },
      clearInterval: () => {},
      Rx: {app: {getAppMetrics: () => { metricsCalls += 1; return []; }}},
      W: {crashReporter: {start: () => { crashStartCalls += 1; }}},
      h: {info() {}, warn() {}},
      Re: {warn() {}},
    };
    vm.createContext(ctx);
    new vm.Script(patched).runInContext(ctx);
    return ctx;
  };

  const linuxCtx = makeCtx('linux');
  linuxCtx.gie();
  linuxCtx.PV();
  linuxCtx.Kf();
  assert.equal(crashStartCalls, 0, 'Crashpad must not start on Linux');
  assert.equal(intervalCalls, 0, '60s memory diagnostics poll must not start on Linux');
  assert.equal(metricsCalls, 0, 'getAppMetrics sampling must be skipped on Linux');

  const winCtx = makeCtx('win32');
  winCtx.gie();
  winCtx.PV();
  assert.equal(crashStartCalls, 1, 'win32 behavior remains intact');
  assert.equal(intervalCalls, 1, 'win32 polling remains intact');
  assert.equal(metricsCalls, 1, 'win32 sampling remains intact');
});

test('linux-btw.cjs resolveBtwIdleDestroyMs defaults to 5min, honors env override with 30s floor, and rejects invalid values', () => {
  const {
    BTW_IDLE_DESTROY_MS,
    BTW_MIN_IDLE_DESTROY_MS,
    BTW_PURGE_MEMORY_DELAY_MS,
    resolveBtwIdleDestroyMs,
  } = require('./linux-btw.cjs');

  assert.equal(BTW_IDLE_DESTROY_MS, 5 * 60 * 1000);
  assert.equal(BTW_MIN_IDLE_DESTROY_MS, 30 * 1000);
  assert.equal(BTW_PURGE_MEMORY_DELAY_MS, 5 * 1000);
  assert.equal(resolveBtwIdleDestroyMs({}), 5 * 60 * 1000);
  assert.equal(resolveBtwIdleDestroyMs({GEMINI_BTW_IDLE_DESTROY_MS: '120000'}), 120000);
  assert.equal(resolveBtwIdleDestroyMs({GEMINI_BTW_IDLE_DESTROY_MS: '5000'}), 30000);
  for (const bad of ['', '0', '-1000', 'abc', '60000.5']) {
    assert.equal(resolveBtwIdleDestroyMs({GEMINI_BTW_IDLE_DESTROY_MS: bad}), 5 * 60 * 1000);
  }
});

test('linux-btw.cjs coordinates host hide/show purge & idle teardown, close() purge, and listener cleanup', async t => {
  const {createBtwManager} = require('./linux-btw.cjs');
  const base = makeTempDir(t, 'btw-hide-show-');
  const appEmitter = new EventEmitter();

  const mainMessages = [];
  const mainWc = new EventEmitter();
  mainWc.isDestroyed = () => false;
  mainWc.getURL = () => 'https://gemini.google.com/app';
  mainWc.getType = () => 'window';
  mainWc.focus = () => {};
  mainWc.send = (ch, payload) => { mainMessages.push({ch, payload}); };

  let visible = true;
  let relayoutCount = 0;
  const childViews = [];
  const hostWin = new EventEmitter();
  hostWin.isDestroyed = () => false;
  hostWin.isMinimized = () => false;
  hostWin.isVisible = () => visible;
  hostWin.getTitle = () => 'Gemini';
  hostWin.getContentBounds = () => ({x: 0, y: 0, width: 1200, height: 800});
  hostWin.contentView = {
    children: childViews,
    addChildView(v) { if (!childViews.includes(v)) childViews.push(v); },
    removeChildView(v) { const i = childViews.indexOf(v); if (i >= 0) childViews.splice(i, 1); },
  };
  childViews.push({webContents: mainWc});

  const createdViews = [];
  class FakeBtwView {
    constructor() {
      this._destroyed = false;
      this.sent = [];
      this.closedCount = 0;
      const wc = new EventEmitter();
      wc.isDestroyed = () => this._destroyed;
      wc.getURL = () => 'https://gemini.google.com/app';
      wc.getType = () => 'window';
      wc.isLoadingMainFrame = () => false;
      wc.loadURL = () => {};
      wc.setWindowOpenHandler = () => {};
      wc.focus = () => {};
      wc.send = (ch, payload) => { this.sent.push({ch, payload}); };
      wc.executeJavaScript = async () => true;
      wc.close = () => {
        this.closedCount += 1;
        this._destroyed = true;
        wc.emit('destroyed');
      };
      this.webContents = wc;
      createdViews.push(this);
    }
    setBackgroundColor() {}
    setBounds() {}
  }

  const btwMgr = createBtwManager({
    electron: {
      app: appEmitter,
      WebContentsView: FakeBtwView,
      webContents: {getAllWebContents: () => [mainWc, ...createdViews.map(v => v.webContents)]},
      shell: {openExternal: async () => {}},
    },
    configDir: () => base,
    getMainWindow: () => hostWin,
    findMainWebContents: () => mainWc,
    resolveLocale: () => 'zh_CN',
    purgeDelayMs: 25,
    idleDestroyMs: 80,
  });
  t.after(() => {
    btwMgr.unregisterHost();
    btwMgr.destroyView();
  });

  btwMgr.registerHost(hostWin, () => { relayoutCount += 1; }, () => 0);

  // 1. Open BTW, hide host briefly, show before timers fire -> cancels purge & idle destroy
  btwMgr.open({focus: false});
  assert.equal(createdViews.length, 1);
  const v1 = createdViews[0];
  assert.equal(btwMgr.getState().open, true);

  visible = false;
  hostWin.emit('hide');
  await new Promise(r => setTimeout(r, 10));
  visible = true;
  hostWin.emit('show');
  await new Promise(r => setTimeout(r, 110));
  assert.equal(v1.sent.filter(m => m.ch === 'gemini:purge-memory').length, 0, 'show must cancel pending hide purge');
  assert.equal(v1.closedCount, 0, 'show must cancel pending hide idle destroy');
  assert.equal(btwMgr.getState().open, true);
  assert.equal(btwMgr.getState().viewAlive, true);

  // 2. Host hide while state.open === true -> purges memory then destroys view and resets UI state
  mainMessages.length = 0;
  const relayoutBeforeHide = relayoutCount;
  visible = false;
  hostWin.emit('hide');
  await new Promise(r => setTimeout(r, 45));
  assert.equal(v1.sent.filter(m => m.ch === 'gemini:purge-memory').length, 1, 'hide must send gemini:purge-memory after delay');
  assert.equal(v1.closedCount, 0);

  await new Promise(r => setTimeout(r, 70));
  assert.equal(v1.closedCount, 1, 'hide idle timer must destroy open BTW view');
  assert.equal(btwMgr.getState().open, false);
  assert.equal(btwMgr.getState().viewAlive, false);
  assert.ok(relayoutCount > relayoutBeforeHide, 'teardown must relayout main view back to full width');
  const lastStateMsg = mainMessages.filter(m => m.ch === 'linux:btw-state-changed').at(-1);
  assert.equal(lastStateMsg?.payload?.open, false);
  assert.equal(lastStateMsg?.payload?.viewAlive, false);

  // 3. close() schedules purge + idle destroy; reopening before delay cancels both
  visible = true;
  hostWin.emit('show');
  btwMgr.open({focus: false});
  assert.equal(createdViews.length, 2);
  const v2 = createdViews[1];

  btwMgr.close({focusMain: false});
  await new Promise(r => setTimeout(r, 10));
  btwMgr.open({focus: false});
  await new Promise(r => setTimeout(r, 110));
  assert.equal(v2.sent.filter(m => m.ch === 'gemini:purge-memory').length, 0, 'reopen must cancel close() purge');
  assert.equal(v2.closedCount, 0, 'reopen must cancel close() idle destroy');

  // 4. close() followed by full delay sends purge-memory and destroys view
  btwMgr.close({focusMain: false});
  await new Promise(r => setTimeout(r, 45));
  assert.equal(v2.sent.filter(m => m.ch === 'gemini:purge-memory').length, 1, 'close() must trigger delayed purge-memory');
  await new Promise(r => setTimeout(r, 70));
  assert.equal(v2.closedCount, 1, 'close() idle timer must destroy view');
  assert.equal(btwMgr.getState().viewAlive, false);

  // 5. Host closed removes all listeners cleanly without leaking timers
  btwMgr.open({focus: false});
  assert.equal(hostWin.listenerCount('resize'), 1);
  assert.equal(hostWin.listenerCount('hide'), 1);
  assert.equal(hostWin.listenerCount('show'), 1);
  assert.equal(hostWin.listenerCount('closed'), 1);
  hostWin.emit('closed');
  assert.equal(hostWin.listenerCount('resize'), 0);
  assert.equal(hostWin.listenerCount('hide'), 0);
  assert.equal(hostWin.listenerCount('show'), 0);
  assert.equal(hostWin.listenerCount('closed'), 0);
  assert.equal(btwMgr.getState().viewAlive, false);
});

test('linux-workspace.cjs proactively prunes fileIndexCache after TTL, cleans draft state on webContents destroyed, and reads MCP images async', async t => {
  const {createWorkspaceManager} = require('./linux-workspace.cjs');
  const tmpBase = makeTempDir(t, 'workspace-mem-gc-');
  const projDir = path.join(tmpBase, 'proj');
  const imgDir = path.join(tmpBase, 'mcp-images');
  fs.mkdirSync(projDir, {recursive: true});
  fs.mkdirSync(imgDir, {recursive: true});
  fs.writeFileSync(path.join(projDir, 'alpha.js'), 'console.log(1);\n');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  fs.writeFileSync(path.join(imgDir, 'sample.png'), pngBytes);

  const wcMap = new Map();
  const makeWc = id => {
    const wc = new EventEmitter();
    wc.id = id;
    wc.isDestroyed = () => false;
    wc.getURL = () => 'https://gemini.google.com/app/chat1234';
    wcMap.set(id, wc);
    return wc;
  };
  const wc1 = makeWc(101);
  const wc2 = makeWc(102);

  const mgr = createWorkspaceManager({
    dataDir: () => tmpBase,
    chatFoldersConfigFile: () => path.join(tmpBase, 'chat-folders.json'),
    webContents: {fromId: id => wcMap.get(id) || null, getAllWebContents: () => [...wcMap.values()]},
    findExecutableOnPath: () => '',
    fileIndexCacheTtlMs: 40,
    fileIndexPruneGraceMs: 15,
  });

  // 1. fileIndexCache schedules proactive TTL prune without needing another search call
  const record = await mgr._indexRootFolder(projDir, true);
  assert.equal(mgr._fileIndexCache.size, 1);
  const buf = mgr._getCachedFzfSingleBuffer(record);
  assert.ok(Buffer.isBuffer(buf));
  assert.equal(mgr._fzfPayloadCache.has(record), true);

  await new Promise(r => setTimeout(r, 90));
  assert.equal(mgr._fileIndexCache.size, 0, 'expired fileIndexCache entry must be pruned automatically by timer');
  assert.equal(mgr._fzfPayloadCache.has(record), false, 'fzfPayloadCache entry must be cleared on proactive prune');

  // 2. webContentsId-keyed maps/sets auto-clean on webContents destroyed without duplicate listeners
  mgr.prepareDraftFolderForWebContents(wc1, projDir);
  mgr.prepareDraftFolderForWebContents(wc1, projDir);
  mgr.noteConversationLoaded(wc1.id, 'abcd1234');
  mgr.markDraftDefaultFolderCustomized(wc1.id);
  assert.equal(wc1.listenerCount('destroyed'), 1, 'destroyed listener must be registered at most once');
  assert.equal(mgr._draftDefaultFolderCustomized.has(wc1.id), true);
  assert.equal(mgr._draftNavLastChatId.has(wc1.id), true);

  mgr.handleDraftInPageNavigation(wc2.id, 'https://gemini.google.com/app/chat5678');
  assert.equal(wc2.listenerCount('destroyed'), 1);
  assert.equal(mgr._draftNavLastChatId.has(wc2.id), true);

  wc1.emit('destroyed');
  wc2.emit('destroyed');
  assert.equal(mgr._draftDefaultFolderCustomized.has(wc1.id), false);
  assert.equal(mgr._draftNavLastChatId.has(wc1.id), false);
  assert.equal(mgr._pendingDraftFolders.has(wc1.id), false);
  assert.equal(mgr._pendingVirtualGroups.has(wc1.id), false);
  assert.equal(mgr._draftNavLastChatId.has(wc2.id), false);

  // 3. readMcpImage is async and preserves exact validation + Uint8Array response
  const pendingRead = mgr.readMcpImage('sample.png', imgDir);
  assert.equal(typeof pendingRead.then, 'function', 'readMcpImage must return a Promise');
  const okRes = await pendingRead;
  assert.equal(okRes.ok, true);
  assert.equal(okRes.size, pngBytes.length);
  assert.deepEqual(Buffer.from(okRes.bytes), pngBytes);
  assert.equal((await mgr.readMcpImage('../evil.png', imgDir)).ok, false);
});

test('linux-capture-mgr.cjs proactively clears unconsumed fullDataUrl and expired listSourcesCache via timer', async t => {
  const {createCaptureManager} = require('./linux-capture-mgr.cjs');
  const fakePng = 'data:image/png;base64,' + 'A'.repeat(2048);
  const fakeThumb = 'data:image/png;base64,BBBB';
  const makeFakeImage = (w, h, url) => ({
    isEmpty: () => false,
    getSize: () => ({width: w, height: h}),
    resize: () => makeFakeImage(320, 200, fakeThumb),
    toDataURL: () => url,
  });

  const mgr = createCaptureManager({
    desktopCapturer: {
      getSources: async () => [
        {id: 'screen:1:0', name: 'Display 1', thumbnail: makeFakeImage(1920, 1080, fakePng), appIcon: null},
      ],
    },
    nativeImage: {createFromBuffer: () => makeFakeImage(1920, 1080, fakePng)},
    screen: {getAllDisplays: () => [{size: {width: 1920, height: 1080}, scaleFactor: 1}]},
    findExecutableOnPath: () => '',
    createPortalCapture: () => ({
      listWindowSources: async () => [],
      captureWindowSource: async () => '',
      stopAll() {},
    }),
    previewGcDelayMs: 30,
    listCacheTtlMs: 20,
    freshPreviewTtlMs: 20,
  });
  t.after(() => mgr.stopPortalDaemon());

  const items = await mgr._legacyListWindowSources();
  assert.equal(items.length, 1);
  const entry = mgr._captureSourceRegistry.get(items[0].id);
  assert.equal(entry.fullDataUrl, fakePng);

  // If user cancels picker without capturing, GC timer clears fullDataUrl automatically
  await new Promise(r => setTimeout(r, 70));
  assert.equal(entry.fullDataUrl, '', 'unconsumed fullDataUrl must be cleared by GC timer');
});

test('linux-window.cjs shrinks hidden /usage window, filters image/font/media only for that wc, and restores onBeforeRequest', async t => {
  const {createWindowManager} = require('./linux-window.cjs');
  const tmpCache = makeTempDir(t, 'usage-slim-cache-');
  const appEmitter = new EventEmitter();
  const capturedWindowOpts = [];
  let activeBeforeRequestHandler = null;
  const beforeRequestCalls = [];
  const fakeSession = {
    webRequest: {
      onBeforeRequest(filterOrNull, listener) {
        if (filterOrNull === null) {
          activeBeforeRequestHandler = null;
          beforeRequestCalls.push('cleared');
        } else {
          activeBeforeRequestHandler = listener;
          beforeRequestCalls.push('installed');
        }
      },
    },
  };

  const checkFilter = (webContentsId, resourceType) => {
    let result = null;
    assert.ok(activeBeforeRequestHandler, 'expected active onBeforeRequest handler during usage load');
    activeBeforeRequestHandler({webContentsId, resourceType}, res => { result = res; });
    return result;
  };

  let filterChecksDuringLoad = null;
  class FakeUsageBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      capturedWindowOpts.push(opts);
      this._destroyed = false;
      const wc = new EventEmitter();
      wc.id = 777;
      wc.session = fakeSession;
      wc.getType = () => 'window';
      wc.getURL = () => 'https://gemini.google.com/usage';
      wc.isDestroyed = () => this._destroyed;
      wc.setAudioMuted = () => {};
      wc.setWindowOpenHandler = () => {};
      wc.executeJavaScript = async () => ({
        plan: 'PRO',
        updatedText: 'Just now',
        currentRaw: 'Current\n15% used\nResets 10:00',
        weeklyRaw: 'Weekly\n5% used\nResets Mon',
        extraRaws: [],
        updatedAt: Date.now(),
      });
      wc.loadURL = async () => {
        filterChecksDuringLoad = {
          usageImg: checkFilter(777, 'image'),
          usageFont: checkFilter(777, 'font'),
          usageMedia: checkFilter(777, 'media'),
          usageScript: checkFilter(777, 'script'),
          usageXhr: checkFilter(777, 'xhr'),
          mainImg: checkFilter(1, 'image'),
          mainFont: checkFilter(1, 'font'),
        };
        queueMicrotask(() => wc.emit('did-finish-load'));
      };
      this.webContents = wc;
      appEmitter.emit('web-contents-created', {}, wc);
    }
    isDestroyed() { return this._destroyed; }
    destroy() {
      this._destroyed = true;
      this.emit('closed');
    }
  }

  const windowMgr = createWindowManager({
    electron: {
      app: appEmitter,
      BaseWindow: {getAllWindows: () => []},
      BrowserWindow: FakeUsageBrowserWindow,
      Menu: {buildFromTemplate: () => ({popup() {}})},
      webContents: {getAllWebContents: () => []},
    },
    cacheDir: () => tmpCache,
    configDir: () => tmpCache,
  });

  const res = await windowMgr.getUsageSnapshot({force: true}, 'https://gemini.google.com/app');
  assert.equal(res.ok, true);
  assert.equal(capturedWindowOpts.length, 1);
  assert.equal(capturedWindowOpts[0].width, 480);
  assert.equal(capturedWindowOpts[0].height, 360);
  assert.equal(capturedWindowOpts[0].paintWhenInitiallyHidden, false);

  assert.deepEqual(filterChecksDuringLoad.usageImg, {cancel: true});
  assert.deepEqual(filterChecksDuringLoad.usageFont, {cancel: true});
  assert.deepEqual(filterChecksDuringLoad.usageMedia, {cancel: true});
  assert.deepEqual(filterChecksDuringLoad.usageScript, {cancel: false});
  assert.deepEqual(filterChecksDuringLoad.usageXhr, {cancel: false});
  assert.deepEqual(filterChecksDuringLoad.mainImg, {cancel: false});
  assert.deepEqual(filterChecksDuringLoad.mainFont, {cancel: false});

  assert.equal(activeBeforeRequestHandler, null, 'onBeforeRequest must be cleared after usage window closes');
  assert.deepEqual(beforeRequestCalls, ['installed', 'cleared']);
});

test('focusWebContentsIfWindowFocused guards unfocused, hidden, minimized, and already-focused views', t => {
  const {linux} = loadLinuxWithMocks(t);

  const makeWin = (overrides = {}) => ({
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    ...overrides,
  });

  const makeWc = (overrides = {}) => ({
    focusCalls: 0,
    isDestroyed: () => false,
    isFocused: () => false,
    focus() { this.focusCalls += 1; },
    ...overrides,
  });

  {
    const wc = makeWc();
    assert.equal(linux.focusWebContentsIfWindowFocused(makeWin({isFocused: () => false}), {webContents: wc}), false);
    assert.equal(wc.focusCalls, 0);
  }

  for (const win of [
    null,
    makeWin({isDestroyed: () => true}),
    makeWin({isVisible: () => false}),
    makeWin({isMinimized: () => true}),
  ]) {
    const wc = makeWc();
    assert.equal(linux.focusWebContentsIfWindowFocused(win, {webContents: wc}), false);
    assert.equal(wc.focusCalls, 0);
  }

  {
    const destroyedWc = makeWc({isDestroyed: () => true});
    assert.equal(linux.focusWebContentsIfWindowFocused(makeWin(), {webContents: destroyedWc}), false);
    assert.equal(destroyedWc.focusCalls, 0);

    const alreadyFocusedWc = makeWc({isFocused: () => true});
    assert.equal(linux.focusWebContentsIfWindowFocused(makeWin(), {webContents: alreadyFocusedWc}), false);
    assert.equal(alreadyFocusedWc.focusCalls, 0);
  }

  {
    const viewWc = makeWc();
    assert.equal(linux.focusWebContentsIfWindowFocused(makeWin(), {webContents: viewWc}), true);
    assert.equal(viewWc.focusCalls, 1);

    const directWc = makeWc();
    assert.equal(linux.focusWebContentsIfWindowFocused(makeWin(), directWc), true);
    assert.equal(directWc.focusCalls, 1);
  }
});

test('syncProxyEnvSync resolves proxy synchronously from CLI switch, GNOME gsettings, or KDE kioslaverc', async t => {
  await t.test('parses --proxy-server and --proxy-bypass-list CLI switches', st => {
    const {linux} = loadLinuxWithMocks(st);
    assert.equal(linux.parseProxyServerSwitch('http://127.0.0.1:7897'), 'http://127.0.0.1:7897');
    assert.equal(linux.parseProxyServerSwitch('127.0.0.1:7897'), 'http://127.0.0.1:7897');
    assert.equal(linux.parseProxyServerSwitch('http=127.0.0.1:7898;https=127.0.0.1:7897'), 'http://127.0.0.1:7897');
    assert.equal(linux.parseProxyServerSwitch('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');

    const env = {};
    const url = linux.syncProxyEnvSync({
      env,
      proxySwitch: 'http://127.0.0.1:7897',
      proxyBypassSwitch: 'localhost;127.0.0.1,.local',
    });
    assert.equal(url, 'http://127.0.0.1:7897');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7897');
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,.local');
  });

  await t.test('parses GNOME manual proxy and ignore-hosts from gsettings', st => {
    const {linux} = loadLinuxWithMocks(st);
    const sample = [
      "org.gnome.system.proxy mode 'manual'",
      "org.gnome.system.proxy ignore-hosts ['localhost', '127.0.0.1', '::1']",
      "org.gnome.system.proxy.http host '127.0.0.1'",
      'org.gnome.system.proxy.http port 7897',
      "org.gnome.system.proxy.https host '127.0.0.1'",
      'org.gnome.system.proxy.https port 7897',
    ].join('\n');
    const env = {};
    const url = linux.syncProxyEnvSync({
      env,
      proxySwitch: '',
      readGsettings: () => sample,
      readKioslaverc: () => null,
    });
    assert.equal(url, 'http://127.0.0.1:7897');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7897');
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7897');
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,::1');
  });

  await t.test('ignores GNOME gsettings when mode is none and falls back to KDE kioslaverc', st => {
    const {linux} = loadLinuxWithMocks(st);
    const kdeSample = [
      '[Proxy Settings]',
      'ProxyType=1',
      'httpsProxy=http://127.0.0.1 7897',
      'NoProxyFor=localhost,127.0.0.1',
    ].join('\n');
    const env = {};
    const url = linux.syncProxyEnvSync({
      env,
      proxySwitch: '',
      readGsettings: () => "org.gnome.system.proxy mode 'none'\n",
      readKioslaverc: () => kdeSample,
    });
    assert.equal(url, 'http://127.0.0.1:7897');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7897');
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1');

    const kdeSocksReversed = [
      '[Proxy Settings]',
      'ProxyType=1',
      'socksProxy=127.0.0.1 1080',
      'NoProxyFor=example.com',
      'ReversedException=true',
    ].join('\n');
    const envSocks = {};
    const socksUrl = linux.syncProxyEnvSync({
      env: envSocks,
      proxySwitch: '',
      readGsettings: () => null,
      readKioslaverc: () => kdeSocksReversed,
    });
    assert.equal(socksUrl, 'socks5://127.0.0.1:1080');
    assert.equal(envSocks.NO_PROXY, 'localhost,127.0.0.1,::1');
  });

  await t.test('does not override explicit proxy env vars', st => {
    const {linux} = loadLinuxWithMocks(st);
    let called = false;
    const env = {HTTPS_PROXY: 'http://127.0.0.1:9999'};
    const url = linux.syncProxyEnvSync({
      env,
      proxySwitch: 'http://127.0.0.1:7897',
      readGsettings: () => { called = true; return ''; },
    });
    assert.equal(url, null);
    assert.equal(called, false);
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:9999');
  });
});
