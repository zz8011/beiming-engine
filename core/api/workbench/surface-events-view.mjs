// 北冥引擎 · 工作台「记录」一块的页面部分：一条记录怎么说给人听、一条一行怎么画（事件归并在 surface-events.mjs）。
// SPDX-License-Identifier: MIT

import { clockText, elFactory, pad4, playEnter, setChildren, setFlag, setText } from './dom.mjs';

const JOB_TEXT = Object.freeze({
  render: '出片', verify: '质检', deliver: '交付', review: '审片',
  delegate: '派活', fabricate: '造道具', 'audio-resolve': '配音轨', harvest: '收素材',
});
const APPROVAL_TEXT = Object.freeze({ spend: '要花钱', look: '定画风', animatic: '定动态分镜', final: '定成片' });
const QA_JUMP_LIMIT = 12;

const errorText = (error) => (error && typeof error === 'object'
  ? [error.code, error.message].filter(Boolean).join(': ') || JSON.stringify(error)
  : String(error ?? ''));

const secondsBetween = (from, to) => {
  const ms = new Date(to).getTime() - new Date(from).getTime();
  return from != null && to != null && Number.isFinite(ms) && ms >= 100 ? `用了 ${(ms / 1000).toFixed(1)} 秒` : '';
};

/**
 * 一条记录怎么说给人听：{ s 圆点状态, text 正文, note 次要的等宽小字, raw 报错原文, progress 0..1, passes 分段条, jumps 可点的帧, live 还在进行 }。
 */
export function describeLogEntry(entry = {}) {
  switch (entry.kind) {
    case 'job': {
      const name = JOB_TEXT[entry.action] ?? '任务';
      if (entry.status === 'running') {
        return { s: entry.live ? 'busy' : '', live: entry.live, text: `开始${name}`, note: [entry.stage, entry.jobId].filter(Boolean).join(' · '), progress: entry.live ? entry.progress : null };
      }
      const note = [secondsBetween(entry.startedTs, entry.ts), entry.jobId].filter(Boolean).join(' · ');
      if (entry.status === 'succeeded') return { s: 'ok', text: `${name}完成`, note };
      if (entry.status === 'failed') return { s: 'bad', text: `${name}失败`, note, raw: errorText(entry.error) };
      if (entry.status === 'cancelled') return { s: 'warn', text: `${name}取消了`, note };
      return { s: '', text: `${name} ${entry.status}`, note };
    }
    case 'rev': {
      if (!(entry.prevRev >= 1)) return { s: '', text: `建好了，版本 ${entry.rev}` };
      const shots = entry.touchedShots.join('、');
      const changed = entry.opCount > 0 ? `${shots ? `${shots} ` : ''}改了 ${entry.opCount} 处` : shots;
      return { s: '', text: [`版本 ${entry.prevRev} → ${entry.rev}`, changed, entry.rebased ? '和新版本的改动自动合并了' : ''].filter(Boolean).join(' · ') };
    }
    case 'frames':
      return { s: '', text: entry.count > 1 ? `出了 ${entry.count} 帧，最新` : '出了一帧', jumps: [{ ...entry.last, message: '' }] };
    case 'receipt': {
      const r = entry.receipt;
      const [a, b] = r.frameRange;
      return {
        s: '', text: `${r.shotId} ${pad4(a)}${b !== a ? `–${pad4(b)}` : ''} 渲了 ${(r.wallTotalMs / 1000).toFixed(2)} 秒`,
        note: [r.backend !== 'unknown' ? r.backend : '', r.vramPeakMB > 0 ? `显存 ${Math.round(r.vramPeakMB)} MB` : ''].filter(Boolean).join(' · '),
        passes: r.passes,
      };
    }
    case 'asset':
      return entry.manifoldOk ? { s: 'ok', text: `道具 ${entry.assetRef} 好了` } : { s: 'warn', text: `道具 ${entry.assetRef} 有破面` };
    case 'qa':
      return {
        s: entry.ok ? 'ok' : 'bad', text: entry.ok ? '质检过了' : '质检没过',
        note: [entry.layer, entry.gate].filter(Boolean).join(' / '),
        jumps: entry.jumps.slice(0, QA_JUMP_LIMIT), moreJumps: Math.max(0, entry.jumps.length - QA_JUMP_LIMIT),
      };
    case 'audio':
      return { s: '', text: `音轨到了 · ${entry.count} 条` };
    case 'approval': {
      const what = entry.what === 'spend' && entry.estCostUsd > 0 ? `预计要花 $${entry.estCostUsd.toFixed(2)}` : (APPROVAL_TEXT[entry.what] ?? '');
      if (!entry.resolved) return { s: entry.live ? 'warn' : '', live: entry.live, text: `等你批准${what ? `：${what}` : ''}`, note: entry.approvalId };
      return { s: entry.approved ? 'ok' : 'bad', text: [entry.approved ? '批准了' : '驳回了', what, entry.signedBy].filter(Boolean).join(' · '), note: entry.approvalId };
    }
    case 'tool': {
      if (!entry.done) return { s: 'busy', live: true, text: '代理在执行', note: entry.verb };
      if (entry.ok === false) return { s: 'bad', text: '代理这一步没成', note: entry.verb, raw: entry.errorCode ? String(entry.errorCode) : '' };
      return { s: '', text: '代理执行了', note: [entry.verb, entry.wallMs > 0 ? `${(entry.wallMs / 1000).toFixed(1)} 秒` : ''].filter(Boolean).join(' · ') };
    }
    case 'link':
      if (entry.connected) return { s: 'ok', text: '重新连上了' };
      if (entry.down) return { s: 'bad', text: '后台停了' };
      return { s: 'warn', text: entry.wasConnected ? '连接断了，正在重连' : '没连上，正在重试' };
    default:
      return { s: '', text: String(entry.kind ?? '') };
  }
}

/**
 * 把「记录」一块挂进容器（零框架）。一条一行，最新的在最下；行按记录缓存，只有内容变了的那一行才动。
 */
export function mountEventsSurface(rootEl, state, handlers = {}) {
  const doc = rootEl?.ownerDocument ?? globalThis.document;
  if (!rootEl || !doc) return { render() {} };
  const el = elFactory(doc);
  const box = el('div', 'wb-log');
  rootEl.textContent = '';
  rootEl.append(box);
  const rows = new Map();
  let mounted = false;

  function fill(rec, entry) {
    const d = describeLogEntry(entry);
    rec.dot.dataset.s = d.s ?? '';
    setText(rec.time, clockText(entry.ts));
    setText(rec.text, d.text);
    setText(rec.note, d.note ?? '');
    setFlag(rec.row, 'live', Boolean(d.live));
    const kids = [rec.dot, rec.time, rec.body];
    if (d.raw) {
      rec.raw ??= el('pre', 'wb-raw');
      setText(rec.raw, d.raw);
      kids.push(rec.raw);
    }
    if (d.progress != null) {
      if (!rec.prog) {
        rec.prog = el('div', 'wb-prog');
        rec.progFill = el('i');
        rec.prog.append(rec.progFill);
      }
      if (rec.progFill.style) rec.progFill.style.transform = `scaleX(${d.progress})`;
      kids.push(rec.prog);
    }
    if (d.passes?.length > 0) {
      // 分段条：每一段是一个环节占的时间，悬停看是哪个环节、多少毫秒。
      rec.bar = el('div', 'wb-pass-bar');
      for (const p of d.passes) {
        const seg = el('span', 'wb-pass-seg');
        seg.title = `${p.name} ${p.ms.toFixed(1)} 毫秒`;
        if (seg.style) seg.style.flexGrow = String(Math.max(1, Math.round(p.pct)));
        rec.bar.append(seg);
      }
      kids.push(rec.bar);
    }
    if (d.jumps?.length > 0) {
      // 可以点的帧号：和片条里的长得一样，点了跳到那一帧。
      rec.more = el('div', 'wb-log-more');
      for (const target of d.jumps) {
        const btn = el('button', 'wb-thumb', `${target.shotId ? `${target.shotId} · ` : ''}${pad4(target.frame)}`);
        btn.type = 'button';
        btn.addEventListener('click', () => handlers.onJumpToFrame?.(target));
        rec.more.append(btn);
        const why = [target.dimension ?? target.code, target.message].filter(Boolean).join(' ');
        if (why) rec.more.append(el('span', '', why));
      }
      if (d.moreJumps > 0) rec.more.append(el('span', '', `还有 ${d.moreJumps} 处没列出来`));
      kids.push(rec.more);
    }
    setChildren(rec.row, kids);
  }

  function render() {
    const out = [];
    const fresh = [];
    for (const entry of state.log) {
      let rec = rows.get(entry.id);
      if (!rec) {
        rec = { row: el('div', 'wb-log-row'), dot: el('i', 'wb-dot'), time: el('time', 'wb-log-time'), body: el('div', 'wb-log-body'), text: el('span'), note: el('span', 'n'), v: -1 };
        rec.body.append(rec.text, rec.note);
        rows.set(entry.id, rec);
        if (mounted) fresh.push(rec.row);
      }
      if (rec.v !== entry.v) {
        rec.v = entry.v;
        fill(rec, entry);
      }
      out.push(rec.row);
    }
    if (rows.size > out.length) {
      const alive = new Set(state.log.map((entry) => entry.id));
      for (const id of [...rows.keys()]) if (!alive.has(id)) rows.delete(id);
    }
    setChildren(box, out);
    for (const row of fresh) playEnter(row);
    mounted = true;
  }

  render();
  return { render };
}
