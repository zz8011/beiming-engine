// 北冥仓库 · 出片编排 · 逐条意见（beiming film review approve / reject / note 的 --issues）：分号或换行隔开，每条开头写说的是哪儿。
//   72: 雾太浓                         第 72 帧（开头带 F 也行）
//   00:47 雾太浓 · 00:47雾太浓          时间，按帧率换成帧号；冒号后面紧跟两位数字就是时间。也认 0:47.5、1:02:03（时:分:秒）、00:00:47:12（时:分:秒:帧，播放页上印的那种）
//   S3: 天色太亮                       整个镜头（镜头号写成 S03 的，说 S3 也认）
//   配乐太吵                           都没写：整片的意见
//
//   parseIssues(文字, { fps, frameCount, shots, from, strict }) → { notes, frames, items }   notes 是原文，frames 是提到的帧号，items 是问题条目
//     帧号、时间按对方看的那一版算（播放页右下角印的就是它）；那一版换过帧率的，from 把帧号换回作品自己的
//     时间超出片长、没有的镜头，走看片流程的片子当场说（每条都要有着落，不能记错地方）；老作品 strict 写 false，照原来的记，不拒
//   placeIssues(条目, { shots })                  补上帧号落在哪个镜头
import { usage } from './exit.mjs';

const TIME = /^(\d{1,3}(?:[:：]\d{2}(?!\d)){1,3})(\.\d+)?\s*[:：,，、]?\s*/;
const FRAME = /^[Ff]?(\d+)\s*[:：]\s*/;
const HEAD = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*[:：]\s*/;
const plain = id => id.toLowerCase().replace(/\d+/, n => String(Number(n)));

function frameOfTime([, whole, fraction], fps) {
  const p = whole.split(/[:：]/).map(Number), extra = p.length === 4 ? p.pop() : 0;
  return Math.round((p.reduce((n, v) => n * 60 + v, 0) + Number(fraction || 0)) * fps) + extra;
}

export function parseIssues(raw, { fps, frameCount, shots = [], from = f => f, strict = true }) {
  const items = [];
  for (const line of String(raw ?? '').split(/[;；\n]/).map(s => s.trim()).filter(Boolean)) {
    let time = TIME.exec(line);
    if (time && frameOfTime(time, fps) >= frameCount) {
      const n = Number.parseInt(time[1], 10);
      if (strict) throw usage(`时间 ${time[1]}${time[2] ?? ''} 超出片长（全片 ${(frameCount / fps).toFixed(1)} 秒）`, `请对方说清楚是哪一刻；想写第 ${n} 帧，冒号后面空一格：「${n}: …」`);
      time = null;
    }
    const frame = !time && FRAME.exec(line), head = !time && !frame && HEAD.exec(line);
    const shot = head && shots.find(s => !s.implicit && plain(s.id) === plain(head[1]));
    if (strict && head && !shot && /^S\d+$/i.test(head[1]) && shots.some(s => !s.implicit)) throw usage(`没有镜头 ${head[1]}：「${line}」`, `这部片的镜头：${shots.map(s => s.id).join('、')}`);
    const place = time ? { frame: from(frameOfTime(time, fps)) } : frame ? { frame: from(Number(frame[1])) } : shot ? { shot: shot.id, frames: [from(shot.in), from(shot.out)] } : { scope: 'film' };
    items.push({ ...place, problem: line.slice((time || frame || (shot && head) || [''])[0].length).trim() || line });
  }
  const frames = [...new Set(items.filter(x => x.frame !== undefined).map(x => x.frame))].sort((a, b) => a - b);
  return { notes: raw ? String(raw).split(/[;；\n]/).map(s => s.trim()).filter(Boolean).join('；') : undefined, frames: frames.length ? frames : undefined, items };
}

export const placeIssues = (items, { shots }) => items.map(x => {
  const f = x.frame ?? x.frames?.[0], shot = x.shot ?? (f === undefined ? undefined : shots.find(s => !s.implicit && s.in <= f && f < s.out)?.id);
  return shot ? { ...x, shot } : x;
});
