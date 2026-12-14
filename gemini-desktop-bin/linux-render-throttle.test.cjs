// SPDX-License-Identifier: MIT
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const Module = require('node:module');
const path = require('node:path');
const vm = require('node:vm');

function loadLinuxWithMockElectron(t, extraEnv = {}) {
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
    globalShortcut: {register: () => true, unregister() {}, unregisterAll() {}, isRegistered: () => false},
    nativeImage: {createFromPath: () => ({resize: () => ({})})},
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

test('buildRenderThrottleBootstrap injects CSS, passes through focused rAF, throttles unfocused rAF, and handles cancel/visibility', async t => {
  const linux = loadLinuxWithMockElectron(t);
  const {win, ctx, document, appended, nativeCallbacks, flushNativeFrames} = createFakePageContext();

  const bootstrap = linux._buildRenderThrottleBootstrap(40);
  vm.runInContext(bootstrap, ctx);
  // Idempotent second run
  vm.runInContext(bootstrap, ctx);

  assert.equal(appended.length, 1);
  assert.equal(appended[0].id, 'gemini-linux-perf-throttle-style');
  assert.match(appended[0].textContent, /contain:\s*layout paint/);
  assert.match(appended[0].textContent, /animation-play-state:\s*paused !important/);

  const ctrl = win.__geminiLinuxRenderThrottle;
  assert.ok(ctrl);
  assert.equal(ctrl.isUnfocused(), false);

  // Focused mode delegates directly to native requestAnimationFrame
  let calls = [];
  win.requestAnimationFrame(ts => calls.push(['focused-1', ts]));
  const cancelFocusedId = win.requestAnimationFrame(ts => calls.push(['focused-canceled', ts]));
  win.cancelAnimationFrame(cancelFocusedId);
  assert.equal(nativeCallbacks.size, 1);
  flushNativeFrames(10);
  assert.deepEqual(calls, [['focused-1', 10]]);

  // Switch to unfocused -> toggles class, queues rAF behind 40ms timer, isolates exceptions
  ctrl.setUnfocused(true);
  assert.equal(ctrl.isUnfocused(), true);
  assert.equal(document.documentElement.classList.contains('gemini-linux-unfocused'), true);

  calls = [];
  win.requestAnimationFrame(() => { throw new Error('boom'); });
  const canceledQueuedId = win.requestAnimationFrame(() => calls.push('queued-canceled'));
  win.requestAnimationFrame(ts => calls.push(['queued-ok', ts]));
  win.cancelAnimationFrame(canceledQueuedId);

  // Before timer expires, nothing should have scheduled on native rAF yet
  assert.equal(nativeCallbacks.size, 0);
  await new Promise(r => setTimeout(r, 70));
  assert.equal(nativeCallbacks.size, 1, 'throttled timer should schedule one native flush rAF');
  flushNativeFrames(55);
  assert.deepEqual(calls, [['queued-ok', 55]]);

  // Switching back to focus while queued flushes immediately without waiting for timer
  calls = [];
  win.requestAnimationFrame(ts => calls.push(['resume-flush', ts]));
  assert.equal(nativeCallbacks.size, 0);
  ctrl.setUnfocused(false);
  assert.equal(document.documentElement.classList.contains('gemini-linux-unfocused'), false);
  assert.equal(nativeCallbacks.size, 1);
  flushNativeFrames(77);
  assert.deepEqual(calls, [['resume-flush', 77]]);

  // When unfocused becomes hidden, queued timer yields immediately to native rAF so Chromium suspends it
  ctrl.setUnfocused(true);
  calls = [];
  win.requestAnimationFrame(ts => calls.push(['hidden-handoff', ts]));
  assert.equal(nativeCallbacks.size, 0);
  document.dispatchVisibilityChange(true);
  assert.equal(nativeCallbacks.size, 1);
  flushNativeFrames(99);
  assert.deepEqual(calls, [['hidden-handoff', 99]]);
});

test('attachWindowRenderThrottle debounces blur (400ms), cancels on focus, syncs dom-ready, and honors GEMINI_DISABLE_BLUR_THROTTLE', async t => {
  {
    const linux = loadLinuxWithMockElectron(t, {GEMINI_DISABLE_BLUR_THROTTLE: ''});
    const win = new EventEmitter();
    t.after(() => win.emit('closed'));
    let focused = true;
    win.isDestroyed = () => false;
    win.isFocused = () => focused;

    const wc = new EventEmitter();
    const executed = [];
    let currentUrl = 'file:///app/src/loading.html';
    wc.isDestroyed = () => false;
    wc.getType = () => 'window';
    wc.getURL = () => currentUrl;
    wc.executeJavaScript = async code => { executed.push(code); };
    win.contentView = {children: [{webContents: wc}]};

    assert.equal(linux.attachWindowRenderThrottle(win), true);
    assert.equal(linux.attachWindowRenderThrottle(win), false, 'should not attach twice');
    assert.equal(executed.length, 0, 'non-Gemini loading URL should be skipped');

    // Navigate to Gemini main URL -> dom-ready injects and syncs current focused state
    currentUrl = 'https://gemini.google.com/app/test';
    wc.emit('dom-ready');
    assert.equal(executed.length, 1);
    assert.match(executed[0], /setUnfocused\(false\)/);

    // Quick blur then focus within 400ms should not trigger unfocused state
    focused = false;
    win.emit('blur');
    await new Promise(r => setTimeout(r, 150));
    focused = true;
    win.emit('focus');
    const afterFocusCount = executed.length;
    await new Promise(r => setTimeout(r, 320));
    assert.equal(
      executed.slice(afterFocusCount).some(c => c.includes('setUnfocused(true)')),
      false,
      'short blur followed by focus must not apply blur throttle'
    );

    // Sustained blur > 400ms applies setUnfocused(true)
    focused = false;
    win.emit('blur');
    await new Promise(r => setTimeout(r, 460));
    assert.match(executed[executed.length - 1], /setUnfocused\(true\)/);

    // Focus restores immediately
    focused = true;
    win.emit('focus');
    assert.match(executed[executed.length - 1], /setUnfocused\(false\)/);

    win.emit('closed');
  }

  // Opt-out env var disables attachment cleanly
  {
    const linux = loadLinuxWithMockElectron(t, {GEMINI_DISABLE_BLUR_THROTTLE: '1'});
    const win = new EventEmitter();
    win.isDestroyed = () => false;
    win.isFocused = () => true;
    win.contentView = {children: []};
    assert.equal(linux.attachWindowRenderThrottle(win), false);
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
