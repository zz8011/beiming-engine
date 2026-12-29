// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Zero-dependency Editorial Darkroom runtime: EN/ZH toggle, showcase preview/copy, SSOT docs drawer.
const COPY = {
  en: {
    navShowcase: 'Showcase', navDocs: 'Docs', toggle: '中文',
    heroEyebrow: 'OPEN-SOURCE PROCEDURAL FILM ENGINE',
    heroTitle: 'Code as Film, Rendered Deterministically',
    heroSub: 'Four open-source render routes with reproducible CLI pipelines and single-source documentation.',
    ctaShowcase: 'Explore Showcase', ctaDocs: 'Browse Docs', routesLabel: 'RENDER ROUTES',
    routeA: 'Beiming Style · WebGL Cel-Shading', routeB: 'Beiming Native Edition (BNE)', routeC: 'Beiming Code-Animation Styles · 86 Styles', routeD: 'Beiming Ray Tracing · Physical Path Tracing',
    showcaseTitle: 'Open-Source Showcase', showcaseNote: 'Deterministic renders from open-source scenes with verified CLI commands.',
    docsTitle: 'SSOT Documentation', allGroups: 'All', searchLabel: 'Search documentation',
    searchPlaceholder: 'Filter docs by title or path', docsCount: (n, total) => `${n} / ${total} docs`,
    noDocs: 'No matching documentation found.', preview: 'Preview Clip', hidePreview: 'Show Poster',
    copyCli: 'Copy CLI', copied: 'Copied', copyFailed: 'Copy failed', watch: 'Watch MP4', openDoc: 'Read', source: 'GitHub',
    closeDrawer: 'Close', aigcNotice: 'Contains AI-generated imagery',
    loadError: 'Unable to load site data. Please reload or check the GitHub repository.',
    footerMeta: 'MIT License (core & routes A/C/D) · Route B packages/r3d under separate source-available boundary · Open-source media on GitHub Releases.',
  },
  zh: {
    navShowcase: '开源样片', navDocs: '在线文档', toggle: 'EN',
    heroEyebrow: '开源程序化影视渲染引擎',
    heroTitle: '代码即影片 确定性渲染管线',
    heroSub: '四条开源渲染路线、可复现命令行出片流程与单一真源技术文档。',
    ctaShowcase: '浏览样片', ctaDocs: '查阅文档', routesLabel: '四条渲染路线',
    routeA: '北冥风格路线 · WebGL 三渲二', routeB: '北冥原生 · BNE', routeC: '北冥代码动画风格 · 86 式', routeD: '北冥光追 · 物理路径追踪',
    showcaseTitle: '开源合规样片', showcaseNote: '开源场景确定性渲染出片，附带已验证的命令行复现指令。',
    docsTitle: '在线文档（仓库单一真源）', allGroups: '全部', searchLabel: '搜索文档',
    searchPlaceholder: '按标题或路径筛选文档', docsCount: (n, total) => `${n} / ${total} 篇`,
    noDocs: '没有匹配的文档条目。', preview: '站内预览', hidePreview: '返回海报',
    copyCli: '复制命令', copied: '已复制', copyFailed: '复制失败', watch: '新窗播放', openDoc: '阅读', source: '源码',
    closeDrawer: '关闭', aigcNotice: '含 AI 生成图像',
    loadError: '站点数据加载失败，请刷新页面或前往 GitHub 仓库查看。',
    footerMeta: '核心与 A/C/D 路线采用 MIT 许可 · B 路线 packages/r3d 遵循独立源码可用边界 · 开源样片托管于 GitHub Releases。',
  },
};

export function formatAigcDisclosure(item, currentLang = 'en') {
  if (item?.aigc !== true) return null;
  return (COPY[currentLang] || COPY.en).aigcNotice;
}

const el = (tag, attrs = {}, text = '') => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text) node.textContent = text;
  return node;
};

let lang = 'en', activeGroup = 'all', searchQuery = '', activeDoc = null, loadFailed = false, lastFocus = null;
let state = { showcase: [], docs: [], groups: [] };
const copyTimers = new WeakMap();

const REPO_BLOB_BASE = 'https://github.com/zz8011/beiming-engine/blob/main/';
const HTML_ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ' };
const HTML_TAG_RE = /<\/?(?:br|div|span|p|a|img|picture|source|table|thead|tbody|tr|th|td|details|summary|hr|sup|sub|strong|em|b|i|code|pre|h[1-6]|ul|ol|li)\b[^>]*>/gi;
export const decodeHtmlEntities = (s) => String(s || '').replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/g, (m) => HTML_ENTITIES[m] || m);

const hasControlChar = (s) => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
};

export function resolveSafeDocHref(rawHref, docPath = '') {
  const raw = String(rawHref || '').trim();
  if (!raw || hasControlChar(raw) || raw.startsWith('//')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
    } catch { return null; }
  }
  const hashIdx = raw.indexOf('#');
  const hash = hashIdx >= 0 ? raw.slice(hashIdx) : '';
  const pathPart = (hashIdx >= 0 ? raw.slice(0, hashIdx) : raw).split('?')[0];
  if (pathPart.includes('\\')) return null;
  const cleanDoc = String(docPath || '').replace(/^\/+/, '');
  if (!pathPart) return hash && cleanDoc ? `${REPO_BLOB_BASE}${cleanDoc}${hash}` : null;
  const stack = pathPart.startsWith('/') ? [] : (cleanDoc.includes('/') ? cleanDoc.slice(0, cleanDoc.lastIndexOf('/')).split('/').filter(Boolean) : []);
  for (const rawSeg of pathPart.split('/')) {
    if (!rawSeg || rawSeg === '.') continue;
    let decoded;
    try { decoded = decodeURIComponent(rawSeg); } catch { return null; }
    if (decoded.includes('/') || decoded.includes('\\') || decoded.includes(':')) return null;
    if (decoded === '.') continue;
    if (decoded === '..') {
      if (!stack.length) return null;
      stack.pop();
    } else {
      stack.push(rawSeg);
    }
  }
  return stack.length ? `${REPO_BLOB_BASE}${stack.join('/')}${hash}` : null;
}

export function cleanMarkdownText(s, { preserveLinks = false } = {}) {
  return String(s || '').split(/(`[^`]+`)/g).map((seg, i) => {
    if (i % 2 === 1) return decodeHtmlEntities(seg);
    let out = decodeHtmlEntities(seg)
      .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(HTML_TAG_RE, ' ');
    if (!preserveLinks) out = out.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    return out;
  }).join('').replace(/\s+/g, ' ').trim();
}

export function sanitizeExcerpt(s) {
  return cleanMarkdownText(s).replace(/[`*_]+/g, '').replace(/\s+/g, ' ').trim();
}

function appendInlineMarkdown(parent, text, docPath = '', allowLinks = true) {
  const re = allowLinks
    ? /(`[^`]+`|\[([^\]]+)\]\(([^)\s]+)\)|\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g
    : /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('`')) parent.append(el('code', {}, tok.slice(1, -1)));
    else if (allowLinks && m[2] !== undefined) {
      const href = resolveSafeDocHref(m[3], docPath);
      if (href) {
        const a = el('a', { href, target: '_blank', rel: 'noopener noreferrer' });
        appendInlineMarkdown(a, m[2], docPath, false);
        parent.append(a);
      } else {
        appendInlineMarkdown(parent, m[2], docPath, false);
      }
    } else if (tok.startsWith('**')) parent.append(el('strong', {}, tok.slice(2, -2)));
    else parent.append(el('em', {}, tok.slice(1, -1)));
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

const isTableSep = (s) => /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/.test(s);
const splitTableRow = (s) => {
  const trimmed = s.trim();
  const cells = [];
  let cur = '', endedWithDelim = false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') { cur += '|'; i++; endedWithDelim = false; }
    else if (trimmed[i] === '|') { cells.push(cur.trim()); cur = ''; endedWithDelim = true; }
    else { cur += trimmed[i]; endedWithDelim = false; }
  }
  if (!endedWithDelim) cells.push(cur.trim());
  if (trimmed.startsWith('|')) cells.shift();
  return cells;
};

export function renderMarkdownSafe(container, markdown, docPath = '') {
  const nodes = [];
  let inCode = false, codeBuf = [], listBuf = null;
  const flushList = () => { if (listBuf) { nodes.push(listBuf); listBuf = null; } };
  const makeInline = (tag, text) => { const n = el(tag); appendInlineMarkdown(n, text, docPath); return n; };
  const lines = String(markdown || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      flushList();
      if (inCode) { const pre = el('pre'); pre.append(el('code', {}, codeBuf.join('\n'))); nodes.push(pre); codeBuf = []; inCode = false; }
      else { inCode = true; }
      continue;
    }
    if (inCode) { codeBuf.push(line); continue; }
    if (!trimmed || /^<\/?(?:div|picture|source|img|br|table|thead|tbody|tr|th|td|details|summary|hr)\b/i.test(trimmed) || /^!?\[!\[/.test(trimmed) || /^!\[[^\]]*\]\([^)]*\)$/.test(trimmed)) { flushList(); continue; }
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1].trim())) {
      flushList();
      const wrap = el('div', { class: 'table-wrap' }), table = el('table'), thead = el('thead'), tbody = el('tbody');
      const headRow = el('tr');
      for (const cell of splitTableRow(trimmed)) headRow.append(makeInline('th', cleanMarkdownText(cell, { preserveLinks: true })));
      thead.append(headRow);
      i += 2;
      while (i < lines.length && lines[i].trim().includes('|') && !lines[i].trim().startsWith('```')) {
        const tr = el('tr');
        for (const cell of splitTableRow(lines[i].trim())) tr.append(makeInline('td', cleanMarkdownText(cell, { preserveLinks: true })));
        tbody.append(tr);
        i++;
      }
      i--;
      table.append(thead, tbody);
      wrap.append(table);
      nodes.push(wrap);
      continue;
    }
    const clean = cleanMarkdownText(trimmed, { preserveLinks: true });
    if (!clean || /^![A-Za-z0-9]/.test(clean)) { flushList(); continue; }
    const h = /^(#{1,6})\s+(.+)$/.exec(clean);
    if (h) { flushList(); nodes.push(el(`h${h[1].length}`, {}, cleanMarkdownText(h[2]).replace(/[`*_]/g, ''))); continue; }
    if (clean.startsWith('> ')) { flushList(); nodes.push(makeInline('blockquote', clean.slice(2))); continue; }
    const li = /^[-*]\s+(.+)$/.exec(clean);
    if (li) { if (!listBuf) listBuf = el('ul'); listBuf.append(makeInline('li', li[1])); continue; }
    flushList();
    nodes.push(makeInline('p', clean));
  }
  flushList();
  if (inCode && codeBuf.length) { const pre = el('pre'); pre.append(el('code', {}, codeBuf.join('\n'))); nodes.push(pre); }
  container.replaceChildren(...nodes);
}

const setBgInert = (val) => { for (const n of document.querySelectorAll('body > header, body > main, body > footer')) n.inert = val; };

function openDrawer(doc, trigger) {
  const drawer = document.querySelector('[data-doc-drawer]'), backdrop = document.querySelector('[data-drawer-backdrop]');
  if (!drawer || !backdrop) return;
  activeDoc = doc; lastFocus = trigger || document.activeElement;
  document.querySelector('[data-drawer-path]').textContent = doc.path;
  document.querySelector('[data-drawer-title]').textContent = doc.title;
  const gh = document.querySelector('[data-drawer-github]');
  if (gh) gh.href = doc.githubUrl;
  const bodyEl = document.querySelector('[data-drawer-body]');
  renderMarkdownSafe(bodyEl, doc.markdown, doc.path);
  setBgInert(true);
  backdrop.hidden = false; drawer.hidden = false;
  if (bodyEl) bodyEl.scrollTop = 0;
  document.querySelector('[data-drawer-close]')?.focus();
}

function closeDrawer() {
  const drawer = document.querySelector('[data-doc-drawer]'), backdrop = document.querySelector('[data-drawer-backdrop]');
  if (!drawer || !backdrop || drawer.hidden) return;
  drawer.hidden = true; backdrop.hidden = true; activeDoc = null;
  setBgInert(false);
  if (lastFocus?.focus) lastFocus.focus();
}

function renderDocs() {
  const t = COPY[lang];
  const filtersRoot = document.querySelector('[data-doc-filters]');
  if (filtersRoot) {
    const pills = [{ id: 'all', label: t.allGroups }, ...state.groups.map((g) => ({ id: g.id, label: lang === 'zh' ? g.zh : g.en }))];
    filtersRoot.replaceChildren(...pills.map((p) => {
      const btn = el('button', { type: 'button', class: 'pill', role: 'tab', 'aria-selected': String(activeGroup === p.id), 'data-doc-filter': p.id }, p.label);
      btn.addEventListener('click', () => { activeGroup = p.id; renderDocs(); });
      return btn;
    }));
  }
  const q = searchQuery.trim().toLowerCase();
  const filtered = state.docs.filter((d) => (activeGroup === 'all' || d.group === activeGroup) && (!q || `${d.title} ${d.path} ${d.summary || ''}`.toLowerCase().includes(q)));
  const countNode = document.querySelector('[data-docs-count]');
  if (countNode) countNode.textContent = t.docsCount(filtered.length, state.docs.length);
  const listRoot = document.querySelector('[data-docs-list]');
  if (!listRoot) return;
  if (!filtered.length) { listRoot.replaceChildren(el('p', { class: 'muted' }, t.noDocs)); return; }
  listRoot.replaceChildren(...filtered.map((doc) => {
    const item = el('article', { class: 'doc-item', 'data-doc-item': doc.id });
    const top = el('div', { class: 'doc-top' });
    const btn = el('button', { type: 'button', class: 'doc-open', 'data-doc-open': doc.id }, doc.title);
    btn.addEventListener('click', () => openDrawer(doc, btn));
    top.append(btn, el('span', { class: 'tag mono' }, (doc.lang || 'en').toUpperCase()));
    const foot = el('div', { class: 'doc-foot' });
    const readBtn = el('button', { type: 'button', class: 'btn-ghost btn-sm' }, t.openDoc);
    readBtn.addEventListener('click', () => openDrawer(doc, readBtn));
    foot.append(readBtn, el('a', { href: doc.githubUrl, target: '_blank', rel: 'noopener' }, `${t.source} ↗`));
    item.append(top, el('span', { class: 'doc-path mono' }, doc.path), el('p', { class: 'doc-summary' }, sanitizeExcerpt(doc.summary || doc.path)), foot);
    return item;
  }));
}

function render() {
  const t = COPY[lang];
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  for (const node of document.querySelectorAll('[data-i18n]')) {
    const key = node.getAttribute('data-i18n');
    if (typeof t[key] === 'string') node.textContent = t[key];
  }
  const toggleBtn = document.querySelector('[data-lang-toggle]');
  if (toggleBtn) toggleBtn.textContent = t.toggle;
  const searchInput = document.querySelector('[data-doc-search]');
  if (searchInput) searchInput.setAttribute('placeholder', t.searchPlaceholder);
  const errNode = document.querySelector('[data-site-error]');
  if (errNode) { errNode.hidden = !loadFailed; errNode.textContent = loadFailed ? t.loadError : ''; }

  const grid = document.querySelector('[data-showcase-grid]');
  if (grid) {
    grid.replaceChildren(...state.showcase.map((item) => {
      const card = el('article', { class: 'card', 'data-showcase-card': item.id });
      const media = el('div', { class: 'media-frame' });
      const title = lang === 'zh' ? item.title_zh : item.title_en;
      const makePoster = () => el('img', { src: item.poster_url, alt: title, loading: 'eager', decoding: 'async' });
      media.append(makePoster());
      const body = el('div', { class: 'card-body' });
      const meta = el('div', { class: 'meta-row' });
      const aigcText = formatAigcDisclosure(item, lang);
      meta.append(el('span', { class: 'tag tag-route mono' }, item.route), el('span', { class: 'tag mono' }, `${item.resolution} · ${item.fps}fps · ${item.duration_sec}s`), ...(aigcText ? [el('span', { class: 'tag tag-aigc', 'data-aigc-disclosure': 'true' }, aigcText)] : []));
      const cmdBar = el('div', { class: 'cmd-bar' });
      const copyBtn = el('button', { type: 'button', class: 'btn-ghost btn-sm', 'data-copy-cli': item.id }, t.copyCli);
      copyBtn.addEventListener('click', async () => {
        clearTimeout(copyTimers.get(copyBtn));
        let ok = false;
        if (typeof navigator.clipboard?.writeText === 'function') {
          try { await navigator.clipboard.writeText(item.command); ok = true; } catch { ok = false; }
        }
        copyBtn.textContent = ok ? COPY[lang].copied : COPY[lang].copyFailed;
        copyTimers.set(copyBtn, setTimeout(() => { copyBtn.textContent = COPY[lang].copyCli; copyTimers.delete(copyBtn); }, 1600));
      });
      cmdBar.append(el('code', {}, item.command), copyBtn);
      const actions = el('div', { class: 'card-actions' });
      let playing = false;
      const previewBtn = el('button', { type: 'button', class: 'btn-ghost btn-sm', 'data-preview-toggle': item.id }, t.preview);
      previewBtn.addEventListener('click', () => {
        playing = !playing; previewBtn.textContent = playing ? COPY[lang].hidePreview : COPY[lang].preview;
        media.replaceChildren(playing ? el('video', { src: item.video_url, poster: item.poster_url, controls: '', playsinline: '', preload: 'metadata' }) : makePoster());
      });
      actions.append(previewBtn, el('a', { href: item.video_url, target: '_blank', rel: 'noopener' }, `${t.watch} ↗`));
      const noteText = typeof item.note === 'string' ? item.note.trim() : '';
      const noteNode = noteText ? [el('p', { class: 'card-note mono', 'data-showcase-note': item.id }, noteText)] : [];
      body.append(meta, el('h3', {}, title), el('p', { class: 'card-summary' }, lang === 'zh' ? item.summary_zh : item.summary_en), ...noteNode, cmdBar, actions);
      card.append(media, body);
      return card;
    }));
  }
  renderDocs();
  if (activeDoc) openDrawer(activeDoc, lastFocus);
}

function bindShellControls() {
  document.querySelector('[data-lang-toggle]')?.addEventListener('click', () => { lang = lang === 'en' ? 'zh' : 'en'; render(); });
  document.querySelector('[data-doc-search]')?.addEventListener('input', (e) => { searchQuery = e.target.value || ''; renderDocs(); });
  document.querySelector('[data-drawer-close]')?.addEventListener('click', closeDrawer);
  document.querySelector('[data-drawer-backdrop]')?.addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeDrawer(); return; }
    const drawer = document.querySelector('[data-doc-drawer]');
    if (e.key !== 'Tab' || !drawer || drawer.hidden) return;
    const focusables = [...drawer.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')];
    if (!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if (e.shiftKey && (document.activeElement === first || !drawer.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (document.activeElement === last || !drawer.contains(document.activeElement))) { e.preventDefault(); first.focus(); }
  });
}

async function init() {
  bindShellControls();
  render();
  const [scRes, docRes] = await Promise.all([fetch('./data/showcase.json'), fetch('./data/docs.json')]);
  if (!scRes.ok || !docRes.ok) throw new Error(`Failed to load site data (${scRes.status}/${docRes.status})`);
  const [sc, docs] = await Promise.all([scRes.json(), docRes.json()]);
  state = { showcase: sc.items || [], docs: docs.docs || [], groups: docs.groups || [] };
  loadFailed = false;
  render();
}

if (typeof document !== 'undefined') {
  init().catch((err) => { loadFailed = true; render(); console.error('[beiming-pages]', err); });
}
