// SPDX-License-Identifier: MIT
// Shared conversation serializer & paginated history loader for Gemini Desktop userscripts.
(() => {
  'use strict';

  const existingReg = typeof window !== 'undefined' ? window.__geminiUserscripts : null;
  if (existingReg && existingReg.chatSerializer) {
    if (typeof module !== 'undefined' && module.exports) {
      module.exports = existingReg.chatSerializer;
    }
    return true;
  }

  const THOUGHT_SELECTOR = [
    'spark-thinking-steps',
    '.spark-thinking-container',
    'model-thoughts',
    '.thoughts-container',
    '.thoughts-wrapper',
    '.thoughts-content',
    '[data-test-id="thoughts-content"]',
  ].join(', ');

  const EXCLUDED_SELECTOR = [
    'script',
    'style',
    'noscript',
    'button',
    'mat-icon',
    'gem-icon',
    '.cdk-visually-hidden',
    '.sr-only',
    'tts-control',
    'message-actions',
    '.response-container-header',
    '.response-container-footer',
    '.code-block-decoration',
    '.buttons',
    'copy-button',
    '[data-gdu-mcp-img-gallery]',
    THOUGHT_SELECTOR,
    'model-response-disclaimers',
  ].join(', ');

  const THOUGHT_NOISE_SELECTOR = [
    'script',
    'style',
    'noscript',
    'button',
    'mat-icon',
    'gem-icon',
    '.step-marker',
    '.chevron-icon',
    '.cdk-visually-hidden',
    '.sr-only',
    'tts-control',
    'message-actions',
    '.code-block-decoration',
    '.buttons',
    'copy-button',
    '[data-gdu-mcp-img-gallery]',
  ].join(', ');

  const HISTORY_LOADER_SELECTOR =
    'mat-progress-bar, mat-progress-spinner, [role="progressbar"], .loading-history-spinner, bard-loading-indicator';
  const HISTORY_LOADER_IGNORE_ANCESTOR =
    'user-query, model-response, bard-sidenav, side-navigation-content';

  function matchesSelector(el, selector) {
    if (!el || el.nodeType !== 1 || typeof el.matches !== 'function') return false;
    try {
      return Boolean(el.matches(selector));
    } catch {
      return false;
    }
  }

  function closestSelector(el, selector) {
    if (!el || el.nodeType !== 1 || typeof el.closest !== 'function') return null;
    try {
      return el.closest(selector);
    } catch {
      return null;
    }
  }

  function queryFirst(root, selectors) {
    if (!root || typeof root.querySelector !== 'function') return null;
    for (const sel of selectors) {
      try {
        const hit = root.querySelector(sel);
        if (hit) return hit;
      } catch {}
    }
    return null;
  }

  function getCleanText(node) {
    if (!node) return '';
    return String(node.textContent || '').replace(/\u00a0/g, ' ');
  }

  function computeFence(text, minLen = 3) {
    let maxRun = 0;
    const matches = String(text || '').match(/`+/g);
    if (matches) {
      for (const m of matches) {
        if (m.length > maxRun) maxRun = m.length;
      }
    }
    return '`'.repeat(Math.max(minLen, maxRun + 1));
  }

  function extractMathTex(el) {
    if (!el) return '';
    const dataMath = typeof el.getAttribute === 'function' ? el.getAttribute('data-math') : '';
    if (dataMath && dataMath.trim()) return dataMath.trim();
    const ann = typeof el.querySelector === 'function'
      ? el.querySelector('annotation[encoding="application/x-tex"], annotation')
      : null;
    if (ann && ann.textContent && ann.textContent.trim()) {
      return ann.textContent.trim();
    }
    return getCleanText(el).trim();
  }

  function extractCodeBlock(el) {
    let lang = '';
    const deco = typeof el.querySelector === 'function'
      ? el.querySelector('.code-block-decoration span, .code-block-decoration')
      : null;
    if (deco) {
      const rawLang = getCleanText(deco).trim().split(/\s+/)[0] || '';
      if (rawLang && !/^(copy|复制|複製)$/i.test(rawLang)) {
        lang = rawLang.toLowerCase();
      }
    }
    const codeEl = typeof el.querySelector === 'function' ? el.querySelector('pre code, code') : null;
    if (!lang && codeEl && typeof codeEl.className === 'string') {
      const m = /language-([A-Za-z0-9_+-]+)/.exec(codeEl.className);
      if (m) lang = m[1].toLowerCase();
    }
    const sourceEl = codeEl || (typeof el.querySelector === 'function' ? el.querySelector('pre') : null) || el;
    let code = getCleanText(sourceEl).replace(/\r\n/g, '\n');
    if (code.endsWith('\n')) code = code.slice(0, -1);
    return {lang, code};
  }

  function escapeTableCell(text) {
    return String(text || '')
      .trim()
      .replace(/\r?\n+/g, '<br>')
      .replace(/\|/g, '\\|');
  }

  function tableToMarkdown(el, ctx = {}) {
    const tableEl = (el && el.tagName && el.tagName.toLowerCase() === 'table')
      ? el
      : (el && typeof el.querySelector === 'function' ? el.querySelector('table') : null);
    if (!tableEl || typeof tableEl.querySelectorAll !== 'function') return '';
    const rows = [...tableEl.querySelectorAll('tr')];
    if (rows.length === 0) return '';

    const matrix = [];
    for (const row of rows) {
      const cells = [...(row.querySelectorAll ? row.querySelectorAll('th, td') : [])];
      if (cells.length === 0) continue;
      matrix.push(cells.map(cell => {
        const inner = childrenToMarkdown(cell, {...ctx, inTable: true});
        return escapeTableCell(inner);
      }));
    }
    if (matrix.length === 0) return '';

    const colCount = matrix.reduce((max, r) => Math.max(max, r.length), 0);
    if (colCount === 0) return '';

    const padRow = row => {
      const out = row.slice();
      while (out.length < colCount) out.push('');
      return `| ${out.join(' | ')} |`;
    };

    const lines = [padRow(matrix[0]), `| ${Array(colCount).fill('---').join(' | ')} |`];
    for (let i = 1; i < matrix.length; i++) {
      lines.push(padRow(matrix[i]));
    }
    return `\n\n${lines.join('\n')}\n\n`;
  }

  function listToMarkdown(el, ordered, ctx = {}) {
    const items = [];
    const listDepth = ctx.listDepth || 0;
    const indent = '  '.repeat(listDepth);
    const startAttr = ordered && typeof el.getAttribute === 'function' ? Number(el.getAttribute('start')) : 1;
    let index = Number.isInteger(startAttr) && startAttr > 0 ? startAttr : 1;

    for (const child of el.childNodes || []) {
      if (child.nodeType !== 1 || !child.tagName || child.tagName.toLowerCase() !== 'li') continue;
      const prefix = ordered ? `${index}. ` : '- ';
      index++;
      const raw = childrenToMarkdown(child, {...ctx, listDepth: listDepth + 1}).trim();
      if (!raw) continue;
      const lines = raw.split('\n');
      const first = `${indent}${prefix}${lines[0]}`;
      const rest = lines.slice(1).map(l => (l ? `${indent}  ${l}` : '')).join('\n');
      items.push(rest ? `${first}\n${rest}` : first);
    }
    if (items.length === 0) return '';
    return listDepth === 0 ? `\n\n${items.join('\n')}\n\n` : `\n${items.join('\n')}`;
  }

  function isSafeHref(href) {
    if (!href || typeof href !== 'string') return false;
    const trimmed = href.trim();
    if (!trimmed || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) return false;
    return /^(https?:|mailto:|\/)/i.test(trimmed);
  }

  function isMeaningfulImage(el) {
    const src = typeof el.getAttribute === 'function' ? (el.getAttribute('src') || '').trim() : '';
    if (!src || /^data:image\/svg\+xml/i.test(src)) return false;
    const w = Number(el.getAttribute?.('width') || el.width || 0);
    const h = Number(el.getAttribute?.('height') || el.height || 0);
    if ((w > 0 && w <= 24) || (h > 0 && h <= 24)) return false;
    return true;
  }

  function childrenToMarkdown(el, ctx = {}) {
    let out = '';
    for (const child of el.childNodes || []) {
      out += nodeToMarkdown(child, ctx);
    }
    return out;
  }

  function nodeToMarkdown(node, ctx = {}) {
    if (!node) return '';
    if (node.nodeType === 3) {
      return String(node.nodeValue ?? node.textContent ?? '').replace(/\u00a0/g, ' ');
    }
    if (node.nodeType !== 1) return '';

    const noiseSel = ctx.allowThoughts ? THOUGHT_NOISE_SELECTOR : EXCLUDED_SELECTOR;
    if (matchesSelector(node, noiseSel)) return '';

    const tag = String(node.tagName || '').toLowerCase();

    if (matchesSelector(node, '.math-block, .math-inline, .katex-display, .katex, [data-math]')) {
      const tex = extractMathTex(node);
      if (!tex) return '';
      const isBlock = matchesSelector(node, '.math-block, .katex-display') ||
        Boolean(typeof node.querySelector === 'function' && node.querySelector('.katex-display'));
      return isBlock ? `\n\n$$\n${tex}\n$$\n\n` : `$${tex}$`;
    }

    if (tag === 'code-block' || (tag === 'pre' && !closestSelector(node, 'code-block'))) {
      const {lang, code} = extractCodeBlock(node);
      const fence = computeFence(code, 3);
      return `\n\n${fence}${lang}\n${code}\n${fence}\n\n`;
    }

    if (tag === 'table-block' || (tag === 'table' && !closestSelector(node, 'table-block'))) {
      return tableToMarkdown(node, ctx);
    }

    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag.slice(1));
      const inner = childrenToMarkdown(node, ctx).trim().replace(/\n+/g, ' ');
      return inner ? `\n\n${'#'.repeat(level)} ${inner}\n\n` : '';
    }

    if (tag === 'p') {
      const inner = childrenToMarkdown(node, ctx).trim();
      return inner ? `\n\n${inner}\n\n` : '';
    }

    if (tag === 'br') {
      return ctx.inTable ? '<br>' : '\n';
    }

    if (tag === 'hr') {
      return '\n\n---\n\n';
    }

    if (tag === 'blockquote') {
      const inner = normalizeMarkdown(childrenToMarkdown(node, ctx));
      if (!inner) return '';
      const quoted = inner.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');
      return `\n\n${quoted}\n\n`;
    }

    if (tag === 'ul') return listToMarkdown(node, false, ctx);
    if (tag === 'ol') return listToMarkdown(node, true, ctx);

    if (tag === 'strong' || tag === 'b') {
      const inner = childrenToMarkdown(node, ctx).trim();
      return inner ? `**${inner}**` : '';
    }

    if (tag === 'em' || tag === 'i') {
      const inner = childrenToMarkdown(node, ctx).trim();
      return inner ? `*${inner}*` : '';
    }

    if (tag === 'del' || tag === 's') {
      const inner = childrenToMarkdown(node, ctx).trim();
      return inner ? `~~${inner}~~` : '';
    }

    if (tag === 'code') {
      const text = getCleanText(node);
      if (!text) return '';
      const fence = computeFence(text, 1);
      const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
      return `${fence}${pad}${text}${pad}${fence}`;
    }

    if (tag === 'a') {
      const href = typeof node.getAttribute === 'function' ? node.getAttribute('href') : '';
      const text = childrenToMarkdown(node, ctx).trim().replace(/\s+/g, ' ');
      if (isSafeHref(href)) {
        return `[${text || href}](${href})`;
      }
      return text;
    }

    if (tag === 'img') {
      if (!isMeaningfulImage(node)) return '';
      const src = node.getAttribute('src') || '';
      const alt = (node.getAttribute('alt') || 'image').replace(/[\[\]]/g, '');
      return `![${alt}](${src})`;
    }

    return childrenToMarkdown(node, ctx);
  }

  function normalizeMarkdown(raw) {
    return String(raw || '')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function stripLeadingUserPrefix(text) {
    return String(text || '').replace(/^(You said|你说|你說)\s*[:：]?\s*\n?/i, '').trim();
  }

  function collectNonNested(root, selector, excludeSelector) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    const all = [...root.querySelectorAll(selector)];
    return all.filter(el => {
      if (excludeSelector && closestSelector(el, excludeSelector)) return false;
      let p = el.parentElement;
      while (p && p !== root) {
        if (matchesSelector(p, selector)) return false;
        p = p.parentElement;
      }
      return true;
    });
  }

  function extractSparkThinking(el) {
    const parts = [];
    const headerEl = typeof el.querySelector === 'function' ? el.querySelector('.thinking-header') : null;
    if (headerEl) {
      const headerText = normalizeMarkdown(nodeToMarkdown(headerEl, {allowThoughts: true})).replace(/\s+/g, ' ').trim();
      if (headerText) parts.push(`**${headerText}**`);
    }

    const rows = typeof el.querySelectorAll === 'function' ? [...el.querySelectorAll('.step-row')] : [];
    if (rows.length > 0) {
      const lines = [];
      for (const row of rows) {
        const textParts = [];
        const stepTextEl = typeof row.querySelector === 'function' ? row.querySelector('.step-text') : null;
        const subagentEl = typeof row.querySelector === 'function' ? row.querySelector('.subagent-description') : null;
        if (stepTextEl) {
          const s = normalizeMarkdown(nodeToMarkdown(stepTextEl, {allowThoughts: true})).replace(/\s+/g, ' ').trim();
          if (s) textParts.push(s);
        }
        if (subagentEl) {
          const sub = normalizeMarkdown(nodeToMarkdown(subagentEl, {allowThoughts: true})).replace(/\s+/g, ' ').trim();
          if (sub) textParts.push(sub);
        }
        if (textParts.length === 0) {
          const fallback = normalizeMarkdown(nodeToMarkdown(row, {allowThoughts: true})).replace(/\s+/g, ' ').trim();
          if (fallback) textParts.push(fallback);
        }
        const line = textParts.join(' — ').trim();
        if (line) lines.push(`- ${line}`);
      }
      if (lines.length > 0) parts.push(lines.join('\n'));
    } else if (typeof el.querySelector === 'function') {
      const inner = el.querySelector('.markdown, message-content');
      if (inner) {
        const md = normalizeMarkdown(nodeToMarkdown(inner, {allowThoughts: true}));
        if (md) parts.push(md);
      }
    }

    return parts.join('\n\n').trim();
  }

  function extractUserMessage(el) {
    const lines = typeof el.querySelectorAll === 'function' ? [...el.querySelectorAll('.query-text-line')] : [];
    let text = '';
    if (lines.length > 0) {
      text = lines.map(l => getCleanText(l).trimEnd()).join('\n').trim();
    } else {
      const qt = typeof el.querySelector === 'function' ? el.querySelector('.query-text') : null;
      if (qt) {
        text = normalizeMarkdown(nodeToMarkdown(qt));
      } else {
        text = normalizeMarkdown(nodeToMarkdown(el));
      }
    }
    text = stripLeadingUserPrefix(text);

    const attachments = [];
    const seenAtt = new Set();
    if (typeof el.querySelectorAll === 'function') {
      const fileEls = el.querySelectorAll('[data-test-id="file-name"], .file-name, .uploader-file-preview-container .file-title');
      for (const f of fileEls) {
        const name = getCleanText(f).trim();
        if (name && !seenAtt.has(name)) {
          seenAtt.add(name);
          attachments.push(name);
        }
      }
      const imgs = el.querySelectorAll('img');
      for (const img of imgs) {
        if (!isMeaningfulImage(img)) continue;
        const label = (img.getAttribute?.('alt') || '').trim() || 'image';
        if (!seenAtt.has(label)) {
          seenAtt.add(label);
          attachments.push(label);
        }
      }
    }

    return {
      role: 'user',
      markdown: text,
      text,
      thoughts: '',
      attachments,
    };
  }

  function extractModelMessage(el, opts = {}) {
    const includeThoughts = opts.includeThoughts !== false;
    let thoughts = '';
    if (includeThoughts) {
      const thoughtParts = [];
      const thoughtEls = collectNonNested(el, THOUGHT_SELECTOR);
      for (const tEl of thoughtEls) {
        if (matchesSelector(tEl, 'spark-thinking-steps, .spark-thinking-container')) {
          const sparkMd = extractSparkThinking(tEl);
          if (sparkMd) thoughtParts.push(sparkMd);
          continue;
        }
        const innerTarget = (typeof tEl.querySelector === 'function' &&
          tEl.querySelector('.thoughts-content, .markdown, message-content')) || tEl;
        const md = normalizeMarkdown(nodeToMarkdown(innerTarget, {allowThoughts: true}));
        if (md) thoughtParts.push(md);
      }
      thoughts = thoughtParts.join('\n\n').trim();
    }

    let bodyEls = collectNonNested(el, 'message-content .markdown', THOUGHT_SELECTOR);
    if (bodyEls.length === 0) {
      bodyEls = collectNonNested(el, 'message-content', THOUGHT_SELECTOR);
    }
    if (bodyEls.length === 0) {
      bodyEls = collectNonNested(el, '.response-container-content .markdown', THOUGHT_SELECTOR);
    }

    const mdParts = [];
    for (const bEl of bodyEls) {
      const md = normalizeMarkdown(nodeToMarkdown(bEl));
      if (md) mdParts.push(md);
    }
    const markdown = mdParts.join('\n\n').trim();

    return {
      role: 'model',
      markdown,
      text: markdown,
      thoughts,
      attachments: [],
    };
  }

  function extractMessages(doc = (typeof document !== 'undefined' ? document : null), opts = {}) {
    if (!doc) return [];
    const includeThoughts = opts.includeThoughts !== false;
    const tailTurns = Number.isInteger(opts.tailTurns) && opts.tailTurns > 0 ? opts.tailTurns : 0;
    const messages = [];
    const containers = typeof doc.querySelectorAll === 'function'
      ? [...doc.querySelectorAll('.conversation-container')]
      : [];

    const pushNode = node => {
      const tag = String(node.tagName || '').toLowerCase();
      const msg = tag === 'user-query' ? extractUserMessage(node) : extractModelMessage(node, {includeThoughts});
      if (msg.markdown || (includeThoughts && msg.thoughts) || (msg.attachments && msg.attachments.length > 0)) {
        messages.push(msg);
      }
    };

    if (containers.length > 0) {
      const validContainers = containers.filter(
        container => !matchesSelector(container, 'pending-request') && !closestSelector(container, 'pending-request')
      );
      const targetContainers = tailTurns > 0 && validContainers.length > tailTurns
        ? validContainers.slice(validContainers.length - tailTurns)
        : validContainers;
      for (const container of targetContainers) {
        const nodes = typeof container.querySelectorAll === 'function'
          ? [...container.querySelectorAll('user-query, model-response')]
          : [];
        for (const n of nodes) pushNode(n);
      }
      if (opts && typeof opts === 'object' && opts._meta) {
        opts._meta.totalContainers = validContainers.length;
      }
    }

    if (messages.length === 0 && typeof doc.querySelectorAll === 'function') {
      const fallbackNodes = [...doc.querySelectorAll('user-query, model-response')];
      const maxFallback = tailTurns > 0 ? tailTurns * 2 : 0;
      const targetNodes = maxFallback > 0 && fallbackNodes.length > maxFallback
        ? fallbackNodes.slice(fallbackNodes.length - maxFallback)
        : fallbackNodes;
      for (const n of targetNodes) pushNode(n);
      if (opts && typeof opts === 'object' && opts._meta && fallbackNodes.length > 0) {
        const roles = fallbackNodes.map(n => ({
          role: String(n.tagName || '').toLowerCase() === 'user-query' ? 'user' : 'model',
        }));
        opts._meta.totalFallbackTurns = countTurns(roles);
      }
    }

    return messages;
  }

  function extractTitle(doc = (typeof document !== 'undefined' ? document : null), messages = [], opts = {}) {
    const titleEl = queryFirst(doc, [
      '.conversation-title-container .conversation-title',
      '[data-test-id="conversation-title"]',
      'conversations-list .selected .conversation-title',
      '.conversation.selected .conversation-title',
    ]);
    if (titleEl) {
      const t = getCleanText(titleEl).trim();
      if (t) return t;
    }

    const rawDocTitle = String((doc && doc.title) || '').trim();
    if (rawDocTitle && !/^(Google\s+)?Gemini$/i.test(rawDocTitle)) {
      return rawDocTitle.replace(/\s*[-–|]\s*(Google\s+)?Gemini$/i, '').trim() || rawDocTitle;
    }

    const maxLen = Number.isInteger(opts.maxTitleLength) && opts.maxTitleLength > 0 ? opts.maxTitleLength : 40;
    const firstUser = Array.isArray(messages) ? messages.find(m => m && m.role === 'user' && m.markdown) : null;
    if (firstUser) {
      const line = firstUser.markdown.split('\n')[0].trim();
      if (line) return line.slice(0, maxLen);
    }

    return typeof opts.untitled === 'string' && opts.untitled ? opts.untitled : 'Untitled conversation';
  }

  function countTurns(messages) {
    let turns = 0;
    let openTurn = false;
    for (const m of messages || []) {
      if (m.role === 'user') {
        turns++;
        openTurn = true;
      } else if (!openTurn) {
        turns++;
        openTurn = false;
      } else {
        openTurn = false;
      }
    }
    return turns;
  }

  function collectConversation(doc = (typeof document !== 'undefined' ? document : null), opts = {}) {
    const meta = {};
    const messages = extractMessages(doc, {...opts, _meta: meta});
    const title = extractTitle(doc, messages, opts);
    const extractedTurns = countTurns(messages);
    const tailTurns = Number.isInteger(opts.tailTurns) && opts.tailTurns > 0 ? opts.tailTurns : 0;
    const turnCount = tailTurns > 0
      ? Math.max(extractedTurns, meta.totalContainers || 0, meta.totalFallbackTurns || 0)
      : extractedTurns;
    const url = typeof opts.url === 'string'
      ? opts.url
      : String((typeof window !== 'undefined' && window.location?.href) || '');
    return {
      title,
      url,
      exportedAt: new Date().toISOString(),
      turnCount,
      messageCount: messages.length,
      messages,
    };
  }

  function findChatHistoryScroller(doc = (typeof document !== 'undefined' ? document : null)) {
    if (!doc) return null;
    const direct = queryFirst(doc, [
      'infinite-scroller[data-test-id="chat-history-container"]',
      '#chat-history infinite-scroller',
      'chat-window infinite-scroller',
    ]);
    if (direct) return direct;

    if (typeof doc.querySelector === 'function') {
      try {
        const turn = doc.querySelector('user-query, model-response');
        const ancestor = turn ? closestSelector(turn, 'infinite-scroller') : null;
        if (ancestor) return ancestor;
      } catch {}
    }

    if (typeof doc.querySelectorAll === 'function') {
      try {
        for (const el of doc.querySelectorAll('infinite-scroller')) {
          if (el.querySelector?.('user-query, model-response')) return el;
        }
      } catch {}
    }

    return null;
  }

  function snapshotTurns(scroller, doc = (typeof document !== 'undefined' ? document : null)) {
    const root = scroller && typeof scroller.querySelectorAll === 'function' ? scroller : doc;
    const all = root && typeof root.querySelectorAll === 'function'
      ? [...root.querySelectorAll('user-query, model-response')]
      : [];
    const nodes = all.filter(n => !matchesSelector(n, 'pending-request') && !closestSelector(n, 'pending-request'));
    const roles = nodes.map(n => ({
      role: String(n.tagName || '').toLowerCase() === 'user-query' ? 'user' : 'model',
    }));
    return {count: nodes.length, firstNode: nodes[0] || null, turns: countTurns(roles)};
  }

  function hasHistoryLoader(scroller, doc = (typeof document !== 'undefined' ? document : null)) {
    if (!scroller) return false;
    try {
      const parentScope = scroller.parentElement &&
        scroller.parentElement !== doc?.body &&
        scroller.parentElement !== doc?.documentElement
        ? scroller.parentElement
        : null;
      const scope = closestSelector(scroller, 'chat-window-content, chat-window') || parentScope || scroller;
      if (typeof scope.querySelectorAll === 'function') {
        for (const el of scope.querySelectorAll(HISTORY_LOADER_SELECTOR)) {
          if (!closestSelector(el, HISTORY_LOADER_IGNORE_ANCESTOR)) return true;
        }
        return false;
      }
      const hit = scope.querySelector?.(HISTORY_LOADER_SELECTOR);
      return Boolean(hit && !closestSelector(hit, HISTORY_LOADER_IGNORE_ANCESTOR));
    } catch {
      return false;
    }
  }

  function makeTimerHelpers(opts = {}) {
    const schedule = typeof opts.trackTimeout === 'function' ? opts.trackTimeout : (fn, ms) => setTimeout(fn, ms);
    const cancel = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : id => clearTimeout(id);
    return {schedule, cancel};
  }

  function sleepCancelable(ms, isCancelled, opts = {}) {
    const {schedule} = makeTimerHelpers(opts);
    return new Promise(resolve => {
      if (isCancelled?.()) return resolve(true);
      schedule(() => resolve(Boolean(isCancelled?.())), ms);
    });
  }

  async function waitForLoaderToClear(scroller, isCancelled, maxWaitMs = 2000, opts = {}) {
    const startedAt = Date.now();
    while (hasHistoryLoader(scroller)) {
      if (isCancelled?.()) return true;
      if (Date.now() - startedAt >= maxWaitMs) return false;
      if (await sleepCancelable(60, isCancelled, opts)) return true;
    }
    return Boolean(isCancelled?.());
  }

  function dispatchScroll(scroller) {
    try {
      const ev = typeof Event === 'function' ? new Event('scroll') : {type: 'scroll'};
      scroller.dispatchEvent?.(ev);
    } catch {}
  }

  function waitForScrollerGrowth(scroller, before, isCancelled, timeoutMs, maxLoaderWaitMs, opts = {}) {
    const {schedule, cancel} = makeTimerHelpers(opts);
    return new Promise(resolve => {
      let settled = false;
      let mo = null;
      let pollTimer = null;
      let lastLoaderSeenAt = 0;
      const startedAt = Date.now();
      const finish = result => {
        if (settled) return;
        settled = true;
        if (mo) {
          try { mo.disconnect(); } catch {}
          mo = null;
        }
        if (pollTimer !== null) {
          try { cancel(pollTimer); } catch {}
          pollTimer = null;
        }
        resolve(result);
      };
      const check = () => {
        if (settled) return;
        if (isCancelled?.()) return finish({grew: false, cancelled: true, timedOutWithLoader: false});
        const cur = snapshotTurns(scroller);
        if (cur.count > before.count || (cur.firstNode && cur.firstNode !== before.firstNode)) {
          return finish({grew: true, cancelled: false, timedOutWithLoader: false});
        }
        const now = Date.now();
        const loaderActive = hasHistoryLoader(scroller);
        if (loaderActive) lastLoaderSeenAt = now;
        const loaderGrace = loaderActive || (lastLoaderSeenAt > 0 && now - lastLoaderSeenAt < 450);
        const limit = loaderGrace ? maxLoaderWaitMs : timeoutMs;
        if (now - startedAt >= limit) {
          return finish({grew: false, cancelled: false, timedOutWithLoader: loaderActive});
        }
        pollTimer = schedule(() => {
          pollTimer = null;
          check();
        }, 60);
      };
      if (typeof MutationObserver === 'function') {
        try {
          mo = new MutationObserver(check);
          mo.observe(scroller, {childList: true, subtree: true});
        } catch {}
      }
      check();
    });
  }

  async function loadFullConversationHistory(scroller, opts = {}) {
    if (!scroller || !(Number(scroller.scrollHeight) > 0)) {
      return {pagesLoaded: 0, cancelled: false, timedOut: false};
    }
    const isCancelled = opts.isCancelled;
    const onProgress = opts.onProgress;
    const debounceWaitMs = opts.debounceWaitMs ?? 160;
    const pageTimeoutMs = opts.pageTimeoutMs ?? 1500;
    const retryTimeoutMs = opts.retryTimeoutMs ?? 900;
    const maxLoaderWaitMs = opts.maxLoaderWaitMs ?? 12000;
    const settleMs = opts.settleMs ?? 200;
    const maxPages = opts.maxPages ?? 100;
    const loaderClearWaitMs = opts.loaderClearWaitMs ?? 2000;
    const timerOpts = {trackTimeout: opts.trackTimeout, clearTimeout: opts.clearTimeout};

    const origScrollTop = Number(scroller.scrollTop) || 0;
    const origScrollHeight = Number(scroller.scrollHeight) || 0;
    let pagesLoaded = 0;
    let idleAttempts = 0;
    let timedOut = false;

    try {
      for (let page = 0; page < maxPages; page++) {
        if (isCancelled?.()) return {pagesLoaded, cancelled: true, timedOut: false};
        if (await waitForLoaderToClear(scroller, isCancelled, loaderClearWaitMs, timerOpts)) {
          return {pagesLoaded, cancelled: true, timedOut: false};
        }
        const before = snapshotTurns(scroller);
        scroller.scrollTop = 0;
        dispatchScroll(scroller);

        if (debounceWaitMs > 0 && (await sleepCancelable(debounceWaitMs, isCancelled, timerOpts))) {
          return {pagesLoaded, cancelled: true, timedOut: false};
        }

        if (Number(scroller.scrollTop) > 0 && !hasHistoryLoader(scroller)) {
          scroller.scrollTop = 0;
          dispatchScroll(scroller);
          if (debounceWaitMs > 0 && (await sleepCancelable(debounceWaitMs, isCancelled, timerOpts))) {
            return {pagesLoaded, cancelled: true, timedOut: false};
          }
        }

        const immediate = snapshotTurns(scroller);
        let grew = immediate.count > before.count || (immediate.firstNode && immediate.firstNode !== before.firstNode);
        let timedOutWithLoader = false;
        if (!grew) {
          const timeoutMs = idleAttempts === 0 ? pageTimeoutMs : retryTimeoutMs;
          const waited = await waitForScrollerGrowth(
            scroller,
            before,
            isCancelled,
            timeoutMs,
            maxLoaderWaitMs,
            timerOpts
          );
          if (waited.cancelled) return {pagesLoaded, cancelled: true, timedOut: false};
          grew = waited.grew;
          timedOutWithLoader = Boolean(waited.timedOutWithLoader);
        }

        if (grew) {
          if (settleMs > 0 && (await sleepCancelable(settleMs, isCancelled, timerOpts))) {
            return {pagesLoaded, cancelled: true, timedOut: false};
          }
          if (await waitForLoaderToClear(scroller, isCancelled, loaderClearWaitMs, timerOpts)) {
            return {pagesLoaded, cancelled: true, timedOut: false};
          }
          pagesLoaded++;
          idleAttempts = 0;
          timedOut = false;
          const after = snapshotTurns(scroller);
          onProgress?.({turns: after.turns, count: after.count, pagesLoaded});
          continue;
        }

        if (timedOutWithLoader) {
          timedOut = true;
          break;
        }

        if (idleAttempts === 0) {
          idleAttempts = 1;
          scroller.scrollTop = Math.min(80, Math.floor((Number(scroller.scrollHeight) || 0) * 0.1));
          dispatchScroll(scroller);
          if (await sleepCancelable(120, isCancelled, timerOpts)) {
            return {pagesLoaded, cancelled: true, timedOut: false};
          }
          continue;
        }

        break;
      }
      return {pagesLoaded, cancelled: false, timedOut};
    } finally {
      try {
        const delta = (Number(scroller.scrollHeight) || 0) - origScrollHeight;
        scroller.scrollTop = Math.max(0, origScrollTop + Math.max(0, delta));
      } catch {}
    }
  }

  const api = Object.freeze({
    version: 1,
    THOUGHT_SELECTOR,
    EXCLUDED_SELECTOR,
    NOISE_SELECTOR: EXCLUDED_SELECTOR,
    THOUGHT_NOISE_SELECTOR,
    HISTORY_LOADER_SELECTOR,
    HISTORY_LOADER_IGNORE_ANCESTOR,
    matchesSelector,
    closestSelector,
    queryFirst,
    getCleanText,
    computeFence,
    extractMathTex,
    extractCodeBlock,
    escapeTableCell,
    tableToMarkdown,
    listToMarkdown,
    isSafeHref,
    isMeaningfulImage,
    childrenToMarkdown,
    nodeToMarkdown,
    normalizeMarkdown,
    stripLeadingUserPrefix,
    collectNonNested,
    extractSparkThinking,
    extractUserMessage,
    extractModelMessage,
    extractMessages,
    extractTitle,
    countTurns,
    collectConversation,
    findChatHistoryScroller,
    snapshotTurns,
    hasHistoryLoader,
    waitForLoaderToClear,
    dispatchScroll,
    waitForScrollerGrowth,
    loadFullConversationHistory,
  });

  if (existingReg) {
    try {
      existingReg.chatSerializer = api;
    } catch {}
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  return true;
})();
