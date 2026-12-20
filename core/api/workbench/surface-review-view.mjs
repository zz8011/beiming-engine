// 北冥引擎 · 工作台修改单面板：批注与剪辑汇总、一键复制、导出与导入。
// SPDX-License-Identifier: MIT

import { elFactory, formatFrameRange, pad4, setChildren, setFlag, setText } from './dom.mjs';
import { REVIEW_SCHEMA, formatCoord, formatReviewForChat } from './review-state.mjs';

const COPY_NOTICE_MS = 1600;
const FALLBACK_COPY_MSG = '剪贴板受限，已选中下方内容请按 Cmd/Ctrl+C';
const EMPTY_HINT = '点画面加批注，或在时间条切分、选区后一键复制修改单';

function clampFrameToRange(rawFrame, shotId, ctx) {
  const f = Number.isFinite(Number(rawFrame)) ? Math.trunc(Number(rawFrame)) : 0;
  const shots = Array.isArray(ctx?.span?.shots) ? ctx.span.shots : (Array.isArray(ctx?.shots) ? ctx.shots : []);
  const shot = shotId ? shots.find((s) => s?.id === shotId) : null;
  if (shot && Number.isInteger(shot.start) && Number.isInteger(shot.end) && shot.end > shot.start) return Math.max(shot.start, Math.min(shot.end - 1, f));
  return Number.isInteger(ctx?.span?.lo) && Number.isInteger(ctx?.span?.hi) && ctx.span.hi > ctx.span.lo ? Math.max(ctx.span.lo, Math.min(ctx.span.hi - 1, f)) : Math.max(0, f);
}

function describeEdit(edit, ctx) {
  const type = edit?.type ?? '';
  if (type === 'split') {
    const f = Number(edit.atFrame ?? edit.frame ?? 0);
    return { frameLabel: pad4(f), jump: { shotId: edit.shotId ?? null, frame: f }, shot: edit.shotId ?? '', tag: '切分' };
  }
  if (type === 'cut_range' || type === 'range_note') {
    const lo = Number(edit.startFrame ?? 0);
    const hi = Number(edit.endFrame ?? lo);
    const tag = type === 'cut_range' ? '删段' : (edit.category ? `区间·${edit.category}` : '区间批注');
    return { frameLabel: formatFrameRange(lo, hi), jump: { shotId: edit.shotId ?? null, frame: lo }, shot: edit.shotId ?? '', tag };
  }
  if (type === 'trim') {
    const d = Number.isFinite(edit.deltaFrames) ? edit.deltaFrames : ((Number(edit.toFrame) || 0) - (Number(edit.fromFrame) || 0));
    const f = Number(edit.toFrame ?? edit.fromFrame ?? 0);
    return { frameLabel: pad4(f), jump: { shotId: edit.shotId ?? null, frame: clampFrameToRange(f, edit.shotId ?? null, ctx) }, shot: edit.shotId ?? '', tag: `调长 ${d > 0 ? '+' : ''}${d}f` };
  }
  if (type === 'reorder') {
    const to = Array.isArray(edit.toOrder) ? edit.toOrder : [];
    return { frameLabel: '顺序', jump: to[0] ? { shotId: to[0], frame: null } : null, shot: to.join('→'), tag: '重排' };
  }
  return {
    frameLabel: edit?.frame != null ? pad4(edit.frame) : '-',
    jump: edit?.frame != null ? { shotId: edit.shotId ?? null, frame: Number(edit.frame) } : null,
    shot: edit?.shotId ?? '',
    tag: String(type || '调整'),
  };
}

const safeFileSegment = (name) => String(name ?? '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^_+|_+$/g, '') || 'film';

/** 挂载修改单面板（#surface-review）：无副标题、零彩度，后台断开时仍可完整编辑/复制/导出/导入。 */
export function mountReviewSurface(rootEl, {
  reviewState, getExportContext, onJump, onSelectAnnotation, formatForChat, clipboardImpl, downloadImpl,
  setTimeoutImpl = globalThis.setTimeout, clearTimeoutImpl = globalThis.clearTimeout,
} = {}) {
  const doc = rootEl?.ownerDocument ?? globalThis.document;
  if (!rootEl || !doc) return { render() {}, dispose() {} };

  const el = elFactory(doc);
  const btn = (cls, text) => { const n = el('button', cls, text); n.type = 'button'; return n; };
  const formatter = typeof formatForChat === 'function' ? formatForChat : formatReviewForChat;

  // —— 单行动作栏 ——
  const wrap = el('div', 'wb-rev');
  const bar = el('div', 'wb-rev-bar');
  const filtersBox = el('div', 'wb-rev-filters');
  const makeTab = (key, label) => {
    const b = btn('wb-rev-tab');
    b.dataset.filter = key;
    const num = el('span', 'n', '0');
    b.append(el('span', '', `${label} (`), num, el('span', '', ')'));
    return { key, btn: b, num };
  };
  const tabs = [makeTab('all', '全部'), makeTab('annotations', '批注'), makeTab('edits', '剪辑')];
  filtersBox.append(...tabs.map((t) => t.btn));

  const statusEl = el('span', 'wb-rev-status');
  statusEl.setAttribute('role', 'status');
  statusEl.setAttribute('aria-live', 'polite');

  const acts = el('div', 'wb-rev-acts');
  const copyBtn = btn('wb-btn wb-btn-primary wb-btn-s');
  const copyNum = el('span', 'n', '0');
  copyBtn.append(el('span', '', '复制修改单 ('), copyNum, el('span', '', ')'));
  const copyJsonBtn = btn('wb-btn wb-btn-quiet wb-btn-s', '仅 JSON');
  const downloadBtn = btn('wb-btn wb-btn-quiet wb-btn-s', '下载');
  const importBtn = btn('wb-btn wb-btn-quiet wb-btn-s', '导入');
  const viewJsonBtn = btn('wb-btn wb-btn-quiet wb-btn-s', '查看 JSON');
  const clearBtn = btn('wb-btn wb-btn-quiet wb-btn-s', '清空');
  importBtn.setAttribute('aria-expanded', 'false');
  viewJsonBtn.setAttribute('aria-expanded', 'false');
  acts.append(copyBtn, copyJsonBtn, downloadBtn, importBtn, viewJsonBtn, clearBtn);
  bar.append(filtersBox, statusEl, acts);

  const storageWarnEl = Object.assign(el('div', 'wb-rev-storage-warn'), { hidden: true });
  storageWarnEl.setAttribute('role', 'alert');
  storageWarnEl.setAttribute('aria-live', 'assertive');

  const importDrawer = el('div', 'wb-rev-import');
  importDrawer.hidden = true;
  const importInput = Object.assign(el('textarea', 'wb-rev-import-text'), { placeholder: '粘贴修改单 JSON 或含 json 代码块的回复' });
  importInput.setAttribute('aria-label', '粘贴修改单内容');
  const importActs = el('div', 'wb-rev-import-acts');
  const fileLabel = el('label', 'wb-btn wb-btn-s wb-rev-file-btn');
  const fileInput = Object.assign(el('input', 'wb-rev-file'), { type: 'file', accept: '.json,application/json' });
  fileLabel.append(el('span', '', '选择 .json 文件'), fileInput);
  const replaceBtn = btn('wb-btn wb-btn-primary wb-btn-s', '替换导入');
  const mergeBtn = btn('wb-btn wb-btn-s', '合并导入');
  const importCancelBtn = btn('wb-btn wb-btn-quiet wb-btn-s', '取消');
  importActs.append(fileLabel, replaceBtn, mergeBtn, importCancelBtn);
  const importErrEl = Object.assign(el('div', 'wb-rev-error'), { hidden: true });
  importErrEl.setAttribute('role', 'alert');
  importDrawer.append(importInput, importActs, importErrEl);

  const jsonBox = Object.assign(el('textarea', 'wb-rev-json'), { readOnly: true, hidden: true });
  jsonBox.setAttribute('aria-label', '修改单 JSON');
  const emptyEl = el('div', 'wb-rev-empty', EMPTY_HINT);
  const listEl = Object.assign(el('div', 'wb-rev-list'), { hidden: true });

  wrap.append(bar, storageWarnEl, importDrawer, jsonBox, emptyEl, listEl);
  rootEl.textContent = '';
  rootEl.append(wrap);

  let disposed = false;
  let filter = 'all';
  let importOpen = false;
  let jsonOpen = false;
  let jsonFallbackText = null;
  let editingKey = null;
  let statusTimer = null;
  let lastDataSig = '';
  let lastListSig = '';
  let lastJsonSig = '';
  const cleanups = [];

  const listen = (target, type, fn) => {
    if (!target?.addEventListener) return;
    target.addEventListener(type, fn);
    cleanups.push(() => target.removeEventListener?.(type, fn));
  };

  function clearStatusTimer() {
    if (statusTimer != null) { clearTimeoutImpl(statusTimer); statusTimer = null; }
  }

  function showStatus(msg, { warn = false, ttlMs = 0 } = {}) {
    clearStatusTimer();
    setText(statusEl, msg);
    setFlag(statusEl, 'warn', warn);
    if (ttlMs > 0) {
      statusTimer = setTimeoutImpl(() => {
        statusTimer = null;
        if (!disposed) { setText(statusEl, ''); setFlag(statusEl, 'warn', false); }
      }, ttlMs);
      statusTimer?.unref?.();
    }
  }

  const totalCount = () => (reviewState?.annotations?.length ?? 0) + (reviewState?.edits?.length ?? 0);

  function currentDoc() {
    const ctx = typeof getExportContext === 'function' ? (getExportContext() ?? {}) : {};
    if (typeof reviewState?.exportDocument === 'function') return reviewState.exportDocument(ctx);
    return {
      schema: REVIEW_SCHEMA,
      exportedAt: new Date().toISOString(),
      film: ctx.film ?? { id: ctx.filmId ?? '', baseRev: ctx.rev ?? 0 },
      shots: Array.isArray(ctx.shots) ? ctx.shots : [],
      annotations: Array.isArray(reviewState?.annotations) ? reviewState.annotations : [],
      edits: Array.isArray(reviewState?.edits) ? reviewState.edits : [],
      pendingParamOps: Array.isArray(ctx.pendingParamOps) ? ctx.pendingParamOps : [],
      summary: '',
    };
  }

  async function writeClipboard(text) {
    const clip = clipboardImpl ?? globalThis.navigator?.clipboard;
    const write = typeof clip?.writeText === 'function' ? (t) => clip.writeText(t) : (typeof clip === 'function' ? clip : null);
    if (!write) return { ok: false, error: 'clipboard unavailable' };
    try { await write(text); return { ok: true }; }
    catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
  }

  async function copyFormatted(includeSummary) {
    if (totalCount() === 0) return false;
    const text = formatter(currentDoc(), { includeSummary });
    const res = await writeClipboard(text);
    if (disposed) return false;
    if (res.ok) { showStatus('已复制', { ttlMs: COPY_NOTICE_MS }); return true; }
    jsonOpen = true;
    jsonFallbackText = text;
    lastJsonSig = `fb:${text}`;
    viewJsonBtn.setAttribute('aria-expanded', 'true');
    jsonBox.hidden = false;
    jsonBox.value = text;
    jsonBox.focus?.();
    jsonBox.select?.();
    jsonBox.setSelectionRange?.(0, text.length);
    showStatus(FALLBACK_COPY_MSG, { warn: true });
    return false;
  }

  function downloadJson() {
    if (totalCount() === 0) return;
    const ctx = typeof getExportContext === 'function' ? (getExportContext() ?? {}) : {};
    const exportDoc = currentDoc();
    const content = formatter(exportDoc, { includeSummary: false });
    const filmId = safeFileSegment(exportDoc?.film?.id ?? ctx.film?.id ?? ctx.filmId ?? 'film');
    const rev = exportDoc?.film?.baseRev ?? ctx.film?.baseRev ?? ctx.rev ?? 0;
    const filename = `${filmId}-review-v${rev}.json`;
    if (typeof downloadImpl === 'function') {
      downloadImpl({ filename, content, mime: 'application/json' });
      showStatus(`已下载 ${filename}`, { ttlMs: COPY_NOTICE_MS });
      return;
    }
    const URLApi = globalThis.URL;
    if (typeof globalThis.Blob !== 'function' || typeof URLApi?.createObjectURL !== 'function') return;
    const url = URLApi.createObjectURL(new globalThis.Blob([content], { type: 'application/json' }));
    try { const a = el('a'); a.href = url; a.download = filename; a.click?.(); }
    finally { URLApi.revokeObjectURL?.(url); }
    showStatus(`已下载 ${filename}`, { ttlMs: COPY_NOTICE_MS });
  }

  const setImportError = (msg) => { setText(importErrEl, msg || ''); importErrEl.hidden = !msg; };
  const setImportOpen = (open) => {
    importOpen = open;
    importDrawer.hidden = !open;
    importBtn.setAttribute('aria-expanded', String(open));
    setImportError('');
    if (open) importInput.focus?.();
  };

  function runImport(mode) {
    const raw = String(importInput.value ?? '');
    if (!raw.trim()) { setImportError('请先粘贴或选择修改单 JSON'); return; }
    const ctx = typeof getExportContext === 'function' ? (getExportContext() ?? {}) : {};
    const res = reviewState?.importFromText?.(raw, { mode, span: ctx.span });
    if (!res?.ok) { setImportError(res?.error || '导入失败：内容格式不正确'); return; }
    importInput.value = '';
    setImportOpen(false);
    editingKey = null;
    jsonFallbackText = null;
    showStatus(`已导入 ${(res.annotations?.length ?? 0) + (res.edits?.length ?? 0)} 条`, { ttlMs: COPY_NOTICE_MS });
    render();
  }

  for (const tab of tabs) listen(tab.btn, 'click', () => { filter = tab.key; render(); });
  listen(copyBtn, 'click', () => { copyFormatted(true); });
  listen(copyJsonBtn, 'click', () => { copyFormatted(false); });
  listen(downloadBtn, 'click', downloadJson);
  listen(importBtn, 'click', () => setImportOpen(!importOpen));
  listen(viewJsonBtn, 'click', () => {
    jsonOpen = !jsonOpen;
    jsonFallbackText = null;
    lastJsonSig = '';
    viewJsonBtn.setAttribute('aria-expanded', String(jsonOpen));
    render();
  });
  listen(clearBtn, 'click', () => {
    editingKey = null;
    jsonFallbackText = null;
    if (totalCount() > 0) reviewState?.clearAll?.();
    else if (reviewState?.canUndoClear) reviewState?.undoClear?.();
    render();
  });
  listen(replaceBtn, 'click', () => runImport('replace'));
  listen(mergeBtn, 'click', () => runImport('merge'));
  listen(importCancelBtn, 'click', () => setImportOpen(false));
  listen(fileInput, 'change', () => {
    const file = fileInput.files?.[0];
    if (!file || typeof file.text !== 'function') return;
    file.text().then(
      (txt) => { if (!disposed) { importInput.value = txt; setImportError(''); } },
      (err) => { if (!disposed) setImportError(`读取文件失败：${String(err?.message ?? err)}`); },
    );
  });

  function buildRow(entry) {
    const row = el('div', 'wb-rev-item');
    row.dataset.itemKey = entry.key;

    const frameBtn = btn('wb-thumb wb-rev-frame', entry.frameLabel);
    if (!entry.jump) frameBtn.disabled = true;
    frameBtn.addEventListener('click', () => {
      if (entry.jump) onJump?.(entry.jump);
      if (entry.kind === 'ann') onSelectAnnotation?.(entry.id);
    });
    const shotEl = el('span', 'wb-rev-shot n', entry.shot);
    const tagEl = el('span', 'wb-rev-tag', entry.tag);
    tagEl.dataset.kind = entry.kind;
    const meta = entry.coord ? [frameBtn, shotEl, tagEl, el('span', 'wb-rev-coord n', entry.coord)] : [frameBtn, shotEl, tagEl];

    let noteNode;
    if (editingKey === entry.key) {
      const inp = el('input', 'wb-rev-note-input');
      inp.type = 'text';
      inp.value = entry.note;
      inp.setAttribute('aria-label', '编辑修改意见');
      inp.addEventListener('keydown', (ev) => {
        if (ev.isComposing) return;
        if (ev.key === 'Enter') {
          ev.preventDefault?.();
          const next = inp.value.trim();
          if ((entry.kind === 'ann' || entry.editType === 'range_note') && !next) {
            setFlag(inp, 'invalid', true);
            return;
          }
          if (entry.kind === 'ann') reviewState?.updateAnnotation?.(entry.id, { note: next });
          else reviewState?.updateEdit?.(entry.id, { note: next });
          editingKey = null;
          render();
        } else if (ev.key === 'Escape') { ev.preventDefault?.(); editingKey = null; render(); }
      });
      noteNode = inp;
    } else {
      const b = btn('wb-rev-note', entry.note || '添加说明');
      setFlag(b, 'empty', !entry.note);
      b.title = entry.note ? `${entry.note}（点击编辑）` : '点击添加说明';
      b.addEventListener('click', () => {
        editingKey = entry.key;
        render();
        const inp = listEl.querySelector?.('.wb-rev-note-input') ?? listEl.querySelectorAll?.('.wb-rev-note-input')?.[0];
        inp?.focus?.();
        inp?.select?.();
      });
      noteNode = b;
    }

    const delBtn = btn('wb-btn wb-btn-quiet wb-btn-s wb-rev-del', '删');
    delBtn.setAttribute('aria-label', '删除条目');
    delBtn.addEventListener('click', () => {
      if (editingKey === entry.key) editingKey = null;
      if (entry.kind === 'ann') reviewState?.removeAnnotation?.(entry.id);
      else reviewState?.removeEdit?.(entry.id);
      render();
    });

    row.append(...meta, noteNode, delBtn);
    return row;
  }

  function render() {
    if (disposed) return;
    const storageErr = String(reviewState?.lastStorageError ?? '').trim();
    storageWarnEl.hidden = !storageErr;
    setText(storageWarnEl, storageErr ? `本地暂存不可用（${storageErr}），刷新页面将丢失修改单，请及时复制或下载备份` : '');
    const anns = Array.isArray(reviewState?.annotations) ? reviewState.annotations : [];
    const edits = Array.isArray(reviewState?.edits) ? reviewState.edits : [];
    const total = anns.length + edits.length;
    const sig = JSON.stringify([anns, edits]);
    if (sig !== lastDataSig) { lastDataSig = sig; jsonFallbackText = null; }

    const counts = { all: total, annotations: anns.length, edits: edits.length };
    for (const tab of tabs) {
      setText(tab.num, counts[tab.key]);
      const on = filter === tab.key;
      setFlag(tab.btn, 'on', on);
      tab.btn.setAttribute('aria-pressed', String(on));
    }

    setText(copyNum, total);
    copyBtn.disabled = total === 0;
    copyJsonBtn.disabled = total === 0;
    downloadBtn.disabled = total === 0;
    const canUndo = total === 0 && Boolean(reviewState?.canUndoClear);
    setText(clearBtn, canUndo ? '恢复清空' : '清空');
    clearBtn.disabled = total === 0 && !canUndo;

    jsonBox.hidden = !jsonOpen;
    if (jsonOpen) {
      if (jsonFallbackText != null) {
        const fbSig = `fb:${jsonFallbackText}`;
        if (fbSig !== lastJsonSig) { lastJsonSig = fbSig; jsonBox.value = jsonFallbackText; }
      } else {
        const doc = currentDoc();
        const { exportedAt: _ignoredTs, ...stableDoc } = doc ?? {};
        const jsonSig = JSON.stringify(stableDoc);
        if (jsonSig !== lastJsonSig) { lastJsonSig = jsonSig; const want = formatter(doc, { includeSummary: false }); if (jsonBox.value !== want) jsonBox.value = want; }
      }
    }

    const listSig = JSON.stringify([filter, editingKey, anns, edits]);
    if (listSig !== lastListSig) {
      lastListSig = listSig;
      const ctx = typeof getExportContext === 'function' ? (getExportContext() ?? {}) : {};
      const entries = [
        ...(filter !== 'edits' ? anns.map((a) => ({
          key: `ann:${a.id}`, kind: 'ann', id: a.id, frameLabel: pad4(a.frame),
          jump: { shotId: a.shotId ?? null, frame: Number(a.frame ?? 0) },
          shot: a.shotId ?? '', tag: a.category || '其他', coord: formatCoord(a), note: a.note ?? '',
        })) : []),
        ...(filter !== 'annotations' ? edits.map((e) => {
          const info = describeEdit(e, ctx);
          return { key: `edit:${e.id}`, kind: 'edit', editType: e.type, id: e.id, ...info, coord: '', note: e.note ?? '' };
        }) : []),
      ];

      listEl.hidden = entries.length === 0;
      emptyEl.hidden = entries.length > 0;
      setChildren(listEl, entries.length > 0 ? entries.map(buildRow) : []);
      if (entries.length === 0) setText(emptyEl, total === 0 ? EMPTY_HINT : '当前筛选下没有条目');
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearStatusTimer();
    for (const off of cleanups) off();
    cleanups.length = 0;
    rootEl.textContent = '';
  }

  render();
  return { render, copyFormatted, dispose };
}
