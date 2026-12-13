// 装载和出帧之前的计划：这个镜头装不装得了、要的输出交不交得出、生效的快门、子帧相位、输出尺寸。
// 纯函数，不碰渲染器，页面和 node 两边都引用。交不出的请求一律报带错误码的错，不少交、不换一种交。
import { checkInstanceNames, expandOverlays, implFor, parseCardRef, unfitReason } from '../../cards/runtime.mjs';
import { renderingOf, SHOT_INPUT_EXAM } from '../../kernel/eval/input.mjs';
import { shutterSubs } from '../../../core/kernel/time.mjs';
import { resolveThreeHost, SourceError } from './hosts.mjs';

export { resolveThreeHost, SourceError };

const AUX = ['depth', 'objectId', 'normal', 'motion'];
// 数据层的卡产出的轨道里，这个帧源有地方写的只有相机轨道
const WRITABLE_TRACKS = ['tracks.camera'];
const bad = (message) => new SourceError('usage.bad-argument', message);
// 报错消息里的值：{ toString: 0 }、无原型对象转不成字符串会抛原生 TypeError，丢掉 SourceError.code
const show = (v) => {
  try { return typeof v === 'string' ? JSON.stringify(v) : String(v); } catch { /* 转不成字符串 */ }
  // Symbol.toStringTag 的取值器也可能抛
  try { return Object.prototype.toString.call(v); } catch { return '<unprintable>'; }
};
// 显式写了 null 不能被 ?? 当成没写，悄悄退回默认值
const given = (obj, key) => {
  if (obj != null && Object.hasOwn(obj, key) && obj[key] === null) throw bad(`${key} 不能是 null`);
  return obj?.[key];
};
// opts、shutter 这类参数容器是纯数据：没写可以，写了就必须是普通对象（0n、字符串、数组、Date、Map 这类实例都不行，不然会悄悄退回默认值）。
// 普通对象只有两种：没有原型的，和原型是某个上下文内建的 Object.prototype 的。
// 不拿本上下文的 Object.prototype 比，别的上下文（vm、iframe）造的 {} 也要认；Object.create(无原型字典)、class extends null 的实例多了一层原型，不认。
// 内建的认法照形状仿不出来：它的 constructor 是内建函数 Object（源码文本是 [native code]，自己写的类和函数、bind 出来的、Proxy 包的都不是），
// 而内建 Object 的 prototype 改不了，只指回真的那个根原型（根原型的上一层原型也改不了，这两样不用另判）。
const fnToStr = Function.prototype.toString;
const own = (o, k) => Object.getOwnPropertyDescriptor(o, k)?.value;
const rootProto = (proto) => {
  const C = own(proto, 'constructor');
  // shortcut: 源码文本按 V8 的写法比（node 和页面宿主的 Chromium 都是），换成别的引擎空白不一样、所有 {} 都会被拒，到时改成压掉空白再比
  return typeof C === 'function' && fnToStr.call(C) === 'function Object() { [native code] }' && own(C, 'prototype') === proto;
};
const plain = (v) => {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || rootProto(proto);
};
// 交回一份只有自有数据属性的快照，后面只读快照，页面宿主也拿它进页面：全程不执行调用方的取值器，node 和页面两边读到的是同一份。
// 原型上的值过页面序列化就丢了、Symbol 键和不认识的键两边都读不到，所以一律报错，不猜
const box = (v, name, keys) => {
  if (v === undefined) return v;
  let why = '必须是普通对象', snap;
  try {
    if (plain(v)) {
      const stray = Reflect.ownKeys(v).find((k) => !keys.includes(k)), d = Object.getOwnPropertyDescriptors(v);
      if (stray !== undefined) why = `不认识键 ${show(stray)}`;
      else if (keys.some((k) => (d[k] ? !Object.hasOwn(d[k], 'value') : k in v))) why = `的 ${keys.join('、')} 只能是自有的数据属性`;
      else snap = Object.fromEntries(Object.keys(d).filter((k) => d[k].value !== undefined).map((k) => [k, d[k].value]));
    }
  } catch { /* Proxy 的陷阱抛了：当成不是普通对象 */ }
  if (!snap) throw bad(`${name} ${why}，给的是 ${show(v)}`);
  return snap;
};
const OPT_KEYS = ['scale', 'samples', 'shutter'], SHUTTER_KEYS = ['angle', 'angleDeg', 'samples', 'position'];
const used = (v) => (Array.isArray(v) ? v.length > 0 : v !== null && typeof v === 'object' && Object.keys(v).length > 0);

/** 声明过的输出：outputs 里出现并且取值不是 false；lightgroup:<名> 看 lightgroup:* 这个键 */
export const declared = (caps, name) => {
  const key = name.startsWith('lightgroup:') ? 'lightgroup:*' : name;
  return Object.hasOwn(caps.outputs, key) && caps.outputs[key] !== false;
};

/**
 * 装载之前：input 是镜头输入，env 是运行环境，library 是起帧源时提供的卡 { 卡名: { card, sha256 } }（没提供就是空的）。
 * 装不了就报错，装得了返回 { seed, shutterSamples }：镜头种子，和锁文件里记的子帧采样数（没有锁文件时不出现）。
 * 一个卡实例装得了，要提供了这张卡、锁文件锁的版本和内容哈希就是提供的这一份、它有落在这个帧源或数据层的实现；
 * 数据层的卡还要它产出的轨道这个帧源都有地方写。叠加层展开成卡实例之后同样判。资产这个帧源还没接。
 */
export function planOpen(caps, input, env, library = {}) {
  const { shot } = input, { source, host, mode } = renderingOf(shot);
  if (source !== caps.id) throw bad(`出这个镜头的帧源是 ${source}，不是 ${caps.id}`);
  if (!['draft', 'final'].includes(env.tier)) throw bad(`档位只能是 draft、final，给的是 ${env.tier}`);
  const allowExperimental = Array.isArray(caps.hosts) && caps.hosts.includes('offscreen');
  const resolvedHost = (caps.id === 'three' && (host === 'any' || host === 'offscreen'))
    ? resolveThreeHost(shot, {
      allowExperimental,
      mainline: Boolean(env.mainline || env.mainlineAcceptance),
      exam: Boolean(env.exam || input.exam || input[SHOT_INPUT_EXAM]),
    })
    : host;
  const hostList = Array.isArray(resolvedHost) ? resolvedHost : [resolvedHost];
  if (hostList.some((h) => !caps.hosts.includes(h)) || !caps.modes.includes(mode)) throw new SourceError('contract.unsupported-mode', `${caps.id} 帧源不支持宿主 ${host} 加作者模式 ${mode}`);
  // 用了卡：镜头条目的 cards、镜头输入的 overlays（叠加层展开成卡的实例）有一个不空就算；用了资产：镜头条目的 assets、镜头输入里全片的 assets，有一个不空就算
  const cards = used(shot.cards), overlays = used(input.overlays), assets = used(shot.assets) || used(input.assets);
  if (env.lock === null) {
    // 没有锁文件：种子只能来自镜头条目；卡（含叠加层展开出的卡）和资产的版本、哈希只有锁文件里有
    if (!Number.isInteger(shot.seed)) throw new SourceError('env.lock-required', `没有锁文件，镜头 ${shot.id} 又没写 seed`);
    if (cards || overlays || assets) throw new SourceError('env.lock-required', `没有锁文件，镜头 ${shot.id} 却用了${cards ? '卡' : overlays ? '叠加层' : '资产'}`);
  }
  const why = (use) => {
    const reason = unfitReason(library, env.lock, use, caps.id);
    if (reason) return reason;
    const { card } = library[parseCardRef(use).name];
    const stray = implFor(card, caps.id).livesIn === 'data' ? card.ports.out.filter((p) => !WRITABLE_TRACKS.includes(p.type)).map((p) => p.type) : [];
    return stray.length ? `卡 ${card.id} 产出的 ${stray.join('、')} 这个帧源没有地方写` : null;
  };
  const instances = env.lock === null ? [] : [...(shot.cards ?? []).map((c) => ({ ...c, what: '卡' })), ...expandOverlays(input.overlays).map((c) => ({ ...c, what: '叠加层' }))];
  // shortcut: 资产还没接（固定装载的第 1 步现在没有东西可载），带着锁文件来也装不了；接资产时在这里读锁里的版本和哈希
  const unfit = [...instances.map((c) => [c, why(c.use)]).filter(([, reason]) => reason).map(([c, reason]) => `${c.what} ${c.as}（${reason}）`), ...(assets ? ['资产（还没接）'] : [])];
  // 不少装一样照常装载
  if (unfit.length) throw new SourceError('contract.unsupported-input', `${caps.id} 帧源装不了：${unfit.join('；')}`);
  checkInstanceNames(instances.map((c) => c.as));
  if (env.lock === null) return { seed: shot.seed };
  if (env.lock.film !== undefined && env.lock.film !== input.film) throw bad(`锁文件是片子 ${env.lock.film} 的，不是 ${input.film}`);
  const lockedVer = env.lock.sources?.[caps.id]?.version;
  if (lockedVer !== undefined && lockedVer !== caps.version) throw new SourceError('contract.unsupported-input', `锁文件锁的 ${caps.id} 版本是 ${lockedVer}，当前帧源是 ${caps.version}`);
  const seed = env.lock.seeds?.[shot.id], shutterSamples = env.lock.shots?.[shot.id]?.shutterSamples;
  if (!Number.isInteger(seed) || !Number.isInteger(shutterSamples)) throw bad(`锁文件里没有镜头 ${shot.id} 的种子或子帧采样数`);
  return { seed, shutterSamples };
}

/** 快门角：angleDeg 是契约写法，angle 是兼容写法；两个都写又不相等报错。都没写返回 undefined */
export function shutterAngle(shutter) {
  const s = box(shutter, 'shutter', SHUTTER_KEYS), angleDeg = given(s, 'angleDeg'), angle = given(s, 'angle');
  if (angle !== undefined && angleDeg !== undefined && angle !== angleDeg) throw bad(`快门角 angle（${show(angle)}）和 angleDeg（${show(angleDeg)}）对不上`);
  return angleDeg ?? angle;
}

/**
 * 命令行的快门参数：--shutter <快门角，度> 和 --samples <子帧采样数>，交回 RenderOpts 的 { shutter: { angleDeg?, samples? } }，
 * 没给的不出现；别的参数不管。值域由 planRender 判（快门角 0 配多个采样报 contract.shutter-conflict）。
 * 注意这里的 --samples 是子帧采样数，不是 RenderOpts.samples（每像素采样数）。
 */
const FLAGS = new Map([['--shutter', 'angleDeg'], ['--samples', 'samples']]);
export function parseShutterArgs(argv) {
  const shutter = {};
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s);
    const key = FLAGS.get(flag);
    if (!key) continue;
    const raw = inline ?? argv[++i];
    if (raw === undefined || raw.trim() === '' || !Number.isFinite(Number(raw))) throw bad(`${flag} 要一个数，给的是 ${raw}`);
    shutter[key] = Number(raw);
  }
  return Object.keys(shutter).length ? { shutter } : {};
}

/**
 * 一次 render 的计划。shot 是镜头条目，size 是画幅 [宽, 高]，locked 是 planOpen 的返回值。
 * 返回 { angleDeg, position, shutterSamples, subs, size, pixelSamples, auxSub, layers, aux, renderOpts }：layers 是这次要交的像素输出，aux 是里面有没有辅助层，
 * renderOpts 是判过的 opts 的纯数据快照（只有调用方写了的键），页面宿主拿它而不是调用方的原对象进页面。
 * 取值次序：这次调用 → 锁文件 → 镜头条目 → 能力声明。
 */
export function planRender(caps, shot, size, tier, opts = {}, want, locked = {}) {
  if (!Array.isArray(want) || want.some((n) => typeof n !== 'string') || new Set(want).size !== want.length) throw bad('want 必须是不重复的输出名数组');
  const missing = want.filter((n) => !declared(caps, n));
  if (missing.length) throw new SourceError('contract.unsupported-output', `这个帧源交不出：${missing.join('、')}`);

  const o = box(opts, 'opts', OPT_KEYS);
  const optShutter = box(given(o, 'shutter'), 'shutter', SHUTTER_KEYS), shotShutter = box(given(shot, 'shutter'), 'shutter', SHUTTER_KEYS);
  const angleDeg = shutterAngle(optShutter) ?? shutterAngle(shotShutter) ?? 0;
  // 只认有限的 number：'0'、false 这类会被 >= 隐式转换放过去
  if (typeof angleDeg !== 'number' || !(angleDeg >= 0 && angleDeg <= 360)) throw bad(`快门角必须是 [0, 360] 里的数（度），给的是 ${show(angleDeg)}`);
  const shutterSamples = given(optShutter, 'samples') ?? locked.shutterSamples ?? given(shotShutter, 'samples') ?? (angleDeg === 0 ? 1 : caps.motionBlur.samples);
  if (!Number.isInteger(shutterSamples) || shutterSamples < 1) throw bad(`子帧采样数必须是不小于 1 的整数，给的是 ${show(shutterSamples)}`);
  if (angleDeg === 0 && shutterSamples > 1) throw new SourceError('contract.shutter-conflict', `快门角是 0，子帧采样数却是 ${shutterSamples}`);
  // 快门位置（时间键契约 5.5）：这次调用 → 镜头条目，都没写是 start
  const position = given(optShutter, 'position') ?? given(shotShutter, 'position') ?? 'start';
  if (!['start', 'center', 'end'].includes(position)) throw bad(`快门位置必须是 start、center、end 之一，给的是 ${show(position)}`);

  const preset = shot.tiers?.[tier] ?? {};
  const scale = given(o, 'scale') ?? preset.scale ?? caps[tier].scale;
  const pixelSamples = given(o, 'samples') ?? preset.samples ?? caps[tier].samples;
  if (typeof scale !== 'number' || !(scale > 0 && scale <= 1)) throw bad(`scale 必须在 (0, 1]，给的是 ${show(scale)}`);
  if (!Number.isInteger(pixelSamples) || pixelSamples < 1) throw bad(`每像素采样数必须是不小于 1 的整数，给的是 ${show(pixelSamples)}`);
  // shortcut: 每像素只取 1 个样本（没接多重采样），要更多就报错；颜色层要抗锯齿时再接
  if (pixelSamples !== 1) throw new SourceError('contract.unsupported-option', `这个帧源每像素只取 1 个样本，要的是 ${pixelSamples}`);

  return {
    angleDeg,
    position,
    shutterSamples,
    // 子帧相位相对这一帧的起点；以帧起点为中心、在帧起点关上的快门有负的，落在上一帧（render 照这个算，第 0 帧报错）
    subs: shutterSubs(angleDeg, shutterSamples, position),
    size: [Math.max(1, Math.round(size[0] * scale)), Math.max(1, Math.round(size[1] * scale))],
    pixelSamples,
    // 辅助层和元数据固定取 sub = 0（快门窗口 [f, f + angleDeg / 360) 的起点），不累积
    auxSub: 0,
    // 没要颜色层就是「只要元数据」：不出像素
    layers: want.includes('color') ? want.filter((n) => n !== 'meta') : [],
    aux: want.includes('color') && want.some((n) => AUX.includes(n)),
    renderOpts: { ...o, ...(optShutter && { shutter: optShutter }) },
  };
}

/** 镜头局部帧号的值域 [0, frames)（帧源接口契约 5.13）：render、query 共用，出了值域报 usage.bad-argument（F23） */
export function planFrame(frames, f) {
  if (!Number.isInteger(f) || f < 0 || f >= frames) throw bad(`镜头局部帧号必须在 [0, ${frames})，给的是 ${show(f)}`);
  return f;
}

const QUERY_KEYS = ['kind', 'of', 'against', 'tol'];
// 实体名，或者「前缀.*」（帧源接口契约 5.5）；和 scene-query.schema.json 的 target 是同一个式子
const TARGET = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*(\.\*)?$/;
// 没声明的查询报错时带的替代办法：intersect、contact 在登记表里是别的帧源的事，这里只交得出包围盒。
// 每项 { verb, why } 照 API 错误信封的 next 写（beiming/api/envelope.mjs 只留 verb 是「方法 /v1/路径」的项，字符串会被整项滤掉）；
// {id} 是片子工作区的编号，帧源不知道，和接口清单里的写法一样留着占位。信封挤的时候只留第一项，所以不用换帧源的办法排前面
const QUERY_NEXT = (caps, kind) => (['intersect', 'contact'].includes(kind)
  ? [
    { verb: 'POST /v1/films/{id}/observe/query', why: `改问实体的三维包围盒（entities 里的 bbox3d，或者场景查询 bbox3d：[minX, minY, minZ, maxX, maxY, maxZ]，米），自己判两边的包围盒有没有相交、相隔多远；只是近似，贴着包围盒的空隙看不出来` },
    { verb: 'PUT /v1/films/{id}/film', why: `把这个镜头的帧源换成声明了 ${kind} 查询的：帧源登记表里 blender、core 的上限含这一种，现在答不答以那个帧源的 caps().sceneQuery 为准` },
  ]
  : [{ verb: 'POST /v1/films/{id}/observe/query', why: `这个帧源的场景查询只答 caps().sceneQuery 里列了的种类：${caps.sceneQuery.join('、')}` }]);
// of、against 的快照：数组也只认自有的、可枚举的数据属性。只读属性描述，索引上的取值器一次都不执行；原型上继承来的元素（稀疏数组的洞）、多出来的键都不认。不合的交回 null
const snapList = (v) => {
  if (!Array.isArray(v)) return null;
  const d = Object.getOwnPropertyDescriptors(v), n = d.length.value;
  // 先数键再按长度取：长度很大的稀疏数组到不了下一行
  if (Reflect.ownKeys(v).length !== n + 1) return null;
  const items = Array.from({ length: n }, (_, i) => d[i]);
  return items.every((x) => x && Object.hasOwn(x, 'value') && x.enumerable) ? items.map((x) => x.value) : null;
};

/**
 * 一次场景查询的计划。q 是 SceneQuery，names 是这个镜头的实体名。先判种类：不是字符串报 usage.bad-argument，
 * 能力声明里没列的报 contract.unsupported-query（带 next：替代办法）；再照 scene-query.schema.json 判写法，不对的报 usage.bad-argument。
 * 返回 { kind, of, against, tol, q }：of、against 是配上的实体名（去重，按字节序；against 没写时不出现），tol 是容差（米，没写是 0），
 * q 是判过的纯数据快照（页面宿主拿它进页面；of、against 是另抄的数组）。
 * 写了的实体名场景里必须有；「前缀.*」配名字以「前缀.」开头的全部实体，不含前缀自己，一个都没配上不算错。
 * against 只有 intersect、contact 用（核心帧源的穿插查询）；three 帧源声明的几种查询都不用，写了照样判写法，不参与求值。
 */
export function planQuery(caps, q, names) {
  let kind;
  try { if (plain(q)) kind = own(q, 'kind'); } catch { /* Proxy 的陷阱抛了：当成不是普通对象 */ }
  if (typeof kind !== 'string') throw bad(`场景查询必须是普通对象，kind 是字符串，给的是 ${show(q)}`);
  if (!caps.sceneQuery.includes(kind)) throw new SourceError('contract.unsupported-query', `这个帧源不答 ${kind} 查询`, QUERY_NEXT(caps, kind));
  const s = box(q, '场景查询', QUERY_KEYS), tol = given(s, 'tol') ?? 0;
  if (typeof tol !== 'number' || !(tol >= 0 && tol < Infinity)) throw bad(`tol 必须是不小于 0 的有限的数（米），给的是 ${show(tol)}`);
  const match = (key) => {
    let list = null, isList = true;
    // 抄一份再判：之后只读这一份。Proxy 的陷阱抛了当成不合
    try { isList = Array.isArray(given(s, key)); list = snapList(s[key]); } catch (e) { if (e instanceof SourceError) throw e; }
    // 报错消息也不碰调用方的数组（转成字符串会读索引）：只印抄下来的那一份
    const got = list ? `[${list.map((t) => (typeof t === 'string' ? JSON.stringify(t) : typeof t)).join(', ')}]` : isList ? '带取值器、继承来的元素或多余的键的数组' : show(s[key]);
    if (!list?.length || list.some((t) => typeof t !== 'string' || !TARGET.test(t))) throw bad(`${key} 必须是至少一项的数组，每项是自有的数据属性，写实体名或「前缀.*」，给的是 ${got}`);
    const hit = new Set();
    for (const t of list) {
      if (t.endsWith('.*')) names.filter((n) => n.startsWith(t.slice(0, -1))).forEach((n) => hit.add(n));
      else if (names.includes(t)) hit.add(t);
      else throw bad(`${key} 里的实体 ${t} 这个镜头里没有`);
    }
    s[key] = list;
    return [...hit].sort();
  };
  const against = s.against !== undefined ? match('against') : undefined;
  return { kind, of: match('of'), ...(against ? { against } : {}), tol, q: s };
}
