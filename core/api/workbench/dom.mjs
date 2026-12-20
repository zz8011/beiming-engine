// 北冥引擎 · 工作台三块共用的页面小工具：建节点、只动变了的子节点、一次性动效。
// SPDX-License-Identifier: MIT

// 动效只有这一套：两档时长加一个「时刻」，一条减速曲线（和 styles.css 里的 --t1/--t2/--t3/--ease 是同一组数）。
export const T_FAST = 120;
export const T_BASE = 220;
export const T_MOMENT = 420;
export const EASE = 'cubic-bezier(0.2, 0, 0, 1)';

export const pad4 = (n) => String(Math.max(0, Math.trunc(Number(n) || 0))).padStart(4, '0');
export const formatFrameRange = (startFrame, endFrame) => `[${pad4(startFrame)}, ${pad4(endFrame)})`;
export const isEditableTarget = (n) => Boolean(n && (/^(INPUT|TEXTAREA|SELECT)$/i.test(String(n.tagName ?? '')) || n.isContentEditable === true));
export function formatCoord(ann) {
  const base = `${Number(ann?.x ?? 0).toFixed(2)}, ${Number(ann?.y ?? 0).toFixed(2)}`;
  return ann?.kind === 'box' && ann.w > 0 && ann.h > 0 ? `${base} · ${Number(ann.w).toFixed(2)}×${Number(ann.h).toFixed(2)}` : base;
}

export function elFactory(doc) {
  return function el(tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  };
}

/** 有或没有一个 data-* 标记（样式靠它切状态）。 */
export function setFlag(node, name, on) {
  if (!node?.dataset) return;
  if (on) node.dataset[name] = '';
  else delete node.dataset[name];
}

export function setText(node, text) {
  const next = String(text ?? '');
  if (node.textContent !== next) node.textContent = next;
}

/**
 * 让 parent 的子节点正好是 nodes。还在原位的节点不摘下来重挂：
 * 重挂会丢焦点、打断输入法组字、让正在走的动效从头再来。
 */
export function setChildren(parent, nodes) {
  const cur = parent.children;
  let same = 0;
  while (same < cur.length && same < nodes.length && cur[same] === nodes[same]) same += 1;
  if (same === cur.length) {
    if (same < nodes.length) parent.append(...nodes.slice(same));
    return;
  }
  if (typeof parent.insertBefore === 'function') {
    const keep = new Set(nodes);
    for (const child of [...cur]) if (!keep.has(child)) child.remove();
    nodes.forEach((node, i) => {
      if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] ?? null);
    });
    return;
  }
  parent.textContent = '';
  parent.append(...nodes);
}

/** 一次性动效。系统开了「减少动态效果」时不动；跑完不留样式，不影响之后的状态。 */
export function play(node, keyframes, options = {}) {
  if (typeof node?.animate !== 'function') return null;
  if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return null;
  return node.animate(keyframes, { duration: T_BASE, easing: EASE, ...options });
}

/**
 * 版面变了、一块东西要换位置和大小时：先记下它原来在哪，变完再从原位滑到新位（只动 transform）。
 * 只适合宽高比不变的块（等比缩放，不会拉歪）。
 */
export function flip(node, mutate) {
  const before = node?.getBoundingClientRect?.();
  mutate();
  const after = node?.getBoundingClientRect?.();
  if (!(before?.width > 0) || !(after?.width > 0)) return null;
  const dx = before.left - after.left;
  const dy = before.top - after.top;
  const scale = before.width / after.width;
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(scale - 1) < 0.01) return null;
  return play(node, [
    { transformOrigin: '0 0', transform: `translate(${dx}px, ${dy}px) scale(${scale})` },
    { transformOrigin: '0 0', transform: 'none' },
  ], { duration: T_MOMENT });
}

/** 新出现的一行：自下方淡入。 */
export function playEnter(node) {
  return play(node, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }]);
}

/** 时刻显示成 时:分:秒；拿不到时刻就留空。 */
export function clockText(ts) {
  if (ts == null || ts === '') return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}
