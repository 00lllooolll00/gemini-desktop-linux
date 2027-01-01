// SPDX-License-Identifier: MIT
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const userscripts = require('./linux-userscripts.cjs');

function makeTempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-userscripts-test-'));
  const builtinDir = path.join(root, 'empty-builtins');
  fs.mkdirSync(builtinDir, {recursive: true});
  t.after(() => {
    fs.rmSync(root, {recursive: true, force: true});
  });
  return {root, builtinDir, env: {XDG_CONFIG_HOME: root, LANG: 'en_US.UTF-8'}};
}

function makeVmWebContents(url) {
  const emitter = new EventEmitter();
  const silentConsole = {log() {}, warn() {}, error() {}};
  const windowObj = {
    setTimeout,
    clearTimeout,
    console: silentConsole,
    Promise,
  };
  windowObj.window = windowObj;
  windowObj.globalThis = windowObj;
  const ctx = vm.createContext(windowObj);

  emitter.getURL = () => url;
  emitter.isDestroyed = () => emitter._destroyed === true;
  emitter.executeJavaScript = async code => {
    const res = vm.runInContext(code, ctx);
    return await res;
  };
  emitter._ctx = ctx;
  emitter._window = windowObj;
  return emitter;
}

test('isAllowedTargetUrl strictly allows only https://gemini.google.com', () => {
  assert.equal(userscripts.isAllowedTargetUrl('https://gemini.google.com/app'), true);
  assert.equal(userscripts.isAllowedTargetUrl('https://gemini.google.com/u/1/mini'), true);

  assert.equal(userscripts.isAllowedTargetUrl('http://gemini.google.com/app'), false);
  assert.equal(userscripts.isAllowedTargetUrl('https://accounts.google.com/'), false);
  assert.equal(userscripts.isAllowedTargetUrl('https://gemini.google.com.evil.com/app'), false);
  assert.equal(userscripts.isAllowedTargetUrl('file:///etc/passwd'), false);
  assert.equal(userscripts.isAllowedTargetUrl('about:blank'), false);
  assert.equal(userscripts.isAllowedTargetUrl(''), false);
  assert.equal(userscripts.isAllowedTargetUrl('not-a-url'), false);
  assert.equal(userscripts.isAllowedTargetUrl(null), false);
});

test('detectSurface identifies main vs minichat paths', () => {
  assert.equal(userscripts.detectSurface('https://gemini.google.com/app'), 'main');
  assert.equal(userscripts.detectSurface('https://gemini.google.com/u/0/app'), 'main');
  assert.equal(userscripts.detectSurface('https://gemini.google.com/gem/123'), 'main');

  assert.equal(userscripts.detectSurface('https://gemini.google.com/mini'), 'minichat');
  assert.equal(userscripts.detectSurface('https://gemini.google.com/u/2/mini'), 'minichat');
  assert.equal(userscripts.detectSurface('https://gemini.google.com/mini/'), 'minichat');
});

test('parseScriptMetadata parses headers and falls back safely', () => {
  const full = [
    '// @name Auto Confirm',
    '// @description Automatically confirms safe prompts',
    '// @target minichat',
    '// @run-at document-start',
    'console.log(1);',
  ].join('\n');
  assert.deepEqual(userscripts.parseScriptMetadata(full, 'auto.js'), {
    name: 'Auto Confirm',
    description: 'Automatically confirms safe prompts',
    target: 'minichat',
    runAt: 'document-start',
  });

  const invalidTarget = '// @target sidebar\n// @run-at invalid-phase\n// @name Bad Target\n';
  assert.deepEqual(userscripts.parseScriptMetadata(invalidTarget, 'bad.js'), {
    name: 'Bad Target',
    description: '',
    target: 'all',
    runAt: 'document-idle',
  });

  assert.deepEqual(userscripts.parseScriptMetadata('console.log(1);', 'plain.js'), {
    name: 'plain.js',
    description: '',
    target: 'all',
    runAt: 'document-idle',
  });
});

test('listScripts filters, ignores hidden/dirs/oversized files, and sorts deterministically', t => {
  const {env, builtinDir} = makeTempEnv(t);
  const mgr = userscripts._createManagerForTests({env, builtinDir});
  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});

  fs.writeFileSync(path.join(dir, 'z-last.js'), '// @name Zebra\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'a-first.js'), '// @name Alpha\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.hidden.js'), 'console.log(1);\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not js\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'nested.js'));
  fs.writeFileSync(path.join(dir, 'nested.js', 'inner.js'), 'console.log(1);\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'huge.js'), Buffer.alloc(mgr.MAX_SCRIPT_BYTES + 1, 0x20));

  const scripts = mgr.listScripts();
  assert.deepEqual(scripts.map(s => s.filename), ['a-first.js', 'z-last.js']);
  assert.equal(scripts[0].name, 'Alpha');
  assert.equal(scripts[1].name, 'Zebra');
});

test('config persistence and GEMINI_ENABLE_USERSCRIPTS override', t => {
  const {root} = makeTempEnv(t);
  const env = {XDG_CONFIG_HOME: root};
  const mgr = userscripts._createManagerForTests({env});

  assert.equal(mgr.getConfig().enabled, false);
  assert.equal(mgr.getConfig().envForced, false);

  env.GEMINI_ENABLE_USERSCRIPTS = '1';
  const forcedCfg = mgr.getConfig();
  assert.equal(forcedCfg.enabled, true);
  assert.equal(forcedCfg.savedEnabled, false);
  assert.equal(forcedCfg.envForced, true);

  delete env.GEMINI_ENABLE_USERSCRIPTS;
  mgr.applyConfigPatch({enabled: true, toggleScript: {filename: 'foo.js', enabled: false}});
  const saved = mgr.loadRawConfig();
  assert.equal(saved.enabled, true);
  assert.deepEqual(saved.disabledScripts, ['foo.js']);
});

test('VM execution isolates scopes, supports trailing comments, cleanups, runtime and syntax errors', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    console: {log() {}, warn() {}, error() {}},
  });
  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});

  // Same top-level const + await + trailing comment without newline + both cleanup hooks
  fs.writeFileSync(
    path.join(dir, '01-first.js'),
    [
      'const sharedName = await Promise.resolve(geminiUserscript.surface);',
      'window.__calls = window.__calls || [];',
      'window.__calls.push("first:" + sharedName + ":" + geminiUserscript.filename);',
      'geminiUserscript.onCleanup(() => window.__calls.push("cleanup-hook-1"));',
      'return () => window.__calls.push("cleanup-return-1");',
      '// trailing comment without newline',
    ].join('\n'),
    'utf8'
  );

  // Second script uses identical top-level const name
  fs.writeFileSync(
    path.join(dir, '02-second.js'),
    'const sharedName = "ok";\nwindow.__calls.push("second:" + sharedName);',
    'utf8'
  );

  // Syntax error script
  fs.writeFileSync(
    path.join(dir, '03-syntax-err.js'),
    'const broken = (;',
    'utf8'
  );

  // Runtime error script that also registers partial cleanup
  fs.writeFileSync(
    path.join(dir, '04-runtime-err.js'),
    [
      'geminiUserscript.onCleanup(() => window.__calls.push("partial-cleanup"));',
      'throw new Error("boom");',
    ].join('\n'),
    'utf8'
  );

  // Script after errors still executes
  fs.writeFileSync(
    path.join(dir, '05-after.js'),
    'window.__calls.push("after-ok");',
    'utf8'
  );

  mgr.saveConfig({enabled: true, disabledScripts: []});

  const wc = makeVmWebContents('https://gemini.google.com/app');
  const res1 = await mgr.injectIntoWebContents(wc);
  assert.equal(res1.ok, true);
  assert.deepEqual([...wc._window.__calls], [
    'first:main:01-first.js',
    'second:ok',
    'partial-cleanup',
    'after-ok',
  ]);

  const status = wc._window.__geminiUserscripts.status();
  assert.equal(status['01-first.js'].status, 'active');
  assert.equal(status['02-second.js'].status, 'active');
  assert.equal(status['04-runtime-err.js'].status, 'error');
  assert.equal(status['04-runtime-err.js'].error, 'boom');
  assert.equal(status['05-after.js'].status, 'active');

  const listed = mgr.listScripts();
  const syntaxItem = listed.find(s => s.filename === '03-syntax-err.js');
  const runtimeItem = listed.find(s => s.filename === '04-runtime-err.js');
  const okItem = listed.find(s => s.filename === '05-after.js');
  assert.ok(syntaxItem.lastError);
  assert.equal(runtimeItem.lastError, 'boom');
  assert.equal(okItem.lastError, null);

  // Re-injection runs cleanups in reverse order (return fn then onCleanup) before re-running
  wc._window.__calls.length = 0;
  await mgr.injectIntoWebContents(wc, {forceReload: true});
  assert.deepEqual([...wc._window.__calls].slice(0, 2), ['cleanup-return-1', 'cleanup-hook-1']);

  // Disabling calls cleanupAll
  wc._window.__calls.length = 0;
  mgr.saveConfig({enabled: false, disabledScripts: []});
  await mgr.injectIntoWebContents(wc, {forceReload: true, cleanupWhenDisabled: true});
  assert.deepEqual([...wc._window.__calls], ['cleanup-return-1', 'cleanup-hook-1']);
});

test('Electron lifecycle and Settings IPC handlers enforce auth, target filter, and reload', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const openedDirs = [];
  const mockElectron = {
    app: appEmitter,
    shell: {
      async openPath(dir) {
        openedDirs.push(dir);
        return '';
      },
    },
  };

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: mockElectron,
    console: {log() {}, warn() {}, error() {}},
  });

  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'main-only.js'), '// @target main\nwindow.__hit = (window.__hit || 0) + 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'mini-only.js'), '// @target minichat\nwindow.__miniHit = (window.__miniHit || 0) + 1;\n', 'utf8');

  mgr.init(mockElectron);
  t.after(() => mgr.stopWatcher());

  const wcMain = makeVmWebContents('https://gemini.google.com/app');
  const wcMini = makeVmWebContents('https://gemini.google.com/u/0/mini');
  const wcOther = makeVmWebContents('https://accounts.google.com/ServiceLogin');

  appEmitter.emit('web-contents-created', {}, wcMain);
  appEmitter.emit('web-contents-created', {}, wcMini);
  appEmitter.emit('web-contents-created', {}, wcOther);

  const handlers = new Map();
  const ipcHelper = {
    handleIpc(channel, fn) {
      handlers.set(channel, fn);
    },
  };
  mgr.registerSettingsIpc(ipcHelper, ev => ev && ev.authorized === true);

  // Unauthorized rejected
  const unauthRes = await handlers.get('settings:get-userscripts')({authorized: false});
  assert.equal(unauthRes.ok, false);

  // Initial state disabled -> dom-ready does nothing
  wcMain.emit('dom-ready');
  wcMini.emit('dom-ready');
  wcOther.emit('dom-ready');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(wcMain._window.__hit, undefined);
  assert.equal(wcMini._window.__miniHit, undefined);
  assert.equal(wcOther._window.__hit, undefined);

  // Enable via IPC -> reloads allowed views respecting @target
  const enabledState = await handlers.get('settings:set-userscripts-config')({authorized: true}, {enabled: true});
  assert.equal(enabledState.enabled, true);
  assert.equal(enabledState.messages.section_title, '自定义脚本');
  assert.equal(wcMain._window.__hit, 1);
  assert.equal(wcMain._window.__miniHit, undefined);
  assert.equal(wcMini._window.__miniHit, 1);
  assert.equal(wcMini._window.__hit, undefined);
  assert.equal(wcOther._window.__hit, undefined);

  // Reload via IPC
  const reloadRes = await handlers.get('settings:reload-userscripts')({authorized: true});
  assert.equal(reloadRes.injectedViews, 2);
  assert.equal(wcMain._window.__hit, 2);
  assert.equal(wcMini._window.__miniHit, 2);

  // Toggle single script off
  const toggledOff = await handlers.get('settings:set-userscripts-config')(
    {authorized: true},
    {toggleScript: {filename: 'main-only.js', enabled: false}}
  );
  assert.equal(toggledOff.scripts.find(s => s.filename === 'main-only.js').enabled, false);
  assert.equal(wcMain._window.__hit, 2); // did not re-run main-only.js

  // Open folder
  const openRes = await handlers.get('settings:open-userscripts-folder')({authorized: true});
  assert.equal(openRes.ok, true);
  assert.deepEqual(openedDirs, [dir]);

  // Destroyed view cleanup
  wcMini._destroyed = true;
  wcMini.emit('destroyed');
  const reloadAfterDestroy = await handlers.get('settings:reload-userscripts')({authorized: true});
  assert.equal(reloadAfterDestroy.injectedViews, 1);
});

test('autoReload config default, live runtime status aggregation, read/open/delete IPCs', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'en_US';
  const openedPaths = [];
  const mockElectron = {
    app: appEmitter,
    shell: {
      async openPath(p) {
        openedPaths.push(p);
        return '';
      },
    },
  };

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: mockElectron,
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());

  assert.equal(mgr.getConfig().autoReload, true);

  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(
    path.join(dir, 'ok-main.js'),
    '// @target main\nwindow.__cleanups = 0;\nreturn () => { window.__cleanups += 1; };\n',
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'idle-mini.js'), '// @target minichat\nwindow.__mini = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'broken.js'), 'throw new Error("live-fail");\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'huge.js'), Buffer.alloc(mgr.MAX_SCRIPT_BYTES + 1, 0x20));
  fs.writeFileSync(path.join(dir, '.secret.js'), 'console.log(1);\n', 'utf8');

  mgr.init(mockElectron);
  const wcMain = makeVmWebContents('https://gemini.google.com/app');
  appEmitter.emit('web-contents-created', {}, wcMain);

  const handlers = new Map();
  mgr.registerSettingsIpc({handleIpc(ch, fn) { handlers.set(ch, fn); }}, ev => ev?.authorized === true);

  // Enable and disable broken? Keep enabled so all statuses show up
  const state = await handlers.get('settings:set-userscripts-config')(
    {authorized: true},
    {enabled: true, autoReload: false}
  );
  assert.equal(state.autoReload, false);

  const byName = new Map(state.scripts.map(s => [s.filename, s]));
  assert.equal(byName.get('ok-main.js').runtimeStatus, 'active');
  assert.equal(byName.get('idle-mini.js').runtimeStatus, 'idle');
  assert.equal(byName.get('broken.js').runtimeStatus, 'error');
  assert.equal(byName.get('broken.js').lastError, 'live-fail');

  // Disable single script -> status becomes disabled
  const disabledState = await handlers.get('settings:set-userscripts-config')(
    {authorized: true},
    {toggleScript: {filename: 'idle-mini.js', enabled: false}}
  );
  assert.equal(disabledState.scripts.find(s => s.filename === 'idle-mini.js').runtimeStatus, 'disabled');

  // Read script IPC + security checks
  assert.equal((await handlers.get('settings:read-userscript')({authorized: false}, 'ok-main.js')).ok, false);
  assert.equal((await handlers.get('settings:read-userscript')({authorized: true}, '../escape.js')).ok, false);
  assert.equal((await handlers.get('settings:read-userscript')({authorized: true}, '.secret.js')).ok, false);
  assert.equal((await handlers.get('settings:read-userscript')({authorized: true}, 'notes.txt')).ok, false);
  assert.equal((await handlers.get('settings:read-userscript')({authorized: true}, 'huge.js')).ok, false);

  const readOk = await handlers.get('settings:read-userscript')({authorized: true}, 'ok-main.js');
  assert.equal(readOk.ok, true);
  assert.match(readOk.content, /window\.__cleanups = 0/);

  // Open script file IPC + path traversal check
  assert.equal((await handlers.get('settings:open-userscript-file')({authorized: true}, '../ok-main.js')).ok, false);
  const openFileOk = await handlers.get('settings:open-userscript-file')({authorized: true}, 'ok-main.js');
  assert.equal(openFileOk.ok, true);
  assert.deepEqual(openedPaths, [path.join(dir, 'ok-main.js')]);

  // Delete script IPC -> removes file, cleans disabledScripts, and triggers cleanup on live view
  assert.equal((await handlers.get('settings:delete-userscript')({authorized: true}, '../ok-main.js')).ok, false);
  const afterDel = await handlers.get('settings:delete-userscript')({authorized: true}, 'ok-main.js');
  assert.equal(fs.existsSync(path.join(dir, 'ok-main.js')), false);
  assert.equal(afterDel.scripts.some(s => s.filename === 'ok-main.js'), false);
  assert.equal(wcMain._window.__cleanups, 1);

  const afterDelDisabled = await handlers.get('settings:delete-userscript')({authorized: true}, 'idle-mini.js');
  assert.equal(afterDelDisabled.disabledScripts.includes('idle-mini.js'), false);
});

test('fs.watch auto-reload reloads modified scripts and stops when disabled', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  const mockElectron = {app: appEmitter, shell: {async openPath() { return ''; }}};

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: mockElectron,
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());

  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});
  const scriptPath = path.join(dir, 'live.js');
  fs.writeFileSync(scriptPath, 'window.__ver = 1;\n', 'utf8');

  mgr.saveConfig({enabled: true, autoReload: true, disabledScripts: []});
  mgr.init(mockElectron);

  const wc = makeVmWebContents('https://gemini.google.com/app');
  appEmitter.emit('web-contents-created', {}, wc);
  wc.emit('dom-ready');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(wc._window.__ver, 1);

  // Modify script on disk -> watcher debounces 300ms and reloads automatically
  fs.writeFileSync(scriptPath, 'window.__ver = 2;\n', 'utf8');
  const deadline = Date.now() + 2500;
  while (wc._window.__ver !== 2 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(wc._window.__ver, 2);

  // Turning off autoReload closes watcher
  mgr.applyConfigPatch({autoReload: false});
  assert.equal(mgr.syncWatcher(), false);
  fs.writeFileSync(scriptPath, 'window.__ver = 3;\n', 'utf8');
  await new Promise(r => setTimeout(r, 450));
  assert.equal(wc._window.__ver, 2);
});

test('built-in scripts discovery, isolation from same-named user scripts, and read/protect IPCs', async t => {
  const {root, env} = makeTempEnv(t);
  const builtinDir = path.join(root, 'builtins');
  fs.mkdirSync(builtinDir, {recursive: true});
  fs.writeFileSync(
    path.join(builtinDir, 'wide-chat.js'),
    '// @name Built-in Wide\nwindow.__builtinRan = (window.__builtinRan || 0) + 1;\n',
    'utf8'
  );

  const appEmitter = new EventEmitter();
  const mockElectron = {app: appEmitter, shell: {async openPath() { return ''; }}};
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: mockElectron,
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());

  const userDir = mgr.userscriptsDir();
  fs.mkdirSync(userDir, {recursive: true});
  fs.writeFileSync(
    path.join(userDir, 'wide-chat.js'),
    '// @name User Wide\nwindow.__userRan = (window.__userRan || 0) + 1;\n',
    'utf8'
  );

  mgr.init(mockElectron);
  const wc = makeVmWebContents('https://gemini.google.com/app');
  appEmitter.emit('web-contents-created', {}, wc);

  const handlers = new Map();
  mgr.registerSettingsIpc({handleIpc(ch, fn) { handlers.set(ch, fn); }}, () => true);

  // Built-in is disabled by default even when master toggle turns on
  let state = await handlers.get('settings:set-userscripts-config')({}, {enabled: true, autoReload: false});
  const builtinItem = state.scripts.find(s => s.id === 'builtin:wide-chat.js');
  const userItem = state.scripts.find(s => s.id === 'wide-chat.js');
  assert.equal(builtinItem.builtin, true);
  assert.equal(builtinItem.enabled, false);
  assert.equal(builtinItem.runtimeStatus, 'disabled');
  assert.equal(userItem.builtin, false);
  assert.equal(userItem.enabled, true);
  assert.equal(userItem.runtimeStatus, 'active');
  assert.equal(wc._window.__builtinRan, undefined);
  assert.equal(wc._window.__userRan, 1);

  // Enable built-in -> both run cleanly without ID collision
  state = await handlers.get('settings:set-userscripts-config')(
    {},
    {toggleScript: {id: 'builtin:wide-chat.js', filename: 'wide-chat.js', enabled: true}}
  );
  assert.equal(state.scripts.find(s => s.id === 'builtin:wide-chat.js').runtimeStatus, 'active');
  assert.equal(wc._window.__builtinRan, 1);
  assert.equal(wc._window.__userRan, 2);

  // Built-in allows read, rejects open/delete
  const readBuiltin = await handlers.get('settings:read-userscript')({}, 'builtin:wide-chat.js');
  assert.equal(readBuiltin.ok, true);
  assert.equal(readBuiltin.builtin, true);
  assert.match(readBuiltin.content, /__builtinRan/);

  const openBuiltin = await handlers.get('settings:open-userscript-file')({}, 'builtin:wide-chat.js');
  assert.equal(openBuiltin.ok, false);
  const delBuiltin = await handlers.get('settings:delete-userscript')({}, 'builtin:wide-chat.js');
  assert.equal(delBuiltin.ok, false);
  assert.equal(fs.existsSync(path.join(builtinDir, 'wide-chat.js')), true);
});

test('script i18n headers and runtime geminiUserscript.locale / t() helper', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const src = [
    '// @name Default Name',
    '// @name:zh-CN 中文名称',
    '// @name:zh-TW 繁體名稱',
    '// @description Default Desc',
    '// @description:zh-CN 中文说明',
    'window.__i18nResult = {',
    '  locale: geminiUserscript.locale,',
    '  label: geminiUserscript.t({"zh_CN": "确定", "zh-TW": "確定", "en": "OK"}, "Fallback"),',
    '  fallback: geminiUserscript.t({"ja": "はい"}, "DefaultLabel"),',
    '};',
  ].join('\n');

  assert.equal(userscripts.parseScriptMetadata(src, 'x.js', 'zh_CN').name, '中文名称');
  assert.equal(userscripts.parseScriptMetadata(src, 'x.js', 'zh_CN').description, '中文说明');
  assert.equal(userscripts.parseScriptMetadata(src, 'x.js', 'zh_TW').name, '繁體名稱');
  assert.equal(userscripts.parseScriptMetadata(src, 'x.js', 'zh_TW').description, 'Default Desc');
  assert.equal(userscripts.parseScriptMetadata(src, 'x.js', 'en').name, 'Default Name');

  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh-CN';
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: {app: appEmitter, shell: {async openPath() { return ''; }}},
    console: {log() {}, warn() {}, error() {}},
  });
  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, 'i18n.js'), src, 'utf8');
  mgr.saveConfig({enabled: true, autoReload: false, disabledScripts: []});

  const wc = makeVmWebContents('https://gemini.google.com/app');
  await mgr.injectIntoWebContents(wc);
  assert.deepEqual(
    {...wc._window.__i18nResult},
    {locale: 'zh_CN', label: '确定', fallback: 'DefaultLabel'}
  );
});

test('showDevToolsMenu default false, change listener, and GEMINI_SHOW_DEVTOOLS env override', t => {
  const {root, builtinDir} = makeTempEnv(t);
  const env = {XDG_CONFIG_HOME: root};
  const mgr = userscripts._createManagerForTests({env, builtinDir});

  assert.equal(mgr.isDevToolsMenuEnabled(), false);

  const observed = [];
  const off = mgr.onDevToolsMenuChanged(val => observed.push(val));

  mgr.applyConfigPatch({showDevToolsMenu: true});
  assert.equal(mgr.isDevToolsMenuEnabled(), true);
  assert.deepEqual(observed, [true]);

  mgr.applyConfigPatch({showDevToolsMenu: false});
  assert.equal(mgr.isDevToolsMenuEnabled(), false);
  assert.deepEqual(observed, [true, false]);
  off();

  env.GEMINI_SHOW_DEVTOOLS = '1';
  assert.equal(mgr.isDevToolsMenuEnabled(), true);
  assert.equal(mgr.getConfig().devToolsEnvForced, true);
});

test('configureCdp handles CLI switch, setting-based random port 0, DevToolsActivePort, and restartRequired', async t => {
  // 1. CLI override mode
  {
    const {root, builtinDir, env} = makeTempEnv(t);
    const mockApp = {
      getPath: () => root,
      commandLine: {
        hasSwitch: name => name === 'remote-debugging-port',
        getSwitchValue: name => (name === 'remote-debugging-port' ? '9224' : ''),
        appendSwitch() { throw new Error('should not append when CLI switch present'); },
      },
    };
    const mgr = userscripts._createManagerForTests({env, builtinDir, userDataDir: root, electron: {app: mockApp}});
    const info = mgr.configureCdp();
    assert.equal(info.active, true);
    assert.equal(info.source, 'cli');
    assert.equal(info.port, 9224);
    assert.equal(info.url, 'http://127.0.0.1:9224');
    assert.equal(info.restartRequired, false);
  }

  // 2. Setting-based random port + stale DevToolsActivePort removal + fresh file parsing
  {
    const {root, builtinDir, env} = makeTempEnv(t);
    const activePortFile = path.join(root, 'DevToolsActivePort');
    fs.writeFileSync(activePortFile, '12345\n/devtools/browser/stale\n', 'utf8');

    const appended = [];
    let resolveReady;
    const readyPromise = new Promise(r => { resolveReady = r; });
    const mockApp = {
      getPath: () => root,
      whenReady: () => readyPromise,
      commandLine: {
        hasSwitch: () => false,
        getSwitchValue: () => '',
        appendSwitch(k, v) { appended.push([k, v]); },
      },
    };

    const mgr = userscripts._createManagerForTests({env, builtinDir, userDataDir: root, electron: {app: mockApp}});
    mgr.applyConfigPatch({cdpEnabled: true});

    const initialInfo = mgr.configureCdp();
    assert.equal(fs.existsSync(activePortFile), false);
    assert.deepEqual(appended, [
      ['remote-debugging-port', '0'],
      ['remote-debugging-address', '127.0.0.1'],
    ]);
    assert.equal(initialInfo.active, true);
    assert.equal(initialInfo.source, 'setting');
    assert.equal(initialInfo.port, 0);
    assert.equal(initialInfo.restartRequired, false);

    // Simulate Chromium writing fresh DevToolsActivePort after app ready
    fs.writeFileSync(activePortFile, '41987\n/devtools/browser/abc-123\n', 'utf8');
    resolveReady();
    await new Promise(r => setTimeout(r, 30));

    const updated = mgr.getCdpInfo();
    assert.equal(updated.port, 41987);
    assert.equal(updated.url, 'http://127.0.0.1:41987');
    assert.equal(updated.wsUrl, 'ws://127.0.0.1:41987/devtools/browser/abc-123');
    assert.equal(updated.restartRequired, false);

    // Toggling off flags restartRequired = true
    mgr.applyConfigPatch({cdpEnabled: false});
    assert.equal(mgr.getCdpInfo().restartRequired, true);
  }

  // 3. Starting disabled then enabling flags restartRequired = true + i18n keys
  {
    const {root, builtinDir, env} = makeTempEnv(t);
    let locale = 'en';
    const mockApp = {
      getLocale: () => locale,
      getPath: () => root,
      commandLine: {
        hasSwitch: () => false,
        getSwitchValue: () => '',
        appendSwitch() { throw new Error('should not append when cdpEnabled is false'); },
      },
    };
    const mgr = userscripts._createManagerForTests({env, builtinDir, userDataDir: root, electron: {app: mockApp}});
    const offInfo = mgr.configureCdp();
    assert.equal(offInfo.active, false);
    assert.equal(offInfo.restartRequired, false);

    mgr.applyConfigPatch({cdpEnabled: true});
    const enabledInfo = mgr.getCdpInfo();
    assert.equal(enabledInfo.enabled, true);
    assert.equal(enabledInfo.active, false);
    assert.equal(enabledInfo.restartRequired, true);

    for (const loc of ['en', 'zh-CN', 'zh-TW']) {
      locale = loc;
      const m = mgr.getState().messages;
      assert.ok(m.cdp_restart_to_enable && m.cdp_restart_to_enable.length > 0);
      assert.ok(m.cdp_restart_to_disable && m.cdp_restart_to_disable.length > 0);
      assert.ok(m.cdp_cli_override && m.cdp_cli_override.length > 0);
    }
  }
});

test('built-in scripts run independently of custom enabled flag', async t => {
  const {root, env} = makeTempEnv(t);
  const builtinDir = path.join(root, 'builtins');
  fs.mkdirSync(builtinDir, {recursive: true});
  fs.writeFileSync(
    path.join(builtinDir, 'builtin-only.js'),
    'window.__builtinCleaned = 0; window.__builtinActive = true; return () => { window.__builtinActive = false; window.__builtinCleaned++; };\n',
    'utf8'
  );

  const appEmitter = new EventEmitter();
  const mockElectron = {app: appEmitter, shell: {async openPath() { return ''; }}};
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: mockElectron,
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());

  const userDir = mgr.userscriptsDir();
  fs.mkdirSync(userDir, {recursive: true});
  fs.writeFileSync(
    path.join(userDir, 'custom.js'),
    'window.__customActive = true; return () => { window.__customActive = false; };\n',
    'utf8'
  );

  mgr.init(mockElectron);
  const wc = makeVmWebContents('https://gemini.google.com/app');
  appEmitter.emit('web-contents-created', {}, wc);

  const handlers = new Map();
  mgr.registerSettingsIpc({handleIpc(ch, fn) { handlers.set(ch, fn); }}, () => true);

  // Enable built-in while custom master toggle stays false
  let state = await handlers.get('settings:set-userscripts-config')(
    {},
    {toggleScript: {id: 'builtin:builtin-only.js', filename: 'builtin-only.js', enabled: true}}
  );
  assert.equal(state.enabled, false);
  assert.equal(wc._window.__builtinActive, true);
  assert.equal(wc._window.__customActive, undefined);
  assert.equal(state.scripts.find(s => s.id === 'builtin:builtin-only.js').runtimeStatus, 'active');
  assert.equal(state.scripts.find(s => s.id === 'custom.js').runtimeStatus, 'disabled');

  // Enable custom then disable custom -> built-in remains active
  await handlers.get('settings:set-userscripts-config')({}, {enabled: true, autoReload: false});
  assert.equal(wc._window.__builtinActive, true);
  assert.equal(wc._window.__customActive, true);

  state = await handlers.get('settings:set-userscripts-config')({}, {enabled: false});
  assert.equal(wc._window.__customActive, false);
  assert.equal(wc._window.__builtinActive, true);
  assert.equal(state.scripts.find(s => s.id === 'builtin:builtin-only.js').runtimeStatus, 'active');
  assert.equal(state.scripts.find(s => s.id === 'custom.js').runtimeStatus, 'disabled');
});

test('safe mode (env & CLI) pauses all built-in and custom scripts including env-forced custom scripts', async t => {
  // 1. Env safe mode overrides GEMINI_ENABLE_USERSCRIPTS and built-ins
  {
    const {root, env} = makeTempEnv(t);
    const builtinDir = path.join(root, 'builtins');
    fs.mkdirSync(builtinDir, {recursive: true});
    fs.writeFileSync(path.join(builtinDir, 'b.js'), 'window.__bRan = true;\n', 'utf8');

    env.GEMINI_ENABLE_USERSCRIPTS = '1';
    env.GEMINI_DISABLE_USERSCRIPTS = '1';
    const appEmitter = new EventEmitter();
    const mgr = userscripts._createManagerForTests({
      env,
      argv: ['node', 'app'],
      builtinDir,
      electron: {app: appEmitter},
      console: {log() {}, warn() {}, error() {}},
    });
    t.after(() => mgr.stopWatcher());

    const userDir = mgr.userscriptsDir();
    fs.mkdirSync(userDir, {recursive: true});
    fs.writeFileSync(path.join(userDir, 'u.js'), 'window.__uRan = true;\n', 'utf8');
    mgr.saveConfig({enabled: true, autoReload: true, enabledBuiltins: ['b.js']});
    mgr.init();

    assert.equal(mgr.isSafeMode(), true);
    assert.equal(mgr.syncWatcher(), false);

    const wc = makeVmWebContents('https://gemini.google.com/app');
    const res = await mgr.injectIntoWebContents(wc);
    assert.equal(res.injected, 0);
    assert.equal(wc._window.__bRan, undefined);
    assert.equal(wc._window.__uRan, undefined);

    const state = await mgr.getLiveState();
    assert.equal(state.safeMode.active, true);
    assert.equal(state.safeMode.source, 'env');
    assert.equal(state.scripts.find(s => s.id === 'builtin:b.js').runtimeStatus, 'paused');
    assert.equal(state.scripts.find(s => s.id === 'u.js').runtimeStatus, 'paused');
  }

  // 2. CLI --safe-mode & --disable-userscripts
  for (const flag of ['--safe-mode', '--disable-userscripts']) {
    const {builtinDir, env} = makeTempEnv(t);
    const mgr = userscripts._createManagerForTests({
      env,
      argv: ['electron', flag],
      builtinDir,
      electron: {app: {commandLine: {hasSwitch: () => false}}},
    });
    const info = mgr.getSafeModeInfo();
    assert.equal(info.active, true);
    assert.equal(info.source, 'cli');
    assert.equal(info.flag, flag);
  }
});

test('render-process-gone crash guard pauses scripts and supports resuming', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  let stateNotifications = 0;
  const mgr = userscripts._createManagerForTests({
    env,
    argv: ['node'],
    builtinDir,
    electron: {app: appEmitter, shell: {async openPath() { return ''; }}},
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());
  mgr.onStateChanged(() => { stateNotifications++; });

  const userDir = mgr.userscriptsDir();
  fs.mkdirSync(userDir, {recursive: true});
  fs.writeFileSync(path.join(userDir, 'crasher.js'), 'window.__runs = (window.__runs || 0) + 1;\n', 'utf8');
  mgr.saveConfig({enabled: true, autoReload: false});
  mgr.init();

  const wc1 = makeVmWebContents('https://gemini.google.com/app');
  appEmitter.emit('web-contents-created', {}, wc1);

  // clean-exit does not trip crash guard
  wc1.emit('render-process-gone', {}, {reason: 'clean-exit'});
  assert.equal(mgr.getState().crashGuard.paused, false);

  // Inject first, then emit non-clean crash
  wc1.emit('dom-ready');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(wc1._window.__runs, 1);

  wc1.emit('render-process-gone', {}, {reason: 'crashed'});
  const guardedState = await mgr.getLiveState();
  assert.equal(guardedState.crashGuard.paused, true);
  assert.equal(guardedState.crashGuard.reason, 'crashed');
  assert.deepEqual(guardedState.crashGuard.scripts, ['crasher.js']);
  assert.equal(guardedState.scripts.find(s => s.id === 'crasher.js').runtimeStatus, 'paused');
  assert.ok(stateNotifications >= 1);

  // Subsequent dom-ready skips execution while paused
  const wc2 = makeVmWebContents('https://gemini.google.com/app');
  appEmitter.emit('web-contents-created', {}, wc2);
  wc2.emit('dom-ready');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(wc2._window.__runs, undefined);

  // Resuming via IPC allows scripts again
  const handlers = new Map();
  mgr.registerSettingsIpc({handleIpc(ch, fn) { handlers.set(ch, fn); }}, () => true);
  const resumed = await handlers.get('settings:set-userscripts-config')({}, {resumeCrashGuard: true});
  assert.equal(resumed.crashGuard.paused, false);
  assert.equal(wc2._window.__runs, 1);
});

test('disableAllScripts turns off custom and built-in scripts, clears crashGuard, and notifies tray listeners', async t => {
  const {root, env} = makeTempEnv(t);
  const builtinDir = path.join(root, 'builtins');
  fs.mkdirSync(builtinDir, {recursive: true});
  fs.writeFileSync(path.join(builtinDir, 'b.js'), 'window.__b = true; return () => { window.__b = false; };\n', 'utf8');

  const appEmitter = new EventEmitter();
  const mgr = userscripts._createManagerForTests({
    env,
    argv: ['node'],
    builtinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  t.after(() => mgr.stopWatcher());

  const userDir = mgr.userscriptsDir();
  fs.mkdirSync(userDir, {recursive: true});
  fs.writeFileSync(path.join(userDir, 'u.js'), 'window.__u = true; return () => { window.__u = false; };\n', 'utf8');
  mgr.saveConfig({enabled: true, autoReload: false, enabledBuiltins: ['b.js']});
  mgr.init();

  let trayRefreshes = 0;
  mgr.onStateChanged(() => { trayRefreshes++; });

  const wc = makeVmWebContents('https://gemini.google.com/app');
  let reloads = 0;
  wc.reload = () => { reloads++; };
  appEmitter.emit('web-contents-created', {}, wc);
  wc.emit('dom-ready');
  await new Promise(r => setTimeout(r, 30));
  assert.equal(wc._window.__b, true);
  assert.equal(wc._window.__u, true);

  // Trip crash guard first, then emergency-disable everything
  wc.emit('render-process-gone', {}, {reason: 'oom'});
  assert.equal(mgr.getState().crashGuard.paused, true);
  assert.equal(mgr.hasAnyEnabledScripts(), true);

  const afterDisable = await mgr.disableAllScripts({reloadPages: true});
  assert.equal(afterDisable.enabled, false);
  assert.deepEqual(afterDisable.enabledBuiltins, []);
  assert.equal(afterDisable.hasAnyEnabledScripts, false);
  assert.equal(afterDisable.crashGuard.paused, false);
  assert.equal(wc._window.__b, false);
  assert.equal(wc._window.__u, false);
  assert.equal(reloads, 1);
  assert.ok(trayRefreshes >= 2);
});

test('bundled built-in scripts have valid metadata, i18n, and syntax', () => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const locales = ['en', 'zh_CN', 'zh_TW'];

  for (const locale of locales) {
    const mgr = userscripts._createManagerForTests({
      builtinDir: realBuiltinDir,
      electron: {app: {getLocale: () => locale}},
    });
    const builtins = mgr.listScripts().filter(s => s.builtin);
    const filenames = builtins.map(s => s.filename);
    assert.ok(filenames.includes('wide-chat.js'));
    assert.ok(filenames.includes('export-chat.js'));
    assert.ok(filenames.includes('auto-allow-actions.js'));
    assert.ok(filenames.includes('default-tasks-mode.js'));
    assert.ok(filenames.includes('chat-folders.js'));
    assert.ok(filenames.includes('task-thinking-level.js'));
    assert.ok(filenames.includes('continue-in-new-task.js'));
    assert.ok(filenames.includes('focus-input-after-voice.js'));
    assert.ok(filenames.includes('btw-side-chat.js'));
    assert.ok(filenames.includes('wrap-code-blocks.js'));

    const messages = mgr.getState().messages;
    assert.ok(messages.btn_wrap_on && messages.btn_wrap_on.length > 0, `${locale} should define btn_wrap_on`);
    assert.ok(messages.btn_wrap_off && messages.btn_wrap_off.length > 0, `${locale} should define btn_wrap_off`);

    for (const s of builtins) {
      assert.ok(s.name && s.name !== s.filename, `${s.filename} (${locale}) should have localized @name`);
      assert.ok(s.description && s.description.length > 0, `${s.filename} (${locale}) should have @description`);
      assert.ok(['all', 'main', 'minichat'].includes(s.target), `${s.filename} has valid @target`);
      assert.ok(['document-idle', 'document-start'].includes(s.runAt), `${s.filename} has valid @run-at`);
      if (s.filename === 'export-chat.js') {
        assert.equal(s.target, 'main');
        assert.match(s.description, /top-right menu|右上角/);
      }
      if (s.filename === 'auto-allow-actions.js') {
        assert.equal(s.target, 'all');
        assert.match(s.description, /bottom-left toolbar|左下角/);
      }
      if (s.filename === 'default-tasks-mode.js') {
        assert.equal(s.target, 'all');
      }
      if (s.filename === 'task-thinking-level.js') {
        assert.equal(s.target, 'all');
        assert.equal(s.runAt, 'document-start');
      }
      if (s.filename === 'continue-in-new-task.js') {
        assert.equal(s.target, 'main');
        assert.equal(s.runAt, 'document-idle');
      }
      if (s.filename === 'focus-input-after-voice.js') {
        assert.equal(s.target, 'all');
        assert.equal(s.runAt, 'document-idle');
      }
      if (s.filename === 'wrap-code-blocks.js') {
        assert.equal(s.target, 'all');
        assert.equal(s.runAt, 'document-idle');
      }
      const source = fs.readFileSync(path.join(realBuiltinDir, s.filename), 'utf8');
      const wrapped = userscripts.buildScriptCode({...s, source}, 'main', locale);
      assert.doesNotThrow(() => new vm.Script(wrapped), `${s.filename} wrapped code should compile`);
    }
  }
});

function createMiniDomStub() {
  function splitSelectorList(sel) {
    return String(sel || '').split(',').map(s => s.trim()).filter(Boolean);
  }

  function matchSimple(el, part) {
    if (!el || el.nodeType !== 1) return false;
    let rest = part.trim();
    if (!rest) return false;

    const attrMatches = [];
    rest = rest.replace(/\[([A-Za-z0-9_-]+)(?:([\^*]?=)"([^"]*)"(?:\s+([iIsS]))?)?\]/g, (_m, k, op, v, flag) => {
      attrMatches.push([k.trim(), op || '', v, (flag || '').toLowerCase()]);
      return '';
    });

    const classMatches = [];
    rest = rest.replace(/\.([A-Za-z0-9_-]+)/g, (_m, cls) => {
      classMatches.push(cls);
      return '';
    });

    const idMatch = /#([A-Za-z0-9_-]+)/.exec(rest);
    let targetId = null;
    if (idMatch) {
      targetId = idMatch[1];
      rest = rest.replace(idMatch[0], '');
    }

    const tag = rest.trim().toLowerCase();
    if (tag && tag !== '*' && el.tagName.toLowerCase() !== tag) return false;
    if (targetId && el.id !== targetId) return false;
    for (const cls of classMatches) {
      if (!el.classList.contains(cls)) return false;
    }
    for (const [k, op, v, flag] of attrMatches) {
      const actual = el.getAttribute(k);
      if (!op) {
        if (actual === null) return false;
      } else if (actual === null) {
        return false;
      } else {
        const left = flag === 'i' ? actual.toLowerCase() : actual;
        const right = flag === 'i' ? v.toLowerCase() : v;
        if (op === '^=') {
          if (!left.startsWith(right)) return false;
        } else if (op === '*=') {
          if (!left.includes(right)) return false;
        } else if (left !== right) {
          return false;
        }
      }
    }
    return true;
  }

  function splitDescendantTokens(selector) {
    const tokens = [];
    let cur = '';
    let bracketDepth = 0;
    const s = String(selector || '').trim();
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '[') bracketDepth++;
      else if (ch === ']' && bracketDepth > 0) bracketDepth--;
      if (bracketDepth === 0 && /\s/.test(ch)) {
        if (cur) {
          tokens.push(cur);
          cur = '';
        }
      } else {
        cur += ch;
      }
    }
    if (cur) tokens.push(cur);
    return tokens;
  }

  function matchSingleSelector(el, selector) {
    const tokens = splitDescendantTokens(selector);
    if (tokens.length === 0) return false;
    if (!matchSimple(el, tokens[tokens.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = tokens.length - 2; i >= 0; i--) {
      while (cur && !matchSimple(cur, tokens[i])) {
        cur = cur.parentElement;
      }
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  function matchesAny(el, selector) {
    return splitSelectorList(selector).some(part => matchSingleSelector(el, part));
  }

  class MiniText {
    constructor(text) {
      this.nodeType = 3;
      this.nodeValue = String(text);
      this.parentNode = null;
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get textContent() {
      return this.nodeValue;
    }
    set textContent(v) {
      this.nodeValue = String(v);
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
  }

  class MiniElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = String(tagName).toUpperCase();
      this.childNodes = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.listeners = new Map();
      this.style = {};
      this._className = '';
      this._id = '';
      this.checked = false;
      this.disabled = false;
      this.type = '';
      this.value = '';
      this.title = '';
      this.href = '';
      this.download = '';
      this.dataset = {};
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get children() {
      return this.childNodes.filter(n => n.nodeType === 1);
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get id() {
      return this._id;
    }
    set id(v) {
      this._id = String(v || '');
      this.attrs.set('id', this._id);
    }
    get className() {
      return this._className;
    }
    set className(v) {
      this._className = String(v || '');
      this.attrs.set('class', this._className);
    }
    get classList() {
      const self = this;
      const getSet = () => new Set(self._className.split(/\s+/).filter(Boolean));
      return {
        contains: cls => getSet().has(cls),
        add: (...clss) => {
          const s = getSet();
          for (const c of clss) s.add(c);
          self.className = [...s].join(' ');
        },
        remove: (...clss) => {
          const s = getSet();
          for (const c of clss) s.delete(c);
          self.className = [...s].join(' ');
        },
        toggle: (cls, force) => {
          const s = getSet();
          const next = force === undefined ? !s.has(cls) : Boolean(force);
          if (next) s.add(cls);
          else s.delete(cls);
          self.className = [...s].join(' ');
          return next;
        },
      };
    }
    get textContent() {
      return this.childNodes.map(n => n.textContent).join('');
    }
    set textContent(v) {
      this.childNodes = [];
      if (v !== null && v !== undefined && v !== '') {
        this.appendChild(new MiniText(v));
      }
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attrs.set(k, val);
      if (k === 'id') this._id = val;
      if (k === 'class') this._className = val;
    }
    getAttribute(k) {
      if (k === 'href' && this.href) return this.href;
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    removeAttribute(k) {
      this.attrs.delete(k);
      if (k === 'id') this._id = '';
      if (k === 'class') this._className = '';
    }
    appendChild(node) {
      if (node.parentNode) node.parentNode.removeChild(node);
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    insertBefore(node, ref) {
      if (!ref) return this.appendChild(node);
      if (node.parentNode) node.parentNode.removeChild(node);
      const idx = this.childNodes.indexOf(ref);
      node.parentNode = this;
      if (idx === -1) this.childNodes.push(node);
      else this.childNodes.splice(idx, 0, node);
      return node;
    }
    removeChild(node) {
      const idx = this.childNodes.indexOf(node);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        node.parentNode = null;
      }
      return node;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    matches(sel) {
      return matchesAny(this, sel);
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matchesAny(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        for (const ch of node.children) {
          if (matchesAny(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev) {
      const evt = ev || {type: 'click', target: this, preventDefault() {}, stopPropagation() {}};
      if (!evt.target) evt.target = this;
      for (const fn of [...(this.listeners.get(evt.type) || [])]) {
        fn.call(this, evt);
      }
    }
    click() {
      if (this.tagName === 'INPUT' && this.type === 'checkbox') {
        this.checked = !this.checked;
        this.dispatchEvent({type: 'change', target: this, preventDefault() {}, stopPropagation() {}});
      }
      if (typeof this.onClickHook === 'function') this.onClickHook(this);
      this.dispatchEvent({type: 'click', target: this, preventDefault() {}, stopPropagation() {}});
    }
    select() {}
    getBoundingClientRect() {
      return {left: 900, right: 1000, top: 8, bottom: 48, width: 40, height: 40};
    }
  }

  const docListeners = new Map();
  const rootEl = new MiniElement('html');
  const headEl = new MiniElement('head');
  const bodyEl = new MiniElement('body');
  rootEl.appendChild(headEl);
  rootEl.appendChild(bodyEl);

  const document = {
    title: 'Sample Math & Code Chat - Google Gemini',
    documentElement: rootEl,
    head: headEl,
    body: bodyEl,
    adoptedStyleSheets: [],
    createElement: tag => new MiniElement(tag),
    createElementNS: (_ns, tag) => new MiniElement(tag),
    createTextNode: text => new MiniText(text),
    querySelector: sel => rootEl.querySelector(sel),
    querySelectorAll: sel => rootEl.querySelectorAll(sel),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    _listeners: docListeners,
  };

  return {document, MiniElement, MiniText};
}

test('built-in export-chat.js mounts, exports md/json/txt, copies markdown, and cleans up completely', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['export-chat.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/test-chat');
  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  // Build simulated Gemini page DOM with conversation-actions-icon dropdown menu
  const pinItem = h('gem-menu-item', {role: 'menuitem', 'data-test-id': 'pin-button'}, ['固定']);
  const renameItem = h('gem-menu-item', {role: 'menuitem', 'data-test-id': 'rename-button'}, ['重命名']);
  const deleteItem = h('gem-menu-item', {role: 'menuitem', 'data-test-id': 'delete-button'}, ['删除']);
  const convGemMenu = h('gem-menu', {class: 'conversation-actions-gem-menu', role: 'menu'}, [
    pinItem,
    renameItem,
    deleteItem,
  ]);
  let backdropClicks = 0;
  const cdkBackdrop = h('div', {class: 'cdk-overlay-backdrop'});
  cdkBackdrop.addEventListener('click', () => { backdropClicks++; });
  const convActionsIcon = h('conversation-actions-icon', {}, [
    h('button', {type: 'button'}),
    h('div', {class: 'cdk-overlay-popover'}, [
      cdkBackdrop,
      h('div', {class: 'cdk-overlay-pane'}, [convGemMenu]),
    ]),
  ]);
  const topBar = h('top-bar-actions', {}, [
    h('div', {class: 'right-section'}, [
      h('div', {class: 'buttons-container'}, [convActionsIcon]),
    ]),
  ]);
  const titleBar = h('div', {class: 'conversation-title-container'}, [
    h('span', {class: 'conversation-title'}, ['测试对话标题']),
  ]);
  const conv = h('div', {class: 'conversation-container'}, [
    h('user-query', {}, [
      h('div', {class: 'query-text'}, [
        h('p', {class: 'query-text-line'}, ['请写一个快速排序并解释复杂度']),
      ]),
      h('span', {'data-test-id': 'file-name'}, ['notes.txt']),
    ]),
    h('model-response', {}, [
      h('model-thoughts', {}, [
        h('div', {class: 'markdown'}, [
          h('p', {}, ['先分析分区过程和平均时间复杂度。']),
        ]),
      ]),
      h('message-content', {}, [
        h('div', {class: 'markdown'}, [
          h('h2', {}, ['算法实现']),
          h('p', {}, [
            '使用 ',
            h('code', {}, ['pivot']),
            ' 进行划分，行内公式 ',
            h('span', {class: 'math-inline', 'data-math': 'O(n \\log n)'}, ['O(n log n)']),
            '。',
          ]),
          h('div', {class: 'math-block', 'data-math': 'T(n) = 2T(n/2) + O(n)'}, ['T(n)']),
          h('code-block', {}, [
            h('div', {class: 'code-block-decoration'}, [h('span', {}, ['python'])]),
            h('pre', {}, [h('code', {}, ['def sort():\n    # ```triple```\n    pass\n'])]),
          ]),
          h('table', {}, [
            h('thead', {}, [h('tr', {}, [h('th', {}, ['情况']), h('th', {}, ['复杂度'])])]),
            h('tbody', {}, [h('tr', {}, [h('td', {}, ['平均']), h('td', {}, ['O(n log n)'])])]),
          ]),
        ]),
      ]),
    ]),
  ]);
  const conv2 = h('div', {class: 'conversation-container'}, [
    h('user-query', {}, [
      h('div', {class: 'query-text'}, [
        h('p', {class: 'query-text-line'}, ['继续检查步骤']),
      ]),
    ]),
    h('model-response', {}, [
      h('spark-thinking-steps', {}, [
        h('div', {class: 'spark-thinking-container'}, [
          h('div', {class: 'thinking-header clickable done'}, [
            h('span', {class: 'gds-body-l'}, ['完成了安全检查']),
            h('gem-icon', {class: 'chevron-icon'}, [h('mat-icon', {}, ['expand_more'])]),
          ]),
          h('div', {class: 'thinking-collapsible'}, [
            h('div', {class: 'steps-list'}, [
              h('div', {class: 'step-row'}, [
                h('div', {class: 'step-marker'}, [h('gem-icon', {}, [h('mat-icon', {}, ['check'])])]),
                h('div', {class: 'step-text'}, ['读取环境信息']),
              ]),
              h('div', {class: 'step-row'}, [
                h('div', {class: 'step-text'}, ['已完成']),
              ]),
            ]),
          ]),
        ]),
      ]),
      h('message-content', {}, [
        h('div', {class: 'markdown'}, [
          h('p', {}, ['检查结果正常。']),
        ]),
      ]),
    ]),
  ]);
  document.body.appendChild(topBar);
  document.body.appendChild(titleBar);
  document.body.appendChild(conv);
  document.body.appendChild(conv2);

  const downloads = [];
  const blobContents = new Map();
  let blobSeq = 0;
  let clipboardText = '';
  let observerDisconnects = 0;

  class FakeCSSStyleSheet {
    replaceSync(text) { this.cssText = text; }
  }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() { observerDisconnects++; }
  }

  const origCreateElement = document.createElement.bind(document);
  document.createElement = tag => {
    const el = origCreateElement(tag);
    if (String(tag).toLowerCase() === 'a') {
      el.onClickHook = a => {
        downloads.push({download: a.download, content: blobContents.get(a.href)});
      };
    }
    return el;
  };

  Object.assign(wc._ctx, {
    document,
    location: {href: 'https://gemini.google.com/app/test-chat'},
    innerWidth: 1280,
    innerHeight: 800,
    CSSStyleSheet: FakeCSSStyleSheet,
    MutationObserver: FakeMutationObserver,
    Blob: class FakeBlob {
      constructor(parts) { this._text = parts.join(''); }
    },
    URL: {
      createObjectURL(blob) {
        const u = `blob:test/${++blobSeq}`;
        blobContents.set(u, blob._text);
        return u;
      },
      revokeObjectURL(u) {
        blobContents.delete(u);
      },
    },
    navigator: {
      clipboard: {
        async writeText(text) { clipboardText = text; },
      },
    },
    localStorage: {
      _map: new Map(),
      getItem(k) { return this._map.has(k) ? this._map.get(k) : null; },
      setItem(k, v) { this._map.set(k, String(v)); },
    },
  });

  const res = await mgr.injectIntoWebContents(wc);
  assert.equal(res.ok, true);
  assert.equal(res.injected, 1);

  const status = wc._window.__geminiUserscripts.status();
  assert.equal(status['builtin:export-chat.js'].status, 'active');
  assert.equal(document.adoptedStyleSheets.length, 1);

  // Old top-bar standalone button / floating host must not be mounted
  assert.equal(topBar.querySelector('.gdu-export-btn'), null);
  assert.equal(document.querySelector('#gdu-export-host'), null);

  // Menu item is injected inside conversation-actions-gem-menu right before delete-button
  const menuItem = convGemMenu.querySelector('#gdu-export-menu-item');
  assert.ok(menuItem, 'export menu item should be injected into gem-menu');
  const menuChildren = convGemMenu.children;
  assert.equal(menuChildren.indexOf(menuItem), menuChildren.indexOf(deleteItem) - 1);

  // Click menu item -> closes native CDK menu and opens centered modal dialog
  menuItem.click();
  assert.equal(backdropClicks, 1);
  const modal = document.querySelector('#gdu-export-modal');
  assert.ok(modal, 'export modal should open');
  assert.match(modal.querySelector('.gdu-export-chat-title').textContent, /测试对话标题/);
  const badgesText = modal.querySelectorAll('.gdu-export-badge').map(b => b.textContent).join(' | ');
  assert.match(badgesText, /2 轮对话/);
  assert.match(badgesText, /4 条消息/);
  assert.match(badgesText, /2 条思考/);

  const fmtCards = modal.querySelectorAll('.gdu-export-format-card');
  assert.equal(fmtCards.length, 3);
  assert.equal(fmtCards[0].classList.contains('gdu-export-selected'), true);
  assert.match(modal.querySelector('.gdu-export-filename-val').textContent, /\.md$/);

  // 1. Default Markdown format: Export file & Copy
  modal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(document.querySelector('#gdu-export-modal'), null);
  assert.equal(downloads.length, 1);
  assert.match(downloads[0].download, /^测试对话标题-\d{8}-\d{4}\.md$/);
  const md = downloads[0].content;
  assert.match(md, /# 测试对话标题/);
  assert.match(md, /<summary>思考过程<\/summary>/);
  assert.match(md, /先分析分区过程/);
  assert.match(md, /\*\*完成了安全检查\*\*/);
  assert.match(md, /- 读取环境信息/);
  assert.doesNotMatch(md, /expand_more/);
  assert.match(md, /`pivot`/);
  assert.match(md, /\$O\(n \\log n\)\$/);
  assert.match(md, /\$\$\nT\(n\) = 2T\(n\/2\) \+ O\(n\)\n\$\$/);
  assert.match(md, /````python\ndef sort\(\):/);
  assert.match(md, /\| 情况 \| 复杂度 \|/);
  assert.match(md, /> 附件: notes\.txt/);

  // Reopen & Copy Markdown
  menuItem.click();
  document.querySelector('#gdu-export-modal').querySelector('.gdu-export-btn-secondary').click();
  await new Promise(r => setTimeout(r, 10));
  const stripExportedAt = s => s.replace(/^- 导出时间: .+$/m, '- 导出时间: <ts>');
  assert.equal(stripExportedAt(clipboardText), stripExportedAt(md));

  // 2. Switch to JSON card and export (with meta + thoughts)
  menuItem.click();
  let curModal = document.querySelector('#gdu-export-modal');
  curModal.querySelectorAll('.gdu-export-format-card')[1].click();
  assert.match(curModal.querySelector('.gdu-export-filename-val').textContent, /\.json$/);
  curModal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(downloads.length, 2);
  assert.match(downloads[1].download, /\.json$/);
  const parsedJson = JSON.parse(downloads[1].content);
  assert.equal(parsedJson.title, '测试对话标题');
  assert.equal(parsedJson.turnCount, 2);
  assert.equal(parsedJson.messageCount, 4);
  assert.equal(parsedJson.messages[0].attachments[0], 'notes.txt');
  assert.match(parsedJson.messages[1].thoughts, /先分析分区过程/);
  assert.match(parsedJson.messages[3].thoughts, /完成了安全检查/);
  assert.match(parsedJson.messages[3].thoughts, /读取环境信息/);

  // 3. Switch to Plain Text card and export (with meta + thoughts)
  menuItem.click();
  curModal = document.querySelector('#gdu-export-modal');
  curModal.querySelectorAll('.gdu-export-format-card')[2].click();
  assert.match(curModal.querySelector('.gdu-export-filename-val').textContent, /\.txt$/);
  curModal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(downloads.length, 3);
  assert.match(downloads[2].download, /\.txt$/);
  assert.match(downloads[2].content, /\[用户\]/);
  assert.match(downloads[2].content, /\[Gemini\]/);
  assert.match(downloads[2].content, /\[思考过程\]/);

  // 4. Uncheck both switches, test MD / JSON / TXT all omit metadata & thoughts
  menuItem.click();
  curModal = document.querySelector('#gdu-export-modal');
  const checkboxes = curModal.querySelectorAll('input');
  assert.equal(checkboxes.length, 2);
  checkboxes[0].click();
  checkboxes[1].click();
  assert.equal(checkboxes[0].checked, false);
  assert.equal(checkboxes[1].checked, false);
  curModal.querySelectorAll('.gdu-export-format-card')[0].click();
  curModal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(downloads.length, 4);
  assert.doesNotMatch(downloads[3].content, /# 测试对话标题/);
  assert.doesNotMatch(downloads[3].content, /导出时间:/);
  assert.doesNotMatch(downloads[3].content, /<summary>思考过程<\/summary>/);
  assert.doesNotMatch(downloads[3].content, /先分析分区过程/);
  assert.doesNotMatch(downloads[3].content, /完成了安全检查/);

  menuItem.click();
  curModal = document.querySelector('#gdu-export-modal');
  curModal.querySelectorAll('.gdu-export-format-card')[1].click();
  curModal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(downloads.length, 5);
  const parsedNoMetaJson = JSON.parse(downloads[4].content);
  assert.deepEqual(Object.keys(parsedNoMetaJson), ['messages']);
  assert.equal(parsedNoMetaJson.messages.length, 4);
  assert.equal('thoughts' in parsedNoMetaJson.messages[1], false);
  assert.equal('thoughts' in parsedNoMetaJson.messages[3], false);

  menuItem.click();
  curModal = document.querySelector('#gdu-export-modal');
  curModal.querySelectorAll('.gdu-export-format-card')[2].click();
  curModal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(downloads.length, 6);
  assert.doesNotMatch(downloads[5].content, /导出时间:/);
  assert.doesNotMatch(downloads[5].content, /\[思考过程\]/);
  assert.doesNotMatch(downloads[5].content, /完成了安全检查/);

  // Close button closes modal cleanly
  menuItem.click();
  assert.ok(document.querySelector('#gdu-export-modal'));
  document.querySelector('#gdu-export-modal').querySelector('.gdu-export-close-btn').click();
  assert.equal(document.querySelector('#gdu-export-modal'), null);

  // Cleanup removes injected menu item, modal, toast, styles, and observer
  menuItem.click();
  wc._window.__geminiUserscripts.cleanupAll();
  assert.equal(convGemMenu.querySelector('#gdu-export-menu-item'), null);
  assert.equal(document.querySelector('#gdu-export-modal'), null);
  assert.equal(document.querySelector('#gdu-export-toast'), null);
  assert.equal(document.adoptedStyleSheets.length, 0);
  assert.equal(observerDisconnects, 1);
});

test('built-in auto-allow-actions.js approves safe actions by policy, blocks destructive/excluded contexts, wraps confirm, and cleans up', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['auto-allow-actions.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/chat-1');
  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  const clicks = [];
  const trackBtn = (tag, label, extraAttrs = {}) => {
    const btn = h(tag, extraAttrs, [label]);
    btn.addEventListener('click', () => clicks.push(label));
    return btn;
  };

  // 1. Safe action group inside model-response: should prefer "始终允许" over "允许一次"
  const allowOnceBtn = trackBtn('button', '允许一次');
  const alwaysAllowBtn = trackBtn('button', '始终允许');
  const researchBtn = trackBtn('button', '开始研究');

  const chatWin = h('chat-window', {}, [
    h('model-response', {}, [
      h('div', {}, [allowOnceBtn, alwaysAllowBtn]),
    ]),
    h('model-response', {}, [
      h('div', {}, [researchBtn]),
    ]),
  ]);

  // 2. Destructive dialog: must NEVER be clicked
  const destructiveConfirmBtn = trackBtn('button', '确认');
  const destructiveDialog = h('div', {role: 'dialog'}, [
    h('p', {}, ['确定要删除此对话？此操作无法撤销。']),
    destructiveConfirmBtn,
  ]);

  // 3. Excluded containers (sidebar & code-block): must NEVER be clicked
  const sidebarAllowBtn = trackBtn('button', '允许');
  const sideNav = h('bard-sidenav', {}, [sidebarAllowBtn]);
  const codeAllowBtn = trackBtn('button', '允许');
  const codeBlock = h('code-block', {}, [codeAllowBtn]);
  chatWin.appendChild(codeBlock);

  // 4. Input area toolbar with share-screen-button: widget should mount inline after share-screen-button
  const shareScreenBtn = h('share-screen-button', {}, [h('button', {}, ['共享屏幕'])]);
  const leadingActions = h('div', {class: 'leading-actions-wrapper'}, [
    h('simplified-input-menu', {}),
    h('connect-folder-button', {}, [h('button', {class: 'folder-chip'}, ['文件夹'])]),
    shareScreenBtn,
  ]);
  const inputArea = h('div', {class: 'input-area-container'}, [
    h('div', {class: 'text-input-field'}, [leadingActions]),
  ]);

  document.body.appendChild(sideNav);
  document.body.appendChild(chatWin);
  document.body.appendChild(destructiveDialog);
  document.body.appendChild(inputArea);

  let observerDisconnects = 0;
  class FakeCSSStyleSheet {
    replaceSync(text) { this.cssText = text; }
  }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() { observerDisconnects++; }
  }

  const origConfirmCalls = [];
  function origConfirm(msg) {
    origConfirmCalls.push(msg);
    return false;
  }

  const storageMap = new Map([
    ['gemini-userscript:auto-allow-actions:config', JSON.stringify({clickDelayMs: 10})],
  ]);

  Object.assign(wc._ctx, {
    document,
    location: {href: 'https://gemini.google.com/app/chat-1', pathname: '/app/chat-1'},
    innerWidth: 1280,
    innerHeight: 800,
    setInterval,
    clearInterval,
    CSSStyleSheet: FakeCSSStyleSheet,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => ({display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1'}),
    localStorage: {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
  });
  wc._window.confirm = origConfirm;
  wc._window.self = wc._window;
  wc._window.top = wc._window;

  const res = await mgr.injectIntoWebContents(wc);
  assert.equal(res.ok, true);
  assert.equal(res.injected, 1);

  const status = wc._window.__geminiUserscripts.status();
  assert.equal(status['builtin:auto-allow-actions.js'].status, 'active');

  // Wait for scheduled scan (120ms) + clickDelayMs (10ms)
  await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(clicks.sort(), ['始终允许', '开始研究'].sort());

  // Widget & settings popover
  const widget = document.querySelector('#gdu-auto-allow-widget');
  assert.ok(widget, 'inline widget should be mounted');
  assert.equal(widget.parentElement, leadingActions);
  assert.equal(widget.classList.contains('gdu-auto-allow-floating'), false);
  const shareIdx = leadingActions.children.indexOf(shareScreenBtn);
  const widgetIdx = leadingActions.children.indexOf(widget);
  assert.equal(widgetIdx, shareIdx + 1, 'widget should be placed immediately after share-screen-button');

  const settingsBtn = widget.querySelector('.gdu-auto-allow-settings-btn');
  settingsBtn.click();
  const popover = document.querySelector('#gdu-auto-allow-popover');
  assert.ok(popover, 'settings popover should open');

  // window.confirm interception while enabled
  assert.equal(wc._window.confirm('Allow tool execution?'), true);
  assert.equal(origConfirmCalls.length, 0);
  // Destructive confirm passes through to original confirm
  assert.equal(wc._window.confirm('Are you sure you want to delete this chat?'), false);
  assert.equal(origConfirmCalls.length, 1);

  // Pause via main widget button -> confirm passes through & hub drops subtree attributes
  widget.querySelector('.gdu-auto-allow-main-btn').click();
  assert.equal(wc._window.confirm('Allow tool execution?'), false);
  assert.equal(origConfirmCalls.length, 2);
  assert.equal(wc._window.__geminiUserscripts.hubStatus().domAttributes, false);

  // Cleanup restores window.confirm, removes widget/popover/styles, disconnects observer
  wc._window.__geminiUserscripts.cleanupAll();
  assert.equal(wc._window.confirm, origConfirm);
  assert.equal(document.querySelector('#gdu-auto-allow-widget'), null);
  assert.equal(document.querySelector('#gdu-auto-allow-popover'), null);
  assert.equal(document.adoptedStyleSheets.length, 0);
  assert.equal(wc._window.__geminiUserscripts.hubStatus().domObserving, false);
  assert.ok(observerDisconnects >= 1);
});

test('built-in auto-allow-actions.js falls back to floating on main, migrates inline on DOM mount, and stays inline-only on minichat', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['auto-allow-actions.js']});

  const makeHelper = docCtx => {
    const h = (tag, attrs = {}, children = []) => {
      const el = new docCtx.MiniElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') el.className = v;
        else if (k === 'id') el.id = v;
        else el.setAttribute(k, v);
      }
      for (const c of children) {
        el.appendChild(typeof c === 'string' ? new docCtx.MiniText(c) : c);
      }
      return el;
    };
    return h;
  };

  // 1. Main page without input area -> floating fallback, then migrates inline when toolbar arrives
  {
    const wc = makeVmWebContents('https://gemini.google.com/app');
    const dom = createMiniDomStub();
    const h = makeHelper(dom);
    let activeObserver = null;
    class FakeCSSStyleSheet { replaceSync() {} }
    class FakeMutationObserver {
      constructor(cb) { this.cb = cb; activeObserver = this; }
      observe() {}
      disconnect() {}
    }
    const storageMap = new Map();
    Object.assign(wc._ctx, {
      document: dom.document,
      location: {href: 'https://gemini.google.com/app', pathname: '/app'},
      innerWidth: 1280,
      innerHeight: 800,
      setInterval,
      clearInterval,
      CSSStyleSheet: FakeCSSStyleSheet,
      MutationObserver: FakeMutationObserver,
      getComputedStyle: () => ({display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1'}),
      localStorage: {
        getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
      },
    });
    wc._window.self = wc._window;
    wc._window.top = wc._window;

    await mgr.injectIntoWebContents(wc);
    const widget = dom.document.querySelector('#gdu-auto-allow-widget');
    assert.ok(widget);
    assert.equal(widget.parentElement, dom.document.body);
    assert.equal(widget.classList.contains('gdu-auto-allow-floating'), true);

    // Dynamically render leading-actions-wrapper + share-screen-button
    const shareBtn = h('share-screen-button', {}, [h('button', {}, ['共享屏幕'])]);
    const leading = h('div', {class: 'leading-actions-wrapper'}, [shareBtn]);
    dom.document.body.appendChild(h('div', {class: 'input-area-container'}, [leading]));
    activeObserver.cb([{type: 'childList', target: dom.document.body, addedNodes: [leading]}]);

    await new Promise(r => setTimeout(r, 200));
    assert.equal(widget.parentElement, leading);
    assert.equal(widget.classList.contains('gdu-auto-allow-floating'), false);
    assert.equal(leading.children.indexOf(widget), leading.children.indexOf(shareBtn) + 1);
    wc._window.__geminiUserscripts.cleanupAll();
  }

  // 2. Minichat surface: no floating fallback without toolbar, inline mounts when toolbar exists
  {
    const wc = makeVmWebContents('https://gemini.google.com/mini');
    const dom = createMiniDomStub();
    const h = makeHelper(dom);
    let activeObserver = null;
    class FakeCSSStyleSheet { replaceSync() {} }
    class FakeMutationObserver {
      constructor(cb) { this.cb = cb; activeObserver = this; }
      observe() {}
      disconnect() {}
    }
    const storageMap = new Map();
    Object.assign(wc._ctx, {
      document: dom.document,
      location: {href: 'https://gemini.google.com/mini', pathname: '/mini'},
      innerWidth: 542,
      innerHeight: 502,
      setInterval,
      clearInterval,
      CSSStyleSheet: FakeCSSStyleSheet,
      MutationObserver: FakeMutationObserver,
      getComputedStyle: () => ({display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1'}),
      localStorage: {
        getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
        setItem: (k, v) => storageMap.set(k, String(v)),
      },
    });
    wc._window.self = wc._window;
    wc._window.top = wc._window;

    await mgr.injectIntoWebContents(wc);
    assert.equal(dom.document.querySelector('#gdu-auto-allow-widget'), null);

    const shareBtn = h('share-screen-button', {}, [h('button', {}, ['共享屏幕'])]);
    const leading = h('div', {class: 'leading-actions-wrapper'}, [shareBtn]);
    dom.document.body.appendChild(h('div', {class: 'input-area-container'}, [leading]));
    activeObserver.cb([{type: 'childList', target: dom.document.body, addedNodes: [leading]}]);

    await new Promise(r => setTimeout(r, 200));
    const widget = dom.document.querySelector('#gdu-auto-allow-widget');
    assert.ok(widget);
    assert.equal(widget.parentElement, leading);
    assert.equal(widget.classList.contains('gdu-auto-allow-floating'), false);
    wc._window.__geminiUserscripts.cleanupAll();
  }
});

test('built-in auto-allow-actions.js avoids redundant full-DOM walks, style flushes, and classList churn', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['auto-allow-actions.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/chat-perf');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  let styleCalls = 0;
  const matchClicks = [];
  const chatWin = h('chat-window', {}, []);
  const ordinaryGroup = h('div', {}, []);
  for (let i = 0; i < 20; i++) {
    ordinaryGroup.appendChild(h('button', {}, [`普通按钮-${i}`]));
  }
  const allowBtn = h('button', {}, ['允许']);
  allowBtn.addEventListener('click', () => matchClicks.push('允许'));
  chatWin.appendChild(h('model-response', {}, [ordinaryGroup, allowBtn]));

  const shareScreenBtn = h('share-screen-button', {}, [h('button', {}, ['共享屏幕'])]);
  const leadingActions = h('div', {class: 'leading-actions-wrapper'}, [shareScreenBtn]);
  document.body.appendChild(chatWin);
  document.body.appendChild(h('div', {class: 'input-area-container'}, [leadingActions]));

  let wildcardQueries = 0;
  const origBodyQsa = document.body.querySelectorAll.bind(document.body);
  document.body.querySelectorAll = sel => {
    if (sel === '*') wildcardQueries++;
    return origBodyQsa(sel);
  };

  let activeObserver = null;
  class FakeCSSStyleSheet { replaceSync() {} }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; activeObserver = this; }
    observe() {}
    disconnect() {}
  }

  const storageMap = new Map([
    ['gemini-userscript:auto-allow-actions:config', JSON.stringify({clickDelayMs: 10})],
  ]);

  Object.assign(wc._ctx, {
    document,
    location: {href: 'https://gemini.google.com/app/chat-perf', pathname: '/app/chat-perf'},
    innerWidth: 1280,
    innerHeight: 800,
    setInterval,
    clearInterval,
    CSSStyleSheet: FakeCSSStyleSheet,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => {
      styleCalls++;
      return {display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1'};
    },
    localStorage: {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
  });
  wc._window.self = wc._window;
  wc._window.top = wc._window;

  await mgr.injectIntoWebContents(wc);
  await new Promise(r => setTimeout(r, 200));

  assert.deepEqual(matchClicks, ['允许']);
  assert.equal(styleCalls, 2, 'getComputedStyle should only be called for the single matched button (scan + click)');
  assert.equal(wildcardQueries, 1, 'initial shadow host discovery should only run querySelectorAll("*") once');

  // Track widget className churn across subsequent DOM mutations
  const widget = document.querySelector('#gdu-auto-allow-widget');
  assert.ok(widget);
  let classListWrites = 0;
  const rawClassList = widget.classList;
  Object.defineProperty(widget, 'classList', {
    configurable: true,
    get() {
      return {
        contains: cls => rawClassList.contains(cls),
        add: (...clss) => { classListWrites++; return rawClassList.add(...clss); },
        remove: (...clss) => { classListWrites++; return rawClassList.remove(...clss); },
      };
    },
  });

  // Trigger multiple mutations (e.g. text streaming inside model-response)
  const newSpan = h('span', {}, ['流式输出']);
  chatWin.appendChild(newSpan);
  activeObserver.cb([{type: 'childList', target: chatWin, addedNodes: [newSpan]}]);
  activeObserver.cb([{type: 'attributes', target: chatWin, attributeName: 'class'}]);
  await new Promise(r => setTimeout(r, 200));

  assert.equal(styleCalls, 2, 'no extra style flushes when no new matching buttons appear');
  assert.equal(classListWrites, 0, 'inline widget must not rewrite classList redundantly');
  // Note: collectShadowHostsFromNode scans newly added node itself (not document.body), so document.body wildcardQueries stays 1
  assert.equal(wildcardQueries, 1, 'repeated scans must not re-run document.body.querySelectorAll("*")');

  wc._window.__geminiUserscripts.cleanupAll();
});

test('built-in auto-allow-actions.js skips remote computer / cloud sandbox approval prompts while preserving local approvals', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['auto-allow-actions.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/chat-remote-guard');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  const clicks = [];
  const trackBtn = (name, label) => {
    const btn = h('button', {}, [label]);
    btn.addEventListener('click', () => clicks.push(name));
    return btn;
  };

  // 1. Real Gemini English remote computer inline prompt
  const enRemoteTurn = h('model-response', {}, [
    h('div', {}, [
      h('p', {}, ['Let Gemini run this task on a remote computer with network access?']),
      h('p', {}, ['ls -la /working_dir/c_2821c200a3010c70']),
      h('p', {}, ['This chat includes information from your Mac.']),
      h('div', {}, [
        trackBtn('en-once', 'Allow once'),
        trackBtn('en-chat', 'Allow for this chat'),
      ]),
    ]),
  ]);

  // 2. zh-CN and zh-TW remote computer inline prompts
  const zhCnRemoteTurn = h('model-response', {}, [
    h('div', {}, [
      h('p', {}, ['允许 Gemini 在具有网络访问权限的远程计算机上运行此任务吗？']),
      h('div', {}, [trackBtn('zh-cn-chat', '在此对话中允许')]),
    ]),
  ]);
  const zhTwRemoteTurn = h('model-response', {}, [
    h('div', {}, [
      h('p', {}, ['允許 Gemini 在具有網路存取權限的遠端電腦上執行此任務嗎？']),
      h('div', {}, [trackBtn('zh-tw-chat', '允許在此對話中使用')]),
    ]),
  ]);

  // 3. Modal [role="dialog"] mentioning remote computer / cloud sandbox
  const remoteDialog = h('div', {role: 'dialog'}, [
    h('p', {}, ['Run this command in a cloud sandbox on a remote computer?']),
    trackBtn('dialog-chat', 'Allow for this chat'),
  ]);

  // 4. Long model-response (> 1000 chars before nested remote-computer consent card with footer label > 12 chars)
  const longRemoteTurn = h('model-response', {}, [
    h('div', {}, ['Thinking step details. '.repeat(60)]),
    h('div', {}, [
      h('p', {}, ['Let Gemini run this task on a remote computer with network access?']),
      h('div', {}, [
        h('span', {}, ['Footer confirmation notice']),
        h('div', {}, [trackBtn('long-chat', 'Allow for this chat')]),
      ]),
    ]),
  ]);

  // 5. False-positive guard: casual prose mentions 云端沙箱 / remote computer, separate local card
  const casualProseTurn = h('model-response', {}, [
    h('p', {}, ['刚刚排查了云端沙箱和 remote computer 的区别，下面直接操作本地目录。']),
    h('div', {}, [
      h('p', {}, ['Allow Gemini to run command on this computer?']),
      h('div', {}, [trackBtn('local-card-chat', 'Allow for this chat')]),
    ]),
  ]);

  // 6. Turn-isolation guard: later turn with normal local approval button
  const laterLocalTurn = h('model-response', {}, [
    h('div', {}, [trackBtn('later-always', '始终允许')]),
  ]);

  const chatWin = h('chat-window', {}, [
    enRemoteTurn,
    zhCnRemoteTurn,
    zhTwRemoteTurn,
    longRemoteTurn,
    casualProseTurn,
    laterLocalTurn,
  ]);
  document.body.appendChild(chatWin);
  document.body.appendChild(remoteDialog);

  class FakeCSSStyleSheet { replaceSync() {} }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() {}
  }

  const origConfirmCalls = [];
  function origConfirm(msg) {
    origConfirmCalls.push(msg);
    return false;
  }

  const storageMap = new Map([
    ['gemini-userscript:auto-allow-actions:config', JSON.stringify({clickDelayMs: 10})],
  ]);

  Object.assign(wc._ctx, {
    document,
    location: {href: 'https://gemini.google.com/app/chat-remote-guard', pathname: '/app/chat-remote-guard'},
    innerWidth: 1280,
    innerHeight: 800,
    setInterval,
    clearInterval,
    CSSStyleSheet: FakeCSSStyleSheet,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => ({display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1'}),
    localStorage: {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
  });
  wc._window.confirm = origConfirm;
  wc._window.self = wc._window;
  wc._window.top = wc._window;

  await mgr.injectIntoWebContents(wc);
  await new Promise(r => setTimeout(r, 200));

  assert.deepEqual(clicks.sort(), ['later-always', 'local-card-chat']);

  // 7. Native window.confirm guards
  assert.equal(wc._window.confirm('Let Gemini run this task on a remote computer?'), false);
  assert.equal(origConfirmCalls.length, 1);
  assert.equal(wc._window.confirm('Allow local tool execution?'), true);
  assert.equal(origConfirmCalls.length, 1);

  wc._window.__geminiUserscripts.cleanupAll();
});

test('built-in export-chat.js skips streaming chat mutations and debounces menu injection', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['export-chat.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/test-debounce');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  const responseNode = h('model-response', {}, [
    h('message-content', {}, [h('div', {class: 'markdown'}, ['initial'])]),
  ]);
  document.body.appendChild(responseNode);

  let qsaCalls = 0;
  const origDocQsa = document.querySelectorAll.bind(document);
  document.querySelectorAll = sel => {
    qsaCalls++;
    return origDocQsa(sel);
  };

  let activeObserver = null;
  class FakeCSSStyleSheet { replaceSync() {} }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; activeObserver = this; }
    observe() {}
    disconnect() {}
  }

  Object.assign(wc._ctx, {
    document,
    location: {href: 'https://gemini.google.com/app/test-debounce'},
    innerWidth: 1280,
    innerHeight: 800,
    CSSStyleSheet: FakeCSSStyleSheet,
    MutationObserver: FakeMutationObserver,
    localStorage: {getItem: () => null, setItem() {}},
  });

  await mgr.injectIntoWebContents(wc);
  const initialCalls = qsaCalls;
  assert.ok(initialCalls >= 1);

  // Streaming nodes inside model-response / thinking-dots-animation must be ignored
  const streamEl = h('span', {}, ['chunk']);
  responseNode.appendChild(streamEl);
  activeObserver.cb([
    {type: 'childList', target: responseNode, addedNodes: [streamEl]},
    {type: 'childList', target: new MiniText('txt'), addedNodes: []},
  ]);
  await new Promise(r => setTimeout(r, 120));
  assert.equal(qsaCalls, initialCalls, 'streaming mutations inside model-response should not trigger injectMenuItems');

  // Dynamically adding conversation menu should debounce and inject menu item
  const deleteItem = h('gem-menu-item', {role: 'menuitem', 'data-test-id': 'delete-button'}, ['删除']);
  const dynMenu = h('gem-menu', {class: 'conversation-actions-gem-menu', role: 'menu'}, [deleteItem]);
  const convActions = h('conversation-actions-icon', {}, [dynMenu]);
  document.body.appendChild(convActions);
  activeObserver.cb([{type: 'childList', target: document.body, addedNodes: [convActions]}]);

  await new Promise(r => setTimeout(r, 120));
  assert.ok(qsaCalls > initialCalls);
  assert.ok(dynMenu.querySelector('#gdu-export-menu-item'), 'export menu item should be injected after debounce');

  wc._window.__geminiUserscripts.cleanupAll();
});

test('built-in default-tasks-mode.js switches main and minichat to Tasks mode, respects manual override, resets on route/minichat reset, skips streaming mutations, and cleans up', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');

  function makeToggle(h) {
    const chatBtn = h('button', {'aria-pressed': 'true'}, ['对话']);
    const chatSeg = h('gem-segmented-button', {
      'data-value': '0',
      class: 'gem-segmented-button gem-segmented-button-selected',
    }, [chatBtn]);
    const tasksBtn = h('button', {'aria-pressed': 'false'}, ['任务']);
    const tasksSeg = h('gem-segmented-button', {
      'data-value': '40',
      class: 'gem-segmented-button',
    }, [tasksBtn]);

    const selectMode = isTasks => {
      chatBtn.setAttribute('aria-pressed', isTasks ? 'false' : 'true');
      tasksBtn.setAttribute('aria-pressed', isTasks ? 'true' : 'false');
      if (isTasks) {
        chatSeg.classList.remove('gem-segmented-button-selected');
        tasksSeg.classList.add('gem-segmented-button-selected');
      } else {
        tasksSeg.classList.remove('gem-segmented-button-selected');
        chatSeg.classList.add('gem-segmented-button-selected');
      }
    };

    let tasksClicks = 0;
    tasksBtn.onClickHook = () => {
      tasksClicks++;
      selectMode(true);
    };
    chatBtn.onClickHook = () => {
      selectMode(false);
    };

    const toggle = h('chat-spark-toggle', {}, [
      h('gem-segmented-button-row', {}, [
        h('div', {class: 'gem-segmented-button-row-channel'}, [chatSeg, tasksSeg]),
      ]),
    ]);

    return {toggle, chatBtn, tasksBtn, chatSeg, tasksSeg, selectMode, getTasksClicks: () => tasksClicks};
  }

  function setupDomAndTimers(url, extraWin = {}) {
    const {document, MiniElement, MiniText} = createMiniDomStub();
    const h = (tag, attrs = {}, children = []) => {
      const el = new MiniElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') el.className = v;
        else if (k === 'id') el.id = v;
        else el.setAttribute(k, v);
      }
      for (const c of children) {
        el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
      }
      return el;
    };

    let observer = null;
    let observerDisconnected = false;
    class FakeMutationObserver {
      constructor(cb) { this.cb = cb; observer = this; }
      observe() {}
      disconnect() { observerDisconnected = true; }
    }

    const winListeners = new Map();
    const locationObj = {href: url};
    const origQs = document.querySelector.bind(document);
    let qsCalls = 0;
    document.querySelector = sel => {
      qsCalls++;
      return origQs(sel);
    };

    return {
      document,
      h,
      locationObj,
      winListeners,
      getObserver: () => observer,
      isObserverDisconnected: () => observerDisconnected,
      getQsCalls: () => qsCalls,
      resetQsCalls: () => { qsCalls = 0; },
      simulateUserClick(btn) {
        for (const fn of [...(document._listeners.get('click') || [])]) {
          fn({target: btn});
        }
        btn.click();
      },
      ctxProps: {
        document,
        location: locationObj,
        MutationObserver: FakeMutationObserver,
        addEventListener(type, fn) {
          if (!winListeners.has(type)) winListeners.set(type, new Set());
          winListeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          winListeners.get(type)?.delete(fn);
        },
        ...extraWin,
      },
    };
  }

  // 1. Main window (/app): auto-switch, fast streaming no-op, manual override, SPA route reset
  {
    const {env} = makeTempEnv(t);
    const appEmitter = new EventEmitter();
    appEmitter.getLocale = () => 'zh_CN';
    const mgr = userscripts._createManagerForTests({
      env,
      builtinDir: realBuiltinDir,
      electron: {app: appEmitter},
      console: {log() {}, warn() {}, error() {}},
    });
    mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['default-tasks-mode.js']});

    const wc = makeVmWebContents('https://gemini.google.com/app');
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

    const dom = setupDomAndTimers('https://gemini.google.com/app');
    const first = makeToggle(dom.h);
    dom.document.body.appendChild(first.toggle);
    Object.assign(wc._ctx, dom.ctxProps);

    await mgr.injectIntoWebContents(wc);
    await new Promise(r => setTimeout(r, 120));

    assert.equal(first.getTasksClicks(), 1);
    assert.equal(first.tasksBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(first.chatBtn.getAttribute('aria-pressed'), 'false');

    // Streaming DOM mutations while handled must perform zero querySelector scans
    dom.resetQsCalls();
    const streamSpan = dom.h('span', {}, ['streaming']);
    dom.document.body.appendChild(streamSpan);
    dom.getObserver().cb([{type: 'childList', target: dom.document.body, addedNodes: [streamSpan]}]);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(dom.getQsCalls(), 0, 'streaming mutations must short-circuit without querySelector');
    assert.equal(first.getTasksClicks(), 1);

    // User manually switches back to Chat mode -> must not auto-revert
    dom.simulateUserClick(first.chatBtn);
    assert.equal(first.chatBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(first.tasksBtn.getAttribute('aria-pressed'), 'false');
    dom.getObserver().cb([{type: 'childList', target: dom.document.body, addedNodes: []}]);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(first.chatBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(first.getTasksClicks(), 1);

    // SPA navigation to new conversation (/app/conv-1 -> /app) resets session and switches again
    dom.locationObj.href = 'https://gemini.google.com/app/conv-1';
    for (const fn of [...(dom.winListeners.get('popstate') || [])]) fn();
    first.selectMode(false);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(first.tasksBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(first.getTasksClicks(), 2);

    wc._window.__geminiUserscripts.cleanupAll();
    assert.equal(dom.isObserverDisconnected(), true);
    assert.equal(dom.document._listeners.get('click')?.size || 0, 0);
    assert.equal(dom.winListeners.get('popstate')?.size || 0, 0);
  }

  // 2. Mini Chat (/mini): auto-switch, keep manual override across onMiniChatShown, re-apply on onResetMiniChat
  {
    const {env} = makeTempEnv(t);
    const appEmitter = new EventEmitter();
    appEmitter.getLocale = () => 'zh_CN';
    const mgr = userscripts._createManagerForTests({
      env,
      builtinDir: realBuiltinDir,
      electron: {app: appEmitter},
      console: {log() {}, warn() {}, error() {}},
    });
    mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['default-tasks-mode.js']});

    const wc = makeVmWebContents('https://gemini.google.com/mini');
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

    let resetCb = null;
    let shownCb = null;
    let unsubResetCalled = 0;
    let unsubShownCalled = 0;
    const dom = setupDomAndTimers('https://gemini.google.com/mini', {
      geminiNative: {
        onResetMiniChat(cb) {
          resetCb = cb;
          return () => { unsubResetCalled++; };
        },
        onMiniChatShown(cb) {
          shownCb = cb;
          return () => { unsubShownCalled++; };
        },
      },
    });
    const mini = makeToggle(dom.h);
    dom.document.body.appendChild(mini.toggle);
    Object.assign(wc._ctx, dom.ctxProps);

    await mgr.injectIntoWebContents(wc);
    await new Promise(r => setTimeout(r, 120));
    assert.equal(mini.getTasksClicks(), 1);
    assert.equal(mini.tasksBtn.getAttribute('aria-pressed'), 'true');

    // Manual switch back to Chat persists across hide/show without reset
    dom.simulateUserClick(mini.chatBtn);
    assert.equal(mini.chatBtn.getAttribute('aria-pressed'), 'true');
    shownCb();
    await new Promise(r => setTimeout(r, 120));
    assert.equal(mini.chatBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(mini.getTasksClicks(), 1);

    // onResetMiniChat resets reused toggle back to Chat -> script switches it back to Tasks
    mini.selectMode(false);
    resetCb();
    await new Promise(r => setTimeout(r, 320));
    assert.equal(mini.tasksBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(mini.getTasksClicks(), 2);

    wc._window.__geminiUserscripts.cleanupAll();
    assert.equal(unsubResetCalled, 1);
    assert.equal(unsubShownCalled, 1);
  }
});

test('document-start scripts use early IPC, skip duplicate dom-ready injection, respect guards, and reload matching views on toggle', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'en';
  const ipcListeners = new Map();
  const ipcMain = {
    on(channel, fn) {
      ipcListeners.set(channel, fn);
    },
  };
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    electron: {app: appEmitter, ipcMain},
    console: {log() {}, warn() {}, error() {}},
  });
  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(
    path.join(builtinDir, 'early.js'),
    [
      '// @name Early Builtin',
      '// @target main',
      '// @run-at document-start',
      'window.__earlyRuns = (window.__earlyRuns || 0) + 1;',
      'return () => { window.__earlyCleaned = (window.__earlyCleaned || 0) + 1; };',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(builtinDir, 'idle.js'),
    [
      '// @name Idle Builtin',
      '// @target all',
      'window.__idleRuns = (window.__idleRuns || 0) + 1;',
    ].join('\n'),
    'utf8'
  );

  mgr.init();
  const handlers = new Map();
  mgr.registerSettingsIpc({handleIpc: (ch, fn) => handlers.set(ch, fn)}, () => true);

  const mainWc = makeVmWebContents('https://gemini.google.com/app');
  mainWc.mainFrame = {url: 'https://gemini.google.com/app'};
  let mainReloads = 0;
  mainWc.reload = () => {
    mainReloads++;
    delete mainWc._window.__earlyRuns;
    delete mainWc._window.__earlyCleaned;
    delete mainWc._window.__idleRuns;
  };

  const miniWc = makeVmWebContents('https://gemini.google.com/mini');
  miniWc.mainFrame = {url: 'https://gemini.google.com/mini'};
  let miniReloads = 0;
  miniWc.reload = () => { miniReloads++; };

  mgr.attachWebContents(mainWc);
  mgr.attachWebContents(miniWc);

  // Toggling idle script does NOT reload views.
  const idleOn = await handlers.get('settings:set-userscripts-config')(
    {},
    {toggleScript: {id: 'builtin:idle.js', filename: 'idle.js', enabled: true}}
  );
  assert.equal(idleOn.reloadedViews, undefined);
  assert.equal(mainReloads, 0);
  assert.equal(miniReloads, 0);

  // Toggling document-start script (@target main) reloads main only.
  const earlyOn = await handlers.get('settings:set-userscripts-config')(
    {},
    {toggleScript: {id: 'builtin:early.js', filename: 'early.js', enabled: true}}
  );
  assert.equal(earlyOn.reloadedViews, 1);
  assert.equal(mainReloads, 1);
  assert.equal(miniReloads, 0);

  // Early IPC rejects subframes and disallowed URLs.
  const getEarly = ipcListeners.get('linux:get-early-userscripts');
  const sendResult = ipcListeners.get('linux:early-userscript-result');
  const subframeEv = {sender: mainWc, senderFrame: {url: 'https://gemini.google.com/app'}};
  getEarly(subframeEv, 'https://gemini.google.com/app');
  assert.equal(subframeEv.returnValue, null);

  const evilEv = {sender: mainWc, senderFrame: {url: 'https://evil.example/'}};
  mainWc.mainFrame = evilEv.senderFrame;
  getEarly(evilEv, 'https://evil.example/');
  assert.equal(evilEv.returnValue, null);

  mainWc.mainFrame = {url: 'https://gemini.google.com/app'};
  const mainEv = {sender: mainWc, senderFrame: mainWc.mainFrame};
  getEarly(mainEv, 'https://gemini.google.com/app');
  assert.ok(mainEv.returnValue.bootstrap);
  assert.deepEqual(mainEv.returnValue.scripts.map(s => s.id), ['builtin:early.js']);

  // Mini Chat does not receive @target main early script.
  const miniEv = {sender: miniWc, senderFrame: miniWc.mainFrame};
  getEarly(miniEv, 'https://gemini.google.com/mini');
  assert.equal(miniEv.returnValue.bootstrap, '');
  assert.deepEqual(miniEv.returnValue.scripts, []);

  // Execute early payload synchronously in main world, then fire dom-ready injection.
  await mainWc.executeJavaScript(mainEv.returnValue.bootstrap);
  const earlyRes = await mainWc.executeJavaScript(mainEv.returnValue.scripts[0].code);
  assert.equal(earlyRes.ok, true);
  assert.equal(mainWc._window.__earlyRuns, 1);

  await mgr.injectIntoWebContents(mainWc, {forceReload: false, cleanupWhenDisabled: false});
  // dom-ready keeps early script alive and does NOT re-execute it, while running idle script.
  assert.equal(mainWc._window.__earlyRuns, 1);
  assert.equal(mainWc._window.__earlyCleaned || 0, 0);
  assert.equal(mainWc._window.__idleRuns, 1);

  // Result reporting only accepts IDs actually served to that WebContents.
  sendResult(mainEv, {id: 'builtin:idle.js', ok: false, error: 'spoofed'});
  assert.equal(mgr._lastErrors.get('builtin:idle.js'), undefined);
  sendResult(mainEv, {id: 'builtin:early.js', ok: false, error: 'boom'});
  assert.equal(mgr._lastErrors.get('builtin:early.js'), 'boom');
  sendResult(mainEv, {id: 'builtin:early.js', ok: true});
  assert.equal(mgr._lastErrors.get('builtin:early.js'), undefined);

  // Crash guard blocks early scripts until resumed.
  mainWc.emit('render-process-gone', {}, {reason: 'crashed'});
  const pausedEv = {sender: mainWc, senderFrame: mainWc.mainFrame};
  getEarly(pausedEv, 'https://gemini.google.com/app');
  assert.equal(pausedEv.returnValue.bootstrap, '');
  assert.deepEqual(pausedEv.returnValue.scripts, []);

  // Resuming crash guard reloads matching view.
  const resumed = await handlers.get('settings:set-userscripts-config')({}, {resumeCrashGuard: true});
  assert.equal(resumed.reloadedViews, 1);
  assert.equal(mainReloads, 2);

  // Disabling early script reloads the view so unmodified page is restored.
  const earlyOff = await handlers.get('settings:set-userscripts-config')(
    {},
    {toggleScript: {id: 'builtin:early.js', filename: 'early.js', enabled: false}}
  );
  assert.equal(earlyOff.reloadedViews, 1);
  assert.equal(mainReloads, 3);
  assert.equal(miniReloads, 0);
});

test('built-in task-thinking-level.js unlocks Task policies in rt=c and JSON responses, matches Stc parser, and cleans up', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['task-thinking-level.js']});

  function encodeChunk(frames) {
    const body = '\n' + JSON.stringify(frames) + '\n';
    return String(body.length) + body;
  }

  // Exact reproduction of Gemini Web's Ttc/Stc parser.
  function parseWithStc(raw) {
    assert.ok(raw.startsWith(")]}'\n\n"));
    let pos = 6;
    const out = [];
    while (pos < raw.length) {
      const nl = raw.indexOf('\n', pos);
      assert.notEqual(nl, -1, 'expected newline after chunk length');
      const lenStr = raw.slice(pos, nl);
      const len = Number(lenStr);
      assert.ok(Number.isInteger(len) && len > 0, `invalid chunk length: ${lenStr}`);
      assert.ok(nl + len <= raw.length, `chunk overflows body: ${nl} + ${len} > ${raw.length}`);
      const chunk = raw.substr(nl, len);
      const parsed = JSON.parse(chunk);
      assert.ok(Array.isArray(parsed));
      out.push(...parsed);
      pos = nl + len;
    }
    assert.equal(pos, raw.length);
    return out;
  }

  function makeOtAQ7bPayload() {
    const payload = new Array(25).fill(null);
    const levels3 = [[1, '低', '快速'], [4, '中', '均衡'], [2, '高', '深入分析']];
    const levels1 = [[1, '低', '快速']];
    const chatHeader = (mode, variant, title, style) => {
      const h = new Array(17).fill(null);
      h[1] = mode;
      h[3] = variant;
      h[14] = null;
      h[15] = style;
      h[16] = title;
      return h;
    };
    const taskHeader = (mode, variant) => {
      const h = new Array(15).fill(null);
      h[1] = mode;
      h[3] = variant;
      h[14] = null;
      return h;
    };
    const lockedHeader = (mode) => {
      const h = new Array(15).fill(null);
      h[1] = mode;
      h[14] = [1, 'locked'];
      return h;
    };
    payload[24] = [
      'neon_launch_ultra_mode_quota_ultra_policy',
      [
        // Auto (no levels)
        [chatHeader(6, null, null, 1), null, 1, [1]],
        // Hydrogen chat & task
        [chatHeader(1, null, '思考程度', 2), levels3, null, [1]],
        [taskHeader(1, null), levels1, 1, [2]],
        // Neon chat & task (with variant)
        [chatHeader(3, 'var-neon', '思考程度', 2), levels3, null, [1]],
        [taskHeader(3, 'var-neon'), levels1, 1, [2]],
        // Carbon locked upsell (must stay untouched)
        [chatHeader(8, null, '思考程度', 2), levels3, null, [1]],
        [lockedHeader(8), levels1, 1, [2]],
        // Different variant without matching chat entry (must stay untouched)
        [taskHeader(3, 'other-variant'), levels1, 1, [2]],
      ],
    ];
    return payload;
  }

  const wc = makeVmWebContents('https://gemini.google.com/app');
  wc._ctx.URL = URL;
  wc._ctx.Headers = Headers;
  wc._ctx.Response = Response;
  wc._ctx.location = {href: 'https://gemini.google.com/app'};

  const responses = new Map();
  const origFetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || '';
    const hit = responses.get(u);
    if (!hit) throw new Error(`unexpected fetch: ${u}`);
    return hit;
  };
  wc._window.fetch = origFetch;

  const earlyPayload = mgr.getEarlyScriptsPayload(wc, 'https://gemini.google.com/app');
  assert.deepEqual(earlyPayload.scripts.map(s => s.id), ['builtin:task-thinking-level.js']);
  await wc.executeJavaScript(earlyPayload.bootstrap);
  const execRes = await wc.executeJavaScript(earlyPayload.scripts[0].code);
  assert.equal(execRes.ok, true);
  assert.notEqual(wc._window.fetch, origFetch, 'fetch wrapper must be installed synchronously');

  // 1. Batched rt=c chunked response with ESY5D + otAQ7b + CJK characters
  const otUrl = 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=ESY5D,otAQ7b&source-path=%2Fapp&rt=c';
  const esyFrame = ['wrb.fr', 'ESY5D', JSON.stringify({ok: true, note: '保留不变'})];
  const otFrame = ['wrb.fr', 'otAQ7b', JSON.stringify(makeOtAQ7bPayload())];
  const trailerFrame = ['di', 123];
  const rawRtc = ")]}'\n\n" + encodeChunk([esyFrame]) + encodeChunk([otFrame]) + encodeChunk([trailerFrame]);
  const origRtcResp = new Response(rawRtc, {
    status: 200,
    headers: {'content-type': 'text/plain; charset=utf-8', 'content-length': '9999'},
  });
  Object.defineProperty(origRtcResp, 'url', {value: otUrl});
  responses.set(otUrl, origRtcResp);

  const gotRtc = await wc._window.fetch(otUrl);
  assert.notEqual(gotRtc, origRtcResp);
  assert.equal(gotRtc.headers.get('content-length'), null);
  assert.equal(gotRtc.url, otUrl);
  const decodedFrames = parseWithStc(await gotRtc.text());
  assert.deepEqual(decodedFrames[0], esyFrame);
  assert.deepEqual(decodedFrames[2], trailerFrame);
  const patchedPayload = JSON.parse(decodedFrames[1][2]);
  const entries = patchedPayload[24][1];
  // Auto untouched
  assert.equal(entries[0][1], null);
  // Hydrogen Task unlocked while keeping entry[2] === 1
  assert.equal(entries[2][1].length, 3);
  assert.equal(entries[2][2], 1);
  assert.equal(entries[2][0][15], 2);
  assert.equal(entries[2][0][16], '思考程度');
  // Neon Task variant unlocked independently (cloned array)
  assert.equal(entries[4][1].length, 3);
  assert.notEqual(entries[4][1], entries[3][1]);
  assert.equal(entries[4][0][16], '思考程度');
  // Locked upsell & unmatched variant stay untouched
  assert.equal(entries[6][1].length, 1);
  assert.equal(entries[7][1].length, 1);

  // 2. Non-chunked JSON fallback
  const jsonUrl = 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=otAQ7b';
  const rawJson = ")]}'\n" + JSON.stringify([['wrb.fr', 'otAQ7b', JSON.stringify(makeOtAQ7bPayload())]]);
  responses.set(jsonUrl, new Response(rawJson, {status: 200}));
  const gotJson = await wc._window.fetch(jsonUrl);
  const jsonFrames = JSON.parse((await gotJson.text()).slice(5));
  assert.equal(JSON.parse(jsonFrames[0][2])[24][1][2][1].length, 3);

  // 3. Free-account / already-unlocked / malformed / non-otAQ7b return exact original Response
  const freePayload = new Array(25).fill(null);
  freePayload[24] = ['launch_free_policy', [[new Array(17).fill(null), null, 1, [1]]]];
  const freeUrl = 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=otAQ7b&free=1&rt=c';
  const freeResp = new Response(")]}'\n\n" + encodeChunk([['wrb.fr', 'otAQ7b', JSON.stringify(freePayload)]]), {status: 200});
  responses.set(freeUrl, freeResp);
  assert.equal(await wc._window.fetch(freeUrl), freeResp);

  const alreadyPayload = makeOtAQ7bPayload();
  alreadyPayload[24][1][2][1] = JSON.parse(JSON.stringify(alreadyPayload[24][1][1][1]));
  alreadyPayload[24][1][4][1] = JSON.parse(JSON.stringify(alreadyPayload[24][1][3][1]));
  const alreadyUrl = 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=otAQ7b&already=1&rt=c';
  const alreadyResp = new Response(")]}'\n\n" + encodeChunk([['wrb.fr', 'otAQ7b', JSON.stringify(alreadyPayload)]]), {status: 200});
  responses.set(alreadyUrl, alreadyResp);
  assert.equal(await wc._window.fetch(alreadyUrl), alreadyResp);

  const badUrl = 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=otAQ7b&bad=1&rt=c';
  const badResp = new Response(")]}'\n\nnot-valid-chunk", {status: 200});
  responses.set(badUrl, badResp);
  assert.equal(await wc._window.fetch(badUrl), badResp);

  const otherUrl = 'https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=ESY5D&rt=c';
  const otherResp = new Response(")]}'\n\n" + encodeChunk([esyFrame]), {status: 200});
  responses.set(otherUrl, otherResp);
  assert.equal(await wc._window.fetch(otherUrl), otherResp);

  // 4. Cleanup restores original window.fetch
  wc._window.__geminiUserscripts.cleanupAll();
  assert.equal(wc._window.fetch, origFetch);
});

test('built-in export-chat.js auto-loads full paginated infinite-scroller history, restores scroll, and cancels on close', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['export-chat.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/long-chat');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };
  const deleteItem = h('gem-menu-item', {'data-test-id': 'delete-button'}, ['删除']);
  const gemMenu = h('gem-menu', {class: 'conversation-actions-gem-menu', role: 'menu'}, [deleteItem]);
  const convActions = h('conversation-actions-icon', {}, [gemMenu]);
  document.body.appendChild(convActions);

  const makeTurn = (idx, q, a) => h('div', {class: 'conversation-container', id: `turn-${idx}`}, [
    h('user-query', {}, [h('div', {class: 'query-text'}, [h('p', {class: 'query-text-line'}, [q])])]),
    h('model-response', {}, [h('message-content', {}, [h('div', {class: 'markdown'}, [h('p', {}, [a])])])]),
  ]);

  const sidebarScroller = h('infinite-scroller', {class: 'lr26-theme'}, [
    h('div', {class: 'loading-content-spinner-container'}, [
      h('mat-progress-spinner', {role: 'progressbar'}),
    ]),
  ]);
  sidebarScroller.scrollHeight = 1248;
  sidebarScroller.clientHeight = 718;
  sidebarScroller.scrollTop = 25;
  let sidebarScrollEvents = 0;
  sidebarScroller.addEventListener('scroll', () => { sidebarScrollEvents++; });
  document.body.appendChild(h('bard-sidenav', {}, [
    h('side-navigation-content', {}, [sidebarScroller]),
  ]));

  const scroller = h('infinite-scroller', {'data-test-id': 'chat-history-container'}, [makeTurn(3, '问题3', '回答3')]);
  scroller.scrollHeight = 1200;
  scroller.clientHeight = 600;
  scroller.scrollTop = 400;

  const chatWindowContent = h('chat-window-content', {}, [
    h('div', {id: 'chat-history'}, [scroller]),
  ]);

  let pageStep = 0;
  let cancelMode = false;
  let scrollEvents = 0;
  scroller.addEventListener('scroll', () => {
    scrollEvents++;
    if (scroller.scrollTop !== 0) return;
    if (cancelMode) {
      return;
    }
    if (pageStep === 0) {
      pageStep = 1;
      setTimeout(() => {
        scroller.insertBefore(makeTurn(2, '问题2', '回答2'), scroller.childNodes[0]);
        scroller.scrollHeight += 600;
      }, 40);
    } else if (pageStep === 1) {
      pageStep = 2;
      const bar = h('mat-progress-bar', {mode: 'indeterminate', role: 'progressbar'});
      chatWindowContent.insertBefore(bar, chatWindowContent.childNodes[0]);
      setTimeout(() => {
        bar.remove();
        scroller.insertBefore(makeTurn(1, '问题1', '回答1'), scroller.childNodes[0]);
        scroller.scrollHeight += 600;
      }, 1700);
    }
  });
  document.body.appendChild(chatWindowContent);

  const downloads = [];
  const blobs = new Map();
  let blobSeq = 0;
  const origCreate = document.createElement.bind(document);
  document.createElement = tag => {
    const el = origCreate(tag);
    if (String(tag).toLowerCase() === 'a') {
      el.onClickHook = a => downloads.push({download: a.download, content: blobs.get(a.href)});
    }
    return el;
  };

  Object.assign(wc._ctx, {
    document,
    location: {href: 'https://gemini.google.com/app/long-chat'},
    Event: class FakeEvent { constructor(type) { this.type = type; } },
    Blob: class FakeBlob { constructor(parts) { this._text = parts.join(''); } },
    URL: {
      createObjectURL(blob) { const u = `blob:exp/${++blobSeq}`; blobs.set(u, blob._text); return u; },
      revokeObjectURL(u) { blobs.delete(u); },
    },
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
      setItem(k, v) { this._m.set(k, String(v)); },
    },
  });

  await mgr.injectIntoWebContents(wc);
  const menuItem = gemMenu.querySelector('#gdu-export-menu-item');
  assert.ok(menuItem);

  // Open modal -> begins loading older pages, temporarily disables export/copy
  menuItem.click();
  const modal = document.querySelector('#gdu-export-modal');
  assert.ok(modal);
  assert.equal(modal.querySelector('.gdu-export-btn-primary').disabled, true);
  assert.equal(modal.querySelector('.gdu-export-btn-secondary').disabled, true);
  assert.match(modal.querySelector('.gdu-export-hint').textContent, /正在加载完整对话历史/);

  // Wait for 2 prepends (including slow 1700ms mat-progress-bar page) + idle retries to finish
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && modal.querySelector('.gdu-export-btn-primary').disabled) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(sidebarScrollEvents, 0, 'sidebar infinite-scroller must never be scrolled');
  assert.equal(sidebarScroller.scrollTop, 25, 'sidebar scrollTop must stay untouched');
  assert.ok(scrollEvents >= 3);
  assert.equal(modal.querySelector('.gdu-export-btn-primary').disabled, false);
  const badgesText = modal.querySelectorAll('.gdu-export-badge').map(b => b.textContent).join(' | ');
  assert.match(badgesText, /3 轮对话/);
  assert.match(badgesText, /6 条消息/);
  assert.match(modal.querySelector('.gdu-export-hint').textContent, /已自动加载全部 3 轮对话/);
  // scrollTop restored with scrollHeight delta (+1200)
  assert.equal(scroller.scrollTop, 1600);

  modal.querySelector('.gdu-export-btn-primary').click();
  assert.equal(downloads.length, 1);
  const md = downloads[0].content;
  const i1 = md.indexOf('问题1');
  const i2 = md.indexOf('问题2');
  const i3 = md.indexOf('问题3');
  assert.ok(i1 !== -1 && i2 !== -1 && i3 !== -1 && i1 < i2 && i2 < i3);

  // Closing mid-load cancels cleanly without errors
  cancelMode = true;
  menuItem.click();
  const modal2 = document.querySelector('#gdu-export-modal');
  assert.equal(modal2.querySelector('.gdu-export-btn-primary').disabled, true);
  modal2.querySelector('.gdu-export-close-btn').click();
  assert.equal(document.querySelector('#gdu-export-modal'), null);
  await new Promise(r => setTimeout(r, 120));
});

test('built-in continue-in-new-task.js orders above export-chat, loads full history without thoughts, attaches .md, restores folders, fills prompt, and falls back to clipboard', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');

  const makeDom = () => {
    const {document, MiniElement, MiniText} = createMiniDomStub();
    const h = (tag, attrs = {}, children = []) => {
      const el = new MiniElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') el.className = v;
        else if (k === 'id') el.id = v;
        else el.setAttribute(k, v);
      }
      for (const c of children) {
        el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
      }
      return el;
    };
    return {document, h};
  };

  // 1. Menu placement order: both export-first and continue-first put continue immediately above export.
  for (const order of [['export-chat.js', 'continue-in-new-task.js'], ['continue-in-new-task.js', 'export-chat.js']]) {
    const {env} = makeTempEnv(t);
    const appEmitter = new EventEmitter();
    appEmitter.getLocale = () => 'zh_CN';
    const mgr = userscripts._createManagerForTests({
      env,
      builtinDir: realBuiltinDir,
      electron: {app: appEmitter},
      console: {log() {}, warn() {}, error() {}},
    });
    mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: order});
    const wc = makeVmWebContents('https://gemini.google.com/app/abc');
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
    const {document, h} = makeDom();
    const deleteItem = h('gem-menu-item', {'data-test-id': 'delete-button'}, ['删除']);
    const gemMenu = h('gem-menu', {class: 'conversation-actions-gem-menu', role: 'menu'}, [deleteItem]);
    document.body.appendChild(h('conversation-actions-icon', {}, [gemMenu]));
    Object.assign(wc._ctx, {
      document,
      location: {href: 'https://gemini.google.com/app/abc', pathname: '/app/abc', origin: 'https://gemini.google.com'},
      sessionStorage: {getItem: () => null, setItem() {}, removeItem() {}},
      localStorage: {getItem: () => null, setItem() {}},
    });
    await mgr.injectIntoWebContents(wc);
    const children = gemMenu.children;
    const cIdx = children.indexOf(gemMenu.querySelector('#gdu-continue-task-menu-item'));
    const eIdx = children.indexOf(gemMenu.querySelector('#gdu-export-menu-item'));
    const dIdx = children.indexOf(deleteItem);
    assert.ok(cIdx >= 0 && eIdx >= 0 && dIdx >= 0);
    assert.equal(cIdx, eIdx - 1, `order ${order.join(',')} should place continue right above export`);
    assert.equal(eIdx, dIdx - 1);
  }

  // 2. Full 1-click flow
  {
    const {env} = makeTempEnv(t);
    const appEmitter = new EventEmitter();
    appEmitter.getLocale = () => 'zh_CN';
    const mgr = userscripts._createManagerForTests({
      env,
      builtinDir: realBuiltinDir,
      electron: {app: appEmitter},
      console: {log() {}, warn() {}, error() {}},
    });
    mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['continue-in-new-task.js']});
    const wc = makeVmWebContents('https://gemini.google.com/app/2821c200a3010c70');
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

    const {document, h} = makeDom();
    const loc = {
      href: 'https://gemini.google.com/app/2821c200a3010c70',
      pathname: '/app/2821c200a3010c70',
      origin: 'https://gemini.google.com',
      assign(url) { throw new Error('unexpected full reload: ' + url); },
    };

    const deleteItem = h('gem-menu-item', {'data-test-id': 'delete-button'}, ['删除']);
    const gemMenu = h('gem-menu', {class: 'conversation-actions-gem-menu', role: 'menu'}, [deleteItem]);
    const convActions = h('conversation-actions-icon', {}, [gemMenu]);
    const titleBar = h('div', {class: 'conversation-title-container'}, [
      h('span', {class: 'conversation-title'}, ['长任务测试']),
    ]);

    const makeTurn = (q, thought, a) => h('div', {class: 'conversation-container'}, [
      h('user-query', {}, [h('div', {class: 'query-text'}, [h('p', {class: 'query-text-line'}, [q])])]),
      h('model-response', {}, [
        h('spark-thinking-steps', {}, [h('div', {class: 'step-text'}, [thought])]),
        h('message-content', {}, [h('div', {class: 'markdown'}, [h('p', {}, [a])])]),
      ]),
    ]);
    const sidebarScroller = h('infinite-scroller', {class: 'lr26-theme'}, [
      h('div', {class: 'loading-content-spinner-container'}, [
        h('mat-progress-spinner', {role: 'progressbar'}),
      ]),
    ]);
    sidebarScroller.scrollHeight = 1248;
    sidebarScroller.scrollTop = 10;
    let sidebarScrollEvents = 0;
    sidebarScroller.addEventListener('scroll', () => { sidebarScrollEvents++; });

    const scroller = h('infinite-scroller', {'data-test-id': 'chat-history-container'}, [makeTurn('最新问题', '内部思考B', '最新回答')]);
    scroller.scrollHeight = 1200;
    scroller.scrollTop = 200;
    const chatWindowContent = h('chat-window-content', {}, [
      h('div', {id: 'chat-history'}, [scroller]),
    ]);
    let prepended = false;
    scroller.addEventListener('scroll', () => {
      if (scroller.scrollTop === 0 && !prepended) {
        prepended = true;
        setTimeout(() => {
          scroller.insertBefore(makeTurn('早期问题', '内部思考A', '早期回答'), scroller.childNodes[0]);
          scroller.scrollHeight += 600;
        }, 30);
      }
    });

    // Zero-state target DOM elements created on SPA navigation to /app
    let imgInputChanges = 0;
    let docInputChanges = 0;
    let docAttachedFiles = null;
    let tasksSelected = false;
    let tasksClicks = 0;
    let projAClicks = 0;
    let projBClicks = 0;
    let editorInputs = 0;

    const newChatLink = h('a', {href: '/app'}, ['发起新对话']);
    const sidenav = h('bard-sidenav', {}, [
      newChatLink,
      h('side-navigation-content', {}, [sidebarScroller]),
    ]);
    newChatLink.addEventListener('click', () => {
      // Simulate SPA transition to /app
      loc.href = 'https://gemini.google.com/app';
      loc.pathname = '/app';
      chatWindowContent.remove();
      titleBar.remove();
      convActions.remove();

      const tasksBtn = h('button', {'aria-pressed': 'false'}, ['任务']);
      const tasksSeg = h('gem-segmented-button', {'data-value': '40'}, [tasksBtn]);
      tasksBtn.addEventListener('click', () => {
        tasksClicks++;
        tasksSelected = true;
        tasksBtn.setAttribute('aria-pressed', 'true');
        tasksSeg.classList.add('gem-segmented-button-selected');
      });
      const toggle = h('chat-spark-toggle', {}, [tasksSeg]);

      const imgInput = h('input', {type: 'file', class: 'hidden-file-input', accept: 'image/*,video/*'});
      imgInput.addEventListener('change', () => { imgInputChanges++; });
      const docInput = h('input', {type: 'file', class: 'hidden-file-input', accept: '.txt,.md,.pdf'});
      docInput.addEventListener('change', () => {
        docInputChanges++;
        docAttachedFiles = docInput.files;
      });

      let card = null;
      const chip = h('button', {class: 'folder-chip'}, ['文件夹']);
      chip.addEventListener('click', () => {
        if (card) {
          card.remove();
          card = null;
          return;
        }
        const itemA = h('button', {class: 'folder-menu-item'}, [
          h('span', {class: 'folder-item-title'}, ['proj-a']),
          h('span', {class: 'folder-item-path'}, ['~/proj-a']),
        ]);
        itemA.addEventListener('click', () => {
          projAClicks++;
          itemA.appendChild(h('span', {class: 'folder-attached-check'}));
        });
        const itemB = h('button', {class: 'folder-menu-item'}, [
          h('span', {class: 'folder-item-title'}, ['proj-b']),
          h('span', {class: 'folder-item-path'}, ['/home/u/proj-b']),
          h('span', {class: 'folder-attached-check'}),
        ]);
        itemB.addEventListener('click', () => { projBClicks++; });
        card = h('div', {class: 'connect-folder-card'}, [itemA, itemB]);
        document.body.appendChild(card);
      });
      const folderHost = h('connect-folder-button', {}, [chip]);

      const editor = h('div', {class: 'ql-editor ql-blank', contenteditable: 'true'});
      editor.focus = () => {};
      editor.addEventListener('input', () => { editorInputs++; });
      const rich = h('rich-textarea', {}, [editor]);

      document.body.appendChild(toggle);
      document.body.appendChild(imgInput);
      document.body.appendChild(docInput);
      document.body.appendChild(folderHost);
      document.body.appendChild(rich);
    });

    document.body.appendChild(sidenav);
    document.body.appendChild(convActions);
    document.body.appendChild(titleBar);
    document.body.appendChild(chatWindowContent);

    const askedCids = [];
    const sessMap = new Map();
    class FakeFile {
      constructor(parts, name, opts) {
        this.content = parts.join('');
        this.name = name;
        this.type = opts?.type || '';
      }
    }
    class FakeDataTransfer {
      constructor() {
        this.files = [];
        this.items = { add: f => this.files.push(f) };
      }
    }

    Object.assign(wc._ctx, {
      document,
      location: loc,
      URL,
      File: FakeFile,
      DataTransfer: FakeDataTransfer,
      Event: class FakeEvent { constructor(type, opts) { this.type = type; this.bubbles = Boolean(opts?.bubbles); } },
      InputEvent: class FakeInputEvent { constructor(type, opts) { this.type = type; this.bubbles = Boolean(opts?.bubbles); this.data = opts?.data || ''; } },
      geminiNative: {
        async listConnectedFolders(cid) {
          askedCids.push(cid);
          return {attached: ['/home/u/proj-a', '/home/u/proj-b']};
        },
      },
      sessionStorage: {
        getItem(k) { return sessMap.has(k) ? sessMap.get(k) : null; },
        setItem(k, v) { sessMap.set(k, String(v)); },
        removeItem(k) { sessMap.delete(k); },
      },
    });

    await mgr.injectIntoWebContents(wc);
    const menuItem = gemMenu.querySelector('#gdu-continue-task-menu-item');
    assert.ok(menuItem);
    menuItem.click();

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && editorInputs === 0) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(sidebarScrollEvents, 0, 'sidebar infinite-scroller must never be scrolled');
    assert.deepEqual(askedCids, ['c_2821c200a3010c70']);
    assert.equal(tasksSelected, true);
    assert.equal(tasksClicks, 1);
    assert.equal(imgInputChanges, 0);
    assert.equal(docInputChanges, 1);
    assert.ok(docAttachedFiles && docAttachedFiles.length === 1);
    const mdFile = docAttachedFiles[0];
    assert.match(mdFile.name, /^task-handoff-长任务测试-\d{8}-\d{4}\.md$/);
    assert.match(mdFile.content, /早期问题/);
    assert.match(mdFile.content, /最新问题/);
    assert.doesNotMatch(mdFile.content, /内部思考A/);
    assert.doesNotMatch(mdFile.content, /内部思考B/);
    assert.match(mdFile.content, /\/home\/u\/proj-a/);
    assert.equal(projAClicks, 1);
    assert.equal(projBClicks, 0, 'already-checked folder must not be toggled off');
    assert.equal(document.querySelector('.connect-folder-card'), null, 'folder popover should close after restore');
    assert.equal(editorInputs, 1);
    assert.match(document.querySelector('.ql-editor').textContent, /阅读附件中的历史对话记录/);
    assert.equal(sessMap.size, 0, 'pending handoff should be cleared once consumed');
    assert.match(document.querySelector('#gdu-continue-task-toast')?.textContent || '', /已恢复 1 个文件夹/);

    wc._window.__geminiUserscripts.cleanupAll();
    assert.equal(document.querySelector('#gdu-continue-task-menu-item'), null);
    assert.equal(document.querySelector('#gdu-continue-task-toast'), null);
  }

  // 3. Clipboard fallback when no file input / drop target exists
  {
    const {env} = makeTempEnv(t);
    const appEmitter = new EventEmitter();
    appEmitter.getLocale = () => 'en';
    const mgr = userscripts._createManagerForTests({
      env,
      builtinDir: realBuiltinDir,
      electron: {app: appEmitter},
      console: {log() {}, warn() {}, error() {}},
    });
    mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['continue-in-new-task.js']});
    const wc = makeVmWebContents('https://gemini.google.com/app/fallback1');
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

    const {document, h} = makeDom();
    const loc = {href: 'https://gemini.google.com/app/fallback1', pathname: '/app/fallback1', origin: 'https://gemini.google.com'};
    const deleteItem = h('gem-menu-item', {'data-test-id': 'delete-button'}, ['Delete']);
    const gemMenu = h('gem-menu', {class: 'conversation-actions-gem-menu', role: 'menu'}, [deleteItem]);
    const conv = h('div', {class: 'conversation-container'}, [
      h('user-query', {}, [h('div', {class: 'query-text'}, [h('p', {class: 'query-text-line'}, ['Hello task'])])]),
    ]);
    let clipboardText = '';
    let editorInputs = 0;
    const newChatLink = h('a', {href: '/app'}, ['New chat']);
    newChatLink.addEventListener('click', () => {
      loc.href = 'https://gemini.google.com/app';
      loc.pathname = '/app';
      const editor = h('div', {class: 'ql-editor ql-blank', contenteditable: 'true'});
      editor.focus = () => {};
      editor.addEventListener('input', () => { editorInputs++; });
      document.body.appendChild(h('rich-textarea', {}, [editor]));
    });
    document.body.appendChild(h('bard-sidenav', {}, [newChatLink]));
    document.body.appendChild(h('conversation-actions-icon', {}, [gemMenu]));
    document.body.appendChild(conv);

    Object.assign(wc._ctx, {
      document,
      location: loc,
      URL,
      navigator: {clipboard: {async writeText(text) { clipboardText = text; }}},
      sessionStorage: {getItem: () => null, setItem() {}, removeItem() {}},
    });
    await mgr.injectIntoWebContents(wc);
    gemMenu.querySelector('#gdu-continue-task-menu-item').click();
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && editorInputs === 0) {
      await new Promise(r => setTimeout(r, 40));
    }
    assert.match(clipboardText, /Hello task/);
    assert.match(document.querySelector('#gdu-continue-task-toast')?.textContent || '', /copied 1 turns to clipboard/);
  }
});

test('chat-folders.js skips Enter project-memory auto-injection while @file popup is open and injects cleanly once closed', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['chat-folders.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

  const {document} = createMiniDomStub();
  document.getElementById = id => document.querySelector(`#${id}`);
  const h = (tag, attrs = {}, children = []) => {
    const el = document.createElement(tag);
    el.isConnected = true;
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return el;
  };
  const editor = h('div', {class: 'ql-editor', contenteditable: 'true'}, ['@linux']);
  editor.focus = () => {};
  const fmPopup = h('div', {id: 'gdu-file-mention-popup'});
  fmPopup.style.display = 'flex';
  const chatsSec = h('expandable-section', {'data-test-id': 'chats-expandable-section'});
  const sidenavContent = h('side-navigation-content', {}, [chatsSec]);
  document.body.appendChild(sidenavContent);
  document.body.appendChild(h('rich-textarea', {}, [editor]));
  document.body.appendChild(fmPopup);

  Object.assign(wc._ctx, {
    document,
    addEventListener() {},
    removeEventListener() {},
    clearInterval,
    setInterval,
    Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
    InputEvent: class {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    location: {href: 'https://gemini.google.com/app', pathname: '/app'},
    navigation: {addEventListener() {}, removeEventListener() {}},
    getSelection: () => null,
    geminiNative: {
      async listConnectedFolders() {
        return {mounted: ['/work/proj'], attached: ['/work/proj']};
      },
      onConnectedFoldersChanged: () => () => {},
    },
    geminiLinuxFolders: {
      async getState() {
        return {
          ok: true,
          mounted: ['/work/proj'],
          byChat: {},
          prefs: {aliases: {}, virtualFolders: [], chatIndex: {}},
        };
      },
      async getMemoryState() {
        return {
          ok: true,
          backend: 'kettu-markdown',
          autoInjectOnFirstMessage: true,
          memoryRoot: '/tmp/mem',
          global: {
            scopeKey: 'global',
            layer: 'global',
            label: 'Global',
            entries: [
              {
                id: 'c-style',
                title: 'C Style',
                description: 'Prefer if (x) over != 0',
                content: 'DETAILED_GLOBAL_BODY_MUST_NOT_BE_DUMPED',
                pinned: true,
              },
            ],
          },
          scopes: {
            'local:/work/proj': {
              scopeKey: 'local:/work/proj',
              layer: 'project',
              label: 'proj',
              projectKey: 'proj-12345678',
              entries: [
                {
                  id: 'build-cmd',
                  title: 'Build',
                  description: 'Use make test before commit.',
                  content: 'DETAILED_PROJECT_BODY_MUST_NOT_BE_DUMPED',
                  pinned: false,
                },
              ],
            },
          },
          scopeMeta: {
            global: {layer: 'global', memoryDir: '/tmp/mem/global'},
            'local:/work/proj': {layer: 'project', projectKey: 'proj-12345678', memoryDir: '/tmp/mem/projects/proj-12345678'},
          },
        };
      },
      onChanged: () => () => {},
    },
  });

  await mgr.injectIntoWebContents(wc);
  assert.equal(mgr.getState().scripts.find(s => s.filename === 'chat-folders.js').lastError, null);
  await new Promise(r => setTimeout(r, 80));

  const dispatchEnterOnEditor = () => {
    const ev = {
      key: 'Enter',
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      isComposing: false,
      target: editor,
      preventDefault() {},
      stopPropagation() {},
    };
    for (const fn of [...(document._listeners?.get('keydown') || [])]) {
      fn(ev);
    }
  };

  // While @file popup is open, pressing Enter must NOT mutate editor text with memory index
  dispatchEnterOnEditor();
  assert.equal(editor.textContent, '@linux');

  // Once @file popup closes and user presses Enter to send message, compact thin index is prepended (without full bodies)
  fmPopup.style.display = 'none';
  editor.textContent = '请检查 @gemini-desktop-bin/linux.cjs ';
  dispatchEnterOnEditor();
  assert.match(editor.textContent, /\[Memory Index \| MCP: memory\]/);
  assert.match(editor.textContent, /Project \(proj\):/);
  assert.match(editor.textContent, /- \[build-cmd\] Build: Use make test before commit\./);
  assert.match(editor.textContent, /Global:/);
  assert.match(editor.textContent, /- \[c-style\] C Style: Prefer if \(x\) over != 0 \[pinned\]/);
  assert.match(editor.textContent, /read_memory\(layer, id\)/);
  assert.equal(editor.textContent.includes('DETAILED_PROJECT_BODY_MUST_NOT_BE_DUMPED'), false);
  assert.equal(editor.textContent.includes('DETAILED_GLOBAL_BODY_MUST_NOT_BE_DUMPED'), false);
  assert.match(editor.textContent, /请检查 @gemini-desktop-bin\/linux\.cjs/);

  wc._window.__geminiUserscripts.cleanupAll();
});

test('chat-folders.js ignores /tmp project memory during draft auto-injection and omits /tmp project memory actions', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['chat-folders.js']});

  const runScenario = async ({globalEntries}) => {
    const wc = makeVmWebContents('https://gemini.google.com/app');
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

    const {document} = createMiniDomStub();
    document.getElementById = id => document.querySelector(`#${id}`);
    const h = (tag, attrs = {}, children = []) => {
      const el = document.createElement(tag);
      el.isConnected = true;
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      for (const c of children) {
        el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
      }
      return el;
    };
    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'}, ['hello tmp']);
    editor.focus = () => {};
    const chatsSec = h('expandable-section', {'data-test-id': 'chats-expandable-section'});
    const sidenavContent = h('side-navigation-content', {}, [chatsSec]);
    document.body.appendChild(sidenavContent);
    document.body.appendChild(h('rich-textarea', {}, [editor]));

    Object.assign(wc._ctx, {
      document,
      addEventListener() {},
      removeEventListener() {},
      clearInterval,
      setInterval,
      Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
      InputEvent: class {
        constructor(type, init = {}) {
          this.type = type;
          Object.assign(this, init);
        }
      },
      location: {href: 'https://gemini.google.com/app', pathname: '/app'},
      navigation: {addEventListener() {}, removeEventListener() {}},
      getSelection: () => null,
      geminiNative: {
        async listConnectedFolders() {
          return {mounted: ['/tmp', '/work/proj'], attached: ['/tmp']};
        },
        onConnectedFoldersChanged: () => () => {},
      },
      geminiLinuxFolders: {
        async getState() {
          return {
            ok: true,
            mounted: ['/tmp', '/work/proj'],
            byChat: {},
            prefs: {aliases: {}, virtualFolders: [], chatIndex: {}},
          };
        },
        async getMemoryState() {
          return {
            ok: true,
            backend: 'kettu-markdown',
            autoInjectOnFirstMessage: true,
            memoryRoot: '/tmp/mem',
            global: {
              scopeKey: 'global',
              layer: 'global',
              label: 'Global',
              entries: globalEntries,
            },
            scopes: {
              'local:/tmp': {
                scopeKey: 'local:/tmp',
                layer: 'project',
                label: 'tmp',
                projectKey: 'tmp-deadbeef',
                entries: [
                  {
                    id: 'stale-tmp',
                    title: 'Stale Tmp Fact',
                    description: 'MUST_NOT_LEAK_INTO_TMP_DRAFT',
                    content: 'Old tmp note',
                    pinned: false,
                  },
                ],
              },
              'local:/work/proj': {
                scopeKey: 'local:/work/proj',
                layer: 'project',
                label: 'proj',
                projectKey: 'proj-12345678',
                entries: [
                  {
                    id: 'proj-fact',
                    title: 'Proj Fact',
                    description: 'Real project fact',
                    content: 'Real project detail',
                    pinned: false,
                  },
                ],
              },
            },
            scopeMeta: {
              global: {layer: 'global', memoryDir: '/tmp/mem/global'},
              'local:/work/proj': {layer: 'project', projectKey: 'proj-12345678', memoryDir: '/tmp/mem/projects/proj-12345678'},
            },
          };
        },
        onChanged: () => () => {},
      },
    });

    await mgr.injectIntoWebContents(wc);
    assert.equal(mgr.getState().scripts.find(s => s.filename === 'chat-folders.js').lastError, null);
    await new Promise(r => setTimeout(r, 80));

    const ev = {
      key: 'Enter',
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      isComposing: false,
      target: editor,
      preventDefault() {},
      stopPropagation() {},
    };
    for (const fn of [...(document._listeners?.get('keydown') || [])]) {
      fn(ev);
    }

    const resultText = editor.textContent;
    const rows = document.querySelectorAll('.gcf-folder-row');
    const tmpRow = rows.find(r => r.title === '/tmp');
    const projRow = rows.find(r => r.title === '/work/proj');
    const tmpButtons = tmpRow ? tmpRow.querySelectorAll('button') : [];
    const projButtons = projRow ? projRow.querySelectorAll('button') : [];
    const tmpMemDot = tmpRow ? tmpRow.querySelector('.gcf-mem-dot') : null;
    wc._window.__geminiUserscripts.cleanupAll();
    return {resultText, tmpRow, projRow, tmpButtons, projButtons, tmpMemDot};
  };

  // Case 1: /tmp-only draft with global memory injects ONLY Global + ephemeral notice, never /tmp project memory.
  const withGlobal = await runScenario({
    globalEntries: [
      {id: 'lang-zh', title: 'Language', description: 'Reply in Simplified Chinese', content: 'Use zh-CN', pinned: true},
    ],
  });
  assert.match(withGlobal.resultText, /\[Memory Index \| MCP: memory\]/);
  assert.match(withGlobal.resultText, /Global:/);
  assert.match(withGlobal.resultText, /- \[lang-zh\] Language: Reply in Simplified Chinese \[pinned\]/);
  assert.match(withGlobal.resultText, /this \/tmp scratch chat has no project memory layer/);
  assert.equal(withGlobal.resultText.includes('MUST_NOT_LEAK_INTO_TMP_DRAFT'), false);
  assert.equal(withGlobal.resultText.includes('Project (tmp):'), false);
  assert.ok(withGlobal.tmpRow, 'expected /tmp row rendered');
  assert.ok(withGlobal.projRow, 'expected /work/proj row rendered');
  assert.equal(withGlobal.tmpMemDot, null, '/tmp row must not display a project memory dot');
  assert.equal(withGlobal.tmpButtons.length, 2, '/tmp row must omit project memory action button (only + and ...)');
  assert.equal(withGlobal.projButtons.length, 3, 'real project row must retain project memory button');

  // Case 2: /tmp-only draft without global memory injects nothing at all even if stale local:/tmp entries exist.
  const withoutGlobal = await runScenario({globalEntries: []});
  assert.equal(withoutGlobal.resultText, 'hello tmp');
});

test('chat-folders.js starts virtual project draft, injects virtual memory index, shows banner, and auto-binds new chat', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['chat-folders.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

  const {document} = createMiniDomStub();
  document.getElementById = id => document.querySelector(`#${id}`);
  const h = (tag, attrs = {}, children = []) => {
    const el = document.createElement(tag);
    el.isConnected = true;
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return el;
  };
  const editor = h('div', {class: 'ql-editor', contenteditable: 'true'}, ['检查路由配置']);
  editor.focus = () => {};
  const chatsSec = h('expandable-section', {'data-test-id': 'chats-expandable-section'});
  const sidenavContent = h('side-navigation-content', {}, [chatsSec]);
  document.body.appendChild(sidenavContent);
  document.body.appendChild(h('rich-textarea', {}, [editor]));

  const loc = {href: 'https://gemini.google.com/app', pathname: '/app', assign() {}};
  const navListeners = [];
  const preparedVirtualCalls = [];
  const savedPatches = [];
  let virtualFoldersState = [{id: 'vf_cfg', name: '配置中心', pinned: false, chatIds: []}];

  Object.assign(wc._ctx, {
    document,
    addEventListener() {},
    removeEventListener() {},
    clearInterval,
    setInterval,
    Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
    InputEvent: class {
      constructor(type, init = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    },
    location: loc,
    navigation: {
      addEventListener(ev, fn) { if (ev === 'currententrychange') navListeners.push(fn); },
      removeEventListener() {},
    },
    getSelection: () => null,
    geminiNative: {
      async listConnectedFolders() {
        return {mounted: ['/tmp'], attached: ['/tmp']};
      },
      onConnectedFoldersChanged: () => () => {},
    },
    geminiLinuxFolders: {
      async getState() {
        return {
          ok: true,
          mounted: ['/tmp'],
          byChat: {},
          prefs: {aliases: {}, virtualFolders: virtualFoldersState, chatIndex: {}},
        };
      },
      async saveState(patch) {
        savedPatches.push(patch);
        if (Array.isArray(patch.virtualFolders)) {
          virtualFoldersState = patch.virtualFolders;
        }
        return {
          ok: true,
          mounted: ['/tmp'],
          byChat: {},
          prefs: {aliases: {}, virtualFolders: virtualFoldersState, chatIndex: {}},
        };
      },
      async prepareDraftVirtualGroup(groupId) {
        preparedVirtualCalls.push(groupId);
        if (!groupId) return {ok: true, cleared: true, groupId: '', groupName: ''};
        return {ok: true, groupId, groupName: '配置中心', appliedImmediately: true};
      },
      async getPendingDraftVirtualGroup() {
        const last = preparedVirtualCalls[preparedVirtualCalls.length - 1] || '';
        return {ok: true, groupId: last, groupName: last ? '配置中心' : ''};
      },
      async getMemoryState() {
        return {
          ok: true,
          backend: 'kettu-markdown',
          autoInjectOnFirstMessage: true,
          memoryRoot: '/tmp/mem',
          global: {
            scopeKey: 'global',
            layer: 'global',
            label: 'Global',
            entries: [
              {id: 'lang-zh', title: 'Language', description: 'Always reply in zh-CN', content: 'zh-CN', pinned: true},
            ],
          },
          scopes: {
            'virtual:vf_cfg': {
              scopeKey: 'virtual:vf_cfg',
              layer: 'virtual',
              label: '配置中心',
              projectKey: 'vf_cfg',
              entries: [
                {
                  id: 'vlan-map',
                  title: 'VLAN Map',
                  description: 'VLAN 10 is management, VLAN 20 is LAN',
                  content: 'DETAILED_VLAN_BODY_NOT_INLINE',
                  pinned: false,
                },
              ],
            },
          },
          scopeMeta: {
            global: {layer: 'global', memoryDir: '/tmp/mem/global'},
            'virtual:vf_cfg': {layer: 'virtual', projectKey: 'vf_cfg', memoryDir: '/tmp/mem/groups/vf_cfg'},
          },
        };
      },
      onChanged: () => () => {},
    },
  });

  await mgr.injectIntoWebContents(wc);
  assert.equal(mgr.getState().scripts.find(s => s.filename === 'chat-folders.js').lastError, null);
  await new Promise(r => setTimeout(r, 80));

  // 1. Click "+" on the virtual project row to arm the virtual project draft.
  const vfRow = document.querySelectorAll('.gcf-folder-row').find(r => r.title === '配置中心');
  assert.ok(vfRow, 'expected virtual project row rendered');
  const newVirtualBtn = vfRow.querySelectorAll('button').find(b => b.title === '在此虚拟项目新建对话');
  assert.ok(newVirtualBtn, 'expected new chat button on virtual project row');
  newVirtualBtn.click();
  await new Promise(r => setTimeout(r, 50));

  assert.deepEqual(preparedVirtualCalls, ['vf_cfg']);
  const banner = document.querySelector('.gcf-virtual-banner');
  assert.ok(banner, 'expected active virtual project banner in draft');
  assert.match(banner.textContent, /虚拟项目：配置中心/);

  // 2. Pressing Enter injects BOTH virtual project memory and Global memory (and NOT /tmp no-project notice).
  const dispatchEnter = () => {
    const ev = {
      key: 'Enter',
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      isComposing: false,
      target: editor,
      preventDefault() {},
      stopPropagation() {},
    };
    for (const fn of [...(document._listeners?.get('keydown') || [])]) fn(ev);
  };
  dispatchEnter();
  assert.match(editor.textContent, /\[Memory Index \| MCP: memory\]/);
  assert.match(editor.textContent, /Project \(配置中心\):/);
  assert.match(editor.textContent, /- \[vlan-map\] VLAN Map: VLAN 10 is management, VLAN 20 is LAN/);
  assert.match(editor.textContent, /Global:/);
  assert.match(editor.textContent, /project layer is bound to virtual project "配置中心"/);
  assert.equal(editor.textContent.includes('has no project memory layer'), false);
  assert.equal(editor.textContent.includes('DETAILED_VLAN_BODY_NOT_INLINE'), false);

  // 3. Navigating to newly created chat auto-binds chatId into the virtual group.
  loc.href = 'https://gemini.google.com/app/newchat77';
  loc.pathname = '/app/newchat77';
  for (const fn of navListeners) fn();
  await new Promise(r => setTimeout(r, 50));

  assert.ok(
    virtualFoldersState.some(vf => vf.id === 'vf_cfg' && vf.chatIds.includes('newchat77')),
    'expected newly created chatId to be auto-bound to vf_cfg'
  );

  // 4. Re-entering blank draft, arming virtual project, and clicking banner close button clears it cleanly.
  loc.href = 'https://gemini.google.com/app';
  loc.pathname = '/app';
  for (const fn of navListeners) fn();
  await new Promise(r => setTimeout(r, 50));

  const vfRowAgain = document.querySelectorAll('.gcf-folder-row').find(r => r.title === '配置中心');
  const btnAgain = vfRowAgain.querySelectorAll('button').find(b => b.title === '在此虚拟项目新建对话');
  btnAgain.click();
  await new Promise(r => setTimeout(r, 50));
  const closeBtn = document.querySelector('.gcf-virtual-banner-close');
  assert.ok(closeBtn, 'expected banner close button');
  closeBtn.click();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(preparedVirtualCalls[preparedVirtualCalls.length - 1], '');
  assert.equal(document.querySelector('.gcf-virtual-banner'), null);

  wc._window.__geminiUserscripts.cleanupAll();
});

test('built-in focus-input-after-voice.js restores focus & Quill caret, supports click fallback/minichat, guards overlays/SPA/reflows, and cleans up', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');

  function setupVoiceEnv(url, opts = {}) {
    const {env} = makeTempEnv(t);
    const mgr = userscripts._createManagerForTests({
      env,
      builtinDir: realBuiltinDir,
      console: {log() {}, warn() {}, error() {}},
    });
    mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['focus-input-after-voice.js']});

    const wc = makeVmWebContents(url);
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

    const {document, MiniElement, MiniText} = createMiniDomStub();
    const h = (tag, attrs = {}, children = []) => {
      const el = new MiniElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') el.className = v;
        else if (k === 'id') el.id = v;
        else el.setAttribute(k, v);
      }
      for (const c of children) {
        el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
      }
      return el;
    };

    const observers = [];
    class ScopedMutationObserver {
      constructor(cb) {
        this.cb = cb;
        this.registrations = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(target, config = {}) {
        this.disconnected = false;
        this.registrations.push({target, config});
      }
      disconnect() {
        this.registrations.length = 0;
        this.disconnected = true;
      }
    }

    function emitMutation(record) {
      const normalized = {
        type: record.type || 'childList',
        target: record.target,
        addedNodes: record.addedNodes || [],
        attributeName: record.attributeName || null,
      };
      for (const obs of observers) {
        if (obs.registrations.length === 0) continue;
        const matched = obs.registrations.some(({target, config}) => {
          if (!target) return false;
          const within = target === normalized.target || (config.subtree && target.contains?.(normalized.target));
          if (!within) return false;
          if (normalized.type === 'childList') return Boolean(config.childList);
          if (normalized.type === 'characterData') return Boolean(config.characterData);
          if (normalized.type === 'attributes') {
            if (!config.attributes) return false;
            if (Array.isArray(config.attributeFilter) && normalized.attributeName) {
              return config.attributeFilter.includes(normalized.attributeName);
            }
            return true;
          }
          return true;
        });
        if (matched) obs.cb([normalized]);
      }
    }

    function simulateDocClick(target) {
      for (const fn of [...(document._listeners.get('click') || [])]) {
        fn({target});
      }
    }

    const winListeners = new Map();
    const locationObj = {href: url};
    const selectionCalls = [];
    const selectionStub = {
      collapse(node, offset) {
        selectionCalls.push({node, offset});
      },
    };

    let resetMiniChatCb = null;
    let unsubResetMiniChatCalls = 0;
    const geminiNative = opts.withMiniChatHooks
      ? {
          onResetMiniChat(cb) {
            resetMiniChatCb = cb;
            return () => { unsubResetMiniChatCalls++; };
          },
        }
      : undefined;

    Object.assign(wc._ctx, {
      document,
      location: locationObj,
      Date,
      MutationObserver: ScopedMutationObserver,
      getSelection: () => selectionStub,
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn);
      },
      ...(geminiNative ? {geminiNative} : {}),
    });

    return {
      mgr,
      wc,
      document,
      MiniElement,
      MiniText,
      h,
      locationObj,
      observers,
      winListeners,
      selectionCalls,
      emitMutation,
      simulateDocClick,
      triggerResetMiniChat: () => resetMiniChatCb?.(),
      getUnsubResetCalls: () => unsubResetMiniChatCalls,
    };
  }

  // 1. aria-pressed start -> stop focuses Quill editor and places caret accurately (text node, trailing <p><br></p>, empty)
  {
    const env = setupVoiceEnv('https://gemini.google.com/app/voice-1');
    const {document, h, MiniText, selectionCalls, emitMutation} = env;

    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'});
    let focusCount = 0;
    editor.focus = () => {
      focusCount++;
      document.activeElement = editor;
    };
    const micLabelText = new MiniText('Mic');
    const micBtn = h('button', {'aria-pressed': 'false', 'aria-label': 'Use microphone'}, [
      h('span', {}, [micLabelText]),
    ]);
    const composer = h('input-container', {}, [
      h('div', {class: 'input-area-container'}, [
        h('rich-textarea', {}, [editor]),
        h('speech-dictation-mic-button', {}, [micBtn]),
      ]),
    ]);
    document.body.appendChild(composer);
    document.activeElement = micBtn;

    await env.mgr.injectIntoWebContents(env.wc);

    // Start recording -> must NOT steal focus while recording
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(document.activeElement, micBtn);
    assert.equal(focusCount, 0);

    // Insert multi-paragraph Quill content & stop recording -> focuses editor and collapses at last text node end
    const lastText = new MiniText('dictated text');
    editor.appendChild(h('p', {}, ['First line']));
    editor.appendChild(h('p', {}, [lastText]));
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);

    assert.equal(document.activeElement, editor);
    assert.equal(focusCount, 1);
    assert.equal(selectionCalls.length, 1);
    assert.equal(selectionCalls[0].node, lastText);
    assert.equal(selectionCalls[0].offset, 'dictated text'.length);

    // Subsequent retry ticks while already focused must NOT re-focus or move selection
    t.mock.timers.tick(500);
    assert.equal(focusCount, 1);
    assert.equal(selectionCalls.length, 1);

    // Trailing <p><br></p> block element -> caret collapses inside last <p> at offset 0
    const emptyP = h('p', {}, [h('br')]);
    editor.appendChild(emptyP);
    document.activeElement = micBtn;
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);
    assert.equal(document.activeElement, editor);
    assert.equal(selectionCalls.at(-1).node, emptyP);
    assert.equal(selectionCalls.at(-1).offset, 0);

    // Empty editor fallback -> caret collapses at (editor, 0)
    editor.childNodes = [];
    document.activeElement = micBtn;
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);
    assert.equal(document.activeElement, editor);
    assert.equal(selectionCalls.at(-1).node, editor);
    assert.equal(selectionCalls.at(-1).offset, 0);

    // Overlapping stopped batches clear previous retry timers before scheduling new batch
    document.activeElement = micBtn;
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40); // batch 1 scheduled at +30/+180/+400
    const beforeOverlap = focusCount;
    // Immediately restart and stop again before batch 1's 30ms fires
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    assert.equal(focusCount, beforeOverlap, 'restarting recording must cancel pending retries');
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);
    assert.equal(focusCount, beforeOverlap + 1);

    // 1b. Textarea composer + aria-label listening indicator -> calls setSelectionRange at value end
    const taEnv = setupVoiceEnv('https://gemini.google.com/app/voice-textarea');
    const ta = taEnv.h('textarea');
    ta.value = '';
    let selectionRange = null;
    ta.focus = () => { taEnv.document.activeElement = ta; };
    ta.setSelectionRange = (start, end) => { selectionRange = [start, end]; };
    const taMic = taEnv.h('button', {'aria-label': 'Use microphone'});
    taEnv.document.body.appendChild(taEnv.h('input-area', {}, [
      taEnv.h('rich-textarea', {}, [ta]),
      taMic,
    ]));
    taEnv.document.activeElement = taMic;
    await taEnv.mgr.injectIntoWebContents(taEnv.wc);
    taMic.setAttribute('aria-label', 'Stop dictation');
    taEnv.emitMutation({type: 'attributes', target: taMic, attributeName: 'aria-label'});
    t.mock.timers.tick(40);
    ta.value = 'spoken textarea prompt';
    taMic.setAttribute('aria-label', 'Use microphone');
    taEnv.emitMutation({type: 'attributes', target: taMic, attributeName: 'aria-label'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);
    assert.equal(taEnv.document.activeElement, ta);
    assert.deepEqual(selectionRange, [ta.value.length, ta.value.length]);
  }

  // 2. onClick with Text node inside aria-label mic button (micSelector) + delayed text insertion + expiry
  {
    const env = setupVoiceEnv('https://gemini.google.com/app/voice-click');
    const {document, h, MiniText, selectionCalls, emitMutation, simulateDocClick} = env;

    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'});
    editor.focus = () => { document.activeElement = editor; };
    const textTarget = new MiniText('Voice');
    // Matched ONLY by MIC_SELECTOR (`button[aria-label*="micro" i]`), not MIC_CONTROLS
    const ariaMicBtn = h('button', {'aria-label': 'Start Microphone Dictation'}, [
      h('span', {}, [textTarget]),
    ]);
    const composer = h('input-area', {}, [
      h('rich-textarea', {}, [editor]),
      ariaMicBtn,
    ]);
    document.body.appendChild(composer);
    document.activeElement = document.body;

    await env.mgr.injectIntoWebContents(env.wc);

    // Without mic interaction, delayed text insertion must NOT steal focus
    const nonMicText = new MiniText('background text');
    editor.appendChild(h('p', {}, [nonMicText]));
    emitMutation({type: 'childList', target: editor, addedNodes: [editor.childNodes[0]]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(document.activeElement, document.body, 'text change without recent mic interaction must not steal focus');

    // Click Text node inside aria-label mic button -> baseline syncs existing text, opens recent mic window
    simulateDocClick(textTarget);
    t.mock.timers.tick(40);
    t.mock.timers.tick(200);
    assert.equal(document.activeElement, document.body, 'clicking mic alone must not immediately steal focus from baseline text');

    // Delayed transcript arrives without any aria-pressed transition -> focuses after debounce + settle
    const dictatedNode = new MiniText(' dictated words');
    editor.childNodes[0].appendChild(dictatedNode);
    emitMutation({type: 'childList', target: editor.childNodes[0], addedNodes: [dictatedNode]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(150);
    assert.equal(document.activeElement, editor);
    assert.equal(selectionCalls.at(-1).node, dictatedNode);
    assert.equal(selectionCalls.at(-1).offset, ' dictated words'.length);

    // After recent-mic window expires (> 30s), subsequent text insertion without mic must NOT steal focus
    document.activeElement = document.body;
    t.mock.timers.tick(31000);
    const lateNode = new MiniText(' late text');
    editor.childNodes[0].appendChild(lateNode);
    emitMutation({type: 'childList', target: editor.childNodes[0], addedNodes: [lateNode]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(document.activeElement, document.body, 'expired mic interaction window must not trigger fallback focus');
  }

  // 3. Mini Chat surface + onResetMiniChat guard & unsubscribe
  {
    const env = setupVoiceEnv('https://gemini.google.com/u/0/mini', {withMiniChatHooks: true});
    const {document, h, MiniText, selectionCalls, emitMutation, simulateDocClick} = env;

    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'});
    editor.focus = () => { document.activeElement = editor; };
    const micBtn = h('button', {'data-test-id': 'mini-mic-button', 'aria-pressed': 'false'});
    document.body.appendChild(h('input-area', {}, [
      h('rich-textarea', {}, [editor]),
      micBtn,
    ]));
    document.activeElement = micBtn;

    await env.mgr.injectIntoWebContents(env.wc);

    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);

    const miniText = new MiniText('mini chat prompt');
    editor.appendChild(h('p', {}, [miniText]));
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);

    assert.equal(document.activeElement, editor);
    assert.equal(selectionCalls.at(-1).node, miniText);
    assert.equal(selectionCalls.at(-1).offset, 'mini chat prompt'.length);

    // Mini Chat reset clears recent mic context so post-reset text does not steal focus
    simulateDocClick(micBtn);
    t.mock.timers.tick(40);
    document.activeElement = document.body;
    env.triggerResetMiniChat();
    editor.appendChild(h('p', {}, ['reset draft']));
    emitMutation({type: 'childList', target: editor, addedNodes: [editor.childNodes.at(-1)]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(300);
    assert.equal(document.activeElement, document.body);

    env.wc._window.__geminiUserscripts.cleanupAll();
    assert.equal(env.getUnsubResetCalls(), 1);
  }

  // 4. Focus guards: other inputs, dialog, mat-dialog-container, gdu-* overlay, [role="menu"], .cdk-overlay-pane
  {
    const env = setupVoiceEnv('https://gemini.google.com/app/voice-guards');
    const {document, h, emitMutation} = env;

    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'});
    editor.focus = () => { document.activeElement = editor; };
    const micBtn = h('button', {'aria-pressed': 'false'});
    document.body.appendChild(h('input-area', {}, [
      h('rich-textarea', {}, [editor]),
      h('speech-dictation-mic-button', {}, [micBtn]),
    ]));

    const otherInput = h('input');
    const dialogBtn = h('button', {}, ['Confirm']);
    const dialog = h('div', {role: 'dialog'}, [dialogBtn]);
    const matDialogBtn = h('button', {}, ['Close']);
    const matDialog = h('mat-dialog-container', {}, [matDialogBtn]);
    const gduBtn = h('button', {}, ['Export']);
    const gduModal = h('div', {id: 'gdu-export-modal'}, [gduBtn]);
    const menuItemBtn = h('button', {role: 'menuitem'}, ['Rename']);
    const menu = h('gem-menu', {role: 'menu'}, [menuItemBtn]);
    const overlayBtn = h('button', {}, ['Overlay action']);
    const overlayPane = h('div', {class: 'cdk-overlay-pane'}, [overlayBtn]);

    for (const el of [otherInput, dialog, matDialog, gduModal, menu, overlayPane]) {
      document.body.appendChild(el);
    }

    await env.mgr.injectIntoWebContents(env.wc);

    for (const [label, blockedEl] of [
      ['other input', otherInput],
      ['role=dialog', dialogBtn],
      ['mat-dialog-container', matDialogBtn],
      ['gdu-* modal', gduBtn],
      ['role=menu', menuItemBtn],
      ['cdk-overlay-pane', overlayBtn],
    ]) {
      document.activeElement = blockedEl;
      micBtn.setAttribute('aria-pressed', 'true');
      emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
      t.mock.timers.tick(40);
      editor.textContent = `dictated while in ${label}`;
      micBtn.setAttribute('aria-pressed', 'false');
      emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
      t.mock.timers.tick(40);
      t.mock.timers.tick(500);
      assert.equal(document.activeElement, blockedEl, `must not steal focus from ${label}`);
    }

    // Positive control: once focus returns to body, stop transition DOES focus editor
    document.activeElement = document.body;
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    t.mock.timers.tick(30);
    assert.equal(document.activeElement, editor, 'positive control: unblocked focus should move to editor');
  }

  // 5. SPA conversation-switch draft non-stealing guard (reused rich-textarea DOM)
  {
    const env = setupVoiceEnv('https://gemini.google.com/app/chat-a');
    const {document, h, MiniText, locationObj, emitMutation, simulateDocClick} = env;

    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'});
    editor.focus = () => { document.activeElement = editor; };
    const micBtn = h('button', {'aria-label': 'Use microphone'});
    const composer = h('input-area', {}, [
      h('rich-textarea', {}, [editor]),
      h('speech-dictation-mic-button', {}, [micBtn]),
    ]);
    const chatBLink = h('a', {href: '/app/chat-b'}, ['Chat B with draft']);
    const sidebar = h('bard-sidenav', {}, [chatBLink]);
    document.body.appendChild(sidebar);
    document.body.appendChild(composer);

    await env.mgr.injectIntoWebContents(env.wc);

    // Even if user recently clicked mic on Chat A, switching to Chat B via sidebar must NOT steal focus
    simulateDocClick(micBtn);
    t.mock.timers.tick(40);

    document.activeElement = chatBLink;
    simulateDocClick(chatBLink);
    locationObj.href = 'https://gemini.google.com/app/chat-b';

    // Gemini reuses the same editor DOM node and hydrates Chat B's saved draft
    const draftP = h('p', {}, ['Saved draft from chat B']);
    editor.appendChild(draftP);
    emitMutation({type: 'childList', target: editor, addedNodes: [draftP]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(document.activeElement, chatBLink, 'switching to conversation with existing draft must not steal sidebar focus');

    // Switching again to Chat C (without clicking sidebar link, e.g. pushState/popstate) + late draft hydration
    const chatCLink = h('a', {href: '/app/chat-c'}, ['Chat C']);
    sidebar.appendChild(chatCLink);
    document.activeElement = chatCLink;
    locationObj.href = 'https://gemini.google.com/app/chat-c';
    const draftC = h('p', {}, ['Chat C longer existing draft content']);
    editor.appendChild(draftC);
    emitMutation({type: 'childList', target: editor, addedNodes: [draftC]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(document.activeElement, chatCLink, 'route-change draft hydration must not steal focus');

    // Clicking mic AFTER arriving on Chat C still enables fallback focus on Chat C
    simulateDocClick(micBtn);
    t.mock.timers.tick(40);
    document.activeElement = document.body;
    const newSpeech = new MiniText(' new speech on chat C');
    draftC.appendChild(newSpeech);
    emitMutation({type: 'childList', target: draftC, addedNodes: [newSpeech]});
    t.mock.timers.tick(40);
    t.mock.timers.tick(150);
    assert.equal(document.activeElement, editor, 'mic click after route change should still focus on dictated text');
  }

  // 6. Performance guard: zero querySelectorAll / getBoundingClientRect / innerText during streaming & typing
  {
    const env = setupVoiceEnv('https://gemini.google.com/app/voice-perf');
    const {document, h, MiniText, emitMutation} = env;

    const pNode = h('p', {}, [new MiniText('initial')]);
    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'}, [pNode]);
    editor.focus = () => { document.activeElement = editor; };

    let innerTextReads = 0;
    Object.defineProperty(editor, 'innerText', {
      configurable: true,
      get() {
        innerTextReads++;
        return editor.textContent;
      },
    });

    let rectCalls = 0;
    const origEditorRect = editor.getBoundingClientRect.bind(editor);
    editor.getBoundingClientRect = () => {
      rectCalls++;
      return origEditorRect();
    };

    const micBtn = h('button', {'aria-pressed': 'false', 'aria-label': 'Use microphone'});
    const origMicRect = micBtn.getBoundingClientRect.bind(micBtn);
    micBtn.getBoundingClientRect = () => {
      rectCalls++;
      return origMicRect();
    };

    const sendBtn = h('button', {class: 'send-button'}, ['Send']);
    const composer = h('input-container', {}, [
      h('div', {class: 'input-area-container'}, [
        h('rich-textarea', {}, [editor]),
        h('speech-dictation-mic-button', {}, [micBtn]),
        sendBtn,
      ]),
    ]);
    const streamMarkdown = h('div', {class: 'markdown'}, [h('p', {}, ['Thinking...'])]);
    const modelResponse = h('model-response', {}, [h('message-content', {}, [streamMarkdown])]);
    document.body.appendChild(modelResponse);
    document.body.appendChild(composer);
    document.activeElement = document.body;

    let docQsaCalls = 0;
    const origDocQsa = document.querySelectorAll.bind(document);
    document.querySelectorAll = sel => {
      docQsaCalls++;
      return origDocQsa(sel);
    };
    let composerQsaCalls = 0;
    const origComposerQsa = composer.querySelectorAll.bind(composer);
    composer.querySelectorAll = sel => {
      composerQsaCalls++;
      return origComposerQsa(sel);
    };

    await env.mgr.injectIntoWebContents(env.wc);
    assert.equal(innerTextReads, 0, 'script must never read layout-forcing innerText');

    // Reset counters after one-time initialization
    docQsaCalls = 0;
    composerQsaCalls = 0;
    rectCalls = 0;

    // 6a. Simulate 30 streaming response mutations outside composer (childList, characterData, class attr)
    for (let i = 0; i < 30; i++) {
      const chunk = h('span', {class: `chunk-${i}`}, [`tok-${i} `]);
      streamMarkdown.appendChild(chunk);
      emitMutation({type: 'childList', target: streamMarkdown, addedNodes: [chunk]});
      emitMutation({type: 'characterData', target: chunk.childNodes[0]});
      emitMutation({type: 'attributes', target: chunk, attributeName: 'class'});
    }
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(docQsaCalls, 0, 'streaming mutations must not call document.querySelectorAll');
    assert.equal(composerQsaCalls, 0, 'streaming mutations must not scan composer');
    assert.equal(rectCalls, 0, 'streaming mutations must not call getBoundingClientRect');
    assert.equal(innerTextReads, 0, 'streaming mutations must not read innerText');

    // 6b. Simulate normal user typing inside focused editor (plus Send button class toggle)
    document.activeElement = editor;
    const textNode = pNode.childNodes[0];
    for (let i = 0; i < 20; i++) {
      textNode.nodeValue += 'a';
      emitMutation({type: 'characterData', target: textNode});
      sendBtn.className = i % 2 === 0 ? 'send-button active' : 'send-button';
      emitMutation({type: 'attributes', target: sendBtn, attributeName: 'class'});
    }
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(docQsaCalls, 0, 'typing in focused editor must not call document.querySelectorAll');
    assert.equal(composerQsaCalls, 0, 'typing in focused editor must not call composer.querySelectorAll');
    assert.equal(rectCalls, 0, 'typing in focused editor must not call getBoundingClientRect');
    assert.equal(innerTextReads, 0, 'typing in focused editor must not read innerText');

    // 6c. Typing inside focused editor right after a mic click STILL causes zero reflows
    env.simulateDocClick(micBtn);
    t.mock.timers.tick(40);
    docQsaCalls = 0;
    composerQsaCalls = 0;
    rectCalls = 0;
    document.activeElement = editor;
    for (let i = 0; i < 10; i++) {
      textNode.nodeValue += 'b';
      emitMutation({type: 'characterData', target: textNode});
    }
    t.mock.timers.tick(40);
    t.mock.timers.tick(500);
    assert.equal(docQsaCalls, 0, 'post-mic typing in focused editor must not call document.querySelectorAll');
    assert.equal(composerQsaCalls, 0, 'post-mic typing in focused editor must not call composer.querySelectorAll');
    assert.equal(rectCalls, 0, 'post-mic typing in focused editor must not call getBoundingClientRect');
    assert.equal(innerTextReads, 0, 'post-mic typing in focused editor must not read innerText');
  }

  // 7. Full cleanup disconnects all observers, removes listeners, and cancels pending retries
  {
    const env = setupVoiceEnv('https://gemini.google.com/app/voice-cleanup', {withMiniChatHooks: true});
    const {document, h, observers, winListeners, emitMutation, simulateDocClick} = env;

    const editor = h('div', {class: 'ql-editor', contenteditable: 'true'});
    editor.focus = () => { document.activeElement = editor; };
    const micBtn = h('button', {'aria-pressed': 'false'});
    document.body.appendChild(h('input-area', {}, [
      h('rich-textarea', {}, [editor]),
      h('speech-dictation-mic-button', {}, [micBtn]),
    ]));
    document.activeElement = micBtn;

    await env.mgr.injectIntoWebContents(env.wc);
    assert.ok(observers.length >= 1);
    assert.equal(document._listeners.get('click')?.size || 0, 1);
    assert.equal(winListeners.get('popstate')?.size || 0, 1);

    // Trigger pending retry batch, then cleanup before retries fire
    micBtn.setAttribute('aria-pressed', 'true');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);
    micBtn.setAttribute('aria-pressed', 'false');
    emitMutation({type: 'attributes', target: micBtn, attributeName: 'aria-pressed'});
    t.mock.timers.tick(40);

    env.wc._window.__geminiUserscripts.cleanupAll();
    t.mock.timers.tick(1000);

    assert.equal(document.activeElement, micBtn, 'cleanup must cancel pending retry timers');
    assert.ok(observers.every(o => o.disconnected), 'cleanup must disconnect all MutationObservers');
    assert.equal(document._listeners.get('click')?.size || 0, 0, 'cleanup must remove click listener');
    assert.equal(winListeners.get('popstate')?.size || 0, 0, 'cleanup must remove popstate listener');
    assert.equal(env.getUnsubResetCalls(), 1, 'cleanup must unsubscribe onResetMiniChat');

    // Post-cleanup click / mutation must be a safe no-op
    simulateDocClick(micBtn);
    t.mock.timers.tick(500);
    assert.equal(document.activeElement, micBtn);
  }
});

test('built-in mcp-image-preview.js revokes ObjectURLs on chat switch, prefers evicting disconnected imgs, re-fetches in lightbox without canvas fallback, and cleans up', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['mcp-image-preview.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/chat-a');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

  const {document, MiniElement, MiniText} = createMiniDomStub();
  // Wire real isConnected semantics and document.getElementById for mcp-image-preview.js
  Object.defineProperty(MiniElement.prototype, 'isConnected', {
    configurable: true,
    get() {
      let cur = this;
      while (cur) {
        if (cur === document.documentElement || cur === document.body) return true;
        cur = cur.parentNode;
      }
      return false;
    },
  });
  document.getElementById = id => document.querySelector(`#${id}`);

  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  let activeObserver = null;
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.disconnected = false; activeObserver = this; }
    observe() {}
    disconnect() { this.disconnected = true; }
  }

  const winListeners = new Map();
  const navListeners = new Set();
  const locationObj = {href: 'https://gemini.google.com/app/chat-a', pathname: '/app/chat-a'};

  let nextBlobId = 0;
  const activeUrls = new Map(); // url -> blob
  const revokedUrls = [];
  const FakeURL = {
    createObjectURL(blob) {
      const url = `blob:mcp-test-${++nextBlobId}`;
      activeUrls.set(url, blob);
      return url;
    },
    revokeObjectURL(url) {
      revokedUrls.push(url);
      activeUrls.delete(url);
    },
  };

  class FakeBlob {
    constructor(parts, opts = {}) {
      this.parts = parts;
      this.type = opts.type || '';
    }
  }

  let canvasFallbackCalls = 0;
  const readCalls = new Map();
  const imagesByChat = {
    'chat-a': [
      {fileName: 'mcp_img_a1.png', server: 'plot', tool: 'render', size: 1024},
      {fileName: 'mcp_img_a2.png', server: 'plot', tool: 'render', size: 2048},
    ],
    'chat-b': [
      {fileName: 'mcp_img_b1.png', server: 'cad', tool: 'export', size: 4096},
    ],
    'chat-c': [],
  };

  const storageMap = new Map();
  const chatWin = h('chat-window', {}, []);
  let currentResp = h('model-response', {id: 'resp-a'}, [
    h('model-response-content', {}, [h('div', {class: 'markdown-main-panel', id: 'panel-a'}, ['Here are plots'])]),
  ]);
  chatWin.appendChild(currentResp);
  document.body.appendChild(chatWin);

  Object.assign(wc._ctx, {
    document,
    location: locationObj,
    navigator: {language: 'en-US'},
    setInterval,
    clearInterval,
    MutationObserver: FakeMutationObserver,
    Blob: FakeBlob,
    URL: FakeURL,
    Uint8Array,
    createImageBitmap: async () => {
      canvasFallbackCalls++;
      return {width: 10, height: 10, close() {}};
    },
    localStorage: {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
    navigation: {
      addEventListener(type, fn) { if (type === 'currententrychange') navListeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'currententrychange') navListeners.delete(fn); },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    geminiLinuxMcpImages: {
      async list({chatId}) {
        return {ok: true, images: imagesByChat[chatId] || []};
      },
      async read(fileName) {
        readCalls.set(fileName, (readCalls.get(fileName) || 0) + 1);
        return {ok: true, bytes: new Uint8Array([1, 2, 3, 4]), mimeType: 'image/png'};
      },
    },
  });

  await mgr.injectIntoWebContents(wc);
  // Wait for initial scheduleSync(500) + async image loads
  await new Promise(r => setTimeout(r, 600));

  const aImgs = currentResp.querySelectorAll('.gdu-mcp-img-card img');
  assert.equal(aImgs.length, 2, 'chat-a should render both MCP images');
  const chatAUrls = aImgs.map(img => img.src);
  assert.equal(activeUrls.size, 2);
  assert.equal(revokedUrls.length, 0);

  // 1. Switch conversation chat-a -> chat-b via Navigation API: chat-a URLs are revoked IMMEDIATELY
  locationObj.href = 'https://gemini.google.com/app/chat-b';
  locationObj.pathname = '/app/chat-b';
  currentResp.remove();
  currentResp = h('model-response', {id: 'resp-b'}, [
    h('model-response-content', {}, [h('div', {class: 'markdown-main-panel', id: 'panel-b'}, ['Chat B output'])]),
  ]);
  chatWin.appendChild(currentResp);
  for (const fn of [...navListeners]) fn();

  // Immediately after route change (before 450ms sync), chat-a ObjectURLs must already be revoked
  for (const url of chatAUrls) {
    assert.ok(revokedUrls.includes(url), `expected ${url} to be revoked immediately on conversation switch`);
  }
  assert.equal(activeUrls.size, 0, 'no ObjectURLs from previous chat should remain active');

  await new Promise(r => setTimeout(r, 550));
  const bImgs = currentResp.querySelectorAll('.gdu-mcp-img-card img');
  assert.equal(bImgs.length, 1, 'chat-b should render its image');
  const chatBUrl = bImgs[0].src;
  assert.equal(activeUrls.size, 1);

  // 2. Switch chat-b -> chat-c via popstate: chat-b URL is immediately revoked
  const makeRec = n => ({
    fileName: `mcp_img_c${String(n).padStart(2, '0')}.png`,
    server: 'plot',
    tool: 'batch',
    size: 512,
  });
  imagesByChat['chat-c'] = Array.from({length: 24}, (_, i) => makeRec(i + 1));
  locationObj.href = 'https://gemini.google.com/app/chat-c';
  locationObj.pathname = '/app/chat-c';
  currentResp.remove();
  currentResp = h('model-response', {id: 'resp-c'}, [
    h('model-response-content', {}, [h('div', {class: 'markdown-main-panel', id: 'panel-c'}, ['Chat C batch'])]),
  ]);
  chatWin.appendChild(currentResp);
  for (const fn of [...(winListeners.get('popstate') || [])]) fn();

  assert.ok(revokedUrls.includes(chatBUrl), 'popstate route switch must immediately revoke previous chat URL');

  await new Promise(r => setTimeout(r, 550));
  assert.equal(activeUrls.size, 24, 'all 24 images within active conversation fit in cache');

  const card01 = currentResp.querySelector('.gdu-mcp-img-card[data-file-name="mcp_img_c01.png"]');
  const card02 = currentResp.querySelector('.gdu-mcp-img-card[data-file-name="mcp_img_c02.png"]');
  const card03 = currentResp.querySelector('.gdu-mcp-img-card[data-file-name="mcp_img_c03.png"]');
  assert.ok(card01 && card02 && card03);
  const url01 = card01.querySelector('img').src;
  const url02 = card02.querySelector('img').src;
  const url03 = card03.querySelector('img').src;

  // Disconnect cards 02 and 03 while keeping oldest card 01 connected, then add 2 more images (25, 26)
  card02.remove();
  card03.remove();
  imagesByChat['chat-c'].push(makeRec(25), makeRec(26));
  // Trigger resync via a new model-response text change
  const respC2 = h('model-response', {id: 'resp-c2'}, [
    h('model-response-content', {}, [h('div', {class: 'markdown-main-panel', id: 'panel-c2'}, ['More plots'])]),
  ]);
  chatWin.appendChild(respC2);
  activeObserver.cb([{type: 'childList', target: chatWin, addedNodes: [respC2], removedNodes: []}]);
  await new Promise(r => setTimeout(r, 550));

  assert.ok(revokedUrls.includes(url02), 'disconnected card 02 should be evicted & revoked first');
  assert.ok(revokedUrls.includes(url03), 'disconnected card 03 should be evicted & revoked first');
  assert.equal(revokedUrls.includes(url01), false, 'connected oldest card 01 should remain cached over disconnected entries');
  assert.equal(activeUrls.size, 24, 'cache remains bounded at MAX_CACHED_BLOBS');

  // 3. Push 2 more connected images (27, 28) so even connected oldest card 01 gets evicted & revoked
  imagesByChat['chat-c'].push(makeRec(27), makeRec(28));
  const respC3 = h('model-response', {id: 'resp-c3'}, [
    h('model-response-content', {}, [h('div', {class: 'markdown-main-panel', id: 'panel-c3'}, ['Even more plots'])]),
  ]);
  chatWin.appendChild(respC3);
  activeObserver.cb([{type: 'childList', target: chatWin, addedNodes: [respC3], removedNodes: []}]);
  await new Promise(r => setTimeout(r, 550));

  assert.ok(revokedUrls.includes(url01), 'card 01 should now be evicted when > 24 connected images exist');
  assert.equal(activeUrls.size, 24);

  // 4. Clicking card 01 opens lightbox and re-fetches via bridge.read (fresh ObjectURL, ZERO canvas fallback!)
  const readsBeforeLightbox = readCalls.get('mcp_img_c01.png') || 0;
  card01.querySelector('.gdu-mcp-img-stage').click();
  await new Promise(r => setTimeout(r, 30));

  const lb = document.getElementById('gdu-mcp-img-lightbox');
  assert.ok(lb, 'lightbox should open');
  const lbImg = lb.querySelector('.gdu-mcp-lb-viewport img');
  assert.ok(lbImg, 'lightbox should mount an <img> element');
  assert.equal(readCalls.get('mcp_img_c01.png'), readsBeforeLightbox + 1, 'lightbox must re-fetch evicted image via fileName');
  assert.notEqual(lbImg.src, url01, 'lightbox must use freshly created ObjectURL, not stale revoked URL');
  assert.ok(activeUrls.has(lbImg.src), 'lightbox ObjectURL must be active');
  assert.equal(canvasFallbackCalls, 0, 'lightbox must not trigger RGBA canvas fallback on evicted entry');

  // 5. Inline <img> error due to stale/revoked URL re-fetches via bridge.read instead of hitting canvas fallback
  const card01Img = card01.querySelector('img');
  assert.equal(card01Img.src, url01);
  card01Img.dispatchEvent({type: 'error'});
  await new Promise(r => setTimeout(r, 30));
  const refreshedCardImg = card01.querySelector('img');
  assert.ok(refreshedCardImg && refreshedCardImg.src !== url01, 'stale inline <img> should re-mount fresh ObjectURL');
  assert.equal(canvasFallbackCalls, 0, 'stale inline <img> recovery must not trigger canvas fallback');

  // 6. Cleanup revokes all remaining ObjectURLs and detaches route listeners
  wc._window.__geminiUserscripts.cleanupAll();
  assert.equal(activeUrls.size, 0, 'cleanup must revoke every remaining ObjectURL');
  assert.equal(navListeners.size, 0, 'cleanup must remove navigation currententrychange listener');
  assert.equal(winListeners.get('popstate')?.size || 0, 0, 'cleanup must remove popstate listener');
});

test('built-in auto-allow-actions.js prunes disconnected shadowHosts, avoids retention while paused, and skips hidden-document polling until visible', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval', 'Date']});
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['auto-allow-actions.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/chat-shadow');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

  const {document, MiniElement, MiniText} = createMiniDomStub();
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  const makeShadowHost = (btnLabel) => {
    const host = h('custom-shadow-host', {}, []);
    const sr = h('shadow-root', {}, []);
    sr.host = host;
    const btn = h('button', {}, [btnLabel]);
    sr.appendChild(btn);
    let qsaCount = 0;
    const rawQsa = sr.querySelectorAll.bind(sr);
    sr.querySelectorAll = sel => {
      qsaCount++;
      return rawQsa(sel);
    };
    host.shadowRoot = sr;
    return {host, sr, btn, getQsaCount: () => qsaCount, resetQsaCount: () => { qsaCount = 0; }};
  };

  const chatWin = h('chat-window', {}, []);
  const modelResp = h('model-response', {}, []);
  chatWin.appendChild(modelResp);
  const leadingActions = h('div', {class: 'leading-actions-wrapper'}, [h('share-screen-button')]);
  document.body.appendChild(chatWin);
  document.body.appendChild(h('div', {class: 'input-area-container'}, [leadingActions]));
  document.hidden = false;

  let bodyButtonQueries = 0;
  const origBodyQsa = document.body.querySelectorAll.bind(document.body);
  document.body.querySelectorAll = sel => {
    if (sel.includes('button')) bodyButtonQueries++;
    return origBodyQsa(sel);
  };

  let activeObserver = null;
  class FakeCSSStyleSheet { replaceSync() {} }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; activeObserver = this; }
    observe() {}
    disconnect() {}
  }

  // Start PAUSED (enabled: false)
  const storageMap = new Map([
    ['gemini-userscript:auto-allow-actions:config', JSON.stringify({enabled: false, clickDelayMs: 10})],
  ]);

  Object.assign(wc._ctx, {
    document,
    Date,
    location: {href: 'https://gemini.google.com/app/chat-shadow', pathname: '/app/chat-shadow'},
    innerWidth: 1280,
    innerHeight: 800,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    CSSStyleSheet: FakeCSSStyleSheet,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => ({display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1'}),
    localStorage: {
      getItem: k => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
  });
  wc._window.self = wc._window;
  wc._window.top = wc._window;

  await mgr.injectIntoWebContents(wc);
  t.mock.timers.tick(250);

  // 1. While paused, adding & detaching shadow hosts must NOT retain them
  const pausedHost = makeShadowHost('普通按钮');
  modelResp.appendChild(pausedHost.host);
  activeObserver.cb([{type: 'childList', target: modelResp, addedNodes: [pausedHost.host], removedNodes: []}]);
  pausedHost.host.remove();
  activeObserver.cb([{type: 'childList', target: modelResp, addedNodes: [], removedNodes: [pausedHost.host]}]);
  t.mock.timers.tick(2500);
  assert.equal(pausedHost.getQsaCount(), 0, 'paused script must not query shadow hosts');

  // Resume via widget button -> detached pausedHost must NOT be queried
  const mainBtn = document.querySelector('#gdu-auto-allow-widget .gdu-auto-allow-main-btn');
  assert.ok(mainBtn);
  mainBtn.click();
  t.mock.timers.tick(250);
  assert.equal(pausedHost.getQsaCount(), 0, 'shadow host detached while paused must never be retained');

  // 2. While active, added shadow host is scanned, and once removed it is pruned and never scanned again
  const activeHost = makeShadowHost('普通按钮');
  modelResp.appendChild(activeHost.host);
  activeObserver.cb([{type: 'childList', target: modelResp, addedNodes: [activeHost.host], removedNodes: []}]);
  t.mock.timers.tick(250);
  assert.ok(activeHost.getQsaCount() >= 1, 'connected shadow host should be scanned while active');

  activeHost.host.remove();
  activeObserver.cb([{type: 'childList', target: modelResp, addedNodes: [], removedNodes: [activeHost.host]}]);
  activeHost.resetQsaCount();
  t.mock.timers.tick(2500);
  assert.equal(activeHost.getQsaCount(), 0, 'removed shadow host must be pruned and not queried on later scans');

  // Pausing clears shadowHosts immediately even without a removedNodes mutation
  const pauseClearHost = makeShadowHost('普通按钮');
  modelResp.appendChild(pauseClearHost.host);
  activeObserver.cb([{type: 'childList', target: modelResp, addedNodes: [pauseClearHost.host], removedNodes: []}]);
  t.mock.timers.tick(250);
  assert.ok(pauseClearHost.getQsaCount() >= 1);
  mainBtn.click(); // pause
  pauseClearHost.host.remove(); // detached while paused with NO observer event
  pauseClearHost.resetQsaCount();
  mainBtn.click(); // resume
  t.mock.timers.tick(250);
  assert.equal(pauseClearHost.getQsaCount(), 0, 'pausing must clear shadowHosts so detached hosts are not retained');

  // 3. When document.hidden is true, 2s periodic fallback scan is skipped completely
  document.hidden = true;
  const clickedLabels = [];
  const delayedAllowBtn = h('button', {}, ['允许']);
  delayedAllowBtn.addEventListener('click', () => clickedLabels.push('允许'));
  modelResp.appendChild(delayedAllowBtn); // deliberately no MutationObserver call (tests periodic fallback)

  bodyButtonQueries = 0;
  t.mock.timers.tick(6500);
  assert.equal(bodyButtonQueries, 0, 'periodic fallback scan must be skipped while document.hidden is true');
  assert.deepEqual(clickedLabels, [], 'hidden document must not poll and click buttons');

  // 4. Becoming visible dispatches visibilitychange -> triggers scan cleanly and clicks button
  document.hidden = false;
  for (const fn of [...(document._listeners.get('visibilitychange') || [])]) {
    fn({type: 'visibilitychange'});
  }
  t.mock.timers.tick(150);
  t.mock.timers.tick(50);
  assert.ok(bodyButtonQueries >= 1, 'visibilitychange to visible must trigger a scan');
  assert.deepEqual(clickedLabels, ['允许'], 'visibilitychange scan must approve waiting button');

  // 5. Cleanup removes visibilitychange listener
  assert.equal(document._listeners.get('visibilitychange')?.size || 0, 1);
  wc._window.__geminiUserscripts.cleanupAll();
  assert.equal(document._listeners.get('visibilitychange')?.size || 0, 0, 'cleanup must remove visibilitychange listener');
});

test('built-in file-mention.js clears state.editor and state.bypassedTrigger on close and SPA route change while preserving seamless reopening', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['file-mention.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/chat-fm-1');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

  const {document, MiniElement, MiniText} = createMiniDomStub();
  // Provide Node base semantics for `el instanceof Node` & `Node.ELEMENT_NODE` / `Node.TEXT_NODE`
  class FakeNode {}
  FakeNode.ELEMENT_NODE = 1;
  FakeNode.TEXT_NODE = 3;
  Object.setPrototypeOf(MiniElement.prototype, FakeNode.prototype);
  Object.setPrototypeOf(MiniText.prototype, FakeNode.prototype);
  Object.defineProperty(MiniElement.prototype, 'isConnected', {
    configurable: true,
    get() {
      let cur = this;
      while (cur) {
        if (cur === document.documentElement || cur === document.body) return true;
        cur = cur.parentNode;
      }
      return false;
    },
  });
  Object.defineProperty(MiniText.prototype, 'isConnected', {
    configurable: true,
    get() {
      let cur = this.parentNode;
      while (cur) {
        if (cur === document.documentElement || cur === document.body) return true;
        cur = cur.parentNode;
      }
      return false;
    },
  });
  document.getElementById = id => document.querySelector(`#${id}`);

  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };

  let caretNode = new MiniText('@app');
  let caretOffset = 4;
  const editor1 = h('div', {class: 'ql-editor', contenteditable: 'true'}, [caretNode]);
  let editor1FocusCalls = 0;
  let editor1ContainsCalls = 0;
  let editor1RectCalls = 0;
  editor1.focus = () => { editor1FocusCalls++; document.activeElement = editor1; };
  const origEditor1Contains = editor1.contains.bind(editor1);
  editor1.contains = other => { editor1ContainsCalls++; return origEditor1Contains(other); };
  const origEditor1Rect = editor1.getBoundingClientRect.bind(editor1);
  editor1.getBoundingClientRect = () => { editor1RectCalls++; return origEditor1Rect(); };

  const richArea1 = h('rich-textarea', {}, [editor1]);
  document.body.appendChild(richArea1);
  document.activeElement = editor1;

  let activeRange = {
    startContainer: caretNode,
    startOffset: caretOffset,
    getClientRects: () => [{left: 100, top: 300, bottom: 320, width: 10, height: 20}],
  };
  let lastInsertedText = '';
  document.createRange = () => ({
    _start: 0,
    _end: 0,
    _node: null,
    setStart(n, o) { this._node = n; this._start = o; },
    setEnd(_n, o) { this._end = o; },
    collapse() {},
    deleteContents() {},
    insertNode() {},
  });
  document.execCommand = (cmd, _ui, val) => {
    if (cmd === 'insertText') {
      lastInsertedText = val;
      caretNode.textContent = val;
      caretOffset = val.length;
      return true;
    }
    return false;
  };

  const selectionStub = {
    isCollapsed: true,
    rangeCount: 1,
    getRangeAt: () => activeRange,
    removeAllRanges() {},
    addRange() {},
  };

  const winListeners = new Map();
  const navListeners = new Set();
  const searchCalls = [];
  let deferredSearchResolve = null;

  Object.assign(wc._ctx, {
    document,
    Node: FakeNode,
    InputEvent: class FakeInputEvent { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    innerWidth: 1280,
    innerHeight: 800,
    getSelection: () => selectionStub,
    localStorage: {getItem: () => null, setItem() {}},
    navigation: {
      addEventListener(type, fn) { if (type === 'currententrychange') navListeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'currententrychange') navListeners.delete(fn); },
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    geminiLinuxFiles: {
      async search({query}) {
        searchCalls.push(query);
        if (query === 'pending') {
          return await new Promise(resolve => { deferredSearchResolve = resolve; });
        }
        return {
          ok: true,
          scope: 'chat',
          folders: ['/repo'],
          files: [
            {name: 'index.js', relPath: 'src/index.js', absPath: '/repo/src/index.js', type: 'file'},
          ],
        };
      },
    },
  });

  const dispatchDoc = (type, ev) => {
    for (const fn of [...(document._listeners.get(type) || [])]) fn(ev);
  };
  const dispatchWin = (type, ev = {}) => {
    for (const fn of [...(winListeners.get(type) || [])]) fn(ev);
  };

  await mgr.injectIntoWebContents(wc);
  const popup = document.getElementById('gdu-file-mention-popup');
  assert.ok(popup, 'file-mention popup should be created');

  // 1. Type @app -> popup opens
  dispatchDoc('input', {target: editor1});
  await new Promise(r => setTimeout(r, 20));
  assert.equal(popup.style.display, 'flex');
  assert.equal(searchCalls.length, 1);

  // 2. Click outside to close popup -> state.editor is cleared and popup DOM is emptied
  dispatchDoc('mousedown', {target: document.body});
  assert.equal(popup.style.display, 'none');
  assert.equal(popup.childNodes.length, 0, 'closing popup should clear rendered rows');

  editor1ContainsCalls = 0;
  editor1RectCalls = 0;
  editor1FocusCalls = 0;
  dispatchWin('resize');
  dispatchWin('scroll');
  dispatchDoc('mousedown', {target: document.body});
  assert.equal(editor1ContainsCalls, 0, 'closed popup must not retain or touch state.editor on mousedown');
  assert.equal(editor1RectCalls, 0, 'closed popup must not retain or touch state.editor on resize/scroll');
  assert.equal(editor1FocusCalls, 0);

  // 3. Reopen -> Escape sets bypassedTrigger -> typing on same trigger stays closed -> SPA route change clears bypassedTrigger!
  dispatchDoc('input', {target: editor1});
  await new Promise(r => setTimeout(r, 20));
  assert.equal(popup.style.display, 'flex');

  dispatchDoc('keydown', {
    key: 'Escape',
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  assert.equal(popup.style.display, 'none');
  assert.equal(editor1FocusCalls, 1, 'Escape bypass should return focus to editor');

  // Typing more chars on same trigger stays bypassed
  const searchesBeforeBypassInput = searchCalls.length;
  caretNode.textContent = '@app2';
  activeRange = {
    startContainer: caretNode,
    startOffset: 5,
    getClientRects: () => [{left: 100, top: 300, bottom: 320, width: 10, height: 20}],
  };
  dispatchDoc('input', {target: editor1});
  await new Promise(r => setTimeout(r, 60));
  assert.equal(popup.style.display, 'none', 'same bypassed trigger must stay closed before route change');
  assert.equal(searchCalls.length, searchesBeforeBypassInput);

  // SPA route change via currententrychange clears state.bypassedTrigger & state.editor
  for (const fn of [...navListeners]) fn();

  // Re-evaluating the exact same node/offset now reopens seamlessly because bypassedTrigger was cleared
  dispatchDoc('input', {target: editor1});
  await new Promise(r => setTimeout(r, 20));
  assert.equal(popup.style.display, 'flex', 'SPA route change must clear state.bypassedTrigger');
  assert.equal(searchCalls.length, searchesBeforeBypassInput + 1);

  // 4. popstate during an in-flight search cancels reopening and clears state.editor
  caretNode.textContent = '@pending';
  activeRange = {
    startContainer: caretNode,
    startOffset: 8,
    getClientRects: () => [{left: 100, top: 300, bottom: 320, width: 10, height: 20}],
  };
  dispatchDoc('input', {target: editor1});
  await new Promise(r => setTimeout(r, 60));
  assert.ok(deferredSearchResolve, 'expected in-flight search promise');

  dispatchWin('popstate');
  assert.equal(popup.style.display, 'none');
  deferredSearchResolve({
    ok: true,
    scope: 'chat',
    folders: ['/repo'],
    files: [{name: 'stale.js', relPath: 'stale.js', absPath: '/repo/stale.js', type: 'file'}],
  });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(popup.style.display, 'none', 'stale search resolving after popstate must not reopen popup');

  // 5. Detach editor1 and mount a fresh Angular editor2 -> reopening & Enter insertion work seamlessly
  richArea1.remove();
  const caretNode2 = new MiniText('@idx');
  const editor2 = h('div', {class: 'ql-editor', contenteditable: 'true'}, [caretNode2]);
  editor2.focus = () => { document.activeElement = editor2; };
  document.body.appendChild(h('rich-textarea', {}, [editor2]));
  document.activeElement = editor2;
  caretNode = caretNode2;
  activeRange = {
    startContainer: caretNode2,
    startOffset: 4,
    getClientRects: () => [{left: 120, top: 320, bottom: 340, width: 10, height: 20}],
  };

  dispatchDoc('input', {target: editor2});
  await new Promise(r => setTimeout(r, 20));
  assert.equal(popup.style.display, 'flex', 'fresh editor after route switch should reopen seamlessly');

  dispatchDoc('keydown', {
    key: 'Enter',
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    preventDefault() {},
    stopImmediatePropagation() {},
  });
  assert.equal(lastInsertedText, '@src/index.js ');
  assert.equal(popup.style.display, 'none');

  // 6. Cleanup removes route listeners & DOM nodes cleanly
  wc._window.__geminiUserscripts.cleanupAll();
  assert.equal(navListeners.size, 0, 'cleanup must remove navigation currententrychange listener');
  assert.equal(winListeners.get('popstate')?.size || 0, 0, 'cleanup must remove popstate listener');
  assert.equal(document.getElementById('gdu-file-mention-popup'), null);
});

function createTestDomWithH() {
  const {document, MiniElement, MiniText} = createMiniDomStub();
  Object.defineProperty(MiniElement.prototype, 'isConnected', {
    configurable: true,
    get() {
      let cur = this;
      while (cur) {
        if (cur === document.documentElement || cur === document.body) return true;
        cur = cur.parentNode;
      }
      return false;
    },
  });
  document.getElementById = id => document.querySelector(`#${id}`);
  const h = (tag, attrs = {}, children = []) => {
    const el = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') el.className = v;
      else if (k === 'id') el.id = v;
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
    }
    return el;
  };
  return {document, MiniElement, MiniText, h};
}

test('shared DOM & route observer hub converges multiple built-in scripts to a single document.body subtree observer and filters streaming text', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'en';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });

  const enabledList = [
    'auto-allow-actions.js',
    'auto-scroll-bottom.js',
    'chat-folders.js',
    'continue-in-new-task.js',
    'default-model.js',
    'default-tasks-mode.js',
    'export-chat.js',
    'file-mention.js',
    'focus-input-after-voice.js',
    'mcp-image-preview.js',
    'turn-navigator.js',
    'usage-bar.js',
    'wrap-code-blocks.js',
  ];
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: enabledList});

  const {document, h, MiniText} = createTestDomWithH();
  const markdownPanel = h('div', {class: 'markdown markdown-main-panel'}, [h('p', {}, ['Hello'])]);
  const msgContent = h('message-content', {}, [markdownPanel]);
  const modelResp = h('model-response', {}, [msgContent]);
  const conv = h('div', {class: 'conversation-container'}, [
    h('user-query', {}, [h('div', {class: 'query-text'}, ['Hi'])]),
    modelResp,
  ]);
  const scroller = h('infinite-scroller', {class: 'chat-history'}, [conv]);
  const sidenav = h('bard-sidenav', {}, [h('div', {class: 'conversations-container'}, [])]);
  document.body.appendChild(sidenav);
  document.body.appendChild(scroller);

  const observers = [];
  class TrackingMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.opts = null;
      this.disconnected = false;
      this.observeCalls = 0;
      observers.push(this);
    }
    observe(target, opts) {
      this.target = target;
      this.opts = opts ? {...opts} : {};
      this.disconnected = false;
      this.observeCalls++;
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const winListeners = new Map();
  const navListeners = new Set();
  const wc = makeVmWebContents('https://gemini.google.com/app/hub-test');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
  Object.assign(wc._ctx, {
    document,
    Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    MutationObserver: TrackingMutationObserver,
    navigator: {language: 'en-US', clipboard: {writeText: async () => {}}},
    location: {href: 'https://gemini.google.com/app/hub-test', pathname: '/app/hub-test', search: ''},
    innerHeight: 800,
    getComputedStyle: () => ({overflowY: 'auto', overflow: 'auto', display: 'block', visibility: 'visible'}),
    matchMedia: () => ({matches: false, addEventListener() {}, removeEventListener() {}}),
    requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: id => clearTimeout(id),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    navigation: {
      addEventListener(type, fn) { if (type === 'currententrychange') navListeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'currententrychange') navListeners.delete(fn); },
    },
    localStorage: {getItem: () => null, setItem() {}, removeItem() {}},
    sessionStorage: {getItem: () => null, setItem() {}, removeItem() {}},
    geminiLinuxUsage: {getUsage: async () => ({ok: false}), reportUsage() {}},
    geminiLinuxMcpImages: {list: async () => ({ok: true, images: []}), read: async () => ({ok: false})},
    geminiLinuxModel: {get: async () => ({ok: true, defaultModel: ''}), reportKnown() {}, onChanged: () => () => {}},
    geminiLinuxFolders: {
      getState: async () => ({ok: true, mounted: [], byChat: {}, prefs: {pinnedLocal: [], hiddenLocal: [], collapsed: {}, virtualFolders: [], aliases: {}, chatIndex: {}}}),
      saveState: async () => ({ok: true}),
      syncChatIndex() {},
      getPendingDraftVirtualGroup: async () => ({ok: true, groupId: ''}),
      getMemoryState: async () => ({ok: true, autoInjectOnFirstMessage: true, global: {entries: []}, scopes: {}}),
      onChanged: () => () => {},
    },
  });

  await mgr.injectIntoWebContents(wc, {pageLoad: true});
  await new Promise(r => setTimeout(r, 40));

  const statusMap = wc._window.__geminiUserscripts.status();
  for (const fname of enabledList) {
    assert.equal(statusMap[`builtin:${fname}`]?.status, 'active', `expected builtin:${fname} to be active, got ${JSON.stringify(statusMap[`builtin:${fname}`])}`);
  }

  const bodySubtreeObservers = observers.filter(
    o => !o.disconnected && (o.target === document.body || o.target === document.documentElement) && o.opts?.subtree === true
  );
  assert.equal(bodySubtreeObservers.length, 1, 'all 12 built-in scripts must share exactly ONE document.body subtree MutationObserver');
  assert.equal(winListeners.get('popstate')?.size || 0, 1, 'all scripts must share exactly ONE popstate listener');
  assert.equal(navListeners.size, 1, 'all scripts must share exactly ONE navigation.currententrychange listener');

  const hubStatus = wc._window.__geminiUserscripts.hubStatus();
  assert.equal(hubStatus.domObserving, true);
  assert.ok(hubStatus.domSubscribers >= 10, `expected >= 10 DOM subscribers, got ${hubStatus.domSubscribers}`);
  assert.ok(hubStatus.routeSubscribers >= 8, `expected >= 8 route subscribers, got ${hubStatus.routeSubscribers}`);

  // Streaming prose text mutation inside message-content must skip non-streaming subscribers
  // while still waking includeStreamingText: true subscribers.
  let filteredHits = 0;
  let streamingHits = 0;
  const unsubFiltered = wc._window.__geminiUserscripts.onDomMutation(() => { filteredHits++; }, {childList: true});
  const unsubStreaming = wc._window.__geminiUserscripts.onDomMutation(() => { streamingHits++; }, {childList: true, includeStreamingText: true});
  const textChunk = new MiniText(' streaming token');
  const p = markdownPanel.querySelector('p');
  p.appendChild(textChunk);
  bodySubtreeObservers[0].cb([{type: 'childList', target: p, addedNodes: [textChunk], removedNodes: []}]);
  assert.equal(filteredHits, 0, 'pure streaming prose mutation should be filtered out by default');
  assert.equal(streamingHits, 1, 'includeStreamingText: true subscriber should still receive streaming mutations');

  // Interactive button inside message-content MUST NOT be filtered out
  const approveBtn = h('button', {}, ['Allow']);
  markdownPanel.appendChild(approveBtn);
  bodySubtreeObservers[0].cb([{type: 'childList', target: markdownPanel, addedNodes: [approveBtn], removedNodes: []}]);
  assert.equal(filteredHits, 1, 'structural/interactive element inside message-content must still notify filtered subscribers');
  unsubFiltered();
  unsubStreaming();

  // Cleanup disconnects every observer and drops hub counts to 0
  wc._window.__geminiUserscripts.cleanupAll();
  const after = wc._window.__geminiUserscripts.hubStatus();
  assert.equal(after.domSubscribers, 0);
  assert.equal(after.domObserving, false);
  assert.equal(after.routeSubscribers, 0);
  assert.equal(winListeners.get('popstate')?.size || 0, 0);
  assert.equal(navListeners.size, 0);
  assert.ok(observers.every(o => o.disconnected), 'every MutationObserver must be disconnected on cleanup');
});

test('shared chat-serializer loads lazily via @require and excludes [data-gdu-mcp-img-gallery] blob links', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'en';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });

  // 1. Without export-chat or continue-in-new-task enabled, chatSerializer is NOT injected
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['wide-chat.js']});
  const domA = createTestDomWithH();
  const wcA = makeVmWebContents('https://gemini.google.com/app/no-serializer');
  t.after(() => { try { wcA._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
  Object.assign(wcA._ctx, {document: domA.document});
  await mgr.injectIntoWebContents(wcA, {pageLoad: true});
  assert.equal(wcA._window.__geminiUserscripts.chatSerializer ?? null, null, 'chatSerializer should only be injected when @require chat-serializer is active');

  // 2. With export-chat + continue-in-new-task enabled, chatSerializer is injected once and excludes MCP image gallery blob URLs
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['export-chat.js', 'continue-in-new-task.js']});
  const {document, h} = createTestDomWithH();
  const gallery = h('div', {'data-gdu-mcp-img-gallery': '1', class: 'gdu-mcp-img-gallery'}, [
    h('img', {src: 'blob:https://gemini.google.com/dead-preview-url', alt: 'preview.png'}),
    h('span', {}, ['preview.png']),
  ]);
  const realImg = h('img', {src: 'https://example.com/chart.png', alt: 'Real chart'});
  const modelResp = h('model-response', {}, [
    h('message-content', {}, [
      h('div', {class: 'markdown'}, [
        h('p', {}, ['Answer body text.']),
        realImg,
        gallery,
      ]),
    ]),
  ]);
  const conv = h('div', {class: 'conversation-container'}, [
    h('user-query', {}, [h('div', {class: 'query-text'}, ['Show chart'])]),
    modelResp,
  ]);
  document.body.appendChild(h('infinite-scroller', {class: 'chat-history'}, [conv]));

  const wcB = makeVmWebContents('https://gemini.google.com/app/with-serializer');
  t.after(() => { try { wcB._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
  Object.assign(wcB._ctx, {
    document,
    setTimeout,
    clearTimeout,
    navigator: {language: 'en-US'},
    location: {href: 'https://gemini.google.com/app/with-serializer', pathname: '/app/with-serializer'},
    localStorage: {getItem: () => null, setItem() {}, removeItem() {}},
    sessionStorage: {getItem: () => null, setItem() {}, removeItem() {}},
    geminiLinuxUsage: {getUsage: async () => ({ok: false}), reportUsage() {}},
    geminiLinuxMcpImages: {list: async () => ({ok: true, images: []}), read: async () => ({ok: false})},
    geminiLinuxModel: {get: async () => ({ok: true, defaultModel: ''}), reportKnown() {}, onChanged: () => () => {}},
    geminiLinuxFolders: {
      getState: async () => ({ok: true, localFolders: [], prefs: {pinnedLocal: [], hiddenLocal: [], collapsed: {}, virtualFolders: [], aliases: {}, chatIndex: {}}}),
      saveState: async () => ({ok: true}),
      syncChatIndex() {},
      getPendingDraftVirtualGroup: async () => ({ok: true, groupId: ''}),
      getMemoryState: async () => ({ok: true, autoInjectOnFirstMessage: true, global: {entries: []}, scopes: {}}),
      onChanged: () => () => {},
    },
  });
  await mgr.injectIntoWebContents(wcB, {pageLoad: true});

  const S = wcB._window.__geminiUserscripts.chatSerializer;
  assert.ok(S && S.version === 1, 'shared chatSerializer should be attached');

  const exported = S.collectConversation(document, {includeThoughts: true, untitled: 'Untitled'});
  assert.equal(exported.messages.length, 2);
  assert.match(exported.messages[1].text, /Answer body text\./);
  assert.match(exported.messages[1].text, /https:\/\/example\.com\/chart\.png/);
  assert.equal(exported.messages[1].text.includes('blob:'), false, 'exported markdown must exclude dead blob: URLs from [data-gdu-mcp-img-gallery]');
  assert.equal(exported.messages[1].text.includes('preview.png'), false, 'gallery captions must also be excluded');

  const handoffMsgs = S.extractMessages(document, {includeThoughts: false});
  assert.equal(handoffMsgs.length, 2);
  assert.equal(handoffMsgs[1].text.includes('blob:'), false, 'continue-in-new-task extraction must exclude [data-gdu-mcp-img-gallery]');
});

test('chat-folders.js preserves search input element across keystrokes and IME composition without rebuilding rootEl', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['chat-folders.js']});

  const {document, h} = createTestDomWithH();
  const chatsSec = h('expandable-section', {'data-test-id': 'chats-expandable-section'}, []);
  const sidenavContent = h('side-navigation-content', {}, [chatsSec]);
  document.body.appendChild(h('bard-sidenav', {}, [sidenavContent]));

  const wc = makeVmWebContents('https://gemini.google.com/app');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
  Object.assign(wc._ctx, {
    document,
    Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    navigator: {language: 'zh-CN'},
    location: {href: 'https://gemini.google.com/app', pathname: '/app'},
    navigation: {addEventListener() {}, removeEventListener() {}},
    geminiLinuxFolders: {
      getState: async () => ({
        ok: true,
        mounted: ['/work/alpha', '/work/beta'],
        byChat: {c1: ['/work/alpha'], c2: ['/work/beta']},
        prefs: {
          pinnedLocal: [],
          hiddenLocal: [],
          collapsed: {},
          virtualFolders: [],
          aliases: {},
          chatIndex: {
            c1: {title: '路由配置', href: '/app/c1'},
            c2: {title: '日志排查', href: '/app/c2'},
          },
        },
      }),
      saveState: async () => ({ok: true}),
      syncChatIndex() {},
      getPendingDraftVirtualGroup: async () => ({ok: true, groupId: ''}),
      getMemoryState: async () => ({ok: true, autoInjectOnFirstMessage: true, global: {entries: []}, scopes: {}}),
      onChanged: () => () => {},
    },
  });

  await mgr.injectIntoWebContents(wc, {pageLoad: true});
  await new Promise(r => setTimeout(r, 80));

  const root = document.getElementById('gdu-chat-folders-root');
  assert.ok(root, 'chat-folders root should mount');
  const actionBtns = root.querySelectorAll('.gcf-section-actions .gcf-icon-btn');
  const searchToggleBtn = actionBtns[1];
  assert.ok(searchToggleBtn, 'search toggle button should exist');
  searchToggleBtn.click();
  await new Promise(r => setTimeout(r, 30));

  const inputBefore = root.querySelector('.gcf-search-input');
  assert.ok(inputBefore, 'search input should appear when toggled');

  // Simulate CJK IME compositionstart -> input -> compositionend
  inputBefore.dispatchEvent({type: 'compositionstart'});
  inputBefore.value = 'lu';
  inputBefore.dispatchEvent({type: 'input', isComposing: true});
  await new Promise(r => setTimeout(r, 20));
  assert.equal(root.querySelector('.gcf-search-input'), inputBefore, 'search input DOM node must NOT be recreated during IME composition');

  inputBefore.value = '路由';
  inputBefore.dispatchEvent({type: 'compositionend'});
  inputBefore.dispatchEvent({type: 'input', isComposing: false});
  await new Promise(r => setTimeout(r, 30));
  assert.equal(root.querySelector('.gcf-search-input'), inputBefore, 'search input DOM node must persist across filter renders');
  assert.equal(root.textContent.includes('alpha'), true);
  assert.equal(root.textContent.includes('beta'), false);
});

test('turn-navigator.js uses O(log N) binary search on scroll and preload desktop-settings observer avoids document.body subtree', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'en';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['turn-navigator.js']});

  const {document, h} = createTestDomWithH();
  const scroller = h('infinite-scroller', {class: 'chat-history'}, []);
  scroller.scrollHeight = 12800;
  scroller.clientHeight = 800;
  scroller.scrollTop = 0;

  let rectReads = 0;
  const N = 64;
  for (let i = 0; i < N; i++) {
    const turn = h('div', {class: 'conversation-container'}, [
      h('user-query', {}, [h('div', {class: 'query-text'}, [`Question ${i + 1}`])]),
    ]);
    const idx = i;
    turn.getBoundingClientRect = () => {
      rectReads++;
      const top = idx * 200 - scroller.scrollTop;
      return {top, bottom: top + 180, height: 180, left: 0, right: 600, width: 600};
    };
    scroller.appendChild(turn);
  }
  document.body.appendChild(scroller);

  const wc = makeVmWebContents('https://gemini.google.com/app/turn-nav-test');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
  Object.assign(wc._ctx, {
    document,
    Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    innerHeight: 800,
    getComputedStyle: () => ({overflowY: 'auto', overflow: 'auto'}),
    navigator: {language: 'en-US'},
    location: {href: 'https://gemini.google.com/app/turn-nav-test', pathname: '/app/turn-nav-test'},
    requestAnimationFrame: cb => { cb(Date.now()); return 1; },
    cancelAnimationFrame() {},
    localStorage: {getItem: () => null, setItem() {}, removeItem() {}},
  });

  await mgr.injectIntoWebContents(wc, {pageLoad: true});
  await new Promise(r => setTimeout(r, 260));

  // Scroll to middle (turn ~33) and verify O(log N) getBoundingClientRect calls
  scroller.scrollTop = 6400;
  rectReads = 0;
  scroller.dispatchEvent({type: 'scroll'});
  await new Promise(r => setTimeout(r, 20));
  assert.ok(rectReads > 0 && rectReads <= 16, `expected O(log N) <= 16 getBoundingClientRect calls for N=${N}, got ${rectReads}`);

  // Also verify preload linux-patches.json desktop-settings rule scopes subtree observer to .cdk-overlay-container
  const patches = JSON.parse(fs.readFileSync(path.join(__dirname, 'linux-patches.json'), 'utf8'));
  const menuPatch = patches.find(p => p.id === 'linux-preload-desktop-settings-menu');
  assert.ok(menuPatch, 'linux-preload-desktop-settings-menu patch must exist');
  assert.equal(menuPatch.fix.includes('observe(document.body, {childList: !0, subtree: !0})'), false, 'preload must not observe document.body with subtree: true');
  assert.ok(menuPatch.fix.includes('.cdk-overlay-container'), 'preload observer must target .cdk-overlay-container');
});

test('built-in btw-side-chat.js intercepts /btw before main chat sends, serializes context, toggles via BTW button, and cleans up', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'zh_CN';

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['btw-side-chat.js']});

  const {document, h} = createTestDomWithH();
  const docListeners = new Map();
  document.addEventListener = (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(fn);
  };
  document.removeEventListener = (type, fn) => {
    docListeners.get(type)?.delete(fn);
  };
  const dispatchDoc = (type, ev = {}) => {
    const event = {type, ...ev};
    for (const fn of [...(docListeners.get(type) || [])]) fn(event);
  };
  const gallery = h('div', {'data-gdu-mcp-img-gallery': '1'}, [
    h('img', {src: 'blob:https://gemini.google.com/dead', alt: 'dead.png'}),
  ]);
  const conv = h('div', {class: 'conversation-container'}, [
    h('user-query', {}, [h('div', {class: 'query-text'}, ['帮我排查 Linux 内存泄漏'])]),
    h('model-response', {}, [
      h('message-content', {}, [
        h('div', {class: 'markdown'}, [h('p', {}, ['可以先用 pprof 和 smaps 检查。']), gallery]),
      ]),
    ]),
  ]);
  document.body.appendChild(h('infinite-scroller', {class: 'chat-history'}, [conv]));

  const editor = h('div', {class: 'ql-editor', contenteditable: 'true'}, []);
  editor.focus = () => {};
  const sendBtn = h('button', {class: 'send-button', 'data-test-id': 'send-button'}, ['Send']);
  const actionsWrap = h('div', {class: 'input-buttons-wrapper-bottom'}, [sendBtn]);
  document.body.appendChild(h('input-container', {}, [h('rich-textarea', {}, [editor]), actionsWrap]));

  const askCalls = [];
  let openCalls = 0;
  let toggleCalls = 0;
  let resetCalls = 0;
  const stateListeners = new Set();

  const wc = makeVmWebContents('https://gemini.google.com/app/main-chat-42');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
  Object.assign(wc._ctx, {
    document,
    Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
    InputEvent: class { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    Event: class { constructor(type, init = {}) { this.type = type; Object.assign(this, init); } },
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    innerHeight: 800,
    navigator: {language: 'zh-CN'},
    location: {href: 'https://gemini.google.com/app/main-chat-42', pathname: '/app/main-chat-42'},
    navigation: {addEventListener() {}, removeEventListener() {}},
    geminiLinuxBtw: {
      getState: async () => ({ok: true, open: false, includeContext: true, width: 440}),
      open: async () => { openCalls += 1; return {ok: true, open: true}; },
      toggle: async () => { toggleCalls += 1; return {ok: true, open: true}; },
      reset: async () => { resetCalls += 1; return {ok: true, open: true}; },
      setOptions: async () => ({ok: true}),
      ask: async payload => { askCalls.push(payload); return {ok: true, open: true}; },
      onStateChanged: cb => { stateListeners.add(cb); return () => stateListeners.delete(cb); },
    },
  });

  await mgr.injectIntoWebContents(wc, {pageLoad: true});

  // 1. Composer BTW quick button mounts and toggles / Shift+Click resets
  const btwBtn = document.getElementById('gdu-btw-toggle-btn');
  assert.ok(btwBtn, 'BTW composer quick button should mount');
  btwBtn.dispatchEvent({type: 'click', shiftKey: false, preventDefault() {}, stopPropagation() {}});
  assert.equal(toggleCalls, 1);
  btwBtn.dispatchEvent({type: 'click', shiftKey: true, preventDefault() {}, stopPropagation() {}});
  assert.equal(resetCalls, 1);

  // 2. Typing /btw <question> shows floating banner & Enter intercepts before main chat
  editor.textContent = '/btw smaps 里的 Pss 是什么意思？';
  dispatchDoc('input', {target: editor});
  const banner = document.getElementById('gdu-btw-composer-banner');
  assert.ok(banner && banner.style.display === 'flex', 'BTW banner should appear when typing /btw');

  let prevented = false;
  let stopped = false;
  dispatchDoc('keydown', {
    target: editor,
    key: 'Enter',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    preventDefault() { prevented = true; },
    stopPropagation() {},
    stopImmediatePropagation() { stopped = true; },
  });
  assert.equal(prevented, true, 'Enter on /btw must preventDefault so main chat does not send');
  assert.equal(stopped, true, 'Enter on /btw must stopImmediatePropagation');
  assert.equal(editor.textContent.trim(), '', 'main composer must be cleared after /btw interception');
  assert.equal(askCalls.length, 1);
  assert.equal(askCalls[0].question, 'smaps 里的 Pss 是什么意思？');
  assert.equal(askCalls[0].mainChatId, 'main-chat-42');
  assert.match(askCalls[0].contextMarkdown, /排查 Linux 内存泄漏/);
  assert.match(askCalls[0].contextMarkdown, /pprof 和 smaps/);
  assert.equal(askCalls[0].contextMarkdown.includes('blob:'), false, 'context must exclude [data-gdu-mcp-img-gallery] blob links');

  // 3. Bare /btw opens drawer without calling ask
  editor.textContent = '/btw';
  dispatchDoc('keydown', {
    target: editor,
    key: 'Enter',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  assert.equal(openCalls, 1);
  assert.equal(askCalls.length, 1);

  // 4. Clicking Send button while /btw ... is in editor also intercepts
  editor.textContent = '/btw 第二次旁路提问';
  let sendPrevented = false;
  dispatchDoc('click', {
    target: sendBtn,
    preventDefault() { sendPrevented = true; },
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  assert.equal(sendPrevented, true);
  assert.equal(askCalls.length, 2);
  assert.equal(askCalls[1].question, '第二次旁路提问');

  // 5. Cleanup removes button, banner, style, and unsubscribes from hub
  wc._window.__geminiUserscripts.cleanupAll();
  assert.equal(document.getElementById('gdu-btw-toggle-btn'), null);
  assert.equal(document.getElementById('gdu-btw-composer-banner'), null);
  assert.equal(stateListeners.size, 0);
  assert.equal(wc._window.__geminiUserscripts.hubStatus().domSubscribers, 0);
});

function createSpyFs() {
  const stats = {
    readdirCalls: [],
    statCalls: [],
    openCalls: [],
    readCalls: [],
    closeCalls: 0,
    readFileCalls: [],
  };
  const reset = () => {
    stats.readdirCalls.length = 0;
    stats.statCalls.length = 0;
    stats.openCalls.length = 0;
    stats.readCalls.length = 0;
    stats.closeCalls = 0;
    stats.readFileCalls.length = 0;
  };
  const spyFs = {
    ...fs,
    readdirSync(p, opts) {
      stats.readdirCalls.push(String(p));
      return fs.readdirSync(p, opts);
    },
    statSync(p, opts) {
      stats.statCalls.push(String(p));
      return fs.statSync(p, opts);
    },
    openSync(p, flags, mode) {
      stats.openCalls.push(String(p));
      return fs.openSync(p, flags, mode);
    },
    readSync(fd, buf, offset, length, position) {
      const n = fs.readSync(fd, buf, offset, length, position);
      stats.readCalls.push(length);
      return n;
    },
    closeSync(fd) {
      stats.closeCalls++;
      return fs.closeSync(fd);
    },
    readFileSync(p, opts) {
      stats.readFileCalls.push(String(p));
      return fs.readFileSync(p, opts);
    },
  };
  return {spyFs, stats, reset};
}

test('metadata scanning uses 4 KiB partial read, caches by (mtimeMs, size), falls back when needed, and prunes deleted files', t => {
  const {env, builtinDir} = makeTempEnv(t);
  const {spyFs, stats, reset} = createSpyFs();
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    fs: spyFs,
    console: {log() {}, warn() {}, error() {}},
  });
  const dir = mgr.userscriptsDir();
  fs.mkdirSync(dir, {recursive: true});

  const fillerLines = Array.from({length: 60}, (_, i) => `const line_${i} = ${JSON.stringify('x'.repeat(300))};`).join('\n');
  const bigPath = path.join(dir, 'big-script.js');
  fs.writeFileSync(
    bigPath,
    [
      '// @name Big Script EN',
      '// @name:zh-CN 大型脚本',
      '// @description Partial read test',
      '// @target main',
      fillerLines,
    ].join('\n'),
    'utf8'
  );
  assert.ok(fs.statSync(bigPath).size > 16384, 'test script should exceed 4 KiB');

  const secondPath = path.join(dir, 'second.js');
  fs.writeFileSync(
    secondPath,
    `// @name Second Script\n${fillerLines}\n`,
    'utf8'
  );

  // 1. Initial scan uses 4 KiB partial reads (openSync + readSync + closeSync) without readFileSync
  reset();
  const list1 = mgr.listScripts(mgr.getConfig(), 'en');
  assert.deepEqual(list1.map(s => s.filename), ['big-script.js', 'second.js']);
  assert.equal(list1[0].name, 'Big Script EN');
  assert.equal(list1[0].target, 'main');
  assert.equal(stats.openCalls.length, 2);
  assert.equal(stats.closeCalls, 2, 'every opened fd must be closed');
  assert.ok(stats.readCalls.every(len => len <= 4096), 'partial reads must be capped at 4 KiB');
  assert.equal(
    stats.readFileCalls.filter(p => p.endsWith('.js')).length,
    0,
    'listScripts must not read full .js files when header fits in 4 KiB'
  );
  assert.equal(mgr._metadataCache.size, 2);

  // 2. Subsequent scan (even under a different locale) hits (mtimeMs, size) cache with 0 file opens/reads
  reset();
  const list2 = mgr.listScripts(mgr.getConfig(), 'zh_CN');
  assert.equal(list2[0].name, '大型脚本');
  assert.equal(stats.openCalls.length, 0, 'cache hit must not open files');
  assert.equal(stats.readFileCalls.filter(p => p.endsWith('.js')).length, 0);

  // 3. Modifying file updates mtimeMs/size -> invalidates cache and re-reads only the changed file
  reset();
  fs.writeFileSync(
    bigPath,
    [
      '// @name Big Script Updated',
      '// @target minichat',
      fillerLines,
      '// extra-byte',
    ].join('\n'),
    'utf8'
  );
  const now = new Date(Date.now() + 2000);
  fs.utimesSync(bigPath, now, now);
  const list3 = mgr.listScripts(mgr.getConfig(), 'en');
  const updated = list3.find(s => s.filename === 'big-script.js');
  assert.equal(updated.name, 'Big Script Updated');
  assert.equal(updated.target, 'minichat');
  assert.deepEqual(stats.openCalls, [bigPath], 'only the modified script should be re-read');
  assert.equal(stats.closeCalls, 1);

  // 4. Script whose metadata extends beyond 4 KiB falls back to full readFileSync cleanly
  const longHeaderPath = path.join(dir, 'long-header.js');
  fs.writeFileSync(
    longHeaderPath,
    `// ${'a'.repeat(5000)}\n// @name After 4KiB\n// @target main\nconsole.log(1);\n`,
    'utf8'
  );
  reset();
  const list4 = mgr.listScripts(mgr.getConfig(), 'en');
  const longItem = list4.find(s => s.filename === 'long-header.js');
  assert.equal(longItem.name, 'After 4KiB');
  assert.equal(longItem.target, 'main');
  assert.deepEqual(stats.readFileCalls.filter(p => p.endsWith('.js')), [longHeaderPath]);
  assert.equal(stats.openCalls.length, stats.closeCalls);

  // 5. Deleting a script prunes its stale entry from _metadataCache on next scan
  fs.rmSync(secondPath);
  mgr.listScripts(mgr.getConfig(), 'en');
  assert.equal(mgr._metadataCache.has(path.resolve(secondPath)), false);
  assert.equal(mgr._metadataCache.size, 2);
});

test('early scripts IPC / getEarlyScriptsPayload short-circuits O(1) to null when no document-start script is enabled', t => {
  const {env, builtinDir} = makeTempEnv(t);
  const {spyFs, stats, reset} = createSpyFs();
  const appEmitter = new EventEmitter();
  const ipcListeners = new Map();
  const ipcMain = {on(ch, fn) { ipcListeners.set(ch, fn); }};

  const fillerLines = Array.from({length: 60}, (_, i) => `const b_${i} = ${JSON.stringify('y'.repeat(200))};`).join('\n');
  fs.writeFileSync(path.join(builtinDir, 'idle-builtin.js'), `// @name Idle Builtin\n${fillerLines}\n`, 'utf8');
  fs.writeFileSync(path.join(builtinDir, 'unused-early.js'), `// @name Unused Early\n// @run-at document-start\n${fillerLines}\n`, 'utf8');

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    fs: spyFs,
    electron: {app: appEmitter, ipcMain},
    console: {log() {}, warn() {}, error() {}},
  });
  const userDir = mgr.userscriptsDir();
  fs.mkdirSync(userDir, {recursive: true});
  fs.writeFileSync(path.join(userDir, 'custom-idle.js'), `// @name Custom Idle\n${fillerLines}\n`, 'utf8');

  mgr.init();
  const getEarly = ipcListeners.get('linux:get-early-userscripts');
  const wc = makeVmWebContents('https://gemini.google.com/app');
  wc.mainFrame = {url: 'https://gemini.google.com/app'};

  // 1. Default config (everything disabled): O(1) null with zero filesystem calls
  reset();
  const evDisabled = {sender: wc, senderFrame: wc.mainFrame};
  getEarly(evDisabled, 'https://gemini.google.com/app');
  assert.equal(evDisabled.returnValue, null);
  assert.equal(stats.readdirCalls.length, 0);
  assert.equal(stats.statCalls.length, 0);
  assert.equal(stats.openCalls.length, 0);
  assert.equal(stats.readFileCalls.filter(p => p.endsWith('.js')).length, 0);

  // 2. Only a document-idle built-in enabled: returns null without reading unused built-ins or full source
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['idle-builtin.js']});
  reset();
  const evIdleBuiltin = {sender: wc, senderFrame: wc.mainFrame};
  getEarly(evIdleBuiltin, 'https://gemini.google.com/app');
  assert.equal(evIdleBuiltin.returnValue, null);
  assert.equal(stats.readdirCalls.length, 0, 'should check only enabledBuiltins without scanning full directory');
  assert.equal(stats.readFileCalls.filter(p => p.endsWith('.js')).length, 0, 'must not read full source for idle scripts');
  assert.equal(stats.openCalls.some(p => p.endsWith('unused-early.js')), false, 'must not touch disabled built-ins');

  // Second call hits metadata cache -> zero file opens/reads
  reset();
  const evIdleBuiltinCached = {sender: wc, senderFrame: wc.mainFrame};
  getEarly(evIdleBuiltinCached, 'https://gemini.google.com/app');
  assert.equal(evIdleBuiltinCached.returnValue, null);
  assert.equal(stats.openCalls.length, 0);
  assert.equal(stats.readFileCalls.filter(p => p.endsWith('.js')).length, 0);

  // 3. Custom scripts enabled but none are document-start: returns null without reading full source
  mgr.saveConfig({enabled: true, autoReload: false, enabledBuiltins: []});
  reset();
  const evCustomIdle = {sender: wc, senderFrame: wc.mainFrame};
  getEarly(evCustomIdle, 'https://gemini.google.com/app');
  assert.equal(evCustomIdle.returnValue, null);
  assert.equal(stats.readFileCalls.filter(p => p.endsWith('.js')).length, 0);

  reset();
  const evCustomIdleCached = {sender: wc, senderFrame: wc.mainFrame};
  getEarly(evCustomIdleCached, 'https://gemini.google.com/app');
  assert.equal(evCustomIdleCached.returnValue, null);
  assert.equal(stats.openCalls.length, 0);
  assert.equal(stats.readFileCalls.filter(p => p.endsWith('.js')).length, 0);
});

test('reloadAll shares a single directory scan & source read across views and filters out internal/non-target WebContents', async t => {
  const {env, builtinDir} = makeTempEnv(t);
  const {spyFs, stats, reset} = createSpyFs();
  const appEmitter = new EventEmitter();
  appEmitter.getLocale = () => 'en';

  const fillerLines = Array.from({length: 60}, (_, i) => `const z_${i} = ${JSON.stringify('z'.repeat(160))};`).join('\n');
  fs.writeFileSync(
    path.join(builtinDir, 'active-all.js'),
    `// @name Active All\n// @target all\nwindow.__runs = (window.__runs || 0) + 1;\n${fillerLines}\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(builtinDir, 'disabled-builtin.js'),
    `// @name Disabled Builtin\nwindow.__disabled = true;\n${fillerLines}\n`,
    'utf8'
  );

  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir,
    fs: spyFs,
    electron: {app: appEmitter},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['active-all.js']});
  mgr.init();

  const wcMain1 = makeVmWebContents('https://gemini.google.com/app/1');
  const wcMain2 = makeVmWebContents('https://gemini.google.com/app/2');
  const wcMini = makeVmWebContents('https://gemini.google.com/mini');

  const wcDevtools = makeVmWebContents('devtools://devtools/bundled/inspector.html');
  wcDevtools.getType = () => 'devtools';
  const wcSettings = makeVmWebContents('file:///opt/gemini/settings.html');
  const wcDestroyed = makeVmWebContents('https://gemini.google.com/app/dead');
  wcDestroyed._destroyed = true;
  const wcLateInternal = makeVmWebContents('about:blank');

  for (const wc of [wcMain1, wcMain2, wcMini, wcDevtools, wcSettings, wcDestroyed, wcLateInternal]) {
    appEmitter.emit('web-contents-created', {}, wc);
  }

  // DevTools, file:// settings, and destroyed WebContents are never tracked
  assert.equal(mgr._trackedContents.has(wcDevtools), false);
  assert.equal(mgr._trackedContents.has(wcSettings), false);
  assert.equal(mgr._trackedContents.has(wcDestroyed), false);
  assert.equal(mgr._trackedContents.has(wcLateInternal), true);

  // Marking an already-attached view as internal usage/btw detaches it and removes listeners
  wcLateInternal.__geminiInternalUsageWindow = true;
  wcLateInternal.emit('dom-ready');
  assert.equal(mgr._trackedContents.has(wcLateInternal), false);
  assert.equal(wcLateInternal.listenerCount('dom-ready'), 0);
  assert.equal(wcLateInternal.listenerCount('did-start-navigation'), 0);
  assert.equal(wcLateInternal.listenerCount('render-process-gone'), 0);

  // reloadAll scans each directory once and reads enabled script source only once across all 3 views
  reset();
  const res = await mgr.reloadAll();
  assert.equal(res.ok, true);
  assert.equal(res.injectedViews, 3);
  assert.equal(wcMain1._window.__runs, 1);
  assert.equal(wcMain2._window.__runs, 1);
  assert.equal(wcMini._window.__runs, 1);
  assert.equal(
    stats.readdirCalls.filter(p => p === builtinDir).length,
    1,
    'reloadAll must scan builtinDir only once across multiple views'
  );
  assert.equal(
    stats.readFileCalls.filter(p => p.endsWith('active-all.js')).length,
    1,
    'reloadAll must read active script source only once across multiple views'
  );
  assert.equal(
    stats.readFileCalls.filter(p => p.endsWith('disabled-builtin.js')).length,
    0,
    'reloadAll must never read full source of disabled scripts'
  );
});

test('linux-settings-userscripts.js clears viewer table DOM on closeCodeViewer and cancels pendingDeletes on rerender/pagehide', async () => {
  const {document, MiniElement, MiniText, h} = createTestDomWithH();
  const origCreateElement = document.createElement.bind(document);
  document.createElement = tag => {
    const el = origCreateElement(tag);
    if (el.style && typeof el.style.setProperty !== 'function') {
      el.style.setProperty = (k, v) => { el.style[k] = v; };
    }
    return el;
  };
  Object.defineProperty(MiniElement.prototype, 'firstChild', {
    configurable: true,
    get() {
      return this.childNodes[0] || null;
    },
  });
  MiniElement.prototype.prepend = function prepend(...nodes) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = typeof nodes[i] === 'string' ? new MiniText(nodes[i]) : nodes[i];
      this.insertBefore(node, this.childNodes[0] || null);
    }
  };
  MiniElement.prototype.insertAdjacentElement = function insertAdjacentElement(pos, el) {
    if (pos === 'afterend' && this.parentNode) {
      const idx = this.parentNode.childNodes.indexOf(this);
      this.parentNode.insertBefore(el, this.parentNode.childNodes[idx + 1] || null);
      return el;
    }
    return null;
  };
  const origAppendChild = MiniElement.prototype.appendChild;
  MiniElement.prototype.appendChild = function appendChild(node) {
    if (node && node.nodeType === 11) {
      for (const ch of [...node.childNodes]) {
        origAppendChild.call(this, ch);
      }
      node.childNodes.length = 0;
      return node;
    }
    return origAppendChild.call(this, node);
  };
  document.createDocumentFragment = () => {
    const frag = new MiniElement('#fragment');
    frag.nodeType = 11;
    return frag;
  };
  document.readyState = 'complete';

  // Build minimal Settings DOM shell expected by linux-settings-userscripts.js
  const sidebar = h('div', {class: 'sidebar'}, [h('button', {id: 'btn-tab-about'}, ['About'])]);
  const generalPane = h('div', {id: 'pane-general'}, [
    h('div', {class: 'settings-list'}, []),
    h('button', {class: 'btn-done'}, ['Done']),
  ]);
  const aboutPane = h('div', {id: 'pane-about'}, [h('div', {class: 'settings-list'}, [])]);
  const modalBody = h('div', {class: 'modal-body'}, [generalPane, aboutPane]);
  document.body.appendChild(sidebar);
  document.body.appendChild(modalBody);

  let nextTimerId = 1;
  const activeTimers = new Map();
  const clearedTimers = new Set();
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId++;
    activeTimers.set(id, {fn, ms});
    return id;
  };
  const fakeClearTimeout = id => {
    if (activeTimers.has(id)) {
      activeTimers.delete(id);
      clearedTimers.add(id);
    }
  };

  const sampleState = {
    ok: true,
    enabled: true,
    autoReload: true,
    showDevToolsMenu: false,
    hasAnyEnabledScripts: true,
    dir: '/home/tester/.config/gemini-desktop/userscripts',
    safeMode: {active: false},
    crashGuard: {paused: false},
    cdp: {enabled: false, active: false, restartRequired: false},
    messages: {
      btn_view: 'View',
      btn_delete: 'Delete',
      btn_confirm_delete: 'Confirm delete?',
      btn_open_file: 'Open',
      btn_close: 'Close',
      btn_copy_code: 'Copy code',
      btn_wrap_on: 'Wrap: On',
      btn_wrap_off: 'Wrap: Off',
      btn_reload: 'Reload',
      reload_done: 'Reloaded ($1 view(s)).',
      viewer_lines: '$1 lines',
    },
    scripts: [
      {
        id: 'custom-one.js',
        filename: 'custom-one.js',
        builtin: false,
        name: 'Custom One',
        description: 'Demo script',
        target: 'main',
        enabled: true,
        runtimeStatus: 'active',
        size: 4096,
      },
    ],
  };

  const largeContent = Array.from({length: 200}, (_, i) => `console.log(${i});`).join('\n');
  const winListeners = new Map();
  const settingsWindow = {
    document,
    navigator: {language: 'en-US'},
    localStorage: {getItem: () => null, setItem() {}},
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    settingsApi: {
      getUserscripts: async () => sampleState,
      reloadUserscripts: async () => ({...sampleState, injectedViews: 1}),
      readUserscript: async () => ({ok: true, content: largeContent, size: largeContent.length}),
      getUiZoom: async () => ({zoomFactor: 1, envForced: false}),
      getDefaultModel: async () => ({model: '', knownModels: ['Neon']}),
      getCloseToTray: async () => ({enabled: true}),
      setCloseToTray: async () => ({enabled: true}),
      consumePendingNavigation: async () => null,
      openWhatsNew() {},
      onOpened(cb) { settingsWindow._onOpened = cb; },
    },
  };
  settingsWindow.window = settingsWindow;
  settingsWindow.globalThis = settingsWindow;

  const settingsCode = fs.readFileSync(path.join(__dirname, 'linux-settings-userscripts.js'), 'utf8');
  vm.runInNewContext(settingsCode, settingsWindow);
  await new Promise(r => setImmediate(r));

  // 1. Open code viewer -> table gets 200 line rows; closing clears all table children and metadata
  const customList = document.getElementById('userscripts-list');
  const viewBtn = customList.querySelectorAll('button').find(b => b.textContent === 'View');
  assert.ok(viewBtn, 'View button should render for custom script');
  viewBtn.click();
  await new Promise(r => setImmediate(r));

  const viewerModal = document.getElementById('userscripts-viewer-modal');
  const viewerTable = document.getElementById('userscripts-viewer-table');
  const viewerTitle = document.getElementById('userscripts-viewer-title');
  assert.equal(viewerModal.style.display, 'flex');
  assert.equal(viewerTable.childNodes.length, 200);
  assert.equal(viewerTitle.textContent, 'Custom One');

  const closeBtn = document.getElementById('btn-viewer-close');
  closeBtn.click();
  assert.equal(viewerModal.style.display, 'none');
  assert.equal(viewerTable.childNodes.length, 0, 'closeCodeViewer must empty #userscripts-viewer-table DOM nodes');
  assert.equal(viewerTitle.textContent, '');

  // 2. Click Delete -> arms 3000ms pendingDelete timer; reloading/rerendering list cancels old timer & resets button
  const firstDeleteBtn = customList.querySelectorAll('button').find(b => b.textContent === 'Delete');
  assert.ok(firstDeleteBtn, 'Delete button should render');
  firstDeleteBtn.click();
  assert.equal(firstDeleteBtn.textContent, 'Confirm delete?');
  const deleteTimersBefore = [...activeTimers.entries()].filter(([, t]) => t.ms === 3000);
  assert.equal(deleteTimersBefore.length, 1);
  const oldTimerId = deleteTimersBefore[0][0];

  const reloadBtn = document.getElementById('btn-reload-userscripts');
  reloadBtn.click();
  await new Promise(r => setImmediate(r));

  assert.equal(firstDeleteBtn.isConnected, false, 'old delete button is detached after renderScriptList');
  assert.equal(activeTimers.has(oldTimerId), false, 'rerendering list must cancel stale pendingDeletes timer');
  assert.equal(clearedTimers.has(oldTimerId), true);
  const freshDeleteBtn = customList.querySelectorAll('button').find(b => b.textContent === 'Delete');
  assert.ok(freshDeleteBtn, 'fresh Delete button should be reset to default label after rerender');

  // 3. Re-arm pendingDelete and reopen viewer, then fire pagehide -> cleans up both timer and viewer table
  freshDeleteBtn.click();
  const deleteTimersBeforeUnload = [...activeTimers.entries()].filter(([, t]) => t.ms === 3000);
  assert.equal(deleteTimersBeforeUnload.length, 1);
  customList.querySelectorAll('button').find(b => b.textContent === 'View').click();
  await new Promise(r => setImmediate(r));
  assert.equal(viewerTable.childNodes.length, 200);

  for (const fn of [...(winListeners.get('pagehide') || [])]) fn();
  assert.equal(activeTimers.has(deleteTimersBeforeUnload[0][0]), false, 'pagehide must cancel pendingDeletes timers');
  assert.equal(viewerTable.childNodes.length, 0, 'pagehide must clear viewer table DOM');
});

test('high-risk userscripts eliminate class observer churn, 2s polling, full-chat btw serialization, unbounded blob bytes, and non-blank click scans', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);

  // 1. auto-allow-actions.js: no 'class' in attributeFilter and no 2s setInterval
  {
    const mgr = userscripts._createManagerForTests({
      env,
      builtinDir: realBuiltinDir,
      console: {log() {}, warn() {}, error() {}},
    });
    mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['auto-allow-actions.js']});
    const wc = makeVmWebContents('https://gemini.google.com/app/chat-opt-1');
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
    const {document, h} = createTestDomWithH();
    document.body.appendChild(h('div', {class: 'input-area-container'}, [h('div', {class: 'leading-actions-wrapper'}, [])]));
    const observedOpts = [];
    let intervalCalls = 0;
    class TrackingMO {
      constructor(cb) { this.cb = cb; }
      observe(_target, opts) { observedOpts.push(opts); }
      disconnect() {}
    }
    Object.assign(wc._ctx, {
      document,
      location: {href: 'https://gemini.google.com/app/chat-opt-1', pathname: '/app/chat-opt-1'},
      innerWidth: 1280,
      innerHeight: 800,
      setTimeout,
      clearTimeout,
      setInterval: (...args) => { intervalCalls++; return setInterval(...args); },
      clearInterval,
      MutationObserver: TrackingMO,
      CSSStyleSheet: class { replaceSync() {} },
      getComputedStyle: () => ({display: 'inline-flex', visibility: 'visible', pointerEvents: 'auto', opacity: '1'}),
      localStorage: {getItem: () => null, setItem() {}},
    });
    wc._window.self = wc._window;
    wc._window.top = wc._window;
    await mgr.injectIntoWebContents(wc);
    assert.ok(observedOpts.length >= 1);
    for (const opts of observedOpts) {
      assert.equal(opts.attributeFilter?.includes('class') || false, false, 'auto-allow-actions must not observe class attribute mutations');
    }
    assert.equal(intervalCalls, 0, 'auto-allow-actions must not schedule a 2s polling setInterval');
    wc._window.__geminiUserscripts.cleanupAll();
  }

  // 2. linux-chat-serializer.js tailTurns slices before walking older turns while keeping full turnCount
  {
    const serializerCode = fs.readFileSync(path.join(__dirname, 'linux-chat-serializer.js'), 'utf8');
    const {document, h} = createTestDomWithH();
    let oldTurnWalked = 0;
    for (let i = 1; i <= 20; i++) {
      const uq = h('user-query', {}, [h('p', {}, [`Question ${i}`])]);
      const mr = h('model-response', {}, [h('message-content', {}, [h('p', {}, [`Answer ${i}`])])]);
      const cont = h('div', {class: 'conversation-container'}, [uq, mr]);
      if (i <= 8) {
        const origQsa = cont.querySelectorAll.bind(cont);
        cont.querySelectorAll = sel => {
          oldTurnWalked++;
          return origQsa(sel);
        };
      }
      document.body.appendChild(cont);
    }
    const ctx = {window: {__geminiUserscripts: {}, location: {href: 'https://gemini.google.com/app/c1'}}, document};
    vm.runInNewContext(serializerCode, ctx);
    const conv = ctx.window.__geminiUserscripts.chatSerializer.collectConversation(document, {
      includeThoughts: false,
      tailTurns: 12,
    });
    assert.equal(conv.turnCount, 20, 'tailTurns must preserve full turnCount');
    assert.equal(conv.messages.length, 24, 'tailTurns=12 should serialize only the last 12 turns (24 messages)');
    assert.equal(oldTurnWalked, 0, 'tailTurns must not walk DOM of turns outside the tail window');
    assert.match(conv.messages[0].text, /Question 9/);
    assert.match(conv.messages[conv.messages.length - 1].text, /Answer 20/);
  }

  // 3. mcp-image-preview.js enforces 24 MiB total blobCache byte budget even under 24 count limit
  {
    const mgr = userscripts._createManagerForTests({
      env,
      builtinDir: realBuiltinDir,
      console: {log() {}, warn() {}, error() {}},
    });
    mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['mcp-image-preview.js']});
    const wc = makeVmWebContents('https://gemini.google.com/app/chat-img-bytes');
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
    const {document, h} = createTestDomWithH();
    const chatWin = h('chat-window', {}, [
      h('model-response', {id: 'resp-bytes'}, [
        h('model-response-content', {}, [
          h('div', {class: 'markdown-main-panel'}, ['mcp_img_a.png mcp_img_b.png mcp_img_c.png mcp_img_d.png']),
        ]),
      ]),
    ]);
    document.body.appendChild(chatWin);

    const createdUrls = [];
    const revokedUrls = [];
    const bigPayload = new Uint8Array(9 * 1024 * 1024); // 9 MiB each -> 4 images = 36 MiB > 24 MiB cap
    let seq = 0;
    Object.assign(wc._ctx, {
      document,
      Uint8Array,
      navigator: {language: 'en-US'},
      Blob: class FakeBlob {
        constructor(parts, opts) {
          this.size = parts.reduce((acc, p) => acc + (p?.byteLength || p?.length || 0), 0);
          this.type = opts?.type || '';
        }
      },
      URL: {
        createObjectURL: () => {
          const u = `blob:test/${++seq}`;
          createdUrls.push(u);
          return u;
        },
        revokeObjectURL: u => revokedUrls.push(u),
      },
      location: {href: 'https://gemini.google.com/app/chat-img-bytes', pathname: '/app/chat-img-bytes'},
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      MutationObserver: class { observe() {} disconnect() {} },
      localStorage: {getItem: () => null, setItem() {}, removeItem() {}},
      geminiLinuxMcpImages: {
        list: async () => ({
          ok: true,
          images: ['mcp_img_a.png', 'mcp_img_b.png', 'mcp_img_c.png', 'mcp_img_d.png'].map(fileName => ({
            fileName,
            server: 'plot',
            tool: 'render',
            size: bigPayload.byteLength,
          })),
        }),
        read: async fileName => ({ok: true, fileName, mimeType: 'image/png', bytes: bigPayload}),
      },
    });
    wc._window.self = wc._window;
    wc._window.top = wc._window;
    await mgr.injectIntoWebContents(wc);
    await new Promise(r => setTimeout(r, 650));
    assert.equal(createdUrls.length, 4, 'all 4 large images should be fetched');
    assert.ok(revokedUrls.length >= 2, `expected at least 2 oldest 9 MiB blobs evicted under 24 MiB cap, got ${revokedUrls.length}`);
    wc._window.__geminiUserscripts.cleanupAll();
  }

  // 4. default-model.js short-circuits document clicks on non-blank chats without layout/selector scans
  {
    const mgr = userscripts._createManagerForTests({
      env,
      builtinDir: realBuiltinDir,
      console: {log() {}, warn() {}, error() {}},
    });
    mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['default-model.js']});
    const wc = makeVmWebContents('https://gemini.google.com/app/chat-populated');
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
    const {document, h} = createTestDomWithH();
    const conv = h('div', {class: 'conversation-container'}, [h('user-query', {}, ['hi'])]);
    const switcherBtn = h('button', {}, ['Flash']);
    const switcher = h('bard-mode-switcher', {}, [switcherBtn]);
    document.body.appendChild(conv);
    document.body.appendChild(h('input-container', {}, [switcher]));

    let switcherQueries = 0;
    const origQsa = document.querySelectorAll.bind(document);
    document.querySelectorAll = sel => {
      if (String(sel).includes('bard-mode-switcher')) switcherQueries++;
      return origQsa(sel);
    };

    Object.assign(wc._ctx, {
      document,
      location: {href: 'https://gemini.google.com/app/chat-populated', pathname: '/app/chat-populated'},
      setTimeout,
      clearTimeout,
      MutationObserver: class { observe() {} disconnect() {} },
      getComputedStyle: () => ({display: 'block', visibility: 'visible', opacity: '1'}),
      geminiLinuxModel: {get: async () => ({model: 'Neon'}), reportKnown() {}, onChanged: () => () => {}},
    });
    wc._window.self = wc._window;
    wc._window.top = wc._window;
    await mgr.injectIntoWebContents(wc);
    await new Promise(r => setTimeout(r, 30));

    switcherQueries = 0;
    for (const fn of [...(document._listeners.get('click') || [])]) {
      fn({target: switcherBtn});
    }
    assert.equal(switcherQueries, 0, 'non-blank chat click must early-return without querying model switcher');
    wc._window.__geminiUserscripts.cleanupAll();
  }

  // 5. chat-folders.js updates toast slot locally without rebuilding sidebar list DOM
  {
    const mgr = userscripts._createManagerForTests({
      env,
      builtinDir: realBuiltinDir,
      console: {log() {}, warn() {}, error() {}},
    });
    mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['chat-folders.js']});
    const wc = makeVmWebContents('https://gemini.google.com/app/chat-toast-1');
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });
    const {document, h} = createTestDomWithH();
    const chatsSec = h('expandable-section', {'data-test-id': 'chats-expandable-section'}, []);
    const sidenavContent = h('side-navigation-content', {}, [chatsSec]);
    document.body.appendChild(h('bard-sidenav', {}, [sidenavContent]));

    const bigBody = 'M'.repeat(4096);
    let memoryFetchCount = 0;
    Object.assign(wc._ctx, {
      document,
      Node: {ELEMENT_NODE: 1, TEXT_NODE: 3},
      addEventListener() {},
      removeEventListener() {},
      navigator: {language: 'en-US'},
      location: {href: 'https://gemini.google.com/app/chat-toast-1', pathname: '/app/chat-toast-1'},
      navigation: {addEventListener() {}, removeEventListener() {}},
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      MutationObserver: class { observe() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      getComputedStyle: () => ({display: 'block', visibility: 'visible', backgroundColor: 'rgb(255,255,255)'}),
      matchMedia: () => ({matches: false, addEventListener() {}, removeEventListener() {}}),
      localStorage: {getItem: () => null, setItem() {}, removeItem() {}},
      geminiLinuxFolders: {
        getState: async () => ({
          ok: true,
          mounted: ['/work/demo'],
          byChat: {},
          prefs: {
            pinnedLocal: [],
            hiddenLocal: [],
            collapsed: {},
            aliases: {},
            virtualFolders: [{id: 'vf1', name: 'Demo Group', chatIds: ['chat-toast-1']}],
            chatIndex: {},
          },
        }),
        saveState: async () => ({ok: true}),
        syncChatIndex() {},
        prepareDraftFolder: async () => ({ok: false, error: 'demo toast error'}),
        getPendingDraftVirtualGroup: async () => ({ok: true, groupId: ''}),
        getMemoryState: async () => {
          memoryFetchCount++;
          return {
            ok: true,
            autoInjectOnFirstMessage: true,
            global: {
              scopeKey: 'global',
              entries: [{id: 'g1', title: 'Global Pref', description: '', content: `First line summary\n${bigBody}`}],
            },
            scopes: {},
            scopeMeta: {},
          };
        },
        onChanged: () => () => {},
      },
    });
    wc._window.self = wc._window;
    wc._window.top = wc._window;
    await mgr.injectIntoWebContents(wc, {pageLoad: true});
    await new Promise(r => setTimeout(r, 80));

    const root = document.getElementById('gdu-chat-folders-root');
    const listSlot = root?.querySelector('.gcf-list-slot');
    const toastSlot = root?.querySelector('.gcf-toast-slot');
    assert.ok(listSlot && toastSlot, 'chat-folders root slots should mount');
    const firstListChildBefore = listSlot.childNodes[0];
    assert.ok(firstListChildBefore, 'sidebar list should render');

    // Triggering toast via local folder new-chat button updates toastSlot locally without rebuilding listSlot
    const localNewBtn = root.querySelector('.gcf-folder-row .gcf-row-actions .gcf-icon-btn.gcf-accent');
    assert.ok(localNewBtn, 'local folder new-chat button should exist');
    localNewBtn.click();
    await new Promise(r => setTimeout(r, 30));
    assert.ok(toastSlot.textContent.includes('demo toast error'), 'toast should render in toastSlot');
    assert.equal(listSlot.childNodes[0], firstListChildBefore, 'showing toast must not rebuild listSlotEl DOM');

    // Opening memory modal lazy-fetches full content on demand
    const fetchesBeforeModal = memoryFetchCount;
    const memBtn = root.querySelector('.gcf-folder-row .gcf-row-actions .gcf-icon-btn');
    assert.ok(memBtn, 'memory modal trigger button should exist');
    memBtn.click();
    await new Promise(r => setTimeout(r, 30));
    assert.ok(memoryFetchCount > fetchesBeforeModal, 'opening memory modal should lazy-refresh full memory bodies');
    wc._window.__geminiUserscripts.cleanupAll();
  }
});

test('built-in wrap-code-blocks.js wraps markdown/text by default, toggles per block, handles streaming/minichat, and cleans up', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']});
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');

  function setupWrapEnv(url, opts = {}) {
    const {env} = makeTempEnv(t);
    const mgr = userscripts._createManagerForTests({
      env,
      builtinDir: realBuiltinDir,
      electron: {app: {getLocale: () => opts.locale || 'zh_CN'}},
      console: {log() {}, warn() {}, error() {}},
    });
    mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['wrap-code-blocks.js']});

    const wc = makeVmWebContents(url);
    t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

    const {document, MiniElement, MiniText} = createMiniDomStub();
    document.createElementNS = (_ns, tag) => new MiniElement(tag);
    const h = (tag, attrs = {}, children = []) => {
      const el = new MiniElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') el.className = v;
        else if (k === 'id') el.id = v;
        else el.setAttribute(k, v);
      }
      for (const c of children) {
        el.appendChild(typeof c === 'string' ? new MiniText(c) : c);
      }
      return el;
    };

    const makeCodeBlock = ({headerLabel, dataLang, codeClass, text = 'line', omitHeader = false, omitButtons = false} = {}) => {
      const codeAttrs = {class: codeClass || 'code-container formatted'};
      if (dataLang) codeAttrs['data-code-language'] = dataLang;
      const codeEl = h('code', codeAttrs, [text]);
      const preEl = h('pre', {}, [codeEl]);
      const containerChildren = [];
      if (!omitHeader) {
        const decoChildren = [];
        if (headerLabel !== undefined) decoChildren.push(h('span', {}, [headerLabel]));
        if (!omitButtons) {
          decoChildren.push(h('div', {class: 'buttons'}, [
            h('gem-icon-button', {class: 'download-button'}, [h('button', {'aria-label': '下载代码'})]),
            h('gem-icon-button', {class: 'copy-button'}, [h('button', {'aria-label': '复制代码'})]),
          ]));
        }
        containerChildren.push(h('div', {class: 'code-block-decoration'}, decoChildren));
      }
      containerChildren.push(preEl);
      return h('code-block', {}, [h('div', {class: 'code-block'}, containerChildren)]);
    };

    const observers = [];
    class FakeMutationObserver {
      constructor(cb) {
        this.cb = cb;
        this.target = null;
        this.disconnected = false;
        observers.push(this);
      }
      observe(target) {
        this.target = target;
        this.disconnected = false;
      }
      disconnect() {
        this.disconnected = true;
      }
    }

    function emitMutation(record) {
      for (const obs of observers) {
        if (!obs.disconnected) obs.cb([record]);
      }
    }

    const winListeners = new Map();
    let resetMiniChatCb = null;
    let unsubResetCalls = 0;
    const geminiNative = opts.withMiniChatHooks
      ? {
          onResetMiniChat(cb) {
            resetMiniChatCb = cb;
            return () => { unsubResetCalls++; };
          },
        }
      : undefined;

    Object.assign(wc._ctx, {
      document,
      MutationObserver: FakeMutationObserver,
      geminiNative,
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn);
      },
    });
    wc._ctx.window = wc._ctx;

    return {
      mgr,
      wc,
      document,
      h,
      makeCodeBlock,
      observers,
      emitMutation,
      winListeners,
      triggerResetMiniChat: () => resetMiniChatCb?.(),
      getUnsubResetCalls: () => unsubResetCalls,
    };
  }

  // 1. Language-aware default wrap + button placement + per-block toggle
  {
    const env = setupWrapEnv('https://gemini.google.com/app/wrap-test', {locale: 'zh_CN'});
    const mdBlock = env.makeCodeBlock({headerLabel: 'Markdown', dataLang: 'markdown', codeClass: 'code-container language-markdown'});
    const txtClassBlock = env.makeCodeBlock({headerLabel: 'Text', codeClass: 'code-container language-plaintext'});
    const headerOnlyTextBlock = env.makeCodeBlock({headerLabel: 'Plain Text', codeClass: 'code-container'});
    const zhPlainBlock = env.makeCodeBlock({headerLabel: '纯文本', codeClass: 'code-container'});
    const pyBlock = env.makeCodeBlock({headerLabel: 'Python', dataLang: 'python', codeClass: 'code-container language-python'});
    const genericBlock = env.makeCodeBlock({headerLabel: 'Code', codeClass: 'code-container'});

    for (const b of [mdBlock, txtClassBlock, headerOnlyTextBlock, zhPlainBlock, pyBlock, genericBlock]) {
      env.document.body.appendChild(b);
    }

    await env.mgr.injectIntoWebContents(env.wc);

    assert.equal(mdBlock.getAttribute('data-gdu-code-wrap'), 'on');
    assert.equal(txtClassBlock.getAttribute('data-gdu-code-wrap'), 'on');
    assert.equal(headerOnlyTextBlock.getAttribute('data-gdu-code-wrap'), 'on');
    assert.equal(zhPlainBlock.getAttribute('data-gdu-code-wrap'), 'on');
    assert.equal(pyBlock.getAttribute('data-gdu-code-wrap'), 'off');
    assert.equal(genericBlock.getAttribute('data-gdu-code-wrap'), 'off');

    const mdButtons = mdBlock.querySelector('.buttons');
    const mdWrapBtn = mdBlock.querySelector('button[data-gdu-code-wrap-btn="1"]');
    assert.ok(mdWrapBtn, 'markdown block should have wrap toggle button');
    assert.equal(mdButtons.children[0], mdWrapBtn, 'wrap button should be inserted before native buttons');
    assert.equal(mdWrapBtn.getAttribute('aria-pressed'), 'true');
    assert.match(mdWrapBtn.getAttribute('title'), /已开启/);
    assert.equal(mdBlock.querySelector('.code-block-decoration span').textContent, 'Markdown');

    const pyWrapBtn = pyBlock.querySelector('button[data-gdu-code-wrap-btn="1"]');
    assert.ok(pyWrapBtn, 'python block should also have wrap toggle button');
    assert.equal(pyWrapBtn.getAttribute('aria-pressed'), 'false');
    assert.match(pyWrapBtn.getAttribute('title'), /已关闭/);

    let stopped = false;
    let prevented = false;
    mdWrapBtn.dispatchEvent({
      type: 'click',
      target: mdWrapBtn,
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
    });
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(mdBlock.getAttribute('data-gdu-code-wrap'), 'off');
    assert.equal(mdBlock.getAttribute('data-gdu-code-wrap-manual'), '1');
    assert.equal(mdWrapBtn.getAttribute('aria-pressed'), 'false');

    pyWrapBtn.click();
    assert.equal(pyBlock.getAttribute('data-gdu-code-wrap'), 'on');
    assert.equal(pyBlock.getAttribute('data-gdu-code-wrap-manual'), '1');
    assert.equal(pyWrapBtn.getAttribute('aria-pressed'), 'true');
  }

  // 2. Streaming code block hydration + preserving manual toggle across streaming updates
  {
    const env = setupWrapEnv('https://gemini.google.com/app/wrap-stream', {locale: 'en'});
    await env.mgr.injectIntoWebContents(env.wc);

    const streamingBlock = env.makeCodeBlock({omitHeader: true, codeClass: 'code-container'});
    env.document.body.appendChild(streamingBlock);
    env.emitMutation({type: 'childList', target: env.document.body, addedNodes: [streamingBlock]});
    t.mock.timers.tick(50);

    assert.equal(streamingBlock.getAttribute('data-gdu-code-wrap'), 'off');
    assert.equal(streamingBlock.querySelector('button[data-gdu-code-wrap-btn="1"]'), null);

    const inner = streamingBlock.querySelector('.code-block');
    const deco = env.h('div', {class: 'code-block-decoration'}, [
      env.h('span', {}, ['Markdown']),
      env.h('div', {class: 'buttons'}, [
        env.h('gem-icon-button', {class: 'copy-button'}, [env.h('button', {'aria-label': 'Copy'})]),
      ]),
    ]);
    inner.insertBefore(deco, inner.firstChild);
    streamingBlock.querySelector('code').setAttribute('data-code-language', 'markdown');
    env.emitMutation({type: 'childList', target: inner, addedNodes: [deco]});
    t.mock.timers.tick(50);

    assert.equal(streamingBlock.getAttribute('data-gdu-code-wrap'), 'on');
    const btn = streamingBlock.querySelector('button[data-gdu-code-wrap-btn="1"]');
    assert.ok(btn, 'toggle button should mount once decoration arrives');
    assert.match(btn.getAttribute('title'), /Word wrap: On/);

    btn.click();
    assert.equal(streamingBlock.getAttribute('data-gdu-code-wrap'), 'off');

    const chunk = env.h('span', {class: 'hljs-bullet'}, ['- item']);
    streamingBlock.querySelector('code').appendChild(chunk);
    env.emitMutation({type: 'childList', target: streamingBlock.querySelector('code'), addedNodes: [chunk]});
    t.mock.timers.tick(50);

    assert.equal(streamingBlock.getAttribute('data-gdu-code-wrap'), 'off', 'manual toggle must persist across streaming mutations');
    assert.equal(btn.getAttribute('aria-pressed'), 'false');
  }

  // 3. Mini Chat reset hook + full cleanup
  {
    const env = setupWrapEnv('https://gemini.google.com/minichat', {locale: 'zh_TW', withMiniChatHooks: true});
    await env.mgr.injectIntoWebContents(env.wc, {surface: 'minichat'});

    const miniMd = env.makeCodeBlock({headerLabel: 'Markdown', dataLang: 'markdown'});
    env.document.body.appendChild(miniMd);
    env.triggerResetMiniChat();
    t.mock.timers.tick(50);

    assert.equal(miniMd.getAttribute('data-gdu-code-wrap'), 'on');
    const miniBtn = miniMd.querySelector('button[data-gdu-code-wrap-btn="1"]');
    assert.ok(miniBtn);
    assert.match(miniBtn.getAttribute('title'), /已開啟/);
    assert.ok(env.document.head.querySelector('style[data-gemini-userscript="wrap-code-blocks.js"]'));

    env.wc._window.__geminiUserscripts.cleanupAll();
    assert.equal(env.document.querySelectorAll('button[data-gdu-code-wrap-btn="1"]').length, 0);
    assert.equal(miniMd.getAttribute('data-gdu-code-wrap'), null);
    assert.equal(miniMd.getAttribute('data-gdu-code-wrap-manual'), null);
    assert.equal(env.document.head.querySelector('style[data-gemini-userscript="wrap-code-blocks.js"]'), null);
    assert.ok(env.observers.every(o => o.disconnected));
    assert.equal(env.winListeners.get('popstate')?.size || 0, 0);
    assert.equal(env.getUnsubResetCalls(), 1);
  }
});

test('built-in file-mention.js lists local MCP servers on @mcp even without attached folders and inserts @mcp:<name>', async t => {
  const realBuiltinDir = path.join(__dirname, '..', 'userscripts');
  const {env} = makeTempEnv(t);
  const mgr = userscripts._createManagerForTests({
    env,
    builtinDir: realBuiltinDir,
    electron: {app: {getLocale: () => 'zh_CN'}},
    console: {log() {}, warn() {}, error() {}},
  });
  mgr.saveConfig({enabled: false, autoReload: false, enabledBuiltins: ['file-mention.js']});

  const wc = makeVmWebContents('https://gemini.google.com/app/chat-mcp-1');
  t.after(() => { try { wc._window.__geminiUserscripts?.cleanupAll?.(); } catch {} });

  const {document, MiniElement, MiniText, h} = createTestDomWithH();
  document.createElementNS = (_ns, tag) => new MiniElement(tag);
  class FakeNode {}
  FakeNode.ELEMENT_NODE = 1;
  FakeNode.TEXT_NODE = 3;
  Object.setPrototypeOf(MiniElement.prototype, FakeNode.prototype);
  Object.setPrototypeOf(MiniText.prototype, FakeNode.prototype);

  const caretNode = new MiniText('用 @mcp:obs');
  caretNode.isConnected = true;
  const editor = h('div', {class: 'ql-editor', contenteditable: 'true'}, [caretNode]);
  editor.focus = () => { document.activeElement = editor; };
  editor.getBoundingClientRect = () => ({left: 100, top: 300, bottom: 320, width: 300, height: 24});
  document.body.appendChild(h('rich-textarea', {}, [editor]));
  document.activeElement = editor;

  let activeRange = {
    startContainer: caretNode,
    startOffset: caretNode.textContent.length,
    getClientRects: () => [{left: 100, top: 300, bottom: 320, width: 10, height: 20}],
  };
  let insertedTexts = [];
  document.createRange = () => ({
    start: 0,
    end: 0,
    setStart(_n, s) { this.start = s; },
    setEnd(_n, e) { this.end = e; },
    collapse() {},
    deleteContents() {},
    insertNode() {},
  });
  document.execCommand = (cmd, _ui, val) => {
    if (cmd === 'insertText') {
      insertedTexts.push(val);
      return true;
    }
    return false;
  };

  Object.assign(wc._ctx, {
    document,
    Node: FakeNode,
    location: {href: 'https://gemini.google.com/app/chat-mcp-1', pathname: '/app/chat-mcp-1'},
    innerWidth: 1280,
    innerHeight: 800,
    setTimeout,
    clearTimeout,
    getSelection: () => ({
      isCollapsed: true,
      rangeCount: 1,
      getRangeAt: () => activeRange,
      removeAllRanges() {},
      addRange() {},
    }),
    localStorage: {getItem: () => null, setItem() {}},
    geminiLinuxFiles: {
      async search({query}) {
        if (/^mcp/i.test(query)) {
          return {
            ok: true,
            mode: 'mcp',
            scope: 'mcp',
            folders: [],
            mcpCount: 2,
            files: [
              {name: 'obscura', relPath: 'mcp:obscura', absPath: 'mcp:obscura', detail: 'stdio · obscura mcp --stealth --slim', type: 'mcp', isDir: false},
              {name: 'memory', relPath: 'mcp:memory', absPath: 'mcp:memory', detail: 'built-in · cross-session memory', type: 'mcp', builtin: true, isDir: false},
            ],
          };
        }
        return {ok: true, mode: 'files', scope: 'none', folders: [], mcpCount: 2, files: []};
      },
    },
  });

  await mgr.injectIntoWebContents(wc);
  for (const fn of [...(document._listeners.get('input') || [])]) fn({target: editor});
  await new Promise(r => setTimeout(r, 30));

  const popup = document.getElementById('gdu-file-mention-popup');
  assert.equal(popup.style.display, 'flex', '@mcp:obs should open popup even with 0 attached folders');
  const titleEl = popup.querySelector('.gdu-fm-title');
  assert.match(titleEl.textContent, /MCP/);
  const rows = popup.querySelectorAll('.gdu-fm-item');
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /obscura/);
  assert.match(rows[0].textContent, /stdio · obscura mcp --stealth --slim/);

  // Press Enter -> inserts "@mcp:obscura "
  for (const fn of [...(document._listeners.get('keydown') || [])]) {
    fn({key: 'Enter', preventDefault() {}, stopImmediatePropagation() {}});
  }
  assert.deepEqual(insertedTexts, ['@mcp:obscura ']);
  assert.equal(popup.style.display, 'none');
});
