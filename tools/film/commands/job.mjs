// 北冥仓库 · 查询作品后台任务和事件，或请求取消任务。
import { EXIT, FilmError, usage } from '../lib/exit.mjs';
import { envelope } from '../lib/output.mjs';
import { cancelJob, listJobs, readEvents, readJob, waitJob } from '../lib/jobs.mjs';

const film = { key: 'filmDir', name: '作品目录', describe: '作品目录', required: true, path: true };
const job = { key: 'jobId', name: '任务号', describe: '任务 UUID' };

export const jobStatusSpec = {
  positionals: [film, { ...job, label: '[任务号]' }],
  options: {
    '--events': { type: 'bool', help: '读取一页事件' },
    '--cursor': { type: 'int', min: 0, arg: '<N>', help: '已读事件数' },
    '--wait': { type: 'bool', help: '等待结束，事件输出到标准错误' },
    '--timeout': { type: 'number', min: 0, arg: '<秒>', help: '等待上限，0 表示不限' },
  },
};
export const jobCancelSpec = { positionals: [film, { ...job, required: true }], options: {} };

export const JOB_STATUS_DOC = {
  summary: '查看后台任务列表、状态或事件',
  usage: ['npm run film -- job-status <作品目录> [任务号] [--events] [--cursor N] [--wait] [--timeout 秒] [--json]'],
  exitCodes: { 0: '查询成功或任务完成', 1: '任务失败或失联', 2: '用法错误', 124: '等待超时', 130: '任务已取消' },
};
export const JOB_CANCEL_DOC = {
  summary: '请求取消作品的后台任务',
  usage: ['npm run film -- job-cancel <作品目录> <任务号> [--json]'],
  exitCodes: { 0: '已处理请求', 2: '用法错误' },
};

export async function jobStatusCommand(opts, [filmDir, jobId]) {
  const command = 'film job-status';
  if (jobId === undefined) {
    if (opts.wait || opts.events || opts.cursor !== undefined || opts.timeout !== undefined) throw usage('读取事件或等待结束需要任务号');
    const jobs = listJobs(filmDir).map(({ jobId, kind, status, startedAt }) => ({ jobId, kind, status, startedAt }));
    return { env: envelope({ command, data: { jobs } }), human: jobs.map(j => `${j.jobId}  ${j.kind}  ${j.status}  ${j.startedAt ?? '-'}`).join('\n') || '暂无后台任务' };
  }
  const data = opts.wait ? await waitJob(filmDir, jobId, {
    timeoutMs: (opts.timeout ?? 0) * 1000,
    onEvent: e => process.stderr.write(JSON.stringify(e) + '\n'),
  }) : readJob(filmDir, jobId);
  if (opts.events) Object.assign(data, readEvents(filmDir, jobId, { cursor: opts.cursor }));
  let error = null;
  if (opts.wait && data.status !== 'done') {
    error = data.status === 'cancelled' ? new FilmError(EXIT.SIGINT, 'signal.sigint', '任务已取消') :
      new FilmError(EXIT.RUN, 'job-failed', data.error?.message ?? '任务已失联');
  }
  const lines = [`${data.jobId}  ${data.kind}  ${data.status}`];
  if (opts.events) lines.push(...data.events.map(e => JSON.stringify(e)), `下一游标 ${data.nextCursor}`);
  return { env: envelope({ command, data, error, exitCode: error?.exitCode ?? 0 }), human: lines.join('\n') };
}

export function jobCancelCommand(opts, [filmDir, jobId]) {
  const data = cancelJob(filmDir, jobId);
  return { env: envelope({ command: 'film job-cancel', data }), human: `${jobId}  ${data.status}  ${data.requested ? '已请求取消' : '任务已结束'}` };
}
