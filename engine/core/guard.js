// 北冥引擎 · 参数写错时说出来：three 和着色器遇到不认识的名字都不吭声，画面只是悄悄不对。
//   hint(message)      写了不起作用、又不至于出不了图的，提醒一句；同一句只说一次，渲染器按开头的 [提醒] 转给人看（engine/render/page.mjs）
//   trackReads(obj)    → { obj: 同内容的代理, unread(keys) }：记下哪些键被读过，写了却没人读的多半是名字写错了
//   setColor(out, v)   把颜色名 / '#hex' / 0xhex 写进 THREE.Color；不认识的直接报错（three 的 Color.set 只在控制台说一句，颜色不变）
const said = new Set();

export function hint(message) {
  if (said.has(message)) return;
  said.add(message);
  console.warn(`[提醒] ${message}`);
}

export function trackReads(obj) {
  const read = new Set();
  return { obj: new Proxy(obj, { get: (t, k) => { read.add(k); return t[k]; } }), unread: keys => keys.filter(k => !read.has(k)) };
}

export function setColor(out, v) {
  if (out.setRGB(-1, -1, -1).set(v).r < 0) throw new TypeError(`不认识的颜色：${String(v).slice(0, 40) || '（空的）'}。能写 '#rgb'、'#rrggbb'（不带透明度）、0xhex、颜色名、rgb(r, g, b)`);
  return out;
}
