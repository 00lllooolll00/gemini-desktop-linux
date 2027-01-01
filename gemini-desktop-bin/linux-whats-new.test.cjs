// SPDX-License-Identifier: MIT
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const wn = require('./linux-whats-new.cjs');

test('shouldAutoShow handles welcome, upgrade, seen, env, and CLI disable flags', () => {
  assert.equal(wn.shouldAutoShow({currentVersion: '1.28.7', state: {}, env: {}, argv: []}), 'welcome');
  assert.equal(wn.shouldAutoShow({currentVersion: '1.28.7', state: {lastSeenVersion: '1.27.8'}, env: {}, argv: []}), 'upgrade');
  assert.equal(wn.shouldAutoShow({currentVersion: '1.28.7', state: {lastSeenVersion: '1.28.7'}, env: {}, argv: []}), null);
  assert.equal(wn.shouldAutoShow({currentVersion: 'v1.28.7-2', state: {lastSeenVersion: 'v1.28.7-1'}, env: {}, argv: []}), 'upgrade');
  assert.equal(wn.shouldAutoShow({currentVersion: 'v1.28.7-2', state: {lastSeenVersion: '1.28.7'}, env: {}, argv: []}), 'upgrade');
  assert.equal(wn.shouldAutoShow({currentVersion: 'v1.28.7-2', state: {lastSeenVersion: 'v1.28.7-2'}, env: {}, argv: []}), null);
  assert.equal(wn.shouldAutoShow({currentVersion: '1.28.7', state: {}, env: {GEMINI_DISABLE_WHATS_NEW: '1'}, argv: []}), null);
  assert.equal(wn.shouldAutoShow({currentVersion: '1.28.7', state: {lastSeenVersion: '1.27.8'}, env: {}, argv: ['--no-whats-new']}), null);
  assert.equal(wn.shouldAutoShow({currentVersion: '0.0.0', state: {}, env: {}, argv: []}), null);
});

test('readState and writeState persist atomically in isolated directory', () => {
  const dir = path.join(path.resolve(__dirname, '..'), '.tmp', `wn-test-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dir, {recursive: true});
  try {
    const file = wn.defaultStateFile(dir);
    assert.deepEqual(wn.readState(file), {});
    assert.equal(wn.writeState(file, {lastSeenVersion: '1.28.7', dismissedAt: '2026-12-23T00:00:00Z'}), true);
    assert.deepEqual(wn.readState(file), {lastSeenVersion: '1.28.7', dismissedAt: '2026-12-23T00:00:00Z'});
    assert.equal(wn.writeState(file, {lastSeenVersion: 'v1.28.7-1', dismissedAt: '2026-12-24T00:00:00Z'}), true);
    assert.deepEqual(wn.readState(file), {lastSeenVersion: 'v1.28.7-1', dismissedAt: '2026-12-24T00:00:00Z'});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('readState defaults to defaultStateFile so seen versions do not auto-show again', () => {
  const xdg = path.join(path.resolve(__dirname, '..'), '.tmp', `wn-xdg-${process.pid}-${Date.now()}`);
  fs.mkdirSync(xdg, {recursive: true});
  const savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
  try {
    assert.deepEqual(wn.readState(), {});
    assert.equal(wn.writeState(wn.defaultStateFile(), {lastSeenVersion: 'v1.28.7-3', dismissedAt: '2026-12-28T00:00:00Z'}), true);
    const state = wn.readState();
    assert.equal(state.lastSeenVersion, 'v1.28.7-3');
    assert.equal(wn.shouldAutoShow({currentVersion: 'v1.28.7-3', state, env: {}, argv: []}), null);
    assert.equal(wn.shouldAutoShow({currentVersion: 'v1.28.7-4', state, env: {}, argv: []}), 'upgrade');
  } finally {
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    fs.rmSync(xdg, {recursive: true, force: true});
  }
});

test('isAllowedExternalUrl restricts links to the project repository over https', () => {
  assert.equal(wn.isAllowedExternalUrl('https://github.com/00lllooolll00/gemini-desktop-linux'), true);
  assert.equal(wn.isAllowedExternalUrl('https://github.com/00lllooolll00/gemini-desktop-linux/releases'), true);
  assert.equal(wn.isAllowedExternalUrl('https://github.com/00lllooolll00/gemini-desktop-linux-evil'), false);
  assert.equal(wn.isAllowedExternalUrl('http://github.com/00lllooolll00/gemini-desktop-linux/releases'), false);
  assert.equal(wn.isAllowedExternalUrl('javascript:alert(1)'), false);
  assert.equal(wn.isAllowedExternalUrl('https://user:pass@github.com/00lllooolll00/gemini-desktop-linux'), false);
});

test('sanitizeNavTarget allows only known tabs and safe element IDs', () => {
  assert.deepEqual(wn.sanitizeNavTarget({tab: 'tasks', elementId: 'computer-use-setting-item'}), {
    tab: 'tasks',
    elementId: 'computer-use-setting-item',
  });
  assert.deepEqual(wn.sanitizeNavTarget({tab: 'privacy', elementId: 'bad selector!'}), {tab: 'privacy'});
  assert.equal(wn.sanitizeNavTarget({tab: 'unknown'}), null);
  assert.equal(wn.sanitizeNavTarget(null), null);
});

test('buildLocalizedPayload localizes release-notes.json for zh_CN, zh_TW, and en', () => {
  const data = wn.loadReleaseNotes();
  const zh = wn.buildLocalizedPayload({notesData: data, currentVersion: '1.31.1', locale: 'zh_CN', mode: 'upgrade'});
  const tw = wn.buildLocalizedPayload({notesData: data, currentVersion: '1.31.1', locale: 'zh_TW', mode: 'welcome'});
  const en = wn.buildLocalizedPayload({notesData: data, currentVersion: '1.31.1', locale: 'en_US', mode: 'manual'});

  assert.equal(zh.locale, 'zh_CN');
  assert.equal(zh.mode, 'upgrade');
  assert.equal(zh.currentRelease.tag, 'v1.31.1-1');
  assert.equal(wn.resolveCurrentReleaseKey(data, '1.31.1'), 'v1.31.1-1');
  assert.match(zh.labels.dialog_title_upgrade, /已更新/);
  assert.equal(zh.labels.tab_whats_new, '本次更新');
  assert.equal(zh.labels.tab_guide, 'Linux 专属功能');
  assert.equal(zh.labels.tab_changelog, '历史更新');
  assert.ok(zh.guide.length >= 4);

  assert.equal(tw.locale, 'zh_TW');
  assert.equal(tw.mode, 'welcome');
  assert.match(tw.labels.dialog_title_welcome, /歡迎/);
  assert.equal(tw.labels.tab_guide, 'Linux 專屬功能');
  assert.equal(tw.labels.tab_changelog, '歷史更新');

  assert.equal(en.locale, 'en');
  assert.equal(en.mode, 'manual');
  assert.match(en.labels.dialog_title_manual, /What's New/);
  assert.equal(en.labels.tab_whats_new, "What's New");
  assert.equal(en.labels.tab_guide, 'Linux Features');
  assert.equal(en.labels.tab_changelog, 'Update History');
  assert.equal(en.releasesUrl, 'https://github.com/00lllooolll00/gemini-desktop-linux/releases');
});

test('maybeAutoShow latches autoTriggeredThisSession when current version is already seen', t => {
  const xdg = path.join(path.resolve(__dirname, '..'), '.tmp', `wn-latch-${process.pid}-${Date.now()}`);
  fs.mkdirSync(xdg, {recursive: true});
  const savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
  const origReadFileSync = fs.readFileSync;
  t.after(() => {
    fs.readFileSync = origReadFileSync;
    wn.stop();
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    fs.rmSync(xdg, {recursive: true, force: true});
  });

  wn.stop();
  const curKey = wn.resolveCurrentReleaseKey();
  assert.equal(wn.writeState(wn.defaultStateFile(), {
    lastSeenVersion: curKey,
    dismissedAt: '2026-12-29T00:00:00Z',
  }), true);

  let notesReads = 0;
  let stateReads = 0;
  fs.readFileSync = function spyReadFileSync(filePath, ...rest) {
    const p = String(filePath || '');
    if (p.endsWith('release-notes.json')) notesReads += 1;
    if (p.endsWith('whats-new.json')) stateReads += 1;
    return origReadFileSync.call(this, filePath, ...rest);
  };

  const fakeWin = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    contentView: {children: []},
  };

  // First check reads release-notes.json and whats-new.json once, sees !mode, and latches session flag
  wn.maybeAutoShow(fakeWin);
  assert.equal(notesReads, 1);
  assert.equal(stateReads, 1);

  // Subsequent SPA chat switches must not re-read release-notes.json or whats-new.json
  for (let i = 0; i < 20; i++) {
    wn.maybeAutoShow(fakeWin);
  }
  assert.equal(notesReads, 1, 'release-notes.json must not be re-read after seen version latch');
  assert.equal(stateReads, 1, 'whats-new.json must not be re-read after seen version latch');
});

test('trackMainWindow unbinds window/view listeners and restores addChildView once autoTriggeredThisSession latches', t => {
  const EventEmitter = require('node:events');
  const xdg = path.join(path.resolve(__dirname, '..'), '.tmp', `wn-unbind-${process.pid}-${Date.now()}`);
  fs.mkdirSync(xdg, {recursive: true});
  const savedXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
  t.after(() => {
    wn.stop();
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    fs.rmSync(xdg, {recursive: true, force: true});
  });

  wn.stop();
  const curKey = wn.resolveCurrentReleaseKey();
  assert.equal(wn.writeState(wn.defaultStateFile(), {
    lastSeenVersion: curKey,
    dismissedAt: '2026-12-29T00:00:00Z',
  }), true);

  const wc = new EventEmitter();
  wc.isDestroyed = () => false;
  wc.getURL = () => 'https://gemini.google.com/app';

  const origAddChildView = function origAdd(v) { this.children.push(v); };
  const win = new EventEmitter();
  win.isDestroyed = () => false;
  win.isVisible = () => true;
  win.isMinimized = () => false;
  win.contentView = {
    children: [{webContents: wc}],
    addChildView: origAddChildView,
  };

  wn.trackMainWindow(win);
  assert.equal(win.listenerCount('show'), 0, 'show listener must be unbound once latched');
  assert.equal(wc.listenerCount('did-finish-load'), 0, 'did-finish-load listener must be unbound once latched');
  assert.equal(wc.listenerCount('did-navigate-in-page'), 0, 'did-navigate-in-page listener must be unbound once latched');
  assert.equal(win.contentView.addChildView, origAddChildView, 'addChildView wrapper must be restored once latched');
  assert.equal(win.contentView.__linuxWhatsNewWrapped, undefined);

  // Calling trackMainWindow again while latched must be a complete no-op
  wn.trackMainWindow(win);
  assert.equal(win.listenerCount('show'), 0);
  assert.equal(win.contentView.addChildView, origAddChildView);
});

test('focusWebContentsIfWindowFocused skips unfocused, hidden, minimized, or already-focused targets', () => {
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

  const unfocusedWc = makeWc();
  assert.equal(wn.focusWebContentsIfWindowFocused(makeWin({isFocused: () => false}), unfocusedWc), false);
  assert.equal(unfocusedWc.focusCalls, 0);

  const hiddenWc = makeWc();
  assert.equal(wn.focusWebContentsIfWindowFocused(makeWin({isVisible: () => false}), hiddenWc), false);
  assert.equal(hiddenWc.focusCalls, 0);

  const minimizedWc = makeWc();
  assert.equal(wn.focusWebContentsIfWindowFocused(makeWin({isMinimized: () => true}), minimizedWc), false);
  assert.equal(minimizedWc.focusCalls, 0);

  const alreadyFocusedWc = makeWc({isFocused: () => true});
  assert.equal(wn.focusWebContentsIfWindowFocused(makeWin(), alreadyFocusedWc), false);
  assert.equal(alreadyFocusedWc.focusCalls, 0);

  const validWc = makeWc();
  assert.equal(wn.focusWebContentsIfWindowFocused(makeWin(), validWc), true);
  assert.equal(validWc.focusCalls, 1);
});
