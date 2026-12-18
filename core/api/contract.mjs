// 北冥引擎 · 单源声明契约（8 正交核心动词 + 4 HTTP-Only 端点 + 32→8 退役映射 + untuple）。
// 零副作用导入、零传输层耦合词，供 HTTP、CLI、工具宿主与能力清单共享。
// SPDX-License-Identifier: MIT
// 做法参考 pascalorg/editor@470a4857:packages/mcp/src/tools/schema-utils.ts

export const CONTRACT_VERSION = 'contract/4.0';

export const SAFETY_ANNOTATIONS = Object.freeze({
  READ_ONLY: Object.freeze({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  }),
  READ_ONLY_OPEN_WORLD: Object.freeze({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  }),
  ADDITIVE: Object.freeze({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  }),
  DESTRUCTIVE: Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  }),
});

// 永久排除任何人类审批动作（如 paint-approve / film-approval），防止自动化越权放行付费或终审闸门。
export const RUN_ACTIONS = Object.freeze([
  'render',
  'verify',
  'deliver',
  'review',
  'delegate',
  'fabricate',
  'audio-resolve',
  'harvest',
]);

export const FORBIDDEN_APPROVAL_VERBS = Object.freeze([
  'paint-approve',
  'paint_approve',
  'film_paint_approve',
  'film-approval',
  'film_approval',
  'approve-spend',
  'spend-approve',
]);

const FORBIDDEN_APPROVAL_SET = new Set(FORBIDDEN_APPROVAL_VERBS.map((verb) => verb.toLowerCase()));

const objSchema = (properties, required = [], extra = {}) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
  ...extra,
});

const patchOpSchema = {
  type: 'object',
  properties: {
    op: { type: 'string', enum: ['set', 'replace', 'add', 'remove', 'move', 'rename', 'retimeShot'] },
    path: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    value: {},
    shotId: { type: 'string' },
    out: { type: 'integer', minimum: 1 },
    length: { type: 'integer', minimum: 1 },
    mode: { type: 'string', enum: ['ripple', 'roll'] },
  },
  required: ['op'],
  additionalProperties: true,
};

const sizeTupleSchema = {
  type: 'array',
  prefixItems: [
    { type: 'integer', minimum: 2 },
    { type: 'integer', minimum: 2 },
  ],
  minItems: 2,
  maxItems: 2,
  description: '画幅宽高偶数像素对 [width, height]',
};

// 8 个正交核心动词（唯一声明真源）
export const CONTRACT_VERBS = Object.freeze([
  Object.freeze({
    name: 'capabilities',
    title: '能力边界清单与路由入口',
    description: '读取实时能力清单（canDo / cannotDo / rejectedDirections）、后端在线状态、硬件预算边界、内容包安装状态与标准短片母版入口。',
    auth: 'account',
    tokenBudget: Object.freeze({ router: 800, full: 1500 }),
    http: Object.freeze([Object.freeze({ method: 'GET', path: '/v1/capabilities' })]),
    safety: SAFETY_ANNOTATIONS.READ_ONLY,
    safetyLevel: 'READ_ONLY',
    inputSchema: objSchema({
      view: { type: 'string', enum: ['router', 'full'], description: 'router 返回 L0 精简路由，full 返回完整能力清单' },
      probeLoopback: { type: 'boolean', description: '可选：探测本机回环服务连通性（默认 false）' },
    }),
  }),
  Object.freeze({
    name: 'index',
    title: '三层双语分面索引检索与段展开',
    description: '在 6 个命名空间（card / recipe / asset / capability / prior / content）执行双语分面 BM25 检索（含内容包风格、卡、手册与路线模版），或按 sections 按需展开单条目规格与蓝图。',
    auth: 'account',
    tokenBudget: Object.freeze({ search: 1200, get: 1500 }),
    http: Object.freeze([
      Object.freeze({ method: 'POST', path: '/v1/index/search' }),
      Object.freeze({ method: 'GET', path: '/v1/index/item/:id' }),
    ]),
    safety: SAFETY_ANNOTATIONS.READ_ONLY,
    safetyLevel: 'READ_ONLY',
    inputSchema: objSchema({
      op: { type: 'string', enum: ['search', 'get', 'router'], description: '索引操作类型：search（L1 检索）、get（L2 段展开）、router（L0 路由）' },
      q: { type: 'string', description: '中英文自由检索关键词' },
      query: { type: 'string', description: 'q 的等价别名' },
      id: { type: 'string', description: 'op=get 时的目标条目标识' },
      namespaces: { type: 'array', items: { type: 'string', enum: ['card', 'recipe', 'asset', 'capability', 'prior', 'content'] } },
      constraints: {
        type: 'object',
        properties: {
          backends: { type: 'array', items: { type: 'string' } },
          renderMode: { type: 'string', enum: ['stylized-raster', 'realtime-native', 'pathtrace', 'external'] },
          costBand: { type: 'string', enum: ['low', 'mid', 'high', 'free', 'light', 'medium', 'heavy', 'paid-approval'] },
          minStatus: { type: 'string', enum: ['read', 'reproduced', 'measured'] },
          zeroCloudCost: { type: 'boolean' },
        },
        additionalProperties: true,
      },
      sections: { type: 'array', items: { type: 'string', enum: ['params', 'blueprint', 'pitfalls', 'examples', 'notWhen', 'fabContract'] } },
      limit: { type: 'integer', minimum: 1, maximum: 20 },
    }),
  }),
  Object.freeze({
    name: 'compile',
    title: '创建工作区、干跑编译与计划解释',
    description: '创建影片工作区（rev=1），读取影片/解释/锁哈希视图，或对 FilmIR 与 patch/0.1 候选变更执行不落盘干跑编译与 5 阶守卫校验。',
    auth: 'workspace',
    tokenBudget: 1500,
    http: Object.freeze([
      Object.freeze({ method: 'POST', path: '/v1/films' }),
      Object.freeze({ method: 'GET', path: '/v1/films/:id' }),
      Object.freeze({ method: 'PUT', path: '/v1/films/:id/film?dryRun=true' }),
    ]),
    safety: SAFETY_ANNOTATIONS.ADDITIVE,
    safetyLevel: 'ADDITIVE',
    opSafety: Object.freeze({
      open: SAFETY_ANNOTATIONS.ADDITIVE,
      read: SAFETY_ANNOTATIONS.READ_ONLY,
      explain: SAFETY_ANNOTATIONS.READ_ONLY,
      dryRun: SAFETY_ANNOTATIONS.READ_ONLY,
    }),
    inputSchema: objSchema({
      op: { type: 'string', enum: ['open', 'read', 'explain', 'dryRun', 'compile'], description: '默认按传入字段自动判定' },
      filmId: { type: 'string', description: '已有工作区标识' },
      view: { type: 'string', enum: ['film', 'explain', 'lock', 'files'] },
      spec: { type: 'object', description: 'FilmIR v1 规格或初始影片文档' },
      plan: { type: 'object', description: '已编译计划对象' },
      size: sizeTupleSchema,
      ops: { type: 'array', items: patchOpSchema },
      baseRev: { type: 'integer', minimum: 0 },
    }),
  }),
  Object.freeze({
    name: 'probe',
    title: '单镜零落盘实时探针',
    description: '接收内存临时覆盖（FilmTransientOverlay）并单飞渲染单帧或单镜预览，返回帧摘要、构图元数据与迷你回执；绝不修改磁盘文件或递增 rev。',
    auth: 'workspace',
    tokenBudget: 600,
    http: Object.freeze([Object.freeze({ method: 'POST', path: '/v1/films/:id/probe' })]),
    safety: SAFETY_ANNOTATIONS.READ_ONLY,
    safetyLevel: 'READ_ONLY',
    inputSchema: objSchema({
      filmId: { type: 'string', description: '目标影片标识' },
      overlayId: { type: 'string', description: '临时覆盖标识' },
      baseRev: { type: 'integer', minimum: 0 },
      shotId: { type: 'string', description: '目标镜头标识' },
      frame: { type: 'integer', minimum: 0, description: '采样整数帧号' },
      ops: { type: 'array', items: patchOpSchema, description: '仅在内存中叠加的临时参数补丁' },
      tier: { type: 'string', enum: ['proxy', 'draft', 'lookdev'] },
      maxWidth: { type: 'integer', minimum: 64, maximum: 3840 },
      channel: { type: 'string', description: '观察通道（beauty / ink / normal / id / depth / debug:0..15）' },
    }, ['filmId']),
  }),
  Object.freeze({
    name: 'run',
    title: '统一异步制片与验证作业调度',
    description: '调度渲染、验片、交付、审片、分派、3D 智造、拟音解析或收获作业；严格排除任何人类花费或终审批准动作。',
    auth: 'workspace',
    tokenBudget: 1000,
    http: Object.freeze([Object.freeze({ method: 'POST', path: '/v1/films/:id/run' })]),
    safety: SAFETY_ANNOTATIONS.ADDITIVE,
    safetyLevel: 'ADDITIVE',
    inputSchema: objSchema({
      filmId: { type: 'string', description: '目标影片标识' },
      action: { type: 'string', enum: [...RUN_ACTIONS], description: '作业动作类型（严禁包含任何审批动作）' },
      tier: { type: 'string', enum: ['proxy', 'draft', 'lookdev', 'final'] },
      wait: { type: 'integer', minimum: 0, maximum: 120, description: '长轮询等待秒数' },
      sub: { type: 'string', description: '细分子动作（如 for3d-eval / paint-plan）' },
      params: { type: 'object', description: '动作附加参数对象' },
    }, ['filmId', 'action']),
  }),
  Object.freeze({
    name: 'inspect',
    title: '空间真值、联系表、成片量测与账本观测',
    description: '执行空间构图查询、切点条带联系表、成片画音指标、Layer-A 静态诊断或用量账本读取。',
    auth: 'workspace',
    tokenBudget: 600,
    http: Object.freeze([
      Object.freeze({ method: 'POST', path: '/v1/films/:id/observe' }),
      Object.freeze({ method: 'GET', path: '/v1/films/:id/ledger' }),
    ]),
    safety: SAFETY_ANNOTATIONS.READ_ONLY,
    safetyLevel: 'READ_ONLY',
    inputSchema: objSchema({
      filmId: { type: 'string', description: '目标影片标识' },
      kind: { type: 'string', enum: ['query', 'sheet', 'metrics', 'layer-a', 'ledger'], description: '观测类别' },
      type: { type: 'string', description: 'query 子类型（如 framing / visibility / occlusion）' },
      target: { description: '查询目标实体或运行结果' },
      cuts: { type: 'boolean', description: 'sheet 模式下是否聚焦切点前后帧' },
      count: { type: 'integer', minimum: 1, maximum: 64 },
      frameRange: {
        type: 'array',
        prefixItems: [{ type: 'integer', minimum: 0 }, { type: 'integer', minimum: 0 }],
        minItems: 2,
        maxItems: 2,
      },
    }),
  }),
  Object.freeze({
    name: 'diff',
    title: '原子提交补丁与跨版本帧差异比对',
    description: '对工作区执行过 5 阶守卫与 shots/<shotId>/* 不相交路径自动变基的原子补丁提交，或比对两个版本/运行结果的逐帧与音频差异。',
    auth: 'workspace',
    tokenBudget: 800,
    http: Object.freeze([
      Object.freeze({ method: 'PUT', path: '/v1/films/:id/film' }),
      Object.freeze({ method: 'POST', path: '/v1/films/:id/diff' }),
    ]),
    safety: SAFETY_ANNOTATIONS.ADDITIVE,
    safetyLevel: 'ADDITIVE',
    opSafety: Object.freeze({
      commit: SAFETY_ANNOTATIONS.ADDITIVE,
      compare: SAFETY_ANNOTATIONS.READ_ONLY,
    }),
    inputSchema: objSchema({
      op: { type: 'string', enum: ['commit', 'compare'], description: 'commit 原子提交补丁，compare 比对差异' },
      filmId: { type: 'string', description: '目标影片标识' },
      baseRev: { type: 'integer', minimum: 0, description: '客户端基准修订号' },
      rev: { type: 'integer', minimum: 0, description: 'baseRev 的兼容别名' },
      ops: { type: 'array', items: patchOpSchema },
      film: { type: 'object', description: '可选全量影片对象替换' },
      fromRev: { type: 'integer', minimum: 1 },
      toRev: { type: 'integer', minimum: 1 },
      runA: { description: 'compare 模式基准运行结果' },
      runB: { description: 'compare 模式对照运行结果' },
    }),
  }),
  Object.freeze({
    name: 'job',
    title: '作业队列查询、长轮询与取消',
    description: '查询作业状态、分片进度与逐 Pass 渲染回执，或取消执行中的作业。',
    auth: 'job',
    tokenBudget: 500,
    http: Object.freeze([
      Object.freeze({ method: 'GET', path: '/v1/jobs/:id' }),
      Object.freeze({ method: 'DELETE', path: '/v1/jobs/:id' }),
    ]),
    safety: SAFETY_ANNOTATIONS.DESTRUCTIVE,
    safetyLevel: 'DESTRUCTIVE',
    opSafety: Object.freeze({
      get: SAFETY_ANNOTATIONS.READ_ONLY,
      cancel: SAFETY_ANNOTATIONS.DESTRUCTIVE,
    }),
    inputSchema: objSchema({
      op: { type: 'string', enum: ['get', 'cancel'], description: 'get 查询状态，cancel 取消作业' },
      jobId: { type: 'string', description: '作业标识' },
      wait: { type: 'integer', minimum: 0, maximum: 120 },
    }, ['jobId']),
  }),
]);

// 4 个仅限直连协议的只读/流式/人类审批端点（永不进入自动化工具列表）
export const HTTP_ONLY_ENDPOINTS = Object.freeze([
  Object.freeze({
    name: 'film-events',
    method: 'GET',
    path: '/v1/films/:id/events',
    auth: 'workspace',
    tokenBudget: null,
    mcp: false,
    kind: 'sse',
    format: 'workbench/events/1.0',
    description: '实时事件流（支持 Last-Event-ID 断线续传与 events.ndjson 顺序落盘）。',
  }),
  Object.freeze({
    name: 'film-approval',
    method: 'POST',
    path: '/v1/films/:id/approvals/:aid',
    auth: 'workspace',
    tokenBudget: 400,
    mcp: false,
    kind: 'human-only',
    humanOnly: true,
    description: '人类导演专用审批端点：签署花费与审片闸门（落盘 approvals/spend-*.json），严禁自动化代理自签。',
  }),
  Object.freeze({
    name: 'film-artifacts',
    method: 'GET',
    path: '/v1/films/:id/artifacts/:name',
    auth: 'workspace',
    tokenBudget: null,
    mcp: false,
    kind: 'binary',
    description: '只读二进制产物流（MP4 / WebP / EXR / 联系表 / 6 轨分轨音频）。',
  }),
  Object.freeze({
    name: 'workbench-ui',
    method: 'GET',
    path: '/workbench/*',
    auth: 'loopback',
    tokenBudget: null,
    mcp: false,
    kind: 'static',
    description: '同源托管的无头三面导演工作台静态页面。',
  }),
]);

const retired = (legacyName, group, targetVerb, exampleArgs, note) => Object.freeze({
  legacyName,
  group,
  targetVerb,
  exampleArgs: Object.freeze(exampleArgs),
  migrationHint: note ?? `已退役动词 "${legacyName}"，请改用 "${targetVerb}"：${JSON.stringify(exampleArgs)}`,
});

// 32 个旧名的退役对照表（23 个旧制片动词 + 5 个旧制片工具 + 4 个旧建模工具）；绝不列入工具清单，仅在误调时单轮纠偏。
// 提示只写今天走得通的路：八个动词里没接通的如实写「暂未接通」，有命令行等价物的写上命令。
const NOT_WIRED = '八个动词里暂未接通';
const unwired = (legacyName, targetVerb, note) => Object.freeze({ ...retired(legacyName, 'legacy-api', targetVerb, {}, note), wired: false });
export const RETIRED_ROUTES = Object.freeze(Object.fromEntries([
  // 旧 beiming/api 23 动词
  retired('guide', 'legacy-api', 'capabilities', { view: 'router' }),
  retired('cards-search', 'legacy-api', 'index', { op: 'search', namespaces: ['card'] }),
  retired('assets-search', 'legacy-api', 'index', { op: 'search', namespaces: ['asset'] }),
  retired('card-get', 'legacy-api', 'index', { op: 'get', id: '<cardId>' }),
  unwired('schema-get', 'index', `已退役动词 "schema-get"：冻结契约与谓词登记表的字段定义${NOT_WIRED}（index 里没有这类条目）`),
  retired('films-create', 'legacy-api', 'compile', { op: 'open' }, '已退役动词 "films-create"，请改用 "compile"：{"op":"open"}；旧的委托模式（mode=delegate）暂未接通'),
  retired('film-get', 'legacy-api', 'compile', { op: 'read', filmId: '<id>', view: 'film' }),
  retired('explain', 'legacy-api', 'compile', { op: 'explain', filmId: '<id>', view: 'explain' }),
  retired('film-put', 'legacy-api', 'diff', { op: 'commit', filmId: '<id>', ops: [] }),
  unwired('film-files', 'diff', `已退役动词 "film-files"：上传镜头脚本${NOT_WIRED}；作品模块直接放进数据目录的 films/<片号>/ 下`),
  unwired('film-assets', 'diff', `已退役动词 "film-assets"：上传网格资产${NOT_WIRED}`),
  retired('render', 'legacy-api', 'run', { filmId: '<id>', action: 'render' }, '已退役动词 "render"，请改用 "run"：{"filmId":"<id>","action":"render"} 整片出片；单帧试渲用 probe'),
  unwired('verify', 'run', `已退役动词 "verify"：验片${NOT_WIRED}（run 的 verify 动作会报 ENV_BACKEND_MISSING）；按目录出片的作品用命令行 beiming film qa films/<名字>`),
  unwired('deliver', 'run', `已退役动词 "deliver"：交付${NOT_WIRED}（run 的 deliver 动作会报 ENV_BACKEND_MISSING）；按目录出片的作品用命令行 beiming film build films/<名字> --final`),
  unwired('review', 'run', `已退役动词 "review"：审片${NOT_WIRED}（run 的 review 动作会报 ENV_BACKEND_MISSING）；按目录出片的作品用命令行 beiming film review films/<名字>`),
  unwired('harvest', 'run', `已退役动词 "harvest"：收获${NOT_WIRED}，也没有命令行等价物`),
  unwired('observe-query', 'inspect', `已退役动词 "observe-query"：空间查询${NOT_WIRED}（inspect 的 query 只回镜头数和帧数）`),
  unwired('observe-sheet', 'inspect', `已退役动词 "observe-sheet"：联系表${NOT_WIRED}（inspect 的 sheet 只回镜头数和帧数）`),
  retired('observe-metrics', 'legacy-api', 'inspect', { filmId: '<id>', kind: 'metrics' }, '已退役动词 "observe-metrics"，请改用 "inspect"：{"filmId":"<id>","kind":"metrics"} 读最近一次出片的帧数与不同帧数；响度、黑帧、冻结与切点量测暂未接通'),
  retired('ledger', 'legacy-api', 'inspect', { filmId: '<id>', kind: 'ledger' }, '已退役动词 "ledger"，请改用 "inspect"：{"filmId":"<id>","kind":"ledger"}；目前只有试渲、提交、出片三个计数，分步耗时与显卡秒暂未接通'),
  retired('job-get', 'legacy-api', 'job', { op: 'get', jobId: '<jobId>' }, '已退役动词 "job-get"，请改用 "job"：{"op":"get","jobId":"<jobId>"}；长轮询 wait 暂未接通，要等结果就隔一会儿再查'),
  retired('job-delete', 'legacy-api', 'job', { op: 'cancel', jobId: '<jobId>' }),
  retired('artifacts', 'legacy-api', 'film-artifacts', { endpoint: 'GET /v1/films/<id>/artifacts/<name>' }, '已退役动词 "artifacts"，产物读取仅通过只读二进制端点 GET /v1/films/<id>/artifacts/<name>'),
  // 旧制片工具：作品目录里的后台任务和绘制贴图不在八个动词里，用命令行
  retired('film_job_status', 'legacy-film', 'beiming film job-status', {}, '已退役工具 "film_job_status"：按目录出片起的后台任务在 job 里查不到，请用命令行 beiming film job-status films/<名字> [任务号]'),
  retired('film_job_cancel', 'legacy-film', 'beiming film job-cancel', {}, '已退役工具 "film_job_cancel"：按目录出片起的后台任务不在 job 里，请用命令行 beiming film job-cancel films/<名字> <任务号>'),
  retired('film_paint_plan', 'legacy-film', 'beiming film paint-plan', {}, '已退役工具 "film_paint_plan"：请用命令行 beiming film paint-plan（花钱的计划要人用 paint-approve 批准）'),
  retired('film_paint_act', 'legacy-film', 'beiming film paint-act', {}, '已退役工具 "film_paint_act"：请用命令行 beiming film paint-act（只执行人已批准的计划）'),
  retired('film_paint_status', 'legacy-film', 'beiming film paint-status', {}, '已退役工具 "film_paint_status"：请用命令行 beiming film paint-status'),
  // 旧建模工具：留在建模包自己的入口
  ...['eval', 'inspect', 'tx', 'export'].map((tool) => retired(`for3d_${tool}`, 'legacy-for3d', 'packages/for3d', {}, `已退役工具 "for3d_${tool}"：建模工具留在建模包 packages/for3d 自己的入口，在那里调 ${tool}（接法见 packages/for3d/docs/agent-setup.md）`)),
].map((entry) => [entry.legacyName, entry])));

/**
 * 将 JSON Schema 元组 `prefixItems` 归一化为跨客户端兼容的 JSON Schema 2020-12 表达（`items` + `minItems` + `maxItems`）。
 */
export function untuple(schema) {
  if (schema === null || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map((item) => untuple(item));
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'prefixItems') continue;
    out[key] = untuple(value);
  }
  if (Array.isArray(schema.prefixItems) && schema.prefixItems.length > 0) {
    const normalized = schema.prefixItems.map((item) => untuple(item));
    const unique = [];
    const seen = new Set();
    for (const item of normalized) {
      const sig = JSON.stringify(item);
      if (!seen.has(sig)) { seen.add(sig); unique.push(item); }
    }
    out.items = unique.length === 1 ? unique[0] : { anyOf: unique };
    if (out.minItems === undefined) out.minItems = normalized.length;
    if (out.maxItems === undefined && schema.items !== true && !schema.additionalItems) out.maxItems = normalized.length;
  }
  return out;
}

export function buildToolDefinitions() {
  return Object.freeze(CONTRACT_VERBS.map((verb) => Object.freeze({
    name: verb.name,
    title: verb.title,
    description: verb.description,
    inputSchema: untuple(verb.inputSchema),
    annotations: verb.safety,
  })));
}

export function resolveRetiredRoute(rawName) {
  if (typeof rawName !== 'string' || !rawName.trim()) return null;
  const trimmed = rawName.trim().toLowerCase();
  const hyphen = trimmed.replaceAll('_', '-');
  const underscore = trimmed.replaceAll('-', '_');
  if (FORBIDDEN_APPROVAL_SET.has(trimmed) || FORBIDDEN_APPROVAL_SET.has(hyphen) || FORBIDDEN_APPROVAL_SET.has(underscore)) {
    return Object.freeze({
      forbiddenApproval: true,
      code: 'AUTH_SPEND_APPROVAL_REQUIRED',
      legacyCode: 'auth.spend-approval-required',
      migrationHint: '花费与审片批准仅允许人类导演通过 POST /v1/films/:id/approvals/:aid 签署 approvals/spend-*.json，禁止自动化调用。',
    });
  }
  // EXP-PR55-R2-P2-1：原型安全查表，'constructor'/'__proto__' 等不得经 Object.prototype 命中。
  const hitKey = [trimmed, hyphen, underscore].find((candidate) => Object.hasOwn(RETIRED_ROUTES, candidate));
  const hit = hitKey ? RETIRED_ROUTES[hitKey] : null;
  return hit ? Object.freeze({ retired: true, ...hit }) : null;
}

export const CONTRACT_VERB_NAMES = Object.freeze(CONTRACT_VERBS.map((v) => v.name));
export const HTTP_ONLY_NAMES = Object.freeze(HTTP_ONLY_ENDPOINTS.map((e) => e.name));
