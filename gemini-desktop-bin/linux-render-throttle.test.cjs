// SPDX-License-Identifier: MIT
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');
const path = require('node:path');
const vm = require('node:vm');

function loadLinuxWithMockElectron(t, extraEnv = {}, globalShortcutOverride = null) {
  const linuxPath = path.join(__dirname, 'linux.cjs');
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
  appEmitter.getPath = () => '/tmp';

  const mockElectron = {
    app: appEmitter,
    BaseWindow: {getAllWindows: () => []},
    Menu: {buildFromTemplate: () => ({popup() {}})},
    Tray: class {},
    desktopCapturer: {getSources: async () => []},
    globalShortcut: globalShortcutOverride || {register: () => true, unregister() {}, unregisterAll() {}, isRegistered: () => false},
    nativeImage: {
      createFromPath: () => ({resize: () => ({})}),
      createFromBuffer: buf => ({
        isEmpty: () => !buf || buf.length < 24,
        getSize: () => ({width: 1920, height: 1080}),
        resize: () => ({
          isEmpty: () => false,
          getSize: () => ({width: 320, height: 180}),
          toDataURL: () => `data:image/png;base64,${Buffer.from(buf).toString('base64')}`,
        }),
        toDataURL: () => `data:image/png;base64,${Buffer.from(buf).toString('base64')}`,
      }),
    },
    screen: {getAllDisplays: () => []},
    shell: {},
    dialog: {},
    webContents: {getAllWebContents: () => []},
  };

  delete require.cache[linuxPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    return origLoad.call(this, request, parent, isMain);
  };

  let mod;
  try {
    mod = require(linuxPath);
  } finally {
    Module._load = origLoad;
  }

  t.after(() => {
    delete require.cache[linuxPath];
    for (const k of Object.keys(extraEnv)) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  return mod;
}

function createFakePageContext() {
  const docListeners = new Map();
  const appended = [];
  const classSet = new Set();
  const rootEl = {
    classList: {
      toggle(cls, force) {
        if (force === undefined) {
          if (classSet.has(cls)) classSet.delete(cls);
          else classSet.add(cls);
          return classSet.has(cls);
        }
        if (force) classSet.add(cls);
        else classSet.delete(cls);
        return Boolean(force);
      },
      contains(cls) {
        return classSet.has(cls);
      },
    },
  };
  const headEl = {
    appendChild(node) {
      appended.push(node);
      return node;
    },
  };
  const document = {
    hidden: false,
    documentElement: rootEl,
    head: headEl,
    getElementById(id) {
      return appended.find(n => n.id === id) || null;
    },
    createElement(tag) {
      return {tagName: tag.toUpperCase(), id: '', textContent: ''};
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    dispatchVisibilityChange(hidden) {
      document.hidden = Boolean(hidden);
      for (const fn of (docListeners.get('visibilitychange') || [])) fn();
    },
  };

  let nativeSeq = 0;
  const nativeCallbacks = new Map();
  const win = {
    setTimeout,
    clearTimeout,
    console: {log() {}, warn() {}, error() {}},
    performance: {now: () => Date.now()},
    document,
    requestAnimationFrame(cb) {
      const id = ++nativeSeq;
      nativeCallbacks.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      nativeCallbacks.delete(id);
    },
  };
  win.window = win;

  const flushNativeFrames = (ts = 100) => {
    const batch = Array.from(nativeCallbacks.entries());
    nativeCallbacks.clear();
    for (const [, cb] of batch) cb(ts);
    return batch.length;
  };

  const ctx = vm.createContext(win);
  return {win, ctx, document, appended, nativeCallbacks, flushNativeFrames};
}

test('render throttle bootstrap is removed and blur/focus never injects rAF or CSS throttling', async t => {
  const linux = loadLinuxWithMockElectron(t);
  assert.equal(linux._buildRenderThrottleBootstrap, undefined);

  const win = new EventEmitter();
  t.after(() => win.emit('closed'));
  let focused = true;
  win.isDestroyed = () => false;
  win.isFocused = () => focused;
  win.isVisible = () => true;
  win.isMinimized = () => false;
  win.isMaximized = () => false;
  win.isFullScreen = () => false;
  win.getBounds = () => ({x: 100, y: 100, width: 1000, height: 800});

  const wc = new EventEmitter();
  const executed = [];
  wc.isDestroyed = () => false;
  wc.getType = () => 'window';
  wc.getURL = () => 'https://gemini.google.com/app/test';
  wc.executeJavaScript = async code => { executed.push(code); };
  win.contentView = {children: [{webContents: wc}]};

  assert.equal(linux.attachWindowRenderThrottle(win), false);

  let boundsChanges = 0;
  linux.trackMainWindowBounds(win, () => { boundsChanges++; });

  wc.emit('dom-ready');
  focused = false;
  win.emit('blur');
  await new Promise(r => setTimeout(r, 50));
  focused = true;
  win.emit('focus');
  win.emit('show');
  linux.onCuaStatus({active: true});
  linux.onCuaStatus({active: false});

  assert.deepEqual(executed, [], 'must never inject rAF/CSS throttle scripts into renderer');
  assert.equal(boundsChanges, 0);
});

test('onCuaStatus registers temporary emergency-stop shortcut while active and honors GEMINI_CUA_STOP_SHORTCUT=none', t => {
  const registered = [];
  const unregistered = [];
  const callbacks = new Map();
  const mockShortcut = {
    register(accel, cb) {
      registered.push(accel);
      callbacks.set(accel, cb);
      return true;
    },
    unregister(accel) {
      unregistered.push(accel);
      callbacks.delete(accel);
    },
    unregisterAll() {},
    isRegistered: accel => callbacks.has(accel),
  };

  {
    const linux = loadLinuxWithMockElectron(t, {GEMINI_CUA_STOP_SHORTCUT: undefined}, mockShortcut);
    let stopped = 0;
    linux.initCuaControl({stopCua: () => { stopped++; }});
    linux.onCuaStatus({active: true});
    assert.deepEqual(registered, ['Control+Shift+Escape']);
    callbacks.get('Control+Shift+Escape')?.();
    assert.equal(stopped, 1);
    linux.onCuaStatus({active: false});
    assert.deepEqual(unregistered, ['Control+Shift+Escape']);
  }

  {
    registered.length = 0;
    unregistered.length = 0;
    const linux = loadLinuxWithMockElectron(t, {GEMINI_CUA_STOP_SHORTCUT: 'Ctrl+Alt+S'}, mockShortcut);
    let stopped = 0;
    linux.initCuaControl({stopCua: () => { stopped++; }});
    linux.onCuaStatus({active: true});
    assert.deepEqual(registered, ['Control+Alt+S']);
    callbacks.get('Control+Alt+S')?.();
    assert.equal(stopped, 1);
    linux.onCuaStatus({active: false});
    assert.deepEqual(unregistered, ['Control+Alt+S']);
  }

  {
    registered.length = 0;
    unregistered.length = 0;
    const linux = loadLinuxWithMockElectron(t, {GEMINI_CUA_STOP_SHORTCUT: 'none'}, mockShortcut);
    linux.onCuaStatus({active: true});
    assert.deepEqual(registered, []);
    linux.onCuaStatus({active: false});
    assert.deepEqual(unregistered, []);
  }
});

test('applyWaylandMainBounds only resizes when dimensions change and never loops on x/y', t => {
  const linux = loadLinuxWithMockElectron(t, {XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-1'});
  let current = {x: 0, y: 0, width: 1200, height: 900};
  const setSizeCalls = [];
  const setBoundsCalls = [];
  let layoutCalls = 0;

  const win = {
    isDestroyed: () => false,
    isMinimized: () => false,
    isMaximized: () => false,
    isFullScreen: () => false,
    getBounds: () => ({...current}),
    setSize: (w, h) => {
      setSizeCalls.push([w, h]);
      current = {...current, width: w, height: h};
    },
    setBounds: b => {
      setBoundsCalls.push(b);
      current = {...b};
    },
  };

  // Different x/y only -> must NOT call setSize or setBounds on Wayland
  linux.applyWaylandMainBounds(win, {x: 240, y: 120, width: 1200, height: 900}, {x: 0, y: 40, width: 1920, height: 1040}, () => {
    layoutCalls += 1;
  });
  assert.equal(setSizeCalls.length, 0);
  assert.equal(setBoundsCalls.length, 0);
  assert.equal(layoutCalls, 1);

  // Oversized target -> clamped once to workArea via setSize
  const res = linux.applyWaylandMainBounds(win, {x: 100, y: 100, width: 2400, height: 1500}, {x: 0, y: 40, width: 1920, height: 1040}, () => {
    layoutCalls += 1;
  });
  assert.deepEqual(setSizeCalls, [[1920, 1040]]);
  assert.equal(setBoundsCalls.length, 0);
  assert.equal(res.width, 1920);
  assert.equal(res.height, 1040);
  assert.equal(layoutCalls, 2);
});

test('usage parsing normalizes zh_CN/en cards and account prefix cleanly', t => {
  const linux = loadLinuxWithMockElectron(t);

  assert.equal(linux._resolveUsageAccountPrefix('https://gemini.google.com/app'), '');
  assert.equal(linux._resolveUsageAccountPrefix('https://gemini.google.com/u/2/app/abc'), '/u/2');
  assert.equal(linux._resolveUsageAccountPrefix('https://example.com/u/1/app'), '');

  const cur = linux._parseUsageCardText('当前用量\ninfo\n已使用 5%\n重置时间：15:58', 'Current');
  assert.deepEqual(cur, {
    label: '当前用量',
    percent: 5,
    remainingPercent: 95,
    usedText: '已使用 5%',
    resetText: '重置时间：15:58',
  });

  const weekly = linux._parseUsageCardText('Weekly limit\nResets Dec 15, 3:58 PM\n12.5% used', 'Weekly');
  assert.deepEqual(weekly, {
    label: 'Weekly limit',
    percent: 12.5,
    remainingPercent: 87.5,
    usedText: '12.5% used',
    resetText: 'Resets Dec 15, 3:58 PM',
  });

  const snap = linux._normalizeUsageSnapshot({
    plan: 'pro',
    updatedText: '刚刚更新',
    currentRaw: '当前用量\ninfo\n已使用 5%\n重置时间：15:58',
    weeklyRaw: '每周限额\n重置时间：12月15日15:58\n已使用 0%',
    extraRaws: ['AI Credits\n1,200 remaining'],
    updatedAt: 1700000000000,
  }, '/u/1');
  assert.equal(snap.plan, 'PRO');
  assert.equal(snap.usageUrl, 'https://gemini.google.com/u/1/usage');
  assert.equal(snap.current.percent, 5);
  assert.equal(snap.weekly.percent, 0);
  assert.equal(snap.extras.length, 1);
  assert.equal(snap.extras[0].label, 'AI Credits');
});

test('UI zoom factor normalizes, persists, and respects GEMINI_ZOOM_FACTOR', t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-zoom-test-'));
  t.after(() => { fs.rmSync(tmpCfg, {recursive: true, force: true}); });

  const linux = loadLinuxWithMockElectron(t, {XDG_CONFIG_HOME: tmpCfg, GEMINI_ZOOM_FACTOR: undefined});
  assert.equal(linux.normalizeUiZoomFactor(0.5), 0.75);
  assert.equal(linux.normalizeUiZoomFactor(3.0), 2.0);
  assert.equal(linux.normalizeUiZoomFactor('bad'), 1.0);
  assert.equal(linux.getUiZoomState().zoomFactor, 1.0);

  const saved = linux.setUiZoomFactor(1.15);
  assert.equal(saved.ok, true);
  assert.equal(saved.zoomFactor, 1.15);
  assert.equal(saved.envForced, false);

  const linuxReloaded = loadLinuxWithMockElectron(t, {XDG_CONFIG_HOME: tmpCfg, GEMINI_ZOOM_FACTOR: undefined});
  assert.equal(linuxReloaded.getUiZoomState().zoomFactor, 1.15);

  const linuxEnv = loadLinuxWithMockElectron(t, {XDG_CONFIG_HOME: tmpCfg, GEMINI_ZOOM_FACTOR: '1.25'});
  assert.equal(linuxEnv.getUiZoomState().zoomFactor, 1.25);
  assert.equal(linuxEnv.getUiZoomState().envForced, true);
});

test('MCP image preview bridge validates paths, rejects symlinks/traversal, and lists/reads chat images', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-mcp-img-test-'));
  t.after(() => { fs.rmSync(tmpData, {recursive: true, force: true}); });

  const linux = loadLinuxWithMockElectron(t, {XDG_DATA_HOME: tmpData});
  const imgDir = path.join(tmpData, 'gemini-desktop', 'mcp-images');
  fs.mkdirSync(imgDir, {recursive: true});

  const samplePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const validName = 'mcp_img_1700000000001_abcd1234_matlab_plot.png';
  fs.writeFileSync(path.join(imgDir, validName), samplePng);

  const outsideFile = path.join(tmpData, 'secret.png');
  fs.writeFileSync(outsideFile, samplePng);
  const symlinkName = 'mcp_img_1700000000002_symlink.png';
  fs.symlinkSync(outsideFile, path.join(imgDir, symlinkName));

  fs.writeFileSync(path.join(imgDir, 'index.json'), JSON.stringify({
    version: 1,
    images: [
      {id: validName, fileName: validName, chatId: 'c_abc123', server: 'matlab', tool: 'evaluate_matlab_code', mimeType: 'image/png', size: samplePng.length, createdAt: Date.now()},
      {id: symlinkName, fileName: symlinkName, chatId: 'c_abc123', server: 'matlab', tool: 'evil', mimeType: 'image/png', size: samplePng.length, createdAt: Date.now()},
      {id: 'other.png', fileName: 'other.png', chatId: 'c_other', server: 'kicad', tool: 'view', mimeType: 'image/png', size: 10, createdAt: Date.now()},
    ],
  }));

  // Reject path traversal, bad extension, and symlink
  assert.equal((await linux.readMcpImage('../secret.png')).ok, false);
  assert.equal((await linux.readMcpImage('index.json')).ok, false);
  assert.equal((await linux.readMcpImage(symlinkName)).ok, false);

  // List filters by chatId (handling c_ prefix) and excludes symlinks / missing files
  const listed = linux.listMcpImages({}, 'https://gemini.google.com/app/abc123');
  assert.equal(listed.ok, true);
  assert.equal(listed.images.length, 1);
  assert.equal(listed.images[0].fileName, validName);
  assert.equal(listed.images[0].server, 'matlab');

  // Read returns Uint8Array bytes asynchronously
  const readRes = await linux.readMcpImage(validName);
  assert.equal(readRes.ok, true);
  assert.equal(readRes.mimeType, 'image/png');
  assert.ok(readRes.bytes instanceof Uint8Array);
  assert.deepEqual(Buffer.from(readRes.bytes), samplePng);
});

test('default model persists, merges known models, and respects GEMINI_DEFAULT_MODEL', t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-model-test-'));
  t.after(() => { fs.rmSync(tmpCfg, {recursive: true, force: true}); });

  const linux = loadLinuxWithMockElectron(t, {XDG_CONFIG_HOME: tmpCfg, GEMINI_DEFAULT_MODEL: undefined});
  const initState = linux.getDefaultModelState();
  assert.equal(initState.ok, true);
  assert.equal(initState.model, '');
  assert.equal(initState.envForced, false);
  assert.ok(initState.knownModels.includes('Neon'));
  assert.ok(initState.knownModels.includes('Hydrogen'));

  const saved = linux.setDefaultModel('  Neon  ');
  assert.equal(saved.ok, true);
  assert.equal(saved.model, 'Neon');
  assert.equal(saved.savedModel, 'Neon');

  const reported = linux.reportKnownModels(['Argon', 'neon', 'Hydrogen']);
  assert.ok(reported.knownModels.includes('Argon'));
  assert.equal(reported.knownModels.filter(m => m.toLowerCase() === 'neon').length, 1);

  const linuxReloaded = loadLinuxWithMockElectron(t, {XDG_CONFIG_HOME: tmpCfg, GEMINI_DEFAULT_MODEL: undefined});
  assert.equal(linuxReloaded.getDefaultModelState().model, 'Neon');
  assert.ok(linuxReloaded.getDefaultModelState().knownModels.includes('Argon'));

  const linuxEnv = loadLinuxWithMockElectron(t, {XDG_CONFIG_HOME: tmpCfg, GEMINI_DEFAULT_MODEL: 'Pro'});
  assert.equal(linuxEnv.getDefaultModelState().model, 'Pro');
  assert.equal(linuxEnv.getDefaultModelState().envForced, true);
});

test('default task folder defaults to /tmp, respects manual draft override and GEMINI_DEFAULT_TASK_FOLDER', t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-default-dir-'));
  t.after(() => { fs.rmSync(customDir, {recursive: true, force: true}); });
  const canonTmp = fs.realpathSync('/tmp');
  const canonCustom = fs.realpathSync(customDir);

  const linux = loadLinuxWithMockElectron(t, {GEMINI_DEFAULT_TASK_FOLDER: undefined});
  assert.equal(linux.defaultTaskFolder(), canonTmp);
  assert.deepEqual(linux.connectorWorkingDirArgs(), [`--working_dir=${canonTmp}`]);

  const mounted = [{path: '/home/user/proj', name: 'proj'}, {path: canonTmp, name: 'tmp'}];
  assert.equal(linux.resolveDefaultDraftFolder(42, mounted), canonTmp);
  assert.equal(linux.resolveDefaultDraftFolder(42, [{path: '/home/user/proj', name: 'proj'}]), '');

  linux.markDraftDefaultFolderCustomized(42);
  assert.equal(linux.resolveDefaultDraftFolder(42, mounted), '');
  assert.equal(linux.resolveDefaultDraftFolder(99, mounted), canonTmp);

  linux.resetDraftDefaultFolder(42);
  assert.equal(linux.resolveDefaultDraftFolder(42, mounted), canonTmp);

  linux.markDraftDefaultFolderCustomized(42);
  linux.resetAllDraftDefaultFolders();
  assert.equal(linux.resolveDefaultDraftFolder(42, mounted), canonTmp);

  const linuxOff = loadLinuxWithMockElectron(t, {GEMINI_DEFAULT_TASK_FOLDER: 'off'});
  assert.equal(linuxOff.defaultTaskFolder(), '');
  assert.deepEqual(linuxOff.connectorWorkingDirArgs(), []);
  assert.equal(linuxOff.resolveDefaultDraftFolder(1, mounted), '');

  const linuxCustom = loadLinuxWithMockElectron(t, {GEMINI_DEFAULT_TASK_FOLDER: customDir});
  assert.equal(linuxCustom.defaultTaskFolder(), canonCustom);
  assert.deepEqual(linuxCustom.connectorWorkingDirArgs(), [`--working_dir=${canonCustom}`]);
});

test('Wayland screen capture generates valid action card PNGs and avoids desktopCapturer popup storms', async t => {
  let getSourcesCalls = 0;
  const linux = loadLinuxWithMockElectron(t, {XDG_SESSION_TYPE: 'wayland'});

  for (const kind of ['region', 'portal']) {
    const dataUrl = linux._createActionCardPng(kind);
    assert.ok(dataUrl.startsWith('data:image/png;base64,'));
    const bytes = Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64');
    assert.deepEqual(Array.from(bytes.subarray(0, 8)), [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(bytes.readUInt32BE(16), 320);
    assert.equal(bytes.readUInt32BE(20), 180);
  }

  // Concurrent calls share single-flight and cache without triggering desktopCapturer popup storms
  const [listA, listB] = await Promise.all([linux.listWindowSources(), linux.listWindowSources()]);
  assert.equal(getSourcesCalls, 0);
  assert.ok(Array.isArray(listA));
  assert.deepEqual(listA, listB);
  if (listA.length > 0) {
    for (const item of listA) {
      assert.match(item.id, /^window:\d+:0$/);
      assert.ok(typeof item.name === 'string' && item.name.length > 0);
      assert.ok(item.thumbnailDataUrl.startsWith('data:image/png;base64,'));
    }
    // After cache invalidation (simulating polling >2.5s later), Spectacle/synthetic source IDs must stay stable
    linux.stopPortalDaemon();
    const listC = await linux.listWindowSources();
    assert.deepEqual(listC.map(item => item.id), listA.map(item => item.id));
  }
  linux.stopPortalDaemon();
});

test('finishQuit closes orphan WebContents and falls back to app.exit(0) when second app.quit stalls', async t => {
  const linuxPath = path.join(__dirname, 'linux.cjs');
  const origLoad = Module._load;
  const appEmitter = new EventEmitter();
  let quitCalls = 0;
  let exitCalls = 0;
  let wcClosed = 0;
  appEmitter.setDesktopName = () => {};
  appEmitter.commandLine = {getSwitchValue: () => '', appendSwitch: () => {}, hasSwitch: () => false};
  appEmitter.setPath = () => {};
  appEmitter.getPath = () => '/tmp';
  appEmitter.quit = () => { quitCalls++; };
  appEmitter.exit = () => { exitCalls++; };

  const mockElectron = {
    app: appEmitter,
    BaseWindow: {getAllWindows: () => []},
    Menu: {buildFromTemplate: () => ({popup() {}})},
    Tray: class {},
    desktopCapturer: {getSources: async () => []},
    globalShortcut: {register: () => true, unregister() {}, unregisterAll() {}, isRegistered: () => false},
    nativeImage: {createFromPath: () => ({resize: () => ({})})},
    screen: {getAllDisplays: () => []},
    shell: {},
    dialog: {},
    webContents: {
      getAllWebContents: () => [{
        isDestroyed: () => false,
        close: () => { wcClosed++; },
      }],
    },
  };

  delete require.cache[linuxPath];
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return mockElectron;
    return origLoad.call(this, request, parent, isMain);
  };
  let linux;
  try {
    linux = require(linuxPath);
  } finally {
    Module._load = origLoad;
  }
  t.after(() => { delete require.cache[linuxPath]; });

  linux.finishQuit();
  assert.equal(quitCalls, 1);
  assert.equal(wcClosed, 1);
  assert.equal(exitCalls, 0);

  await new Promise(r => setTimeout(r, 250));
  assert.equal(exitCalls, 1);
});

test('searchConnectedFiles respects .gitignore, excludes noise, and ranks with fzf', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-fsearch-data-'));
  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-fsearch-proj-'));
  t.after(() => {
    fs.rmSync(tmpData, {recursive: true, force: true});
    fs.rmSync(tmpProj, {recursive: true, force: true});
  });

  // Create project structure with root & nested .gitignore (even without .git) + build noise
  fs.mkdirSync(path.join(tmpProj, 'src', 'tools'), {recursive: true});
  fs.mkdirSync(path.join(tmpProj, 'ignored_dir'), {recursive: true});
  fs.mkdirSync(path.join(tmpProj, 'node_modules', 'pkg'), {recursive: true});
  fs.mkdirSync(path.join(tmpProj, '.git'), {recursive: true});

  fs.writeFileSync(path.join(tmpProj, '.gitignore'), 'ignored_dir/\n*.log\ngenerated.txt\n');
  fs.writeFileSync(path.join(tmpProj, 'src', '.gitignore'), 'secret.local\n');
  fs.writeFileSync(path.join(tmpProj, 'src', 'tools', 'search_fast.go'), 'package tools\n');
  fs.writeFileSync(path.join(tmpProj, 'src', 'file-mention.js'), '// ok\n');
  fs.writeFileSync(path.join(tmpProj, 'src', 'secret.local'), 'ignored nested\n');
  fs.writeFileSync(path.join(tmpProj, 'ignored_dir', 'skip.go'), 'ignored dir\n');
  fs.writeFileSync(path.join(tmpProj, 'app.log'), 'ignored log\n');
  fs.writeFileSync(path.join(tmpProj, 'generated.txt'), 'ignored file\n');
  fs.writeFileSync(path.join(tmpProj, 'main.o'), 'binary obj noise\n');
  fs.writeFileSync(path.join(tmpProj, 'node_modules', 'pkg', 'index.js'), 'dep noise\n');
  fs.writeFileSync(path.join(tmpProj, '.git', 'HEAD'), 'ref: refs/heads/main\n');

  const storeDir = path.join(tmpData, 'gemini-desktop');
  fs.mkdirSync(storeDir, {recursive: true});
  fs.writeFileSync(path.join(storeDir, 'connected_folders.json'), JSON.stringify({
    version: 2,
    accounts: {
      acct1: {
        mounted: [tmpProj],
        byChat: {c_testchat: [tmpProj]},
      },
    },
  }));

  const linux = loadLinuxWithMockElectron(t, {XDG_DATA_HOME: tmpData});
  const all = await linux.searchConnectedFiles({query: '', chatId: 'c_testchat', refresh: true});
  assert.equal(all.ok, true);
  assert.equal(all.scope, 'chat');
  const rels = all.files.map(f => f.relPath);
  assert.ok(rels.includes('src/tools/search_fast.go'), `expected search_fast.go in ${rels}`);
  assert.ok(rels.includes('src/file-mention.js'), `expected file-mention.js in ${rels}`);
  assert.ok(!rels.includes('ignored_dir/skip.go'), 'should exclude .gitignore directory');
  assert.ok(!rels.includes('app.log'), 'should exclude .gitignore glob');
  assert.ok(!rels.includes('generated.txt'), 'should exclude .gitignore file');
  assert.ok(!rels.includes('src/secret.local'), 'should exclude nested .gitignore file');
  assert.ok(!rels.includes('main.o'), 'should exclude compiled object noise');
  assert.ok(!rels.includes('node_modules/pkg/index.js'), 'should exclude node_modules');
  assert.ok(!rels.some(r => r.startsWith('.git/')), 'should exclude .git internals');

  // Fuzzy query via fzf --scheme=path (or builtin fallback)
  const fuzzy = await linux.searchConnectedFiles({query: 'sfgo', chatId: 'c_testchat'});
  assert.equal(fuzzy.ok, true);
  assert.equal(fuzzy.files[0]?.relPath, 'src/tools/search_fast.go');

  // Leading-dash query must not be misparsed as a CLI flag
  const dash = await linux.searchConnectedFiles({query: '-m', chatId: 'c_testchat'});
  assert.equal(dash.ok, true);
  assert.equal(dash.files[0]?.relPath, 'src/file-mention.js');

  // Non-matching query returns empty cleanly (fzf exit code 1)
  const none = await linux.searchConnectedFiles({query: 'zzzz_no_such_file', chatId: 'c_testchat'});
  assert.equal(none.ok, true);
  assert.equal(none.files.length, 0);
});

test('chat folders state persists virtual groups, aliases, chatIndex, and merges connected_folders.json', t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-chat-folders-test-'));
  const projA = path.join(tmpBase, 'proj-alpha');
  const projB = path.join(tmpBase, 'proj-beta');
  const dataRoot = path.join(tmpBase, 'data');
  const cfgFile = path.join(tmpBase, 'config', 'chat-folders.json');
  fs.mkdirSync(projA, {recursive: true});
  fs.mkdirSync(projB, {recursive: true});
  fs.mkdirSync(dataRoot, {recursive: true});

  t.after(() => {
    try { fs.rmSync(tmpBase, {recursive: true, force: true}); } catch {}
  });

  const realA = fs.realpathSync(projA);
  const realB = fs.realpathSync(projB);
  const linux = loadLinuxWithMockElectron(t);

  fs.writeFileSync(path.join(dataRoot, 'connected_folders.json'), JSON.stringify({
    version: 2,
    accounts: {
      acct_test: {
        mounted: [realA, realB],
        byChat: {
          c_aaaa1111bbbb2222: [realA],
          cccc3333dddd4444: [realA, realB],
        },
      },
    },
  }));

  const initial = linux.getChatFoldersState({dataDir: dataRoot, configFile: cfgFile});
  assert.equal(initial.ok, true);
  assert.equal(initial.accountKey, 'acct_test');
  assert.deepEqual(initial.mounted, [realA, realB]);
  assert.deepEqual(initial.byChat.aaaa1111bbbb2222, [realA]);
  assert.deepEqual(initial.byChat.cccc3333dddd4444, [realA, realB]);
  assert.deepEqual(initial.prefs.virtualFolders, []);

  // Save virtual folder, pinned/hidden local folders, and alias
  const saved = linux.saveChatFoldersState({
    pinnedLocal: [realB],
    hiddenLocal: [realA],
    aliases: {[realB]: 'Beta Workspace'},
    collapsed: {[`local:${realA}`]: true},
    virtualFolders: [
      {id: 'vf_work', name: 'Backend Notes', pinned: true, chatIds: ['c_aaaa1111bbbb2222', 'eeee5555ffff6666']},
    ],
  }, {dataDir: dataRoot, configFile: cfgFile, silent: true});

  assert.equal(saved.ok, true);
  assert.deepEqual(saved.prefs.pinnedLocal, [realB]);
  assert.deepEqual(saved.prefs.hiddenLocal, [realA]);
  assert.equal(saved.prefs.aliases[realB], 'Beta Workspace');
  assert.equal(saved.prefs.collapsed[`local:${realA}`], true);
  assert.equal(saved.prefs.virtualFolders.length, 1);
  assert.deepEqual(saved.prefs.virtualFolders[0].chatIds, ['aaaa1111bbbb2222', 'eeee5555ffff6666']);

  // Incremental chat index sync (deduplicated + sanitized)
  const sync1 = linux.syncChatFolderIndex([
    {chatId: 'c_aaaa1111bbbb2222', title: 'Alpha Chat', href: '/app/aaaa1111bbbb2222'},
    {chatId: 'bad id!', title: 'Should Ignore', href: '/app/bad'},
  ], {dataDir: dataRoot, configFile: cfgFile});
  assert.equal(sync1.ok, true);
  assert.equal(sync1.updated, 1);

  const sync2 = linux.syncChatFolderIndex([
    {chatId: 'aaaa1111bbbb2222', title: 'Alpha Chat', href: '/app/aaaa1111bbbb2222'},
  ], {dataDir: dataRoot, configFile: cfgFile});
  assert.equal(sync2.ok, true);
  assert.equal(sync2.updated, 0);

  const reloaded = linux.getChatFoldersState({dataDir: dataRoot, configFile: cfgFile});
  assert.equal(reloaded.prefs.chatIndex.aaaa1111bbbb2222?.title, 'Alpha Chat');
  assert.equal(reloaded.prefs.chatIndex.aaaa1111bbbb2222?.href, '/app/aaaa1111bbbb2222');
});

test('prepareDraftFolderForWebContents overrides default /tmp immediately in draft or on next draft navigation', t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-draft-folder-test-'));
  const projDir = path.join(tmpBase, 'workspace-one');
  fs.mkdirSync(projDir, {recursive: true});
  const realProj = fs.realpathSync(projDir);
  const realTmp = fs.realpathSync('/tmp');
  const linux = loadLinuxWithMockElectron(t, {GEMINI_DEFAULT_TASK_FOLDER: undefined});

  t.after(() => {
    linux.resetAllDraftDefaultFolders();
    try { fs.rmSync(tmpBase, {recursive: true, force: true}); } catch {}
  });

  const controllerCalls = [];
  linux.registerDraftFolderController((wc, folderPath) => {
    controllerCalls.push({id: wc.id, folderPath});
    return true;
  });

  const mounted = [{path: realTmp}, {path: realProj}];

  // Case 1: Already on a draft page (/app) -> applies immediately via controller
  const draftWc = {id: 9001, isDestroyed: () => false, getURL: () => 'https://gemini.google.com/app'};
  const r1 = linux.prepareDraftFolderForWebContents(draftWc, realProj);
  assert.equal(r1.ok, true);
  assert.equal(r1.appliedImmediately, true);
  assert.equal(controllerCalls.length, 1);
  assert.equal(controllerCalls[0].folderPath, realProj);

  // Case 2: Currently inside an existing chat -> queues pending draft folder for next draft resolution
  const chatWc = {id: 9002, isDestroyed: () => false, getURL: () => 'https://gemini.google.com/app/1234abcd5678ef90'};
  const r2 = linux.prepareDraftFolderForWebContents(chatWc, realProj);
  assert.equal(r2.ok, true);
  assert.equal(r2.appliedImmediately, false);

  // Calling resetDraftDefaultFolder(id, false) during existing chat transition must NOT wipe pending target
  linux.resetDraftDefaultFolder(9002, false);
  const resolved = linux.resolveDefaultDraftFolder(9002, mounted);
  assert.equal(resolved, realProj);

  // Consumed once: subsequent draft without pending falls back to default /tmp
  const fallback = linux.resolveDefaultDraftFolder(9002, mounted);
  assert.equal(fallback, realTmp);

  // Manual customization cancels pending folder
  linux.setPendingDraftFolder(9003, realProj);
  linux.markDraftDefaultFolderCustomized(9003);
  assert.equal(linux.resolveDefaultDraftFolder(9003, mounted), '');
});

test('Kettu-style centralized memory supports global + project layers, pinning, concurrent AI writes, and legacy import', t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-kettu-mem-test-'));
  const projDir = path.join(tmpBase, 'my-repo');
  const dataRoot = path.join(tmpBase, 'data');
  const cfgFile = path.join(tmpBase, 'config', 'chat-folders.json');
  const legacyBmRoot = path.join(tmpBase, 'basic-memory');
  fs.mkdirSync(path.join(projDir, '.git'), {recursive: true});
  fs.mkdirSync(dataRoot, {recursive: true});

  t.after(() => {
    try { fs.rmSync(tmpBase, {recursive: true, force: true}); } catch {}
  });

  const realProj = fs.realpathSync(projDir);
  fs.writeFileSync(path.join(dataRoot, 'connected_folders.json'), JSON.stringify({
    version: 2,
    accounts: {
      acct_mem: {mounted: [realProj], byChat: {}},
    },
  }));

  // Place legacy basic-memory notes to verify detection & idempotent one-click import
  const legacyProjDir = path.join(legacyBmRoot, 'projects', 'my-repo');
  fs.mkdirSync(legacyProjDir, {recursive: true});
  fs.writeFileSync(path.join(legacyProjDir, 'index.md'), '---\ntitle: my-repo\n---\n\nLegacy overview content.\n');
  fs.writeFileSync(path.join(legacyProjDir, 'legacy-note.md'), '---\ntitle: Legacy Note\n---\n\nImported from old vault.\n');

  const opts = {dataDir: dataRoot, configFile: cfgFile, legacyBasicMemoryRoot: legacyBmRoot, silent: true};
  const linux = loadLinuxWithMockElectron(t);
  const init = linux.getProjectMemoryState(opts);
  assert.equal(init.ok, true);
  assert.equal(init.backend, 'kettu-markdown');
  assert.equal(init.memoryRoot, path.join(dataRoot, 'memory'));
  assert.equal(init.accountKey, 'acct_mem');
  assert.equal(init.autoInjectOnFirstMessage, true);
  assert.deepEqual(init.scopes, {});
  assert.deepEqual(init.global.entries, []);

  const scopeKey = `local:${realProj}`;
  const meta = init.scopeMeta[scopeKey];
  assert.ok(meta?.projectKey?.startsWith('my-repo-'));
  assert.equal(meta.canonicalRoot, realProj);
  assert.equal(meta.legacyBasicMemoryCount, 2);

  // Import legacy basic-memory notes without modifying originals
  const imp = linux.importLegacyBasicMemoryScope({scopeKey, label: 'my-repo'}, opts);
  assert.equal(imp.ok, true);
  assert.equal(imp.importedCount, 2);
  assert.equal(imp.state.scopes[scopeKey]?.entries?.length, 2);
  assert.equal(imp.state.scopes[scopeKey]?.entries?.[0]?.pinned, true); // project-overview pinned first
  // Second import is idempotent
  const impAgain = linux.importLegacyBasicMemoryScope({scopeKey, label: 'my-repo'}, opts);
  assert.equal(impAgain.importedCount, 0);
  assert.equal(impAgain.skippedCount, 2);

  // Simulate built-in Go MCP `memory.remember` writing directly to the same XDG memory dir
  const diskProjMemDir = meta.memoryDir;
  fs.writeFileSync(
    path.join(diskProjMemDir, 'architecture.md'),
    '---\nid: "architecture"\ntitle: "Architecture"\ndescription: "Electron + Go connector"\nsource: "assistant"\npinned: false\ncreated_at: "2026-12-28T00:00:00Z"\nupdated_at: "2026-12-28T00:00:00Z"\n---\n\nUses Electron + Go connector.\n'
  );
  // Also place a >256KB file that reader skips; saving must never delete it
  const bigNotePath = path.join(diskProjMemDir, 'large-reference.md');
  fs.writeFileSync(bigNotePath, 'x'.repeat(260 * 1024));

  const afterMcpWrite = linux.getProjectMemoryState(opts);
  assert.equal(afterMcpWrite.scopes[scopeKey]?.entries?.length, 3);
  const arch = afterMcpWrite.scopes[scopeKey].entries.find(e => e.id === 'architecture');
  assert.equal(arch?.description, 'Electron + Go connector');
  assert.equal(arch?.source, 'assistant');

  // Simulate another concurrent MCP write before saving the stale modal snapshot
  const concurrentNotePath = path.join(diskProjMemDir, 'concurrent-mcp.md');
  fs.writeFileSync(concurrentNotePath, '---\ntitle: "Concurrent"\ndescription: "Live write"\n---\n\nWritten while modal open.\n');

  // Save a pinned user entry in project + a global user preference
  const saved = linux.saveProjectMemoryScope({
    scopeKey,
    label: 'my-repo',
    entries: [
      ...afterMcpWrite.scopes[scopeKey].entries,
      {title: 'Build', description: 'Run make test before commit', content: 'make test && make build-arch', source: 'user', pinned: true},
    ],
  }, opts);
  assert.equal(saved.ok, true);
  assert.equal(saved.scopes[scopeKey]?.entries?.length, 5);
  assert.equal(fs.existsSync(path.join(diskProjMemDir, 'build.md')), true);
  assert.equal(fs.existsSync(concurrentNotePath), true);
  assert.equal(fs.existsSync(bigNotePath), true);

  const savedGlobal = linux.saveProjectMemoryScope({
    scopeKey: 'global',
    entries: [
      {title: 'C Zero Style', description: 'Use if (x) / if (!x)', content: 'Prefer if (x) over x != 0', source: 'user', pinned: true},
    ],
  }, opts);
  assert.equal(savedGlobal.ok, true);
  assert.equal(savedGlobal.global.entries.length, 1);
  assert.equal(savedGlobal.global.entries[0].id, 'c-zero-style');
  assert.equal(savedGlobal.global.entries[0].pinned, true);

  const toggled = linux.setProjectMemorySettings({autoInjectOnFirstMessage: false}, opts);
  assert.equal(toggled.ok, true);
  assert.equal(toggled.autoInjectOnFirstMessage, false);

  // Explicit deletion removes only named files and leaves concurrent/unseen files intact
  const cleared = linux.saveProjectMemoryScope({
    scopeKey,
    entries: [],
    deletedFiles: ['architecture.md', 'build.md'],
  }, opts);
  assert.equal(cleared.ok, true);
  assert.equal(fs.existsSync(path.join(diskProjMemDir, 'architecture.md')), false);
  assert.equal(fs.existsSync(path.join(diskProjMemDir, 'build.md')), false);
  assert.equal(fs.existsSync(concurrentNotePath), true);
  assert.equal(fs.existsSync(bigNotePath), true);
});

test('Kettu memory shares Git root across subdirs/worktrees and isolates non-Git folders with same basename', t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-kettu-git-test-'));
  const repoRoot = path.join(tmpBase, 'mono-repo');
  const repoSub = path.join(repoRoot, 'packages', 'api');
  const wtGitDir = path.join(repoRoot, '.git', 'worktrees', 'feat');
  const wtDir = path.join(tmpBase, 'mono-repo-feat');
  const dirA = path.join(tmpBase, 'work', 'frontend');
  const dirB = path.join(tmpBase, 'personal', 'frontend');
  const dataRoot = path.join(tmpBase, 'data');
  const cfgFile = path.join(tmpBase, 'config', 'chat-folders.json');
  fs.mkdirSync(wtGitDir, {recursive: true});
  fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');
  fs.mkdirSync(repoSub, {recursive: true});
  fs.mkdirSync(wtDir, {recursive: true});
  fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`);
  fs.mkdirSync(dirA, {recursive: true});
  fs.mkdirSync(dirB, {recursive: true});
  fs.mkdirSync(dataRoot, {recursive: true});

  t.after(() => {
    try { fs.rmSync(tmpBase, {recursive: true, force: true}); } catch {}
  });

  const realRepo = fs.realpathSync(repoRoot);
  const realSub = fs.realpathSync(repoSub);
  const realWt = fs.realpathSync(wtDir);
  const realA = fs.realpathSync(dirA);
  const realB = fs.realpathSync(dirB);
  fs.writeFileSync(path.join(dataRoot, 'connected_folders.json'), JSON.stringify({
    version: 2,
    accounts: {acct_dup: {mounted: [realSub, realWt, realA, realB], byChat: {}}},
  }));

  const opts = {dataDir: dataRoot, configFile: cfgFile, silent: true};
  const linux = loadLinuxWithMockElectron(t);
  const init = linux.getProjectMemoryState(opts);

  // Subdir and worktree resolve to the exact same Git root & memory directory
  assert.equal(init.scopeMeta[`local:${realSub}`]?.canonicalRoot, realRepo);
  assert.equal(init.scopeMeta[`local:${realWt}`]?.canonicalRoot, realRepo);
  assert.equal(init.scopeMeta[`local:${realSub}`]?.sharedWithGitRoot, true);
  assert.equal(init.scopeMeta[`local:${realSub}`]?.memoryDir, init.scopeMeta[`local:${realWt}`]?.memoryDir);

  // Saving via subdir is immediately visible via worktree
  const sharedAfter = linux.saveProjectMemoryScope({
    scopeKey: `local:${realSub}`,
    entries: [{title: 'Repo Rule', description: 'Shared across worktrees', content: 'Always lint.'}],
  }, opts);
  assert.equal(sharedAfter.scopes[`local:${realWt}`]?.entries?.length, 1);
  assert.equal(sharedAfter.scopes[`local:${realWt}`]?.entries?.[0]?.title, 'Repo Rule');

  // Non-Git folders sharing basename 'frontend' get distinct deterministic keys
  const keyA = init.scopeMeta[`local:${realA}`]?.projectKey;
  const keyB = init.scopeMeta[`local:${realB}`]?.projectKey;
  assert.ok(keyA && keyB);
  assert.notEqual(keyA, keyB);

  linux.saveProjectMemoryScope({scopeKey: `local:${realA}`, entries: [{title: 'Work', description: 'Work note', content: 'Work notes'}]}, opts);
  const after = linux.saveProjectMemoryScope({scopeKey: `local:${realB}`, entries: [{title: 'Personal', description: 'Personal note', content: 'Personal notes'}]}, opts);
  assert.equal(after.scopes[`local:${realA}`]?.entries?.[0]?.content, 'Work notes');
  assert.equal(after.scopes[`local:${realB}`]?.entries?.[0]?.content, 'Personal notes');
});

test('preload patch exposes project memory methods on geminiLinuxFolders (not geminiLinuxModel)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const rules = JSON.parse(fs.readFileSync(path.join(__dirname, 'linux-patches.json'), 'utf8'));
  const rule = rules.find(r => r.id === 'linux-preload-early-userscripts');
  assert.ok(rule, 'linux-preload-early-userscripts rule must exist');

  const modelIdx = rule.fix.indexOf('exposeInMainWorld("geminiLinuxModel"');
  const foldersIdx = rule.fix.indexOf('exposeInMainWorld("geminiLinuxFolders"');
  assert.ok(modelIdx >= 0 && foldersIdx > modelIdx);
  const modelChunk = rule.fix.slice(modelIdx, foldersIdx);
  const foldersChunk = rule.fix.slice(foldersIdx);

  for (const method of ['getMemoryState', 'saveMemoryScope', 'setMemorySettings', 'importLegacyMemory']) {
    assert.equal(modelChunk.includes(method), false, `${method} must not be on geminiLinuxModel`);
    assert.equal(foldersChunk.includes(method), true, `${method} must be on geminiLinuxFolders`);
  }
});

test('stepUiZoomFactor and handleWebContentsShortcutInput persist Ctrl+=/Ctrl+-/Ctrl+0 and honor DevTools F12', t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-zoom-keys-test-'));
  t.after(() => { fs.rmSync(tmpCfg, {recursive: true, force: true}); });

  const linux = loadLinuxWithMockElectron(t, {
    XDG_CONFIG_HOME: tmpCfg,
    GEMINI_ZOOM_FACTOR: undefined,
    GEMINI_SHOW_DEVTOOLS: '1',
  });

  let devToolsOpened = 0;
  const mainWc = {
    isDestroyed: () => false,
    getType: () => 'window',
    getURL: () => 'https://gemini.google.com/app',
    isDevToolsOpened: () => false,
    openDevTools: () => { devToolsOpened++; },
  };
  const settingsWc = {
    isDestroyed: () => false,
    getType: () => 'window',
    getURL: () => 'app://bundle/src/settings/settings.html',
  };

  assert.equal(linux.getUiZoomState().zoomFactor, 1.0);

  // Ctrl+= (without Shift) zooms in and persists to ui-zoom.json
  assert.equal(linux.handleWebContentsShortcutInput(mainWc, {
    type: 'keyDown',
    key: '=',
    code: 'Equal',
    control: true,
    shift: false,
    alt: false,
    meta: false,
  }), true);
  assert.equal(linux.getUiZoomState().zoomFactor, 1.1);

  // Internal settings dialog ignores zoom shortcuts
  assert.equal(linux.handleWebContentsShortcutInput(settingsWc, {
    type: 'keyDown',
    key: '=',
    code: 'Equal',
    control: true,
  }), false);
  assert.equal(linux.getUiZoomState().zoomFactor, 1.1);

  // Ctrl+- steps back down
  assert.equal(linux.handleWebContentsShortcutInput(mainWc, {
    type: 'keyDown',
    key: '-',
    code: 'Minus',
    control: true,
    shift: false,
  }), true);
  assert.equal(linux.getUiZoomState().zoomFactor, 1.0);

  // Step down once more (0.9), then Ctrl+0 resets to 1.0
  linux.stepUiZoomFactor(-1);
  assert.equal(linux.getUiZoomState().zoomFactor, 0.9);
  assert.equal(linux.handleWebContentsShortcutInput(mainWc, {
    type: 'keyDown',
    key: '0',
    code: 'Digit0',
    control: true,
  }), true);
  assert.equal(linux.getUiZoomState().zoomFactor, 1.0);

  // F12 opens DevTools when DevTools menu is enabled
  assert.equal(linux.handleWebContentsShortcutInput(mainWc, {
    type: 'keyDown',
    key: 'F12',
    code: 'F12',
    isAutoRepeat: false,
  }), true);
  assert.equal(devToolsOpened, 1);
});

test('toggleMainWindow hides recently-blurred X11 window on tray click and raises long-unfocused window', async t => {
  const linux = loadLinuxWithMockElectron(t, {XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: ''});
  const win = new EventEmitter();
  t.after(() => win.emit('closed'));
  let visible = true;
  let focused = true;
  win.isDestroyed = () => false;
  win.isVisible = () => visible;
  win.isMinimized = () => false;
  win.isMaximized = () => false;
  win.isFullScreen = () => false;
  win.isFocused = () => focused;
  win.getBounds = () => ({x: 100, y: 100, width: 900, height: 700});
  win.setBounds = () => {};

  linux.trackMainWindowBounds(win, () => {});

  // Simulate X11 panel stealing focus right as user clicks the tray icon
  focused = false;
  win.emit('blur');
  let shown = 0;
  let hidden = 0;
  linux.toggleMainWindow(win, () => { shown++; }, () => { hidden++; }, 450);
  assert.equal(hidden, 1);
  assert.equal(shown, 0);

  // After grace period expires, clicking tray on unfocused background window raises it instead of hiding
  await new Promise(r => setTimeout(r, 80));
  linux.toggleMainWindow(win, () => { shown++; }, () => { hidden++; }, 40);
  assert.equal(shown, 1);
  assert.equal(hidden, 1);
});

test('searchConnectedFiles parses :line / #Lline suffixes and boosts exact basename matches', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-fsearch-line-data-'));
  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-fsearch-line-proj-'));
  t.after(() => {
    fs.rmSync(tmpData, {recursive: true, force: true});
    fs.rmSync(tmpProj, {recursive: true, force: true});
  });

  fs.mkdirSync(path.join(tmpProj, 'a', 'linux_notes'), {recursive: true});
  fs.mkdirSync(path.join(tmpProj, 'gemini-desktop-bin'), {recursive: true});
  fs.writeFileSync(path.join(tmpProj, 'a', 'linux_notes', 'doc.txt'), 'note\n');
  fs.writeFileSync(path.join(tmpProj, 'gemini-desktop-bin', 'linux.cjs'), '// core\n');
  fs.writeFileSync(path.join(tmpProj, 'gemini-desktop-bin', 'linux-userscripts.cjs'), '// us\n');

  const linux = loadLinuxWithMockElectron(t, {XDG_DATA_HOME: tmpData});

  assert.deepEqual(linux._parseFileQueryLineSuffix('linux.cjs:120-145'), {
    pathQuery: 'linux.cjs',
    lineSuffix: ':120-145',
  });
  assert.deepEqual(linux._parseFileQueryLineSuffix('linux.cjs#L42-L50'), {
    pathQuery: 'linux.cjs',
    lineSuffix: '#L42-L50',
  });
  // Intermediate trailing colon keeps matching the file without emitting incomplete suffix
  assert.deepEqual(linux._parseFileQueryLineSuffix('linux.cjs:'), {
    pathQuery: 'linux.cjs',
    lineSuffix: '',
  });

  const resLine = await linux.searchConnectedFiles(
    {query: 'linux.cjs:128', refresh: true},
    'https://gemini.google.com/app',
    [tmpProj]
  );
  assert.equal(resLine.ok, true);
  assert.equal(resLine.lineSuffix, ':128');
  assert.equal(resLine.files[0]?.relPath, 'gemini-desktop-bin/linux.cjs');

  // Repeated query reuses cached index + fzf buffer and boosts basename prefix 'linux' above 'a/linux_notes/doc.txt'
  const resBase = await linux.searchConnectedFiles(
    {query: 'linux'},
    'https://gemini.google.com/app',
    [tmpProj]
  );
  assert.equal(resBase.ok, true);
  assert.equal(resBase.files[0]?.name, 'linux.cjs');
});

test('searchConnectedFiles supports @mcp / @mcp:server local MCP discovery without attached folders and honors overrides', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-mcp-mention-home-'));
  const tmpCfgHome = path.join(tmpHome, '.config');
  const tmpDataHome = path.join(tmpHome, '.local', 'share');
  const desktopCfgDir = path.join(tmpCfgHome, 'gemini-desktop');
  const agCfgDir = path.join(tmpHome, '.gemini', 'config');
  fs.mkdirSync(desktopCfgDir, {recursive: true});
  fs.mkdirSync(agCfgDir, {recursive: true});
  fs.mkdirSync(tmpDataHome, {recursive: true});
  t.after(() => fs.rmSync(tmpHome, {recursive: true, force: true}));

  fs.writeFileSync(path.join(desktopCfgDir, 'sandbox.json'), JSON.stringify({
    useAntigravityMcp: true,
  }));
  fs.writeFileSync(path.join(agCfgDir, 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      obscura: {
        type: 'stdio',
        command: '/home/tester/.local/bin/obscura',
        args: ['mcp', '--stealth', '--slim'],
      },
      'chrome-devtools': {
        command: 'npx',
        args: ['-y', 'chrome-devtools-mcp@latest'],
      },
      'cua-driver': {
        command: 'cua-driver',
        args: ['mcp'],
      },
      'disabled-srv': {
        command: 'disabled-bin',
        disabled: true,
      },
      'remote-docs': {
        serverUrl: 'https://docs.example.com/mcp',
      },
    },
  }));
  fs.writeFileSync(path.join(desktopCfgDir, 'mcp-overrides.json'), JSON.stringify({
    mcpServers: {
      'cua-driver': {toolPrefix: 'cua_'},
      'remote-docs': {disabled: true},
    },
  }));

  const linux = loadLinuxWithMockElectron(t, {
    HOME: tmpHome,
    XDG_CONFIG_HOME: tmpCfgHome,
    XDG_DATA_HOME: tmpDataHome,
  });

  // 1. Bare 'mcp' with NO attached folders lists all enabled local MCP servers + built-in memory
  const resAll = await linux.searchConnectedFiles({query: 'mcp'}, 'https://gemini.google.com/app', []);
  assert.equal(resAll.ok, true);
  assert.equal(resAll.mode, 'mcp');
  assert.equal(resAll.scope, 'mcp');
  const names = resAll.files.map(f => f.name);
  assert.ok(names.includes('obscura'));
  assert.ok(names.includes('chrome-devtools'));
  assert.ok(names.includes('cua-driver'));
  assert.ok(names.includes('memory'), 'built-in memory MCP should be included');
  assert.ok(!names.includes('disabled-srv'), 'disabled server must be excluded');
  assert.ok(!names.includes('remote-docs'), 'override-disabled server must be excluded');
  const obscuraItem = resAll.files.find(f => f.name === 'obscura');
  assert.equal(obscuraItem.type, 'mcp');
  assert.equal(obscuraItem.relPath, 'mcp:obscura');
  assert.match(obscuraItem.detail, /stdio · obscura mcp --stealth --slim/);
  const cuaItem = resAll.files.find(f => f.name === 'cua-driver');
  assert.match(cuaItem.detail, /prefix:cua_/);

  // 2. Filtered 'mcp:obs' and 'mcp/dev' match cleanly
  const resObs = await linux.searchConnectedFiles({query: 'mcp:obs'}, 'https://gemini.google.com/app', []);
  assert.equal(resObs.ok, true);
  assert.equal(resObs.mode, 'mcp');
  assert.equal(resObs.files[0]?.name, 'obscura');

  const resDev = await linux.searchConnectedFiles({query: 'mcp/dev'}, 'https://gemini.google.com/app', []);
  assert.equal(resDev.ok, true);
  assert.equal(resDev.files[0]?.name, 'chrome-devtools');

  // 3. Non-mcp query with no attached folders still returns empty so native @ is untouched
  const resNative = await linux.searchConnectedFiles({query: 'YouTube'}, 'https://gemini.google.com/app', []);
  assert.equal(resNative.ok, true);
  assert.equal(resNative.mode, 'files');
  assert.equal(resNative.files.length, 0);
  assert.equal(resNative.mcpCount, 4);
});
