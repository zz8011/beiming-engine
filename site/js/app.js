// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine
// Zero-dependency Pages runtime: renders data/showcase.json & data/docs.json with EN/ZH toggle.
const COPY = {
  en: {
    navShowcase: 'Showcase', navDocs: 'Docs', toggle: '中文',
    heroTitle: 'Code as Film · Open-Source Procedural Rendering',
    heroSub: 'Deterministic multi-route film rendering (WebGPU Toon, Native BNE, 2D Code Animation, GPU PathTrace) with SSOT documentation.',
    showcaseTitle: 'Open-Source Showcase', docsTitle: 'Documentation (Single Source of Truth)',
    watch: 'Watch MP4', source: 'GitHub Source', aigcNotice: 'Contains AI-generated imagery',
  },
  zh: {
    navShowcase: '开源样片', navDocs: '在线文档', toggle: 'EN',
    heroTitle: '代码即影片 · 开源程序化影视渲染引擎',
    heroSub: '确定性四路线渲染（WebGPU 三渲二、原生 BNE、2D 代码动画、GPU 物理路径追踪）与单一真源在线文档。',
    showcaseTitle: '开源合规样片', docsTitle: '在线文档（仓库单一真源）',
    watch: '播放 MP4', source: '查看源码', aigcNotice: '含 AI 生成图像',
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

let lang = 'en';
let state = { showcase: [], docs: [], groups: [] };

function render() {
  const t = COPY[lang];
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  for (const node of document.querySelectorAll('[data-i18n]')) {
    const key = node.getAttribute('data-i18n');
    if (t[key]) node.textContent = t[key];
  }
  const toggleBtn = document.querySelector('[data-lang-toggle]');
  if (toggleBtn) toggleBtn.textContent = t.toggle;

  const grid = document.querySelector('[data-showcase-grid]');
  if (grid) {
    grid.replaceChildren(...state.showcase.map((item) => {
      const card = el('article', { class: 'card', 'data-showcase-card': item.id });
      card.append(el('img', { src: item.poster_url, alt: lang === 'zh' ? item.title_zh : item.title_en, loading: 'lazy' }));
      const body = el('div', { class: 'card-body' });
      const aigcText = formatAigcDisclosure(item, lang);
      body.append(
        el('span', { class: 'badge' }, `${item.route} · ${item.resolution} · ${item.fps}fps · ${item.duration_sec}s`),
        ...(aigcText ? [el('span', { class: 'badge', 'data-aigc-disclosure': 'true' }, aigcText)] : []),
        el('h3', {}, lang === 'zh' ? item.title_zh : item.title_en),
        el('p', { class: 'muted' }, lang === 'zh' ? item.summary_zh : item.summary_en),
        el('code', {}, item.command),
        ...(item.note ? [el('p', { class: 'muted', 'data-showcase-note': 'true' }, item.note)] : []),
        el('a', { href: item.video_url, target: '_blank', rel: 'noopener' }, `${t.watch} ↗`),
      );
      card.append(body);
      return card;
    }));
  }

  const docsRoot = document.querySelector('[data-docs-list]');
  const reader = document.querySelector('[data-doc-reader]');
  if (docsRoot) {
    const byGroup = new Map();
    for (const d of state.docs) {
      if (!byGroup.has(d.group)) byGroup.set(d.group, []);
      byGroup.get(d.group).push(d);
    }
    docsRoot.replaceChildren(...state.groups.map((g) => {
      const sec = el('div', { class: 'docs-group', 'data-doc-group': g.id });
      sec.append(el('h3', {}, lang === 'zh' ? g.zh : g.en));
      const ul = el('ul', { class: 'docs-list' });
      for (const doc of byGroup.get(g.id) || []) {
        const li = el('li', { class: 'doc-item', 'data-doc-item': doc.id });
        const btn = el('button', { type: 'button' }, doc.title);
        btn.addEventListener('click', () => {
          if (!reader) return;
          reader.hidden = false;
          reader.textContent = `${doc.path}\n\n${doc.markdown}`;
        });
        li.append(btn, el('p', { class: 'muted' }, doc.summary || doc.path), el('a', { href: doc.githubUrl, target: '_blank', rel: 'noopener' }, `${t.source} ↗`));
        ul.append(li);
      }
      sec.append(ul);
      return sec;
    }));
  }
}

async function init() {
  const [scRes, docRes] = await Promise.all([fetch('./data/showcase.json'), fetch('./data/docs.json')]);
  if (!scRes.ok || !docRes.ok) throw new Error(`Failed to load site data (${scRes.status}/${docRes.status})`);
  const [sc, docs] = await Promise.all([scRes.json(), docRes.json()]);
  state = { showcase: sc.items || [], docs: docs.docs || [], groups: docs.groups || [] };
  document.querySelector('[data-lang-toggle]')?.addEventListener('click', () => {
    lang = lang === 'en' ? 'zh' : 'en';
    render();
  });
  render();
}

if (typeof document !== 'undefined') {
  init().catch((err) => { console.error('[beiming-pages]', err); });
}
