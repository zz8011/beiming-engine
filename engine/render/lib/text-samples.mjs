// 渲染旁注与离线 QA 用相同的字框、字体数据与像素对比度。
import fs from 'node:fs';
import path from 'node:path';

export function normalizeItem(t, W, H) {
  if (!t || typeof t !== 'object') return null;
  const text = t.text == null ? '' : String(t.text);
  let box = null;
  if (Array.isArray(t.box) && t.box.length === 4 && t.box.every(Number.isFinite)) box = [t.box[0], t.box[1], t.box[0] + t.box[2], t.box[1] + t.box[3]];
  else if ([t.x0, t.y0, t.x1, t.y1].every(Number.isFinite)) box = [t.x0, t.y0, t.x1, t.y1];
  if (!box) return { bad: true, text };
  return { id: t.id != null ? String(t.id) : text, text, box, alpha: Number.isFinite(t.alpha) ? t.alpha : null, font: typeof t.font === 'string' ? t.font : null, drawn: t.drawn === true, W, H };
}
const overlap = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const area = b => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);

export function loadFaceBytes(face, origin, root) {
  if (face.bin) return Buffer.from(face.bin, 'base64');
  const src = face.src || '';
  if (/^\s*local\(/i.test(src) && !/url\(/i.test(src)) return { local: true };
  const m = /url\(\s*(['"]?)(.*?)\1\s*\)/i.exec(src);
  if (!m) return null;
  let u;
  try { u = new URL(m[2], face.base || origin + '/'); } catch { return null; }
  if (u.protocol === 'data:') {
    const i = u.href.indexOf(',');
    return /;base64/i.test(u.href.slice(0, i)) ? Buffer.from(decodeURIComponent(u.href.slice(i + 1)), 'base64') : Buffer.from(decodeURIComponent(u.href.slice(i + 1)), 'latin1');
  }
  if (u.origin !== origin) return { external: u.href };
  const file = path.join(root, decodeURIComponent(u.pathname));
  if (!file.startsWith(path.resolve(root) + path.sep) || !fs.existsSync(file)) return { missing: u.pathname };
  return fs.readFileSync(file);
}

const lin = v => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const lum = (d, i) => 0.2126 * lin(d[i]) + 0.7152 * lin(d[i + 1]) + 0.0722 * lin(d[i + 2]);
const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
const pctl = (arr, p) => { if (!arr.length) return 0; const s = Float64Array.from(arr).sort(); return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))]; };

// 同一帧「照常」与「关掉文字」两张图里，按方框算文字对比度（两张图都按 sRGB 解码成 WCAG 相对亮度）：
//   方框内差值 ≥ 0.5×P99 的像素是字的笔画核心；方框向外扩 max(4 px, 0.3×字高) 的范围里、差值 < max(6, 0.1×P99) 的像素是字周围
//   没被改动的背景；两者之间（抗锯齿边、辉光）两边都不算。背景只取离笔画近的，不超过 max(4 px, 0.12×字框短边)：牌子、卡片外面的墙不是
//   字的底色，算进来会把「浅底深字的牌子挂在暗墙上」判成看不清；近处几乎都是辉光、剩不下几个像素时才用整圈。字取笔画核心亮度的 P75（亮字）/ P25（暗字），
//   背景取对字不利的一侧四分位（亮字取背景 P75、暗字取 P25），按 WCAG 公式求比值。
//   背景按「照常」那张图取：字后面的半透明底板、描边、暗晕都算进背景（它们本来就是为可读性画的）。
//   字框里差值到了 plate×P99 的像素超过四分之三，多半是字后面的牌子也跟着没了，量到的是牌子对墙（真对照图里量过：只藏字的最多 0.51，
//   连牌子一起藏的 0.86 以上）；带辉光、暗晕的字也这样，两种分不开。记 plate，比值够下限的不算数、改请人看，不够的照样算：发光不是看不清的借口。
//   整层藏掉的只数笔画核心（0.5），半透明底板跟着没了不要紧；作品自己藏字的（?notext=1）数到 0.2；只关文字的藏不掉牌子，不用数（Infinity）。
//   faint：画了东西，可是和背景差得太少，不是还没画出来。
const LOW = 3;   // 各档位质检的下限（profiles.json 的 texts.minContrast）
export function measureContrast(on, off, box, plate = 0.5) {
  const W = on.width, H = on.height;
  const x0 = Math.max(0, Math.floor(box[0])), y0 = Math.max(0, Math.floor(box[1]));
  const x1 = Math.min(W, Math.ceil(box[2])), y1 = Math.min(H, Math.ceil(box[3]));
  if (x1 - x0 < 2 || y1 - y0 < 2) return null;
  const pad = Math.max(4, Math.round(0.3 * (y1 - y0)));
  const X0 = Math.max(0, x0 - pad), Y0 = Math.max(0, y0 - pad), X1 = Math.min(W, x1 + pad), Y1 = Math.min(H, y1 + pad);
  const diffAt = i => Math.max(Math.abs(on.data[i] - off.data[i]), Math.abs(on.data[i + 1] - off.data[i + 1]), Math.abs(on.data[i + 2] - off.data[i + 2]));
  const inner = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) inner.push(diffAt((y * W + x) * 4));
  const top = pctl(inner, 0.99);
  const gone = top >= 24 && inner.filter(d => d >= plate * top).length > 0.75 * inner.length && { plate: true };
  const hi = Math.max(24, 0.5 * top), lo = Math.max(6, 0.1 * top);
  const fg = [], all = [], bgAt = [];
  const w = X1 - X0, h = Y1 - Y0, sum = new Int32Array((w + 1) * (h + 1));   // 笔画像素的积分图：一个方框里有没有笔画，四个数就知道
  for (let y = Y0; y < Y1; y++) for (let x = X0, row = 0; x < X1; x++) {
    const i = (y * W + x) * 4, d = diffAt(i), at = (y - Y0 + 1) * (w + 1) + x - X0 + 1;
    const stroke = x >= x0 && x < x1 && y >= y0 && y < y1 && d >= hi;
    if (stroke) { fg.push(lum(on.data, i)); row++; } else if (d < lo) { all.push(lum(on.data, i)); bgAt.push(at); }
    sum[at] = sum[at - w - 1] + row;
  }
  const r = Math.max(4, Math.round(0.12 * Math.min(x1 - x0, y1 - y0)));
  const near = all.filter((_, k) => {
    const c = bgAt[k] % (w + 1), v = (bgAt[k] - c) / (w + 1), l = Math.max(0, c - 1 - r), t = Math.max(0, v - 1 - r), R = Math.min(w, c + r), B = Math.min(h, v + r);
    return sum[B * (w + 1) + R] - sum[t * (w + 1) + R] - sum[B * (w + 1) + l] + sum[t * (w + 1) + l] > 0;
  });
  const bg = near.length >= Math.max(12, 0.1 * fg.length) ? near : all;
  if (fg.length < Math.max(12, 0.004 * inner.length) || bg.length < 12) {
    return { separable: false, ...gone, fgPixels: fg.length, bgPixels: bg.length, ...(top >= 2 && inner.every(d => d < 24) && { faint: true }) };
  }
  const bright = pctl(fg, 0.5) >= pctl(bg, 0.5);
  const Lf = bright ? pctl(fg, 0.75) : pctl(fg, 0.25);
  const Lb = bright ? pctl(bg, 0.75) : pctl(bg, 0.25);
  const r2 = +ratio(Lf, Lb).toFixed(2);
  if (gone && r2 >= LOW) return { separable: false, ...gone };
  return { separable: true, ...gone, ratio: r2, fg: +Lf.toFixed(4), bg: +Lb.toFixed(4), fgPixels: fg.length, bgPixels: bg.length, textIs: bright ? 'lighter' : 'darker' };
}

// 拿带 ?notext=1 那一页的同一帧当背景。有一条字的牌子也跟着没了，这一页少的就不只是字，同一帧里别的字量出来的也不算数
export function bareContrasts(shots) {
  const all = shots.map(({ on, off, box }) => measureContrast(on, off, box, 0.2));
  return all.some(m => m?.plate) ? all.map(m => (m?.separable && m.ratio >= LOW ? { separable: false, plate: true } : m)) : all;
}

// 取画字不透明度、字框、字体的规则由页面探针与离线判定共用。
export function sampleTextItems(s, derived, W, H) {
  let items;
  if (!derived) items = (s.texts || []).map(t => normalizeItem(t, W, H)).filter(Boolean);
  else {
    const merged = new Map();
    for (const r of [...s.runs.filter(x => x.attached && x.box), ...s.dom]) {
      if (!r.text.trim()) continue;
      const k = r.text.trim();
      const m = merged.get(k);
      if (m) { m.box = [Math.min(m.box[0], r.box[0]), Math.min(m.box[1], r.box[1]), Math.max(m.box[2], r.box[2]), Math.max(m.box[3], r.box[3])]; m.alpha = Math.max(m.alpha, r.alpha ?? 1); }
      else merged.set(k, { id: k, text: k, box: [...r.box], alpha: r.alpha ?? 1, font: r.font });
    }
    items = [...merged.values()];
  }
  return items.map(it => {
    if (it.bad) return it;
    const same = r => r.box && (r.text === it.text || (it.text.includes(r.text) && r.text.trim().length > 0));
    const inside = r => overlap(r.box, it.box) > 0.3 * Math.min(area(r.box), area(it.box) || 1);
    // 探针给出同一帧里文字对得上、（看得见的画布上还要）落在方框内的画字调用：取它们的最大不透明度
    const runs = s.runs.filter(r => same(r) && (!r.attached || inside(r)));
    const alpha = it.alpha ?? (runs.length ? Math.max(...runs.map(r => r.alpha ?? 1)) : null);
    // 没报字体的，只认看得见、落在方框内的字（画布上的、网页元素里的）。离屏画布对不出位置，撞一个字就算的话，会把片名的字体安到字幕头上
    const seen = [...runs.filter(r => r.attached), ...s.dom.filter(r => same(r) && inside(r))];
    const font = it.font || seen.find(r => !r.filter)?.font || seen[0]?.font || null;
    // live：这一帧现写着、看得见、就在方框里的字。知道画面上这一行就是它写的，只有这一种
    return { ...it, alpha, font, live: seen.filter(r => (r.alpha ?? 1) > 0.02).map(r => [r.text, r.font, r.loaded]) };
  });
}
