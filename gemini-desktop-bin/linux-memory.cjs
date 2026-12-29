// SPDX-License-Identifier: MIT
'use strict';

const defaultCrypto = require('node:crypto');
const defaultFs = require('node:fs');
const defaultOs = require('node:os');
const defaultPath = require('node:path');

const MAX_PROJECT_MEMORY_ENTRIES = 200;
const MAX_PROJECT_MEMORY_TITLE_LEN = 120;
const MAX_PROJECT_MEMORY_DESC_LEN = 240;
const MAX_PROJECT_MEMORY_BODY_LEN = 16000;
const MAX_PROJECT_MEMORY_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_FOLDER_ALIAS_LEN = 80;

function createMemoryManager(deps = {}) {
  const crypto = deps.crypto || defaultCrypto;
  const fs = deps.fs || defaultFs;
  const os = deps.os || defaultOs;
  const path = deps.path || defaultPath;
  const maxFolderAliasLen = typeof deps.MAX_FOLDER_ALIAS_LEN === 'number' && deps.MAX_FOLDER_ALIAS_LEN > 0
    ? deps.MAX_FOLDER_ALIAS_LEN
    : DEFAULT_MAX_FOLDER_ALIAS_LEN;
  const memoryDir = deps.memoryDir;
  const normalizeFolderDirPath = typeof deps.normalizeFolderDirPath === 'function'
    ? deps.normalizeFolderDirPath
    : function defaultNormalizeFolderDirPath(rawPath, {requireExists = false} = {}) {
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
    };
  const readConnectedFoldersSnapshot = deps.readConnectedFoldersSnapshot;
  const readChatFoldersStore = deps.readChatFoldersStore;
  const sanitizeAccountFolderPrefs = deps.sanitizeAccountFolderPrefs;
  const saveChatFoldersState = deps.saveChatFoldersState;
  const broadcastChatFoldersChanged = deps.broadcastChatFoldersChanged;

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

  function isTmpMemoryFolder(dirPath) {
    const norm = normalizeFolderDirPath(dirPath, {requireExists: false});
    if (!norm) return false;
    if (norm === '/tmp' || norm === '/var/tmp') return true;
    try {
      const real = fs.realpathSync(norm);
      if (real === '/tmp' || real === '/var/tmp') return true;
    } catch {}
    return false;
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
      if (isTmpMemoryFolder(dir)) continue;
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
    if (info.kind === 'local' && (isTmpMemoryFolder(info.folderPath) || isTmpMemoryFolder(info.canonicalRoot))) {
      return {ok: false, error: 'ephemeral_tmp_scope_not_supported'};
    }

    const label = typeof payload.label === 'string' && payload.label.trim()
      ? payload.label.trim().slice(0, maxFolderAliasLen)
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
    if (info.kind === 'local' && (isTmpMemoryFolder(info.folderPath) || isTmpMemoryFolder(info.canonicalRoot))) {
      return {ok: false, error: 'ephemeral_tmp_scope_not_supported'};
    }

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

  return {
    getProjectMemoryState,
    saveProjectMemoryScope,
    importLegacyBasicMemoryScope,
    setProjectMemorySettings,
    resolveProjectCanonicalRoot,
    computeProjectKey,
    isTmpMemoryFolder,
    sanitizeMemorySlug,
  };
}

module.exports = {createMemoryManager};
