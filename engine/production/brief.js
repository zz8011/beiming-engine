// 北冥引擎 · 新片的需求文件 brief.md 与每镜一句的镜头说明（film.json 的 shots[].purpose）：生成空白稿，查写清楚了没有。
//   briefTemplate({ title, route })     beiming new 写进作品目录的空白稿：六节，每节一行「【待写】」
//   briefProblems(text)                 → [{ section, why }]，六节里没写好的
//   purposeProblems(shots)              → [{ shot, why }]，没写好的镜头说明
//   writtenProblems(filmDir, film)      读 brief.md，两样一起查 → [{ where, why }]；没落盘时把需求文字当第三个参数传进来
//   writeNext(目录, 没写好的)           没写好时的「下一步」那一句：新建作品、看状态、出片被拦时说的都是它
//   styleOf(filmDir, film)              画风一节的文字和它写明的参考图（看片时一起给出去）；只收作品目录里的，用不上的另列
//   realRelInside / fileInside(目录, 路径)   解析完符号链接还在目录里的路径、普通文件；越界的是 null
// 算没写的几种：空着、还留着占位话、去掉空话以后不剩内容（镜头说明要剩够 10 个字）、两个镜头写得一样。
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { isPathInside } from '../../core/foundation/atomic-fs.mjs';
import { FLAVOR_STEMS } from '../../core/foundation/flavor-words.mjs';

export const BRIEF_FILE = 'brief.md';
export const PLACEHOLDER = '【待写】';
export const PURPOSE_MIN_CHARS = 10;
export const PURPOSE_PLACEHOLDER = `${PLACEHOLDER}这一镜观众必须看见什么，什么在动，对应哪句旁白（没有就写无）`;
export const BRIEF_SECTIONS = Object.freeze([
  { title: '需求原文', ask: '负责人怎么说的，原样抄下来，不概括。' },
  { title: '给谁看，看完要明白什么', ask: '谁、在什么场合看到它；看完要记住或者会做哪一件事。' },
  { title: '片长、画幅、交付规格', ask: '多长、横屏还是竖屏、发到哪里、什么时候要。' },
  { title: '路线和理由', ask: '用哪条路线，为什么选它。' },
  { title: '画风', ask: '第一行写「沿用某某」或者「新画风」；再写哪些地方是有意这样画的。有参考图就放进作品目录、写上图片路径，看片时会一起给出去。' },
  { title: '素材授权和不能出现的东西', ask: '用了哪些图、字体、声音，各自的授权；画面和旁白里不能出现什么。' },
]);

export function briefTemplate({ title, route = '' }) {
  return [
    `# 《${title}》需求`, '',
    `六节都写好才能出整片。写好一节，就把那一节的「${PLACEHOLDER}」换掉；拿不准的去问负责人，不要替负责人编。`,
    ...BRIEF_SECTIONS.flatMap(s => ['', `## ${s.title}`, '', `${PLACEHOLDER}${s.ask}${s.title === '路线和理由' && route ? `现在是 ${route}。` : ''}`]),
    '',
  ].join('\n');
}

// 写镜头说明时常见的空话，在共用的空泛形容词之外另算
const FILLER = ['画面', '氛围', '漂亮', '整体', '呈现', '展现', '营造', '传递', '传达', '彰显', '凸显', '引发', '情感', '共鸣', '让观众', '感受到', '体验', '极致', '美学', '级别', '一线', '大厂'];
const EMPTY = new RegExp(`(?:非常|比较|更加|特别|极其|很|超|太|更|最|有)*(?:${[...FLAVOR_STEMS, ...FILLER].sort((a, b) => b.length - a.length).join('|')})`, 'g');   // 长词在前，免得只去掉半个
/** 去掉空白标点、空话和「的 / 感 / 式 / 有 / 和」这类连接字以后剩下的字。程度词只跟着空话一起去掉：「太漂亮」整个去掉，「太阳」「超市」「最高处」不动。 */
const plain = text => text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').replace(EMPTY, '').replace(/[的感式有和与及]/g, '');

// 标题写法放宽：带不带序号、标点用全角还是半角都认
const bare = s => s.replace(/^\s*(?:\d+|[一二三四五六])\s*[.、．)）]\s*/u, '').replace(/[\s\p{P}\p{S}]+/gu, '');

/** brief.md 的六节 → Map(标题 → 正文)；没有的那一节不在表里。 */
export function briefSections(text) {
  const out = new Map();
  let title = null, level = 0;
  for (const line of String(text).replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)) {
    const h = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    const hit = h && BRIEF_SECTIONS.find(s => bare(s.title) === bare(h[2]));
    if (hit) { title = hit.title; level = h[1].length; if (!out.has(title)) out.set(title, ''); }
    else if (h && h[1].length <= level) title = null;                       // 别的同级标题：上一节到此为止
    else if (title) out.set(title, `${out.get(title)}${line}\n`);
  }
  return out;
}

const whyEmpty = text => (!text.trim() ? '空着' : text.includes(PLACEHOLDER) ? '还是占位话' : !plain(text) ? '全是空话' : null);

export function briefProblems(text) {
  const have = briefSections(text);
  return BRIEF_SECTIONS.map(s => ({ section: s.title, why: have.has(s.title) ? whyEmpty(have.get(s.title)) : '缺这一节' })).filter(x => x.why);
}

export function purposeProblems(shots) {
  const seen = new Map(), out = [];
  for (const s of shots ?? []) {
    const text = typeof s.purpose === 'string' ? s.purpose : '';
    const rest = plain(text), n = [...rest].length;
    const why = whyEmpty(text)
      ?? (n < PURPOSE_MIN_CHARS ? `太短：去掉空话只剩 ${n} 个字，至少要 ${PURPOSE_MIN_CHARS} 个` : seen.has(rest) ? `和 ${seen.get(rest)} 写得一样` : null);
    if (why) out.push({ shot: s.id, why });
    else seen.set(rest, s.id);
  }
  return out;
}

/** 真实存在、解析完符号链接仍严格落在 `root` 之下的路径 → 相对 `root` 的 POSIX 路径；不存在、就是 `root` 本身、越界（`..`、绝对路径、符号链接逃逸、Windows 跨盘符）返回 null。 */
export function realRelInside(root, target) {
  try {
    const base = realpathSync(root), real = realpathSync(target);
    return (isPathInside(base, real) && relative(base, real).split(sep).join('/')) || null;
  } catch { return null; }
}
/** 记录、需求里写的路径 `name` → `root` 里那个普通文件的绝对路径；没有、是目录、或者像上面那样越界的返回 null：外面的文件不能因为名字写在里面就被拷出去。 */
export function fileInside(root, name) {
  const file = resolve(root, name);
  return realRelInside(root, file) && statSync(file).isFile() ? file : null;
}

const briefPath = film => film.docs?.brief ?? BRIEF_FILE;
const readBrief = (filmDir, film) => { try { return readFileSync(fileInside(filmDir, briefPath(film)), 'utf8'); } catch { return null; } };

/** 需求文件和镜头说明里没写好的，逐条给出在哪、为什么；空数组 = 写清楚了。 */
export function writtenProblems(filmDir, film, text = readBrief(filmDir, film)) {
  const name = briefPath(film);
  return [
    ...(text === null ? [{ where: name, why: '没有这个文件（只认作品目录里的）' }] : briefProblems(text).map(x => ({ where: `${name}「${x.section}」`, why: x.why }))),
    ...purposeProblems(film.shots).map(x => ({ where: `镜头 ${x.shot} 的说明`, shot: x.shot, why: x.why })),
  ];
}

export function writeNext(dir, written) {
  const some = written.slice(0, 3).map(x => `${x.where}${x.why}`).join('，') + (written.length > 3 ? ` 等 ${written.length} 处` : '');
  return `把 brief.md 和 film.json 里每个镜头的 purpose 写清楚：${some}（静帧随时能看：beiming film stills ${dir}）`;
}

// 图片名从扩展名往前认，取最长的、作品目录里真有这个文件的那一段：名字里带空格、书名号的，前面贴着冒号、星号的都认得。
// 名字只能从空白、标点后面开始，或者中文后面的英文（「参考a.png」）；断在半个词、半截路径上的不算：写的是 ../a.png，不能拿里面那张 a.png 顶上
const PICTURE = /\.(?:png|jpe?g|webp)(?![a-z0-9])/gi, START = /(?<![\p{L}\p{N}_./\\~-])(?=\S)|(?<=\p{Script=Han})(?=[\w.])/gu;
const WRITTEN = /(?:[^\s()（）`"“”<>[\]，,。；;、*：:「」『』《》【】]|:(?=[/\\]))+$/;
/** 画风一节：{ text, images, unusable }；images 是这一节里写到、作品目录里真有的图片（绝对路径），unusable 是写到了却不在作品目录里、给不出去的（照原样写）。 */
export function styleOf(filmDir, film) {
  const text = (briefSections(readBrief(filmDir, film) ?? '').get('画风') ?? '').trim();
  const named = text.split('\n').flatMap(row => [...row.matchAll(PICTURE)].map(m => {
    const upTo = row.slice(0, m.index + m[0].length), files = [...upTo.matchAll(START)].map(s => fileInside(filmDir, upTo.slice(s.index)));
    return { name: upTo.match(WRITTEN)?.[0] ?? upTo, file: files.find(Boolean) };
  }));
  return { text, images: [...new Set(named.flatMap(x => x.file ?? []))], unusable: [...new Set(named.filter(x => !x.file).map(x => x.name))] };
}
