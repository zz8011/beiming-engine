// agent.mcp-entries：agent 连北冥只有一句 beiming mcp connect（八个工具）。会起 MCP 服务的代码只许在名单里的文件：
// 新入口一律接进 beiming mcp connect，不另开第二个门。「起服务」按两种写法认：自己按 JSON-RPC 分派 tools/list，
// 或调用 runStdioMcp / runMcpConnect。测试（*.test.* 与 tests/）里的替身服务和只读归档 cases/vendor、cases/source 不算。
import { finding, readCommitted, repoFiles } from './_shared.mjs';

// 名单：八动词的服务与连接、带渲染的入口、建模包入口；另有 r3d 页面宿主自带的页面自动化服务和它的一致性测试替身（与制片无关）。
export const ALLOWED = Object.freeze([
  'core/api/mcp.mjs',                                         // 八动词服务（createV4McpServer、runStdioMcp）
  'core/api/mcp-connect.mjs',                                 // 连本机常驻进程（runMcpConnect）
  'core/api/cli.mjs',                                         // mcp connect 子命令
  'beiming/api/render-cli.mjs',                               // 带渲染的入口：beiming mcp connect 转到这里
  'packages/for3d/bin/beiming-for3d-mcp.mjs',                 // 建模包入口
  'packages/beiming-3d-gate/mcp-server.mjs',                  // 3D 资产与 WebGPU 门禁叶包入口（零 Playwright）
  'packages/beiming-lookdev-loop/mcp-server.mjs',             // 独立 MIT lookdev 审片闭环 MCP 叶包（item:2515，同 for3d 模式）
  'packages/for3d/crates/beiming-for3d-mcp/src/main.rs',      // 建模包入口（Rust 版，同名同参）
  'packages/for3d/crates/beiming-for3d-print/src/mcp.rs',     // 建模包的打印检查（beiming-for3d-print --mcp）
  'packages/r3d/engine/page/host/src/mcp.rs',                // r3d 页面宿主的页面自动化服务
  'packages/r3d/sdk/ui/conformance/fake/src/lib.rs',         // 上面那个服务的一致性测试替身
]);

const EXT = /\.(?:mjs|cjs|js|ts|rs|py)$/;
const SKIP = /(?:^|\/)tests?\/|\.test\.|(?:^|\/)fixtures\/|^cases\/(?:vendor|source)\//;
export const START = /(?:===|==|\bcase)\s*['"]tools\/list['"]|['"]tools\/list['"]\s*=>|\b(?:runStdioMcp|runMcpConnect)\s*\(/;
const COMMENT = /^\s*(?:\/\/|\/\*|\*|#)/;

export default {
  id: 'agent.mcp-entries',
  title: '会起 MCP 服务的代码只在名单里的文件（agent 只走 beiming mcp connect）',
  run(ctx) {
    const { tracked, untracked } = repoFiles(ctx);
    const allowed = new Set(ALLOWED);
    const out = [];
    for (const rel of new Set([...tracked, ...untracked])) {
      if (!EXT.test(rel) || SKIP.test(rel) || allowed.has(rel) || !ctx.inScope(rel)) continue;
      const text = readCommitted(ctx, rel);
      if (text === null) continue;
      const lines = text.split(/\r?\n/);
      const at = lines.findIndex(l => !COMMENT.test(l) && START.test(l));
      if (at === -1) continue;
      out.push(finding('error', rel, `${rel} 里有起 MCP 服务的代码：新入口不许加，接进 beiming mcp connect`,
        '把要给 agent 的能力做成八个动词里的动作（core/api），经 beiming mcp connect 提供；确属建模包或页面宿主自带的服务，才在 tools/repo-check/rules/agent/mcp-entries.mjs 的名单里登记并写明理由',
        { line: at + 1, excerpt: lines[at].trim().slice(0, 160) }));
    }
    return out;
  },
};
