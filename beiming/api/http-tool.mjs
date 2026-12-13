// 代理循环与委托角色共用的 HTTP 工具契约定义（独立小模块，避免 agents.mjs 与 delegate-roles.mjs 互相依赖）。
export const METHODS = ['GET', 'POST', 'PUT', 'DELETE'];

export const HTTP_TOOL = {
  type: 'function',
  function: {
    name: 'http_request',
    description: '调本服务的一个 HTTP 动词。path 以 /v1/ 开头；body 是 JSON 对象（PUT files 交脚本时是字符串）。返回 HTTP 状态码和响应信封。',
    parameters: {
      type: 'object',
      properties: { method: { type: 'string', enum: METHODS }, path: { type: 'string', pattern: '^/v1/' }, body: {} },
      required: ['method', 'path'],
      additionalProperties: false,
    },
  },
};
