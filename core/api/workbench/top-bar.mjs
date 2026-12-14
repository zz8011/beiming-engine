// 北冥引擎 · 工作台顶栏：片号、版本号、连接状态。
// SPDX-License-Identifier: MIT

import { play, setFlag, setText } from './dom.mjs';

// 后台停了的时候：能动手的地方整块失效；画面批注叠层与修改单仍可用；参数只是不能改，还能翻、能选中复制（要让人把没提交的改动记下来）。
const FROZEN_WHEN_DOWN = '.wb-crosshair, .wb-at-tl, .wb-at-bl, .wb-reel, .wb-actions, .wb-lanes, .wb-tt, .wb-approvals, #surface-events .wb-thumb';

// 顶栏：片号就是标题；版本号变了，新的数自下滑入；右上一个点说连没连上。后台停了时，最上面横出一行说清楚。
export function mountTopBar(doc, filmId) {
  const byId = (id) => doc?.getElementById?.(id) ?? null;
  const filmEl = byId('wb-film');
  const revEl = byId('wb-rev');
  const linkEl = byId('wb-link');
  const rootEl = byId('workbench-root');
  const downEl = byId('wb-down');
  const downNote = downEl ? doc.createElement('span') : null;
  if (downEl) {
    const what = doc.createElement('b');
    what.textContent = '后台停了';
    downEl.append(what, downNote);
  }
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
  let frozen = false;
  return {
    render({ rev, link, dirty = 0 }) {
      if (revEl && rev !== shownRev) {
        const next = doc.createElement('span');
        next.textContent = `版本 ${rev}`;
        revEl.textContent = '';
        revEl.append(next);
        if (shownRev != null) play(next, [{ transform: 'translateY(100%)', opacity: 0 }, { transform: 'none', opacity: 1 }]);
        shownRev = rev;
      }
      if (dot) {
        dot.dataset.s = { on: 'ok', wait: 'busy', down: 'bad' }[link] ?? 'lost';
        const text = { lost: '连接断了，正在重连', failed: '没连上，正在重试', down: '后台停了' }[link] ?? '';
        setText(label, text);
        linkEl.title = text || (link === 'on' ? '已连上' : '正在连接');
      }
      const down = link === 'down';
      if (downEl) {
        downEl.hidden = !down;
        if (down) {
          setText(downNote, dirty > 0
            ? `这一页现在动不了。还有 ${dirty} 处改动没提交，带不过去，关掉这一页之前先记下来。后台重新启动后网址会变，要从新网址打开。`
            : '这一页现在动不了，画面停在最后一刻。后台重新启动后网址会变，要从新网址打开。');
        }
      }
      if (down || frozen) {
        frozen = down;
        setFlag(rootEl, 'down', down);
        for (const node of rootEl?.querySelectorAll?.(FROZEN_WHEN_DOWN) ?? []) node.inert = down;
        for (const node of rootEl?.querySelectorAll?.('.wb-form input') ?? []) node.readOnly = down;
      }
    },
  };
}
