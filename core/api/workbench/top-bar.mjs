// 北冥引擎 · 工作台顶栏：片号、版本号、连接状态。
// SPDX-License-Identifier: MIT

import { play, setText } from './dom.mjs';

// 顶栏：片号就是标题；版本号变了，新的数自下滑入；右上一个点说连没连上。
export function mountTopBar(doc, filmId) {
  const byId = (id) => doc?.getElementById?.(id) ?? null;
  const filmEl = byId('wb-film');
  const revEl = byId('wb-rev');
  const linkEl = byId('wb-link');
  if (filmEl) filmEl.textContent = filmId;
  if (filmEl && filmId) doc.title = `${filmId} · 北冥工作台`;
  let dot = null;
  let label = null;
  if (linkEl) {
    dot = doc.createElement('i');
    dot.className = 'wb-dot';
    label = doc.createElement('span');
    linkEl.append(dot, label);
  }
  let shownRev = null;
  return {
    render({ rev, link }) {
      if (revEl && rev !== shownRev) {
        const next = doc.createElement('span');
        next.textContent = `版本 ${rev}`;
        revEl.textContent = '';
        revEl.append(next);
        if (shownRev != null) play(next, [{ transform: 'translateY(100%)', opacity: 0 }, { transform: 'none', opacity: 1 }]);
        shownRev = rev;
      }
      if (dot) {
        dot.dataset.s = link === 'on' ? 'ok' : (link === 'wait' ? 'busy' : 'lost');
        const text = link === 'lost' ? '连接断了，正在重连' : (link === 'failed' ? '没连上，正在重试' : '');
        setText(label, text);
        linkEl.title = text || (link === 'on' ? '已连上' : '正在连接');
      }
    },
  };
}
