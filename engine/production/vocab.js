// 北冥引擎 · 审片与验收的共用词表（叶子模块，不 import 任何东西，浏览器与 Node 都能用）。
// project.js（RenderResult 的 creativeAcceptance）、review.js（films/<名>/review/ 的审片记录）、
// docs/creative-review/ 的文档与 issue.schema.json 用同一套 id；一致性由 tests/production/rubric.test.mjs 守住。
//
//   REVIEWER_KINDS / DECISIONS / HUMAN_DECISIONS / SOURCE_KINDS / VERDICTS   记录字段的取值
//   RUBRIC_DIMENSIONS   六个评分维度（1–10 分，锚点见 docs/quality/RUBRIC.md §2）
//   VETOES              一票否决项（出现任一项，画面分记 0；docs/quality/RUBRIC.md §3）
//   ISSUE_LAYERS / ISSUE_PRIORITIES / ISSUE_STATUSES   问题条目定位到哪一层、多急、处理到哪
//   WATCH_QUESTIONS / WATCH_ANSWERS / WATCH_KINDS      看片九题、答案的三种取值、看的是哪一种片子
//   SETTLE_KINDS        毛病怎么有的着落：改了 / 不是毛病 / 不改，以及对应的处理状态
//   isPlaceholderQuote(text)   一眼就是占位符或 agent 自评口吻的"原话"：这种记录无效
//   isAgentName(name)          一眼就是 agent 的名字：这种人不能批准、否决或豁免

export const REVIEWER_KINDS = Object.freeze(['human', 'ai']);
export const DECISIONS = Object.freeze(['approve', 'reject', 'waive', 'comment']);
/** 只能由人做的决定：agent 只能写 comment（看片的答卷、备注），永远推不动闸门。 */
export const HUMAN_DECISIONS = Object.freeze(['approve', 'reject', 'waive']);
export const SOURCE_KINDS = Object.freeze(['session', 'chat', 'im', 'email', 'meeting', 'document', 'other']);
export const VERDICTS = Object.freeze(['pass', 'fail', 'note']);

/**
 * 评分维度与一票否决项：只有一把尺子——加固计划 §7.3 的六维与五项否决，锚点与机器证据对照写在 docs/quality/RUBRIC.md（机器 QA 包维护），
 * 验收题库的评分表（tools/eval/lib/scoring.mjs 的 VISUAL_DIMS、VETOES）用同一组 id；三处一致由 tests/production/rubric.test.mjs 守住。
 */
export const RUBRIC_DIMENSIONS = Object.freeze({
  style: '风格还原',
  texture: '质感',
  narrative: '叙事清楚',
  camera: '镜头与节奏',
  composition: '构图与留白',
  avText: '声画与文字',
});
export const VETOES = Object.freeze({
  'edge-exposed': '露边或贴片截断',
  'frame-glitch': '断帧或闪帧',
  'text-broken': '文字越界，或缺字后回退到系统字体',
  'a-missing-ink-or-post': 'A 路线缺墨线或缺后期',
  'subject-mismatch': '主体与 brief 不符',
});
export const ISSUE_LAYERS = Object.freeze({
  model: '造型', material: '材质与着色', lighting: '灯光', plate: '底板', post: '后期',
  performance: '动作与表演', camera: '镜头与运镜', edit: '剪辑与节奏', overlay: '显示层', text: '文字', sound: '声音', tech: '技术与编码',
});
export const ISSUE_PRIORITIES = Object.freeze(['P0', 'P1', 'P2', 'P3']);
export const ISSUE_STATUSES = Object.freeze(['open', 'fixed', 'verified', 'wontfix', 'explained']);

/**
 * 看片九题：没参与制作的代理逐镜回答（做法见 docs/creative-review/SOP.md）。
 *   must     答「否」而且确定，就必须处置（记 P1）；其余的「否」记 P2，给制作的人参考
 *   sound    毛病可能出在声音上：画面没动、声音变了也算改过
 *   styled   要有画风参照、又是正式画质才问；不问的题答卷里留 null
 */
export const WATCH_QUESTIONS = Object.freeze([
  { n: 1, name: '意图', ask: '要拍的事，从画面里看得出来吗', must: true },
  { n: 2, name: '看得见', ask: '「要拍的」和旁白里点名的东西和动作，画面里都有吗：一个一个数，缺一个就答否；在画面里却认不出是什么的，也算缺', must: true },
  { n: 3, name: '字和画', ask: '画面上的字、旁白说的，和画面演的是同一件事吗（没有字也没有旁白就答是）', must: true, sound: true },
  { n: 4, name: '站得住', ask: '形体、接触、支撑、比例合理吗（有穿插、悬空、断开就答否）', must: true },
  { n: 5, name: '活的', ask: '除了镜头在动，该动的东西动了吗（不该动的在乱动也答否）' },
  { n: 6, name: '取景', ask: '主体完整、好找吗（被切掉、被挡住、大片空着就答否）' },
  { n: 7, name: '完成度', ask: '造型、材质、光像一部做完的片子吗（像没做完的样机就答否）', styled: true },
  { n: 8, name: '不重样', ask: '和前后镜头比，布局或机位有明显不同吗', compared: true },
  { n: 9, name: '同一种画法', ask: '整个画面是同一种画法吗（有哪件东西像后贴上去的就答否）', styled: true },
].map(q => Object.freeze(q)));
export const WATCH_ANSWERS = Object.freeze(['是', '否', '看不清']);
export const WATCH_KINDS = Object.freeze({ animatic: '动态预演', work: '工作版', final: '正式版' });
export const SETTLE_KINDS = Object.freeze({
  fixed: Object.freeze({ label: '改了', status: 'fixed' }),
  'not-a-problem': Object.freeze({ label: '不是毛病', status: 'explained' }),
  keep: Object.freeze({ label: '不改', status: 'wontfix' }),
});

const PLACEHOLDER_QUOTES = [
  /\{\{[^}]*\}\}/, /^<[^>]*>$/, /^[（([【].*[）)\]】]$/,
  /^(todo|tbd|tbc|n\/a|na|null|none|undefined|placeholder|xxx+|-+|—+|…+|\.{3,}|待补|待填|待定|略|无|空|示例|样例|原话|用户原话|用户的原话)$/i,
  /^(代理检查通过|代理审片通过|自检通过|ai\s*审片通过|agent\s*(approved|checked))[。.!！]?$/i,
];

export function isPlaceholderQuote(text) {
  if (typeof text !== 'string' || !text.trim()) return true;
  const t = text.trim();
  return PLACEHOLDER_QUOTES.some(re => re.test(t));
}

/**
 * agent 不能自己批准、否决或豁免（D08）：审片记录的 reviewer.name、RenderResult 的 reviews[].reviewer、film.json 的 qa.waivers[].approvedBy
 * 都用这一份名单（与 tools/qa/lib/waivers.mjs 同一组词）。英文名看开头那个词（claude、Claude Code、GPT-5、gpt4o、AI 助手 算；aiden、botanist 不算），
 * 中文名看开头（助手、代理某某 算）——旧写法 \b 在中文后面永远不成立，「助手」「代理」会漏过去。原话真伪仍由验收题库 H6 核对，这里只拦一眼能看出的自批。
 */
const AGENT_NAME = /^(?:(?:agent|ai|claude|assistant|bot|gpt|codex)(?![a-z])|代理|助手|智能体|机器人)/i;
export const isAgentName = name => typeof name === 'string' && AGENT_NAME.test(name.trim());
