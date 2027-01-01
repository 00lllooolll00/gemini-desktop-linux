// SPDX-License-Identifier: MIT
'use strict';

const defaultCrypto = require('node:crypto');
const defaultFs = require('node:fs');
const defaultOs = require('node:os');
const defaultPath = require('node:path');
const {spawn: defaultSpawn} = require('node:child_process');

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
const FILE_SEARCH_MAX_CACHED_ROOTS = 10;
const FILE_QUERY_LINE_SUFFIX_RE = /^(.+?)(:\d*(?:[-:]\d*)?|#L?\d*(?:-L?\d*)?)$/i;

// --- Local MCP Image Preview Bridge constants ---

const MCP_IMAGE_NAME_RE = /^[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif)$/i;
const MCP_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const MCP_IMAGE_DEFAULT_LIMIT = 40;
const MCP_IMAGE_MAX_LIMIT = 100;

// --- Draft Folder & Chat Folders constants ---

const PENDING_DRAFT_FOLDER_TTL_MS = 20_000;
const PENDING_VIRTUAL_GROUP_TTL_MS = 10 * 60_000;
const CHAT_FOLDERS_VERSION = 1;
const MAX_VIRTUAL_FOLDERS = 100;
const MAX_VIRTUAL_FOLDER_CHATS = 500;
const MAX_CHAT_INDEX_ENTRIES = 1200;
const MAX_FOLDER_ALIAS_LEN = 80;
const MAX_CHAT_TITLE_LEN = 200;
const SAFE_CHAT_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

function createWorkspaceManager(deps = {}) {
  const crypto = deps.crypto || defaultCrypto;
  const fs = deps.fs || defaultFs;
  const os = deps.os || defaultOs;
  const path = deps.path || defaultPath;
  const spawn = deps.spawn || defaultSpawn;
  const webContents = deps.webContents || deps.electron?.webContents || null;
  const shell = deps.shell || deps.electron?.shell || null;

  const dataDir = typeof deps.dataDir === 'function'
    ? deps.dataDir
    : () => path.join((process.env.XDG_DATA_HOME || '').trim() || path.join(os.homedir(), '.local', 'share'), 'gemini-desktop');

  const chatFoldersConfigFile = typeof deps.chatFoldersConfigFile === 'function'
    ? deps.chatFoldersConfigFile
    : () => path.join((process.env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config'), 'gemini-desktop', 'chat-folders.json');

  const configDir = typeof deps.configDir === 'function'
    ? deps.configDir
    : () => path.dirname(chatFoldersConfigFile());

  const antigravityMcpConfigFile = typeof deps.antigravityMcpConfigFile === 'function'
    ? deps.antigravityMcpConfigFile
    : () => path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');

  const getCachedAuth = typeof deps.getCachedAuth === 'function'
    ? deps.getCachedAuth
    : () => null;

  const findExecutableOnPath = typeof deps.findExecutableOnPath === 'function'
    ? deps.findExecutableOnPath
    : (name) => {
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
      };

  // --- Connected Folders File Search (for @file mentions) ---

  const fileIndexCache = new Map(); // root -> { ts, files, truncated, engine }
  const fileIndexInFlight = new Map(); // root -> Promise
  const fzfPayloadCache = new WeakMap();
  const fileIndexCacheTtlMs = Number.isFinite(deps.fileIndexCacheTtlMs) && deps.fileIndexCacheTtlMs > 0
    ? deps.fileIndexCacheTtlMs
    : FILE_SEARCH_CACHE_TTL_MS;
  const fileIndexPruneGraceMs = Number.isFinite(deps.fileIndexPruneGraceMs) && deps.fileIndexPruneGraceMs >= 0
    ? deps.fileIndexPruneGraceMs
    : 1_000;
  let fileIndexPruneTimer = null;

  let rgPathCache = null;
  let fdPathCache = null;
  let fzfPathCache = null;
  let cachedTmpRootDirs = null;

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

  function getTmpRootDirs() {
    if (cachedTmpRootDirs !== null) return cachedTmpRootDirs;
    const dirs = new Set();
    const candidates = ['/tmp', '/var/tmp'];
    try {
      const osTmp = os.tmpdir();
      if (osTmp) candidates.push(osTmp);
    } catch {}
    for (const dir of candidates) {
      const cleaned = String(dir || '').replace(/\/+$/, '') || '/';
      dirs.add(cleaned);
      try {
        const resolved = fs.realpathSync(cleaned);
        if (resolved) dirs.add(resolved.replace(/\/+$/, '') || '/');
      } catch {}
    }
    cachedTmpRootDirs = dirs;
    return cachedTmpRootDirs;
  }

  function isTmpRootDir(rootDir) {
    if (typeof rootDir !== 'string' || !rootDir) return false;
    const normalized = rootDir.length > 1 ? rootDir.replace(/\/+$/, '') : rootDir;
    return getTmpRootDirs().has(normalized);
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

  function clearFileIndexPruneTimer() {
    if (fileIndexPruneTimer !== null) {
      clearTimeout(fileIndexPruneTimer);
      fileIndexPruneTimer = null;
    }
  }

  function scheduleFileIndexCachePrune(now = Date.now()) {
    clearFileIndexPruneTimer();
    if (fileIndexCache.size === 0) return;
    let earliestExpireAt = Infinity;
    for (const record of fileIndexCache.values()) {
      const ts = Number.isFinite(record?.ts) ? record.ts : now;
      const expireAt = ts + fileIndexCacheTtlMs;
      if (expireAt < earliestExpireAt) earliestExpireAt = expireAt;
    }
    if (!Number.isFinite(earliestExpireAt)) return;
    const delay = Math.max(0, earliestExpireAt - now) + fileIndexPruneGraceMs;
    fileIndexPruneTimer = setTimeout(() => {
      fileIndexPruneTimer = null;
      const curNow = Date.now();
      pruneFileIndexCache(curNow);
      if (fileIndexCache.size > 0) {
        scheduleFileIndexCachePrune(curNow);
      }
    }, delay);
    fileIndexPruneTimer.unref?.();
  }

  function pruneFileIndexCache(now = Date.now()) {
    for (const [root, record] of fileIndexCache) {
      if (!record || now - record.ts >= fileIndexCacheTtlMs) {
        if (record) fzfPayloadCache.delete(record);
        fileIndexCache.delete(root);
      }
    }
    while (fileIndexCache.size > FILE_SEARCH_MAX_CACHED_ROOTS) {
      const oldestKey = fileIndexCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestRecord = fileIndexCache.get(oldestKey);
      if (oldestRecord) fzfPayloadCache.delete(oldestRecord);
      fileIndexCache.delete(oldestKey);
    }
    if (fileIndexCache.size === 0) {
      clearFileIndexPruneTimer();
    }
  }

  async function indexRootFolder(rootDir, forceRefresh = false) {
    const now = Date.now();
    pruneFileIndexCache(now);
    const cached = fileIndexCache.get(rootDir);
    if (!forceRefresh && cached && now - cached.ts < fileIndexCacheTtlMs) {
      fileIndexCache.delete(rootDir);
      fileIndexCache.set(rootDir, cached);
      scheduleFileIndexCachePrune(now);
      return cached;
    }
    if (!forceRefresh && fileIndexInFlight.has(rootDir)) {
      return fileIndexInFlight.get(rootDir);
    }
    const promise = indexRootFolderInternal(rootDir)
      .then(record => {
        const prev = fileIndexCache.get(rootDir);
        if (prev && prev !== record) {
          fzfPayloadCache.delete(prev);
        }
        fileIndexCache.delete(rootDir);
        fileIndexCache.set(rootDir, record);
        const finishedNow = Date.now();
        pruneFileIndexCache(finishedNow);
        scheduleFileIndexCachePrune(finishedNow);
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
    const preferredAcct = getCachedAuth()?.accountKey || '';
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

  // --- Local MCP Server Discovery (for @mcp mentions) ---

  function readJsonFileSafe(filePath) {
    if (!filePath) return null;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function formatMcpServerDetail(cfg, override) {
    const parts = [];
    const transportRaw = typeof cfg?.type === 'string' ? cfg.type.trim().toLowerCase() : '';
    const urlRaw = String(cfg?.serverUrl || cfg?.url || '').trim();
    const cmdRaw = String(cfg?.command || '').trim();
    const argsRaw = Array.isArray(cfg?.args) ? cfg.args.filter(a => typeof a === 'string' && a.trim()) : [];

    if (urlRaw) {
      const transport = transportRaw || 'http';
      parts.push(transport);
      parts.push(urlRaw.replace(/^https?:\/\//i, '').slice(0, 56));
    } else if (cmdRaw) {
      const transport = transportRaw || 'stdio';
      const cmdBase = path.basename(cmdRaw);
      const previewArgs = argsRaw
        .slice(0, 3)
        .map(a => (a.startsWith('/') || a.startsWith('~') ? path.basename(a) : a))
        .join(' ');
      const cmdText = previewArgs ? `${cmdBase} ${previewArgs}` : cmdBase;
      parts.push(transport);
      parts.push(cmdText.slice(0, 56));
    } else {
      parts.push(transportRaw || 'mcp');
    }

    const prefix = typeof override?.toolPrefix === 'string' ? override.toolPrefix.trim() : '';
    if (prefix) parts.push(`prefix:${prefix}`);
    return parts.join(' · ');
  }

  function listConfiguredMcpServers() {
    const cfgDir = configDir();
    const sandboxCfg = readJsonFileSafe(path.join(cfgDir, 'sandbox.json'));
    const useAntigravity = sandboxCfg?.useAntigravityMcp === true;
    const envOverridePath = typeof process.env.GEMINI_MCP_CONFIG === 'string' ? process.env.GEMINI_MCP_CONFIG.trim() : '';
    const mcpConfigPath = envOverridePath || (useAntigravity
      ? antigravityMcpConfigFile()
      : path.join(cfgDir, 'mcp_config.json'));
    const source = envOverridePath ? 'env' : (useAntigravity ? 'antigravity' : 'desktop');

    const rawConfig = readJsonFileSafe(mcpConfigPath);
    const rawServers = rawConfig && rawConfig.mcpServers && typeof rawConfig.mcpServers === 'object'
      ? rawConfig.mcpServers
      : {};

    const rawOverrides = readJsonFileSafe(path.join(cfgDir, 'mcp-overrides.json'));
    const overrideMap = rawOverrides && rawOverrides.mcpServers && typeof rawOverrides.mcpServers === 'object'
      ? rawOverrides.mcpServers
      : (rawOverrides || {});

    const servers = [];
    const seen = new Set();

    for (const [rawName, cfg] of Object.entries(rawServers)) {
      const name = String(rawName || '').trim();
      if (!name || !cfg || typeof cfg !== 'object') continue;
      const ov = overrideMap && typeof overrideMap[name] === 'object' ? overrideMap[name] : null;
      const disabled = typeof ov?.disabled === 'boolean' ? ov.disabled : cfg.disabled === true;
      if (disabled) continue;
      seen.add(name);
      const urlRaw = String(cfg.serverUrl || cfg.url || '').trim();
      const transport = urlRaw
        ? (typeof cfg.type === 'string' && cfg.type.trim() ? cfg.type.trim().toLowerCase() : 'http')
        : (typeof cfg.type === 'string' && cfg.type.trim() ? cfg.type.trim().toLowerCase() : 'stdio');
      servers.push({
        name,
        relPath: `mcp:${name}`,
        absPath: `mcp:${name}`,
        detail: formatMcpServerDetail(cfg, ov),
        transport,
        toolPrefix: typeof ov?.toolPrefix === 'string' ? ov.toolPrefix.trim() : '',
        source,
        builtin: false,
        isDir: false,
        type: 'mcp',
      });
    }

    // Built-in Kettu-style virtual memory MCP server
    if (!seen.has('memory')) {
      const memOv = overrideMap && typeof overrideMap.memory === 'object' ? overrideMap.memory : null;
      if (memOv?.disabled !== true) {
        servers.push({
          name: 'memory',
          relPath: 'mcp:memory',
          absPath: 'mcp:memory',
          detail: 'built-in · cross-session memory',
          transport: 'builtin',
          toolPrefix: typeof memOv?.toolPrefix === 'string' ? memOv.toolPrefix.trim() : '',
          source: 'builtin',
          builtin: true,
          isDir: false,
          type: 'mcp',
        });
      }
    }

    servers.sort((a, b) => {
      if (a.builtin !== b.builtin) return a.builtin ? 1 : -1;
      return a.name.localeCompare(b.name, 'en');
    });
    return {servers, source};
  }

  function scoreMcpServer(item, qLower) {
    if (!qLower) return 100;
    const nameLower = item.name.toLowerCase();
    const detailLower = String(item.detail || '').toLowerCase();
    if (nameLower === qLower) return 1000;
    if (nameLower.startsWith(qLower)) return 850 - (nameLower.length - qLower.length);
    const nameIdx = nameLower.indexOf(qLower);
    if (nameIdx !== -1) return 700 - nameIdx * 4 - (nameLower.length - qLower.length);
    let qi = 0;
    for (let i = 0; i < nameLower.length && qi < qLower.length; i++) {
      if (nameLower[i] === qLower[qi]) qi++;
    }
    if (qi === qLower.length) return 520 - (nameLower.length - qLower.length);
    const detailIdx = detailLower.indexOf(qLower);
    if (detailIdx !== -1) return 320 - Math.min(detailIdx, 100);
    return 0;
  }

  function searchLocalMcpServers(mcpQuery, limit) {
    const {servers, source} = listConfiguredMcpServers();
    const qLower = String(mcpQuery || '').trim().toLowerCase();
    const scored = [];
    for (const item of servers) {
      const score = scoreMcpServer(item, qLower);
      if (score > 0) scored.push({score, item});
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.item.builtin !== b.item.builtin) return a.item.builtin ? 1 : -1;
      return a.item.name.localeCompare(b.item.name, 'en');
    });
    return {
      items: scored.slice(0, limit).map(x => x.item),
      total: servers.length,
      source,
    };
  }

  async function searchConnectedFiles(opts = {}, senderUrl = '', explicitFolders = null) {
    const queryRaw = typeof opts?.query === 'string' ? opts.query.trim() : '';
    const limitRaw = Number(opts?.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(FILE_SEARCH_MAX_LIMIT, Math.max(1, Math.trunc(limitRaw)))
      : FILE_SEARCH_DEFAULT_LIMIT;
    const forceRefresh = opts?.refresh === true;
    const chatId = (typeof opts?.chatId === 'string' && opts.chatId.trim())
      ? opts.chatId.trim()
      : extractChatIdFromUrl(senderUrl);

    const mcpExplicitMatch = /^mcp[:/](.*)$/i.exec(queryRaw);
    const mcpBareMatch = /^mcp$/i.test(queryRaw);

    let folders;
    let scope;
    if (Array.isArray(explicitFolders)) {
      folders = normalizeExistingFolders(explicitFolders);
      scope = folders.length > 0 ? 'chat' : 'none';
    } else {
      ({folders, scope} = readConnectedFoldersForChat(chatId));
    }

    if (mcpExplicitMatch) {
      const mcpSubQuery = mcpExplicitMatch[1] || '';
      const mcpRes = searchLocalMcpServers(mcpSubQuery, limit);
      return {
        ok: true,
        mode: 'mcp',
        scope: 'mcp',
        folders,
        files: mcpRes.items,
        mcpCount: mcpRes.total,
        mcpSource: mcpRes.source,
        lineSuffix: '',
        truncated: false,
        engine: 'mcp',
      };
    }

    const {pathQuery, lineSuffix} = parseFileQueryLineSuffix(queryRaw);
    const queryNormalized = pathQuery.replace(/\\/g, '/');
    const queryLower = queryNormalized.toLowerCase();

    const mcpCatalog = listConfiguredMcpServers();

    if (mcpBareMatch) {
      const mcpItems = mcpCatalog.servers.slice(0, limit);
      if (folders.length === 0) {
        return {
          ok: true,
          mode: 'mcp',
          scope: 'mcp',
          folders: [],
          files: mcpItems,
          mcpCount: mcpCatalog.servers.length,
          mcpSource: mcpCatalog.source,
          lineSuffix: '',
          truncated: false,
          engine: 'mcp',
        };
      }
      // When folders are attached, put all local MCP servers first and append matching files below.
      const remaining = Math.max(0, limit - mcpItems.length);
      let fileMatches = [];
      if (remaining > 0) {
        const indexed = await Promise.all(folders.map(rootDir => indexRootFolder(rootDir, forceRefresh)));
        const allItems = indexed.length === 1 ? indexed[0].files : indexed.flatMap(idx => idx.files);
        const fzfMatched = await rankFilesWithFzf(
          allItems,
          queryNormalized,
          remaining,
          folders.length > 1,
          indexed.length === 1 ? indexed[0] : null
        );
        let chosen = Array.isArray(fzfMatched) ? fzfMatched : null;
        if (chosen === null) {
          const scored = [];
          for (const item of allItems) {
            const score = matchFileQuery(item, queryLower);
            if (score > 0) scored.push({score, item});
          }
          scored.sort((a, b) => b.score - a.score || a.item.depth - b.item.depth || a.item.relPath.localeCompare(b.item.relPath));
          chosen = scored.slice(0, remaining).map(x => x.item);
        }
        fileMatches = chosen.map(item => ({
          name: item.name,
          relPath: item.relPath,
          absPath: item.absPath,
          root: item.root,
          rootName: item.rootName,
          isDir: Boolean(item.isDir),
          type: item.isDir ? 'dir' : 'file',
        }));
      }
      return {
        ok: true,
        mode: 'mcp',
        scope: 'mcp',
        folders,
        files: [...mcpItems, ...fileMatches],
        mcpCount: mcpCatalog.servers.length,
        mcpSource: mcpCatalog.source,
        lineSuffix: '',
        truncated: false,
        engine: 'mcp+files',
      };
    }

    if (folders.length === 0) {
      return {
        ok: true,
        mode: 'files',
        scope,
        folders: [],
        files: [],
        mcpCount: mcpCatalog.servers.length,
        lineSuffix,
        truncated: false,
        engine: 'none',
      };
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
      mode: 'files',
      scope,
      folders,
      files,
      mcpCount: mcpCatalog.servers.length,
      lineSuffix,
      truncated,
      engine: `${indexEngine}+${matchEngine}`,
    };
  }

  // --- Local MCP Image Preview Bridge (Read-only within <dataDir>/mcp-images) ---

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

  async function readMcpImage(fileName, customBaseDir) {
    const resolved = resolveSafeMcpImagePath(fileName, customBaseDir);
    if (!resolved.ok) {
      return {ok: false, error: resolved.error};
    }
    try {
      const buf = await fs.promises.readFile(resolved.filePath);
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
    let electron = deps.electron || null;
    if (!electron && typeof deps.getElectron === 'function') {
      try { electron = deps.getElectron(); } catch {}
    }
    if (!electron) {
      try {
        electron = require('electron');
      } catch {
        return {ok: false, error: 'electron_unavailable'};
      }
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

  // --- Draft Folder, Pending Virtual Groups & Chat Folders Store ---

  const draftDefaultFolderCustomized = new Set();
  const draftNavLastChatId = new Map();
  const pendingDraftFolders = new Map();
  const pendingVirtualGroups = new Map();
  const trackedDraftWebContents = new WeakSet();
  let draftFolderController = null;

  function trackDraftWebContents(wc) {
    if (!wc || typeof wc !== 'object' || wc.id === undefined || wc.id === null) return;
    if (typeof wc.once !== 'function' || trackedDraftWebContents.has(wc)) return;
    trackedDraftWebContents.add(wc);
    const wcId = wc.id;
    wc.once('destroyed', () => {
      resetDraftDefaultFolder(wcId, true);
    });
  }

  function trackDraftWebContentsById(webContentsId) {
    if (webContentsId === undefined || webContentsId === null) return;
    if (typeof webContents?.fromId !== 'function') return;
    try {
      const wc = webContents.fromId(webContentsId);
      if (wc && !wc.isDestroyed?.()) {
        trackDraftWebContents(wc);
      }
    } catch {}
  }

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

  const checkIsTmpMemoryFolder = typeof deps.isTmpMemoryFolder === 'function'
    ? deps.isTmpMemoryFolder
    : (dirPath) => {
        const norm = normalizeFolderDirPath(dirPath, {requireExists: false});
        if (!norm) return false;
        if (norm === '/tmp' || norm === '/var/tmp') return true;
        try {
          const real = fs.realpathSync(norm);
          if (real === '/tmp' || real === '/var/tmp') return true;
        } catch {}
        return false;
      };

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
    pendingVirtualGroups.delete(webContentsId);
    draftDefaultFolderCustomized.delete(webContentsId);
    trackDraftWebContentsById(webContentsId);
    return {ok: true, folderPath: resolved};
  }

  function setPendingDraftVirtualGroup(webContentsId, groupId, opts = {}) {
    if (webContentsId === undefined || webContentsId === null) {
      return {ok: false, error: 'invalid_webcontents'};
    }
    const cleanId = typeof groupId === 'string' ? groupId.trim() : '';
    if (!cleanId) {
      pendingVirtualGroups.delete(webContentsId);
      return {ok: true, cleared: true, groupId: '', groupName: ''};
    }
    const snap = readConnectedFoldersSnapshot(opts.dataDir || '');
    const store = readChatFoldersStore(opts.configFile || '');
    const prefs = sanitizeAccountFolderPrefs(store.accounts[snap.accountKey]);
    const vf = prefs.virtualFolders.find(item => item.id === cleanId);
    if (!vf) {
      return {ok: false, error: 'virtual_group_not_found'};
    }
    pendingVirtualGroups.set(webContentsId, {
      groupId: vf.id,
      name: vf.name,
      expiresAt: Date.now() + PENDING_VIRTUAL_GROUP_TTL_MS,
    });
    pendingDraftFolders.delete(webContentsId);
    draftDefaultFolderCustomized.delete(webContentsId);
    trackDraftWebContentsById(webContentsId);
    return {ok: true, groupId: vf.id, groupName: vf.name};
  }

  function prepareDraftVirtualGroupForWebContents(wc, groupId, opts = {}) {
    if (!wc || wc.isDestroyed?.()) {
      return {ok: false, error: 'webcontents_unavailable'};
    }
    trackDraftWebContents(wc);
    const res = setPendingDraftVirtualGroup(wc.id, groupId, opts);
    if (!res.ok || res.cleared) return res;

    let appliedImmediately = false;
    try {
      const url = typeof wc.getURL === 'function' ? wc.getURL() : '';
      const curChat = extractChatIdFromUrl(url);
      if (!curChat) {
        const defDir = defaultTaskFolder();
        if (typeof draftFolderController === 'function') {
          draftFolderController(wc, defDir || '');
        }
        appliedImmediately = true;
      }
    } catch {}

    return {
      ok: true,
      groupId: res.groupId,
      groupName: res.groupName,
      appliedImmediately,
    };
  }

  function getPendingDraftVirtualGroup(webContentsId, opts = {}) {
    if (webContentsId === undefined || webContentsId === null) {
      return {ok: true, groupId: '', groupName: ''};
    }
    const pending = pendingVirtualGroups.get(webContentsId);
    if (!pending) return {ok: true, groupId: '', groupName: ''};
    if (Date.now() > pending.expiresAt) {
      pendingVirtualGroups.delete(webContentsId);
      return {ok: true, groupId: '', groupName: ''};
    }
    const snap = readConnectedFoldersSnapshot(opts.dataDir || '');
    const store = readChatFoldersStore(opts.configFile || '');
    const prefs = sanitizeAccountFolderPrefs(store.accounts[snap.accountKey]);
    const vf = prefs.virtualFolders.find(item => item.id === pending.groupId);
    if (!vf) {
      pendingVirtualGroups.delete(webContentsId);
      return {ok: true, groupId: '', groupName: ''};
    }
    return {ok: true, groupId: vf.id, groupName: vf.name};
  }

  function bindPendingVirtualGroupToChat(webContentsId, chatId, opts = {}) {
    if (webContentsId === undefined || webContentsId === null) {
      return {ok: false, bound: false};
    }
    const pending = pendingVirtualGroups.get(webContentsId);
    if (!pending) return {ok: false, bound: false};
    if (Date.now() > pending.expiresAt) {
      pendingVirtualGroups.delete(webContentsId);
      return {ok: false, bound: false};
    }
    const bareCid = sanitizeBareChatId(chatId);
    if (!bareCid) return {ok: false, bound: false};

    pendingVirtualGroups.delete(webContentsId);

    const snap = readConnectedFoldersSnapshot(opts.dataDir || '');
    const store = readChatFoldersStore(opts.configFile || '');
    const current = sanitizeAccountFolderPrefs(store.accounts[snap.accountKey]);

    const alreadyKnownChat = Boolean(current.chatIndex[bareCid]) ||
      current.virtualFolders.some(v => Array.isArray(v.chatIds) && v.chatIds.includes(bareCid)) ||
      (Array.isArray(snap.byChat[bareCid]) && snap.byChat[bareCid].some(d => !checkIsTmpMemoryFolder(d)));
    if (alreadyKnownChat) {
      return {ok: true, bound: false, skippedExisting: true};
    }

    let boundGroup = null;
    const nextVfs = current.virtualFolders.map(vf => {
      if (vf.id !== pending.groupId) return vf;
      boundGroup = vf;
      const ids = Array.isArray(vf.chatIds) ? [...vf.chatIds] : [];
      if (!ids.includes(bareCid)) ids.unshift(bareCid);
      return {...vf, chatIds: ids};
    });
    if (!boundGroup) {
      return {ok: false, bound: false};
    }

    current.virtualFolders = nextVfs;
    store.accounts[snap.accountKey] = sanitizeAccountFolderPrefs(current);
    try {
      writeChatFoldersStore(store, opts.configFile || '');
    } catch (err) {
      return {ok: false, bound: false, error: err?.message || 'write_failed'};
    }
    if (!opts.silent) {
      broadcastChatFoldersChanged(null);
    }
    return {
      ok: true,
      bound: true,
      groupId: boundGroup.id,
      groupName: boundGroup.name,
      chatId: bareCid,
    };
  }

  function prepareDraftFolderForWebContents(wc, folderPath) {
    if (!wc || wc.isDestroyed?.()) {
      return {ok: false, error: 'webcontents_unavailable'};
    }
    trackDraftWebContents(wc);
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
      pendingVirtualGroups.delete(webContentsId);
      trackDraftWebContentsById(webContentsId);
    }
  }

  function resetDraftDefaultFolder(webContentsId, clearNav = false) {
    if (webContentsId !== undefined && webContentsId !== null) {
      draftDefaultFolderCustomized.delete(webContentsId);
      if (clearNav) {
        draftNavLastChatId.delete(webContentsId);
        pendingDraftFolders.delete(webContentsId);
        pendingVirtualGroups.delete(webContentsId);
      }
    }
  }

  function noteConversationLoaded(webContentsId, chatId, opts = {}) {
    if (webContentsId === undefined || webContentsId === null) return;
    const norm = normalizeTrackedChatId(chatId);
    if (norm) {
      draftNavLastChatId.set(webContentsId, norm);
      trackDraftWebContentsById(webContentsId);
      bindPendingVirtualGroupToChat(webContentsId, norm, opts);
    }
  }

  function handleDraftInPageNavigation(webContentsId, rawUrl, opts = {}) {
    if (webContentsId === undefined || webContentsId === null) {
      return {enteredNewDraft: false};
    }
    const nextChat = normalizeTrackedChatId(extractChatIdFromUrl(rawUrl));
    const prevChat = draftNavLastChatId.get(webContentsId) || '';
    draftNavLastChatId.set(webContentsId, nextChat);
    trackDraftWebContentsById(webContentsId);

    if (nextChat) {
      if (nextChat !== prevChat) {
        draftDefaultFolderCustomized.delete(webContentsId);
        bindPendingVirtualGroupToChat(webContentsId, nextChat, opts);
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
    pendingVirtualGroups.clear();
  }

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

    const preferredAcct = getCachedAuth()?.accountKey || '';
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

  return {
    // Public exports
    defaultTaskFolder,
    connectorWorkingDirArgs,
    registerDraftFolderController,
    setPendingDraftFolder,
    prepareDraftFolderForWebContents,
    setPendingDraftVirtualGroup,
    prepareDraftVirtualGroupForWebContents,
    getPendingDraftVirtualGroup,
    bindPendingVirtualGroupToChat,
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
    extractChatIdFromUrl,
    normalizeConnectorChatId,
    searchConnectedFiles,
    listConfiguredMcpServers,
    listMcpImages,
    readMcpImage,
    saveMcpImage,

    // Internal helpers shared with linux-memory.cjs
    normalizeFolderDirPath,
    readConnectedFoldersSnapshot,
    readChatFoldersStore,
    writeChatFoldersStore,
    sanitizeAccountFolderPrefs,
    broadcastChatFoldersChanged,
    MAX_FOLDER_ALIAS_LEN,

    // Test exports
    _resolveSafeMcpImagePath: resolveSafeMcpImagePath,
    _extractChatIdFromUrl: extractChatIdFromUrl,
    _isTmpRootDir: isTmpRootDir,
    _matchFileQuery: matchFileQuery,
    _parseFileQueryLineSuffix: parseFileQueryLineSuffix,
    _fileIndexCache: fileIndexCache,
    _fzfPayloadCache: fzfPayloadCache,
    _pruneFileIndexCache: pruneFileIndexCache,
    _scheduleFileIndexCachePrune: scheduleFileIndexCachePrune,
    _indexRootFolder: indexRootFolder,
    _getCachedFzfSingleBuffer: getCachedFzfSingleBuffer,
    _FILE_SEARCH_MAX_CACHED_ROOTS: FILE_SEARCH_MAX_CACHED_ROOTS,
    _draftDefaultFolderCustomized: draftDefaultFolderCustomized,
    _draftNavLastChatId: draftNavLastChatId,
    _pendingDraftFolders: pendingDraftFolders,
    _pendingVirtualGroups: pendingVirtualGroups,
  };
}

module.exports = {createWorkspaceManager};
