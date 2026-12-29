// 已经上架的版本不重来：整套重跑会重编渲染程序、覆盖发布页附件，和 npm 包里登记的校验值对不上（2.5.0 相隔 9 秒被启动过两次）。
// npm 收下一版后要四到八分钟才查得到，排着队的第二次在开头多半查不到，所以 release.yml 查两次：开头一次，打标签、传附件之前再一次。
// 用法：node tools/ci/not-on-npm.mjs <版本>；退出码：0 还没上架，2 没给版本号，3 查不到官方源，4 已经上架
import { spawnSync } from 'node:child_process';

const version = process.argv[2] ?? '';
const stop = (code, title, what) => { console.log(`::error title=${title}::${what}`); process.exit(code); };
if (!/^\d+\.\d+\.\d+/.test(version)) stop(2, '没给版本号', '用法：node tools/ci/not-on-npm.mjs <版本>');
const r = spawnSync('npm', ['view', `beiming-engine-server@${version}`, 'version', '--registry', 'https://registry.npmjs.org/'], { encoding: 'utf8' });
if (r.status === 0 && r.stdout.trim()) stop(4, '这一版已经上架', `npm 上已经有 v${version}，不重复发布；要发下一版先跑 mode=prepare-pr`);
if (r.status !== 0 && !/E404/.test(`${r.stdout}${r.stderr}`)) stop(3, '查不到官方源', `没能确认 v${version} 有没有上架，先不发；过一会儿重跑 mode=publish`);
