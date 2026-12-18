/**
 * beiming-for3d/workerd — Zero-boilerplate Cloudflare Workers entrypoint.
 *
 * Selected automatically via the `workerd` export condition in package.json.
 * Statically imports `../wasm/beiming-for3d.wasm` (matching Wrangler's default `.wasm`
 * CompiledWasm bundling rule) so `evalPipe`, `exportMesh`, `renderPng`,
 * `drawSvg`, `getSpec`, and `loadFor3d()` work with zero setup.
 */

import for3dWasm from "../wasm/beiming-for3d.wasm";
import { _setDefaultWasmModule } from "./edge.mjs";

_setDefaultWasmModule(for3dWasm);

export {
  For3dEngine,
  For3dSession,
  loadFor3d,
  evalPipe,
  exportMesh,
  renderPng,
  drawSvg,
  getSpec,
  getSpecTopic,
} from "./edge.mjs";
