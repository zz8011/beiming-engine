// 北冥新架构守卫：校验 5 层真 DAG 环检与逆向依赖、目录归属、动态绕过封禁、--release-oss 发版边界、求值核纯度、固定 .tmp / process.env 与单文件 600 行 ratchet。
// 单文件行数 ratchet 仅统计 Git 跟踪的源码文件（git ls-files），软链接一律不计；Git 不可用时报错退出，不回退为目录遍历。
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const newRoot = 'beiming';
const dagRoots = ['core', 'packages'];
const managedRoots = [newRoot, ...dagRoots];
const legacyRoots = ['engine', 'tools', 'routes', 'films', 'site', 'cases'];
const archives = new Set(['cases/vendor', 'cases/source']);
const standalonePackages = new Set(['packages/forma']);
const nonShippingPackages = new Set(['packages/raea']);
const isStandalonePackage = (file) => [...standalonePackages].some((pkg) => isWithin(file, pkg));
const isReleaseNonShipping = (file) => [...nonShippingPackages].some((pkg) => isWithin(file, pkg));
const researchRoot = 'packages/forma/research';
const researchSchemaNames = new Set(['manufacturers', 'papers', 'rag_chunks', 'software']);
const extensions = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.py']);
const jsLikeExtensions = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);
const evalRoot = 'beiming/kernel/eval';
const coreKernelRoot = 'core/kernel';
const evalForbiddenPaths = ['beiming/sources', 'beiming/host', 'engine/render', 'core/backends'];
const evalForbiddenPackages = /^(?:three(?:-stdlib)?|@react-three\/[^/]+|(?:@playwright\/[^/]+|playwright(?:-core)?)|puppeteer(?:-core)?|bpy|@babylonjs\/[^/]+|babylonjs|pixi\.js|@pixi\/[^/]+|@webgpu\/[^/]+|gl|moderngl|opengl)(?:\/|$)/i;
const forbiddenFieldWords = new Set([
  'material', 'materials',
  'albedo',
  'roughness',
  'metallic', 'metalness',
  'emission', 'emissive',
  'intensity', 'lightintensity',
  'shader', 'shaders',
  'specular', 'diffuse', 'fresnel',
  'brdf', 'bsdf',
  'clearcoat', 'sheen', 'iridescence', 'anisotropy', 'subsurface',
  'radiance', 'irradiance', 'luminance',
  'ior',
  'ambient',
  'light', 'lights', 'lighting',
]);
const budgetFile = 'beiming/kernel/size-budget.json';
const budgetSourceExtensions = new Set([...extensions, '.rs', '.wgsl', '.c', '.cpp', '.h', '.hpp']);
const lockedEvalFieldDebt = [];
const MAX_FILE_LINES = 600;

// 5 层严格有向无环图（DAG）：core/foundation -> core/kernel -> core/backends / packages/audio -> core/comp / core/jobs -> core/api
const CORE_LAYER_DIRS = new Set(['foundation', 'kernel', 'media', 'backends', 'comp', 'jobs', 'verify', 'api']);
const DAG_LAYER_RANK = new Map([
  ['core/foundation', 0],
  ['core/kernel', 1],
  ['core/media', 2],
  ['core/backends', 2],
  ['packages/audio', 2],
  ['core/comp', 3],
  ['core/jobs', 3],
  ['core/verify', 3.5],
  ['core/api', 4],
]);

// 旧目录到 beiming/* 的最小受审静态边界（仅限夜间回归核验入口，禁止动态 loadRepoModule 绕过）。
const ALLOWED_LEGACY_STATIC_BOUNDARY = new Map([
  ['tools/nightly/rebuild.mjs', new Set([
    'beiming/kernel/contracts/validate.mjs',
    'beiming/kernel/contracts/film/check.mjs',
    'beiming/jobs/ledger.mjs',
    'beiming/verify/controllability.mjs',
    'beiming/kernel/eval/input.mjs',
    'beiming/host/page/host.mjs',
  ])],
]);

// 仅允许该夜间回归入口使用纯字面量 import(pathToFileURL(path.join(REPO, '<路径>')).href)。
const STATIC_REPO_PATH_IMPORT_FILES = new Set(['tools/nightly/rebuild.mjs']);

// 过渡期既有插件/运行时加载器白名单（core/*、packages/*、tools/nightly/* 一律零白名单）。
const DYNAMIC_IMPORT_LEGACY_ALLOWLIST = new Set([
  'beiming/cards/sweep.mjs',
  'beiming/host/page/runtime.js',
  'beiming/kernel/contracts/validate.mjs',
  'beiming/sources/blender/host.mjs',
]);

// W4-R2 退役 beiming/host/offscreen/* 并把 cards/_raster 迁至 core/backends/webgpu/host.mjs 后彻底归零：
// 最后一条环边（组件级 cards -> host，即 cards/_raster -> host/offscreen）已随 host/offscreen 退役一并清除，
// 原 assembly/blender/chassis/fire-breath 等 11 条历史环边债亦已随 W2 各波清零，不再保留任何兜底边。
export const LEGACY_BEIMING_CYCLE_EDGE_DEBT = new Set();

// 硬编码 .tmp 拼接债务表已全面清零（全仓统一经 core/foundation/atomic-fs.mjs 生成唯一随机后缀临时路径）。
const FIXED_TMP_DEBT = Object.freeze({});

// 单文件 ≤ 600 行 ratchet：既有超限老文件只减不增，新文件与 core/* / packages/* 严控 ≤ 600 行。
const LEGACY_FILE_LINE_LIMITS = Object.freeze({
  'beiming/api/agents.mjs': 1178,
  'beiming/api/delegate-roles.mjs': 1421,
  'beiming/api/pipeline.mjs': 1645,
  'beiming/api/server.mjs': 830,
  'beiming/api/shutdown.mjs': 755,
  'beiming/api/work.mjs': 1791,
  'beiming/cards/_raster/atmosphere/height-fog/raster.mjs': 645,
  'beiming/cards/asset/glb-bridge/index.mjs': 1833,
  'beiming/cards/motion/roll-bank/index.mjs': 651,
  'beiming/cards/motion/sweep-body/index.mjs': 743,
  'beiming/cards/particle/fx-breath/index.mjs': 972,
  'beiming/cards/two-d/overlay-anchored/index.mjs': 771,
  'beiming/jobs/interfaces.mjs': 706,
  'beiming/jobs/ledger.mjs': 844,
  'beiming/jobs/queue.mjs': 1204,
  'beiming/jobs/remote.mjs': 1433,
  'beiming/jobs/sandbox-redteam.mjs': 604,
  'beiming/jobs/sandbox.mjs': 995,
  'beiming/jobs/watchdog.mjs': 858,
  'beiming/kernel/conformance/run.mjs': 633,
  'beiming/kernel/guard.mjs': 1923,
  'beiming/observe/align.mjs': 846,
  'beiming/sources/blender/choreo.py': 879,
  'beiming/sources/blender/cycles_parity.py': 992,
  'beiming/sources/blender/export_pack.py': 2005,
  'beiming/sources/blender/host.mjs': 676,
  'beiming/sources/blender/node_graph.py': 985,
  'beiming/sources/blender/worker.py': 808,
  'beiming/sources/core/chassis/imaging.mjs': 603,
  'beiming/sources/core/chassis/level7.mjs': 646,
  'beiming/sources/core/fncheck/cycles/ref.cpp': 1369,
  'beiming/sources/core/fncheck/cycles/ref_svm.h': 683,
  'beiming/sources/core/fncheck/registry.mjs': 2174,
  'beiming/sources/core/path/shaders/closure.wgsl': 1552,
  'beiming/sources/core/path/shaders/integrator.wgsl': 1400,
  'beiming/sources/core/path/shaders/intersect.wgsl': 681,
  'beiming/sources/core/path/shaders/light.wgsl': 2138,
  'beiming/sources/core/path/shaders/pathtrace.wgsl': 646,
  'beiming/sources/core/path/shaders/shader.wgsl': 1537,
  'beiming/sources/core/path/shaders/volume.wgsl': 1110,
  'beiming/sources/core/path/src/gpu.rs': 5528,
  'beiming/sources/core/path/src/lib.rs': 1523,
  'beiming/sources/core/path/src/main.rs': 1419,
  'beiming/sources/core/path/src/merged.rs': 648,
  'beiming/sources/core/path/src/nodegraph.rs': 2969,
  'beiming/sources/core/path/src/pack.rs': 8310,
  'beiming/sources/core/path/src/post.rs': 639,
  'beiming/sources/core/path/src/scene.rs': 2700,
  'beiming/sources/core/path/src/script.rs': 984,
  'beiming/sources/core/path/src/world.rs': 1484,
  'beiming/sources/core/shaders/microfacet.wgsl': 1586,
  'beiming/sources/core/shaders/sss.wgsl': 646,
  'beiming/sources/core/shaders/svm.wgsl': 888,
  'beiming/sources/core/shaders/util.wgsl': 738,
  'beiming/sources/core/source.mjs': 604,
  'beiming/sources/registry.mjs': 886,
  'beiming/sources/three/fire-breath/scene-creature.js': 668,
  'beiming/verify/anti-cheat.mjs': 1401,
  'beiming/verify/l1.mjs': 705,
  'beiming/verify/predicates.mjs': 1207,
});

// CommonJS 和 Node 对无扩展名路径、目录入口的补全顺序。
const jsExtensions = ['.js', '.mjs', '.cjs', '.json', '.node'];
const jsIndexes = jsExtensions.map((extension) => `index${extension}`);

function isForbiddenField(name) {
  if (typeof name !== 'string' || !name) return false;
  const normalized = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .toLowerCase();
  for (const part of normalized.split(/[^a-z0-9]+/)) {
    if (part && forbiddenFieldWords.has(part)) return true;
  }
  return false;
}

// 用 Python 自带的 ast 模块解析 .py 源码，输出导入记录和字段读写/契约键中的禁用词。
const pythonScanner = String.raw`
import ast, json, re, sys
cfg = json.loads(sys.argv[1])
FORBIDDEN_WORDS = set(cfg['words'])
paths = json.loads(sys.stdin.buffer.read().decode('utf-8'))

def is_forbidden_field(value):
    if not value:
        return False
    s = re.sub(r'([a-z0-9])([A-Z])', r'\1 \2', value)
    s = re.sub(r'([A-Z]+)([A-Z][a-z])', r'\1 \2', s)
    s = re.sub(r'([a-zA-Z])(\d)', r'\1 \2', s)
    return any(part in FORBIDDEN_WORDS for part in re.split(r'[^a-z0-9]+', s.lower()) if part)

def text(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        parts = []
        for item in node.values:
            piece = (
                text(item.value)
                if isinstance(item, ast.FormattedValue) and item.conversion == -1 and item.format_spec is None
                else text(item)
            )
            if piece is None:
                return None
            parts.append(piece)
        return ''.join(parts)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left, right = text(node.left), text(node.right)
        if left is not None and right is not None:
            return left + right
    if type(node).__name__ == 'Index':
        return text(getattr(node, 'value', None))
    return None

def scan(file):
    try:
        with open(file, 'rb') as handle:
            tree = ast.parse(handle.read(), file)
    except (SyntaxError, ValueError, UnicodeDecodeError, RecursionError, MemoryError) as error:
        return {'error': type(error).__name__}
    imports, fields = [], set()
    def key(value):
        if value and is_forbidden_field(value):
            fields.add(value)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imports.extend({'module': alias.name, 'names': None, 'level': 0} for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            imports.append({'module': node.module or '', 'names': [alias.name for alias in node.names], 'level': node.level or 0})
        elif isinstance(node, ast.Call) and node.args:
            func = node.func
            loader = (isinstance(func, ast.Name) and func.id in ('import_module', '__import__')) or (
                isinstance(func, ast.Attribute) and func.attr == 'import_module'
                and isinstance(func.value, ast.Name) and func.value.id == 'importlib')
            module = text(node.args[0])
            if loader and module and not module.startswith('.'):
                imports.append({'module': module, 'names': None, 'level': 0})
        if isinstance(node, ast.Attribute):
            key(node.attr)
        elif isinstance(node, ast.Dict):
            for item in node.keys:
                key(item is not None and text(item))
        elif isinstance(node, ast.Subscript):
            key(text(node.slice))
        elif isinstance(node, ast.keyword) and node.arg is not None:
            key(node.arg)
        elif type(node).__name__ == 'MatchMapping':
            for item in getattr(node, 'keys', ()):
                key(text(item))
        elif type(node).__name__ == 'MatchClass':
            for attr in getattr(node, 'kwd_attrs', ()):
                key(attr)
    return {'imports': imports, 'fields': sorted(fields)}

builtin = set(sys.builtin_module_names)
stdlib = set(getattr(sys, 'stdlib_module_names', ())) | builtin
print(json.dumps({'builtin': sorted(builtin), 'stdlib': sorted(stdlib), 'files': [scan(file) for file in paths]}))
`;

function directoryEntries(directory) {
  try {
    if (lstatSync(directory).isSymbolicLink()) return [];
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
}

function directoryNames(directory) {
  return directoryEntries(directory).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

function* sourceFiles(repoRoot, directory) {
  for (const entry of directoryEntries(path.join(repoRoot, directory))) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory() && !archives.has(file) && !isReleaseNonShipping(file)) yield* sourceFiles(repoRoot, file);
    if (entry.isFile() && extensions.has(path.extname(file))) yield file;
  }
}

function isTestFile(relative) {
  return /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|(?:^|\/)(?:test[._-]|conftest\.py$)|(?:[._-](?:test|spec))\.[^.]+$/i.test(relative);
}

function createSymlinkParentChecker(repoRoot) {
  const dirLinkCache = new Map();
  return (relative) => {
    const visited = [];
    let unsafe = false;
    for (let dir = path.posix.dirname(relative); dir !== '.'; dir = path.posix.dirname(dir)) {
      if (dirLinkCache.has(dir)) {
        unsafe = dirLinkCache.get(dir);
        break;
      }
      visited.push(dir);
      try {
        unsafe = lstatSync(path.join(repoRoot, dir)).isSymbolicLink();
      } catch {
        unsafe = true;
      }
      if (unsafe) break;
    }
    for (const dir of visited) dirLinkCache.set(dir, unsafe);
    return unsafe;
  };
}

function gitLsFiles(repoRoot, options, paths = []) {
  const gitCommand = typeof options?.git === 'string' ? options.git : 'git';
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    delete env[key];
  }
  return spawnSync(gitCommand, ['-C', repoRoot, 'ls-files', '-z', '-s', ...(paths.length ? ['--', ...paths] : [])], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env,
  });
}

function isReadableRegularFile(repoRoot, file) {
  try {
    const stat = lstatSync(path.join(repoRoot, file));
    return !stat.isSymbolicLink() && stat.isFile();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

function trackedRegularPaths(stdout) {
  const files = [];
  const seen = new Set();
  for (const record of stdout.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const file = record.slice(tab + 1);
    if (seen.has(file)) continue;
    seen.add(file);
    const mode = record.slice(0, record.indexOf(' '));
    // 仅统计普通文件（100644 / 100755）；软链接（120000）与子模块（160000）一律不计。
    if (mode === '100644' || mode === '100755') files.push(file);
  }
  return files;
}

function trackedManagedSourceFiles(repoRoot, options, addProblem) {
  const run = gitLsFiles(repoRoot, options, managedRoots);
  if (run.error || run.status !== 0) {
    const detail = run.error
      ? (run.error.code ?? run.error.message)
      : ((run.stderr || '').trim().split(/\r?\n/, 1)[0] || `exit ${run.status}`);
    addProblem('file-size-limit', 'beiming/kernel/guard.mjs', `无法通过 git ls-files 列出跟踪文件（${detail}），单文件行数守卫不会回退为目录遍历`);
    return null;
  }
  const hasSymlinkParent = createSymlinkParentChecker(repoRoot);
  return trackedRegularPaths(run.stdout).filter((file) => {
    if (isStandalonePackage(file) || isReleaseNonShipping(file) || !budgetSourceExtensions.has(path.extname(file))) return false;
    const slash = file.indexOf('/');
    const relative = slash === -1 ? file : file.slice(slash + 1);
    return !isTestFile(relative) && !hasSymlinkParent(file) && isReadableRegularFile(repoRoot, file);
  });
}

function countSourceLines(content) {
  if (content.length === 0) return 0;
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function isWithin(file, directory) {
  return file === directory || file.startsWith(`${directory}/`);
}

function pathKind(repoRoot, relative) {
  try {
    const stat = statSync(path.join(repoRoot, relative));
    return stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : undefined;
  } catch {
    return undefined;
  }
}

function checkOwnership(repoRoot, addProblem) {
  const tableFile = 'beiming/kernel/contracts/ownership/ownership.json';
  const root = path.join(repoRoot, newRoot);
  let table;
  try {
    table = JSON.parse(readFileSync(path.join(repoRoot, tableFile), 'utf8'));
  } catch (error) {
    addProblem('ownership-dirs', tableFile, `无法读取目录归属表（${error.code ?? error.name}）`);
    return null;
  }
  if (!Array.isArray(table?.entries) || table.entries.some((entry) => typeof entry?.path !== 'string')) {
    addProblem('ownership-dirs', tableFile, '目录归属表缺少有效的 entries 路径列表');
    return null;
  }
  const actual = new Set(directoryNames(root));
  for (const parent of ['kernel', 'sources']) {
    for (const name of directoryNames(path.join(root, parent))) actual.add(`${parent}/${name}`);
  }
  const registered = new Set(table.entries.map((entry) => entry.path).filter((entry) => (
    entry !== '.' && (!entry.includes('/') || /^(?:kernel|sources)\/[^/]+$/.test(entry))
  )));
  for (const entry of actual) {
    if (!registered.has(entry)) addProblem('ownership-dirs', `${newRoot}/${entry}`, '目录未登记归属');
  }
  for (const entry of registered) {
    if (!actual.has(entry)) addProblem('ownership-dirs', `${newRoot}/${entry}`, '已登记的目录不存在');
  }
  return registered;
}

function checkDagDirectories(repoRoot, addProblem) {
  for (const layer of directoryNames(path.join(repoRoot, 'core'))) {
    if (!CORE_LAYER_DIRS.has(layer)) {
      addProblem('dag-unknown-layer', `core/${layer}`, `core/ 下存在未登记的层级目录 core/${layer}（仅允许 ${[...CORE_LAYER_DIRS].join(' / ')}）`);
    }
  }
  // core/ 与 packages/ 根目录只放层级目录：直放游离源码文件会绕过层级归属与 DAG 方向检查。
  for (const root of dagRoots) {
    for (const entry of directoryEntries(path.join(repoRoot, root))) {
      if (entry.isFile() && extensions.has(path.extname(entry.name))) {
        addProblem('dag-stray-file', `${root}/${entry.name}`, `${root}/ 根目录禁止直放游离源码文件，请移入已登记的层级目录`);
      }
    }
  }
}

function isDagRoot(directory) {
  return directory === 'core' || directory === 'packages';
}

function componentOfFile(file) {
  const parts = file.split('/');
  if (parts[0] === 'core' && parts.length >= 2) return `core/${parts[1]}`;
  if (parts[0] === 'packages' && parts.length >= 2) return `packages/${parts[1]}`;
  if (parts[0] === newRoot && parts.length >= 2) {
    if ((parts[1] === 'kernel' || parts[1] === 'sources') && parts.length > 3) {
      return `${newRoot}/${parts[1]}/${parts[2]}`;
    }
    return `${newRoot}/${parts[1]}`;
  }
  return null;
}

function dagRankOf(component) {
  if (!component) return undefined;
  if (DAG_LAYER_RANK.has(component)) return DAG_LAYER_RANK.get(component);
  if (component.startsWith('packages/')) return 2;
  return undefined;
}

function checkFileSizeRatchetAndEvalDebt(repoRoot, options, addProblem) {
  const maxDefault = Number.isInteger(options?.maxFileLines) && options.maxFileLines > 0
    ? options.maxFileLines
    : MAX_FILE_LINES;
  const legacyLimits = options?.legacyFileLineLimits ?? LEGACY_FILE_LINE_LIMITS;
  const trackedFiles = trackedManagedSourceFiles(repoRoot, options, addProblem);
  if (trackedFiles) {
    for (const file of trackedFiles) {
      const lines = countSourceLines(readFileSync(path.join(repoRoot, file), 'utf8'));
      const limit = Object.hasOwn(legacyLimits, file) ? legacyLimits[file] : maxDefault;
      if (lines > limit) {
        const isLegacy = Object.hasOwn(legacyLimits, file) && limit > maxDefault;
        addProblem(
          'file-size-limit',
          file,
          isLegacy
            ? `既有超限文件 ${file} 现有 ${lines} 行，超过 ratchet 上限 ${limit} 行（只减不增，请拆分模块）`
            : `源码文件 ${file} 现有 ${lines} 行，超过单文件上限 ${limit} 行（请拆分为 ≤ ${maxDefault} 行的模块）`,
        );
      }
    }
  }

  // size-budget.json 已淘汰为非必需兼容项：仅在文件存在且含 evalFieldDebt 时校验求值核欠账不增长。
  const budgetPath = path.join(repoRoot, budgetFile);
  if (!existsSync(budgetPath)) return new Set();
  let table;
  try {
    table = JSON.parse(readFileSync(budgetPath, 'utf8'));
  } catch (error) {
    addProblem('eval-debt-growth', budgetFile, `size-budget.json 无法解析（${error.code ?? error.name}），请修正为合法 JSON 或删除该兼容文件（绝不静默放行）`);
    return new Set();
  }
  if (!Array.isArray(table?.evalFieldDebt)) return new Set();
  const baselineEntries = options?.evalFieldDebtBaseline ?? lockedEvalFieldDebt;
  const baselineDebt = new Set(baselineEntries.map((item) => `${item.file}\0${item.field}`));
  const activeDebt = new Set();
  for (const item of table.evalFieldDebt) {
    if (!item || typeof item !== 'object' || typeof item.file !== 'string' || typeof item.field !== 'string' || !item.file || !item.field) {
      addProblem('eval-debt-growth', budgetFile, 'evalFieldDebt 条目必须包含非空的 file 与 field 字符串');
      continue;
    }
    const key = `${item.file}\0${item.field}`;
    if (activeDebt.has(key)) {
      addProblem('eval-debt-growth', item.file, `求值核欠账清单存在重复项（${item.field}），规则要求欠账清单只许缩短、不得变长或新增`);
      continue;
    }
    activeDebt.add(key);
    if (!baselineDebt.has(key)) {
      addProblem('eval-debt-growth', item.file, `求值核欠账清单新增了违规项（${item.field}），规则要求欠账清单只许缩短、不得变长或新增`);
    }
  }
  if (table.evalFieldDebt.length > baselineDebt.size) {
    addProblem('eval-debt-growth', budgetFile, `求值核欠账清单长度增加（${table.evalFieldDebt.length} > ${baselineDebt.size}），规则要求欠账清单只许缩短`);
  }
  return activeDebt;
}

const escapes = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '0': '\0' };

function decodeLiteral(text) {
  return text.replace(/\\(?:u\{([\da-f]{1,6})\}|u([\da-f]{4})|U([\da-f]{8})|x([\da-f]{2})|(\r?\n|[^]))/gi,
    (escape, braced, unicode, longUnicode, hex, character) => {
      const digits = braced ?? unicode ?? longUnicode ?? hex;
      if (digits) {
        const codepoint = Number.parseInt(digits, 16);
        return codepoint <= 0x10ffff ? String.fromCodePoint(codepoint) : escape;
      }
      if (character.endsWith('\n')) return '';
      return Object.hasOwn(escapes, character) ? escapes[character] : character;
    });
}

// 这些关键字之后的 / 开始正则字面量；控制语句的右括号之后同理（of 仅在 for 头部是上下文关键字）。
const regexAfterWords = new Set(['return', 'throw', 'case', 'yield', 'typeof', 'instanceof', 'in', 'new', 'delete', 'void', 'await', 'do', 'else', 'extends']);
const controlWords = new Set(['if', 'while', 'for', 'with']);

function isToken(token, kind, value) {
  return token?.kind === kind && token.value === value;
}
// 两个 token 在源码里首尾相接（无空白、无换行）：用来区分 `++x`（前缀更新）与 `+ +x` / `+\n+x`（二元续行接一元运算）。
function isAdjacent(left, right) {
  return Number.isInteger(left?.start) && Number.isInteger(right?.start) && right.start === left.start + String(left.value ?? '').length;
}

function regexAllowed(tokens, parens) {
  const previous = tokens.at(-1);
  if (!previous || previous.kind === 'template-head' || previous.kind === 'template-middle') return true;
  if (previous.kind === 'word') {
    if (isToken(tokens.at(-2), 'symbol', '.')) return false;
    if (previous.value === 'of') return parens.at(-1) === 'for';
    return regexAfterWords.has(previous.value);
  }
  if (previous.kind !== 'symbol') return false;
  if (previous.value === ')') return previous.control === true;
  if (previous.value === '+' || previous.value === '-') return !isToken(tokens.at(-2), 'symbol', previous.value);
  return /^[=(:,;{}[!~?&|<>*%^]$/.test(previous.value);
}

function opensControl(tokens) {
  const previous = tokens.at(-1);
  if (previous?.kind !== 'word' || isToken(tokens.at(-2), 'symbol', '.')) return false;
  if (previous.value === 'for' || (previous.value === 'await' && isToken(tokens.at(-2), 'word', 'for'))) return 'for';
  return controlWords.has(previous.value) ? 'control' : false;
}

function tokenize(source, python) {
  const tokenPattern = python
    ? /(?<skip>\s+|#[^\n]*|\\\r?\n)|(?<string>'''(?:\\[^]|(?!''')[^])*'''|"""(?:\\[^]|(?!""")[^])*"""|'(?:\\[^]|[^'\\\r\n])*'|"(?:\\[^]|[^"\\\r\n])*")|(?<word>[\p{ID_Start}_][\p{ID_Continue}_]*)|(?<symbol>[^])/uy
    : /(?<skip>\s+|#![^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<string>'(?:\\[^]|[^'\\\r\n])*'|"(?:\\[^]|[^"\\\r\n])*")|(?<number>(?:0[xX][\da-fA-F](?:_?[\da-fA-F])*|0[oO][0-7](?:_?[0-7])*|0[bB][01](?:_?[01])*|(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?)n?)|(?<word>(?:[\p{ID_Start}$_]|\\u(?:\{[\da-fA-F]+\}|[\da-fA-F]{4}))(?:[\p{ID_Continue}$‌‍]|\\u(?:\{[\da-fA-F]+\}|[\da-fA-F]{4}))*)|(?<symbol>[^])/uy;
  const regexLiteral = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[a-z]*/y;
  const templatePart = /((?:\\[^]|[^`\\$]|\$(?!\{))*)(`|\$\{)/y;
  const tokens = [];
  let newLine = false;
  let tokenStart = 0;
  const emit = (token) => {
    token.newLine = newLine;
    token.start = tokenStart;
    tokens.push(token);
    newLine = false;
  };
  // 每层未闭合模板插值内部尚未闭合的花括号数。
  const templates = [];
  // 每个未闭合的圆括号类型：'for'、'control' 或 false。
  const parens = [];
  let offset = 0;
  const readTemplatePart = () => {
    templatePart.lastIndex = offset;
    const match = templatePart.exec(source);
    if (!match) return;
    offset = templatePart.lastIndex;
    return match;
  };
  while (offset < source.length) {
    tokenPattern.lastIndex = offset;
    const { groups } = tokenPattern.exec(source);
    const { skip, string, number, word, symbol } = groups;
    const start = offset;
    offset = tokenPattern.lastIndex;
    tokenStart = start;
    if (skip) {
      newLine ||= /[\r\n\u2028\u2029]/.test(skip);
      continue;
    }
    if (string) {
      const quotes = python && (string.startsWith("'''") || string.startsWith('"""')) ? 3 : 1;
      emit({ kind: 'string', value: decodeLiteral(string.slice(quotes, -quotes)) });
    } else if (number) {
      emit({ kind: 'number', value: number });
    } else if (word) {
      emit({ kind: 'word', value: decodeLiteral(word) });
    } else if (!python && symbol === '`') {
      const part = readTemplatePart();
      if (!part) {
        emit({ kind: 'invalid', value: '' });
      } else if (part[2] === '`') {
        emit({ kind: 'string', value: decodeLiteral(part[1]) });
      } else {
        emit({ kind: 'template-head', value: decodeLiteral(part[1]) });
        templates.push(0);
      }
    } else {
      if (!python && symbol === '/' && regexAllowed(tokens, parens)) {
        // 正则字面量的内容是匹配文本，不参与引用和字段检查。
        regexLiteral.lastIndex = start;
        if (regexLiteral.exec(source)) {
          offset = regexLiteral.lastIndex;
          emit({ kind: 'regex', value: '' });
          continue;
        }
      }
      if (templates.length && symbol === '{') templates[templates.length - 1]++;
      if (templates.length && symbol === '}') {
        if (templates.at(-1) === 0) {
          const part = readTemplatePart();
          if (part?.[2] === '${') {
            emit({ kind: 'template-middle', value: decodeLiteral(part[1]) });
          } else {
            templates.pop();
            emit(part ? { kind: 'template-tail', value: decodeLiteral(part[1]) } : { kind: 'invalid', value: '' });
          }
          continue;
        }
        templates[templates.length - 1]--;
      }
      const token = { kind: 'symbol', value: symbol };
      if (!python && symbol === ';' && parens.at(-1) === 'for') parens[parens.length - 1] = 'control';
      if (!python && symbol === '(') parens.push(opensControl(tokens));
      if (!python && symbol === ')') token.control = Boolean(parens.pop());
      emit(token);
    }
  }
  return tokens;
}

function parseNumberToken(raw) {
  const clean = raw.replaceAll('_', '');
  if (clean.endsWith('n')) {
    try {
      return { value: String(BigInt(clean.slice(0, -1))), numeric: null };
    } catch {
      return;
    }
  }
  const numeric = Number(clean);
  if (Number.isNaN(numeric)) return;
  return { value: String(numeric), numeric };
}

// 求由字符串、字面量原始值、括号、只含常量插值的模板和 + 拼接组成的字符串常量表达式。
function constantString(tokens, start) {
  const primary = (index) => {
    const token = tokens[index];
    if (token?.kind === 'string') return { kind: 'string', value: token.value, end: index + 1 };
    if (token?.kind === 'number') {
      const parsed = parseNumberToken(token.value);
      return parsed && { kind: 'number', value: parsed.value, numeric: parsed.numeric, end: index + 1 };
    }
    if (token?.kind === 'word' && ['true', 'false', 'null', 'undefined'].includes(token.value)) {
      return { kind: 'primitive', value: token.value, end: index + 1 };
    }
    if (isToken(token, 'symbol', '(')) {
      const inner = expression(index + 1);
      if (inner && isToken(tokens[inner.end], 'symbol', ')')) return { ...inner, end: inner.end + 1 };
      return;
    }
    if (token?.kind !== 'template-head') return;
    let value = token.value;
    let cursor = index + 1;
    for (;;) {
      const inner = expression(cursor);
      if (!inner) return;
      const part = tokens[inner.end];
      value += inner.value + (part?.value ?? '');
      if (part?.kind === 'template-tail') return { kind: 'string', value, end: inner.end + 1 };
      if (part?.kind !== 'template-middle') return;
      cursor = inner.end + 1;
    }
  };
  const expression = (index) => {
    let left = primary(index);
    while (left && isToken(tokens[left.end], 'symbol', '+')
      && !isToken(tokens[left.end + 1], 'symbol', '+') && !isToken(tokens[left.end + 1], 'symbol', '=')) {
      const right = primary(left.end + 1);
      if (!right) return;
      if (left.kind === 'string' || right.kind === 'string') {
        left = { kind: 'string', value: left.value + right.value, end: right.end };
      } else if (left.kind === 'number' && right.kind === 'number' && left.numeric !== null && right.numeric !== null) {
        const sum = left.numeric + right.numeric;
        left = { kind: 'number', value: String(sum), numeric: sum, end: right.end };
      } else {
        return;
      }
    }
    return left;
  };
  const result = expression(start);
  return result?.kind === 'string' ? { value: result.value, end: result.end } : undefined;
}

function jsModuleSource(tokens, index) {
  const keyword = tokens[index].value;
  const next = tokens[index + 1];
  if (keyword === 'require' || keyword === 'import') {
    const parenIndex = isToken(next, 'symbol', '(')
      ? index + 1
      : (keyword === 'require' && isToken(next, 'symbol', '?') && isToken(tokens[index + 2], 'symbol', '.') && isToken(tokens[index + 3], 'symbol', '(')
        ? index + 3
        : -1);
    if (parenIndex !== -1) {
      const argument = constantString(tokens, parenIndex + 1);
      const end = argument && tokens[argument.end];
      if (end?.kind === 'symbol' && (end.value === ')' || end.value === ',')) return argument.value;
      return;
    }
    if (keyword === 'import' && next?.kind === 'string') return next.value;
  }
  if (keyword === 'require') return;
  let cursor = index + 1;
  if (isToken(tokens[cursor], 'word', 'type') && !isToken(tokens[cursor + 1], 'word', 'from')) cursor++;
  if (keyword === 'import' && tokens[cursor]?.kind === 'word') {
    cursor++;
    if (isToken(tokens[cursor], 'symbol', ',')) cursor++;
  }
  if (isToken(tokens[cursor], 'symbol', '{')) {
    cursor++;
    while (cursor < tokens.length && !isToken(tokens[cursor], 'symbol', '}')) cursor++;
    cursor++;
  } else if (isToken(tokens[cursor], 'symbol', '*')) {
    cursor++;
    if (isToken(tokens[cursor], 'word', 'as') && tokens[cursor + 1]?.kind === 'word') cursor += 2;
  } else if (keyword === 'export') {
    return;
  }
  if (isToken(tokens[cursor], 'word', 'from') && tokens[cursor + 1]?.kind === 'string') {
    return tokens[cursor + 1].value;
  }
}

function* jsReferences(tokens, checkScriptUrls, allowRepoPathImport = false) {
  for (const [index, token] of tokens.entries()) {
    // new URL 得到的脚本还可以交给子进程或 Worker 加载，因此同时检查脚本资源。
    const urlStart = isToken(token, 'word', 'new') && isToken(tokens[index + 1], 'word', 'URL')
      && isToken(tokens[index + 2], 'symbol', '(');
    if (urlStart) {
      const relative = constantString(tokens, index + 3);
      const base = [',', 'import', '.', 'meta', '.', 'url', ')'];
      const imported = isToken(tokens[index - 1], 'symbol', '(') && isToken(tokens[index - 2], 'word', 'import');
      if (relative && base.every((value, offset) => tokens[relative.end + offset]?.value === value)
        && (imported || (checkScriptUrls && extensions.has(path.posix.extname(relative.value.split(/[?#]/, 1)[0]))))) {
        yield relative.value;
      }
    }
    if (token.kind !== 'word' || !['import', 'require', 'export'].includes(token.value)) continue;
    // 对象成员上的同名方法不加载模块；module.require 与 module?.require 是唯一例外。
    if (isToken(tokens[index - 1], 'symbol', '.')) {
      const optionalChain = isToken(tokens[index - 2], 'symbol', '?');
      const receiverIndex = optionalChain ? index - 3 : index - 2;
      const moduleRequire = token.value === 'require' && isToken(tokens[receiverIndex], 'word', 'module')
        && !isToken(tokens[receiverIndex - 1], 'symbol', '.');
      if (!moduleRequire) continue;
    }
    const source = jsModuleSource(tokens, index);
    if (source) yield source;
    // 仅允许受审入口使用纯字面量 import(pathToFileURL(path.join(REPO, '<仓库相对路径>')).href)，交给 repoPathReference 按仓库根解析。
    if (allowRepoPathImport && token.value === 'import' && isToken(tokens[index + 1], 'symbol', '(')) {
      const repoPath = staticRepoPathImport(tokens, index + 2);
      if (repoPath) yield { repoPath };
    }
  }
}

function pythonModule(tokens, start) {
  const names = [];
  let end = start;
  while (tokens[end]?.kind === 'word') {
    names.push(tokens[end++].value);
    if (!isToken(tokens[end], 'symbol', '.')) break;
    end++;
  }
  return { name: names.join('.'), end };
}

// 没有可用的 Python 或源码无法按当前 Python 语法解析时，按词法识别导入语句。
function* pythonTokenImports(tokens) {
  for (let index = 0; index < tokens.length; index++) {
    if (isToken(tokens[index], 'word', 'from')) {
      let start = index + 1;
      while (isToken(tokens[start], 'symbol', '.')) start++;
      const level = start - index - 1;
      const mod = isToken(tokens[start], 'word', 'import') ? { name: '', end: start } : pythonModule(tokens, start);
      if (!isToken(tokens[mod.end], 'word', 'import') || (!level && !mod.name)) continue;
      index = mod.end;
      let cursor = index + 1;
      if (isToken(tokens[cursor], 'symbol', '(')) cursor++;
      const names = [];
      if (isToken(tokens[cursor], 'symbol', '*')) names.push('*');
      while (tokens[cursor]?.kind === 'word') {
        names.push(tokens[cursor++].value);
        if (isToken(tokens[cursor], 'word', 'as')) cursor += 2;
        if (!isToken(tokens[cursor], 'symbol', ',')) break;
        cursor++;
      }
      yield { module: mod.name, names, level };
    } else if (['import_module', '__import__'].includes(tokens[index].value) && tokens[index].kind === 'word'
      && isToken(tokens[index + 1], 'symbol', '(') && tokens[index + 2]?.kind === 'string'
      && (isToken(tokens[index + 3], 'symbol', ')') || isToken(tokens[index + 3], 'symbol', ','))
      && !tokens[index + 2].value.startsWith('.')
      && (!isToken(tokens[index - 1], 'symbol', '.') || isToken(tokens[index - 2], 'word', 'importlib'))) {
      yield { module: tokens[index + 2].value, names: null, level: 0 };
    } else if (isToken(tokens[index], 'word', 'import')) {
      let cursor = index + 1;
      while (tokens[cursor]?.kind === 'word') {
        const mod = pythonModule(tokens, cursor);
        yield { module: mod.name, names: null, level: 0 };
        cursor = mod.end;
        if (isToken(tokens[cursor], 'word', 'as')) cursor += 2;
        if (!isToken(tokens[cursor], 'symbol', ',')) break;
        cursor++;
      }
    }
  }
}

const objectBeforeBraceWords = new Set([
  'const', 'let', 'var', 'return', 'yield', 'await', 'throw',
  'typeof', 'void', 'delete', 'in', 'instanceof', 'of', 'case',
]);
const nonReceiverWords = new Set([
  'return', 'yield', 'await', 'throw', 'case', 'in', 'of', 'instanceof',
  'typeof', 'void', 'delete', 'new', 'else', 'do', 'export', 'default', 'extends', 'import',
  'assert', 'raise', 'not', 'and', 'or', 'is', 'if', 'elif', 'while', 'for', 'lambda', 'del', 'from', 'as',
]);

function isImportExportBrace(tokens, index) {
  const prev = tokens[index - 1];
  if (isToken(prev, 'word', 'import') || isToken(prev, 'word', 'export')) return true;
  if (isToken(prev, 'word', 'type')
    && (isToken(tokens[index - 2], 'word', 'import') || isToken(tokens[index - 2], 'word', 'export'))) {
    return true;
  }
  if (isToken(prev, 'symbol', ',') && tokens[index - 2]?.kind === 'word') {
    if (isToken(tokens[index - 3], 'word', 'import')) return true;
    if (isToken(tokens[index - 3], 'word', 'type') && isToken(tokens[index - 4], 'word', 'import')) return true;
  }
  return false;
}

function isColonBeforeBlock(tokens, colonIndex, stack) {
  const top = stack.at(-1);
  if (top && (top.kind === 'object' || top.kind === '(' || top.kind === '[')) return false;
  if (isToken(tokens[colonIndex - 1], 'word', 'default')) return true;
  const beforeLabel = tokens[colonIndex - 2];
  if (tokens[colonIndex - 1]?.kind === 'word'
    && (colonIndex === 1 || (beforeLabel?.kind === 'symbol' && ['{', '}', ';'].includes(beforeLabel.value)))) {
    return true;
  }
  let depth = 0;
  for (let cursor = colonIndex - 1; cursor >= 0; cursor--) {
    const token = tokens[cursor];
    if (token.kind === 'symbol' && [')', ']', '}'].includes(token.value)) {
      depth++;
      continue;
    }
    if (token.kind === 'symbol' && ['(', '[', '{'].includes(token.value)) {
      if (depth === 0) return false;
      depth--;
      continue;
    }
    if (depth > 0) continue;
    if (isToken(token, 'word', 'case') || isToken(token, 'word', 'default')) return true;
    if (isToken(token, 'symbol', '?') || isToken(token, 'symbol', ';') || isToken(token, 'symbol', '=')) return false;
    if (token.kind === 'word' && ['return', 'yield', 'throw', 'const', 'let', 'var'].includes(token.value)) return false;
  }
  return false;
}

function classifyBrace(tokens, index, stack, python) {
  if (python) return 'object';
  if (isImportExportBrace(tokens, index)) return 'import-export';
  const prev = tokens[index - 1];
  if (!prev) return 'block';
  if (prev.kind === 'template-head' || prev.kind === 'template-middle') return 'object';
  if (prev.kind === 'word') {
    if (objectBeforeBraceWords.has(prev.value)) return 'object';
    if (prev.value === 'default' && isToken(tokens[index - 2], 'word', 'export')) return 'object';
    if (isToken(tokens[index - 2], 'word', 'interface')) return 'object';
    return 'block';
  }
  if (prev.kind !== 'symbol') return 'block';
  if (prev.value === ')' || prev.value === '}' || prev.value === ';') return 'block';
  if (prev.value === '>' && isToken(tokens[index - 2], 'symbol', '=')) return 'block';
  if (prev.value === ':') return isColonBeforeBlock(tokens, index - 1, stack) ? 'block' : 'object';
  return 'object';
}

function isSubscriptReceiver(tokens, bracketIndex) {
  const prev = tokens[bracketIndex - 1];
  if (!prev) return false;
  if (prev.kind === 'word') return !nonReceiverWords.has(prev.value);
  if (prev.kind === 'string' || prev.kind === 'template-tail') return true;
  if ((isToken(prev, 'symbol', ')') && !prev.control) || isToken(prev, 'symbol', ']')) return true;
  if (isToken(prev, 'symbol', '.') && isToken(tokens[bracketIndex - 2], 'symbol', '?')) return true;
  return false;
}

// 仅检查实际字段读写与契约键（属性访问、下标读写、对象字面量键、解构键），不检查普通局部变量名和函数名。
function forbiddenFields(tokens, python = false) {
  const fields = new Set();
  const stack = [];
  const check = (value) => {
    if (value && isForbiddenField(value)) fields.add(value);
  };

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    const top = stack.at(-1);

    if (isToken(token, 'symbol', '{')) {
      const kind = classifyBrace(tokens, index, stack, python);
      stack.push({ kind, expectKey: kind === 'object' });
      continue;
    }
    if (isToken(token, 'symbol', '}')) {
      if (stack.length && ['object', 'block', 'import-export'].includes(top.kind)) stack.pop();
      continue;
    }
    if (isToken(token, 'symbol', '(')) {
      const isPyParams = python && (
        (tokens[index - 1]?.kind === 'word' && isToken(tokens[index - 2], 'word', 'def'))
        || isToken(tokens[index - 1], 'word', 'class')
      );
      stack.push({ kind: isPyParams ? 'py-params' : '(' });
      continue;
    }
    if (isToken(token, 'symbol', ')')) {
      if (stack.length && (top.kind === '(' || top.kind === 'py-params')) stack.pop();
      continue;
    }
    if (isToken(token, 'symbol', '[')) {
      const key = constantString(tokens, index + 1);
      const hasConstKey = Boolean(key && isToken(tokens[key.end], 'symbol', ']'));
      if (!python && top?.kind === 'object' && top.expectKey) {
        if (hasConstKey) check(key.value);
        top.expectKey = false;
      } else if (hasConstKey && isSubscriptReceiver(tokens, index)) {
        check(key.value);
      }
      stack.push({ kind: '[' });
      continue;
    }
    if (isToken(token, 'symbol', ']')) {
      if (stack.length && top.kind === '[') stack.pop();
      continue;
    }

    if (top?.kind === 'object') {
      if (isToken(token, 'symbol', ',') || (!python && isToken(token, 'symbol', ';'))) {
        top.expectKey = true;
        continue;
      }
      if (top.expectKey) {
        if (python) {
          const key = constantString(tokens, index);
          if (key && isToken(tokens[key.end], 'symbol', ':')) {
            check(key.value);
            top.expectKey = false;
            index = key.end;
            continue;
          }
          if (isToken(token, 'symbol', ':')) {
            top.expectKey = false;
            continue;
          }
        } else {
          if (isToken(token, 'symbol', '.') && isToken(tokens[index + 1], 'symbol', '.') && isToken(tokens[index + 2], 'symbol', '.')) {
            top.expectKey = false;
            index += 2;
            continue;
          }
          if (isToken(token, 'symbol', '*')) continue;
          if (token.kind === 'word' && ['get', 'set', 'async', 'readonly'].includes(token.value)) {
            const next = tokens[index + 1];
            const isModifier = next && (next.kind === 'word' || next.kind === 'string' || next.kind === 'number'
              || isToken(next, 'symbol', '[') || isToken(next, 'symbol', '*'));
            if (isModifier) continue;
          }
          if (token.kind === 'word' || token.kind === 'string') {
            check(token.value);
            top.expectKey = false;
            continue;
          }
          if (token.kind === 'number') {
            top.expectKey = false;
            continue;
          }
        }
      }
    }

    if (python && top?.kind === '(' && token.kind === 'word'
      && isToken(tokens[index + 1], 'symbol', '=') && !isToken(tokens[index + 2], 'symbol', '=')
      && (isToken(tokens[index - 1], 'symbol', '(') || isToken(tokens[index - 1], 'symbol', ','))) {
      check(token.value);
      continue;
    }

    if (token.kind === 'word') {
      const dotAccess = isToken(tokens[index - 1], 'symbol', '.') && !isToken(tokens[index - 2], 'symbol', '.');
      const privateDotAccess = !python && isToken(tokens[index - 1], 'symbol', '#') && isToken(tokens[index - 2], 'symbol', '.');
      if (dotAccess || privateDotAccess) {
        let inPyImport = false;
        if (python && dotAccess) {
          let head = index - 1;
          while (isToken(tokens[head], 'symbol', '.') && tokens[head - 1]?.kind === 'word') head -= 2;
          while (isToken(tokens[head], 'symbol', '.')) head--;
          inPyImport = isToken(tokens[head], 'word', 'import') || isToken(tokens[head], 'word', 'from');
        }
        if (!inPyImport) check(token.value);
      }
    }
  }
  return fields;
}

function toPosix(relative) {
  return relative.split(path.sep).join('/');
}

// 按 Node 的补全顺序解析无扩展名路径和目录入口（先文件与扩展名补全，再目录入口；显式以 / 结尾则只按目录）。
function resolveJsFile(repoRoot, relative, directoryOnly = false) {
  const kind = pathKind(repoRoot, relative);
  if (!directoryOnly) {
    if (kind === 'file') return { target: relative };
    const extension = jsExtensions.find((candidate) => pathKind(repoRoot, `${relative}${candidate}`) === 'file');
    if (extension) return { target: `${relative}${extension}` };
  }
  if (kind !== 'directory') return { target: relative };
  const join = (name) => path.posix.normalize(relative ? `${relative}/${name}` : name);
  let main;
  try {
    main = JSON.parse(readFileSync(path.join(repoRoot, relative, 'package.json'), 'utf8')).main;
  } catch {
    main = undefined;
  }
  if (typeof main === 'string' && main) {
    const entry = join(main);
    const candidates = [entry, ...jsExtensions.map((extension) => `${entry}${extension}`), ...jsIndexes.map((index) => `${entry}/${index}`)];
    const found = isWithin(entry, '..') ? undefined : candidates.find((candidate) => pathKind(repoRoot, candidate) === 'file');
    if (found) return { target: found };
  }
  const index = jsIndexes.map(join).find((candidate) => pathKind(repoRoot, candidate) === 'file');
  return index ? { target: index } : { target: relative, directory: true };
}

// 只有相对路径、站点根单斜杠路径和 file: 网址指向仓库；协议相对 //、裸包名、node: 等协议都由包或网络解析决定。
function jsReference(repoRoot, file, specifier) {
  let target;
  const local = specifier.split(/[?#]/, 1)[0];
  if (local.startsWith('//')) return { specifier };
  const directoryOnly = local === '.' || local === '..' || local.endsWith('/');
  if (/^file:/i.test(specifier)) {
    try {
      target = fileURLToPath(specifier);
    } catch {
      return { specifier };
    }
  } else if (local === '.' || local === '..' || local.startsWith('./') || local.startsWith('../')) {
    target = path.resolve(repoRoot, path.dirname(file), local);
  } else if (local && path.isAbsolute(local)) {
    target = local;
  } else {
    return { specifier };
  }
  let relative = toPosix(path.relative(repoRoot, target));
  if (isWithin(relative, '..') || path.isAbsolute(relative)) {
    // 浏览器模块也可以从站点根路径引用仓库内的目录。
    if (!local.startsWith('/')) return { specifier };
    relative = path.posix.normalize(local).slice(1);
  }
  return { specifier, ...resolveJsFile(repoRoot, relative, directoryOnly) };
}

// Python 解析顺序：含 __init__.py 的常规包优先于同名 .py 模块，同名 .py 模块优先于命名空间目录。
function pythonModulePath(repoRoot, relative) {
  if (pathKind(repoRoot, `${relative}/__init__.py`) === 'file') return { target: `${relative}/__init__.py` };
  if (pathKind(repoRoot, `${relative}.py`) === 'file') return { target: `${relative}.py` };
  if (pathKind(repoRoot, relative) === 'directory') return { target: relative, directory: true };
}

// 绝对导入：内置模块不可被覆盖；标准库模块仅在仓库根存在同名常规包或同名 .py 时被仓库覆盖（仅命名空间目录时仍走标准库）。
function* pythonReferences(repoRoot, file, record, rootNames, pythonInfo) {
  const modulePath = record.module.split('.').filter(Boolean).join('/');
  let base;
  let specifier;
  if (record.level) {
    base = path.posix.join(path.posix.dirname(file), '../'.repeat(record.level - 1));
    specifier = `./${'../'.repeat(record.level - 1)}${modulePath}`;
  } else {
    specifier = modulePath;
    const top = modulePath.split('/', 1)[0];
    const repoRegular = pathKind(repoRoot, `${top}/__init__.py`) === 'file' || pathKind(repoRoot, `${top}.py`) === 'file';
    if ((!rootNames.has(top) && !repoRegular) || pythonInfo.builtin.has(top) || (pythonInfo.stdlib.has(top) && !repoRegular)) {
      yield { specifier };
      return;
    }
    base = '.';
  }
  const normalized = path.posix.normalize(path.posix.join(base, modulePath)).replace(/\/$/, '');
  const local = normalized === '.' ? '' : normalized;
  if (isWithin(local, '..')) {
    yield { specifier };
    return;
  }
  const moduleReference = { specifier, ...(pythonModulePath(repoRoot, local) ?? { target: local }) };
  if (!record.names || record.names.includes('*')) {
    yield moduleReference;
    return;
  }
  let fromModule = false;
  for (const name of record.names) {
    const found = pythonModulePath(repoRoot, local ? `${local}/${name}` : name);
    if (found) yield { specifier: `${specifier}${!specifier || specifier.endsWith('/') ? '' : '/'}${name}`, ...found };
    else fromModule = true;
  }
  if (fromModule) yield moduleReference;
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// 裸包名直接比对；网址（含协议相对 //）逐段比对包名（去掉 @版本 和模块文件扩展名）；路径只比对 node_modules 之后的包名。
function isForbiddenPackage(specifier, python) {
  if (python) return evalForbiddenPackages.test(specifier);
  const text = specifier.replace(/^npm:/i, '');
  const protocolRelative = text.startsWith('//');
  const url = (protocolRelative || /^[a-z][a-z\d+.-]*:\/\//i.test(text)) && !/^file:/i.test(text);
  const local = text.split(/[?#]/, 1)[0];
  const pathLike = !protocolRelative && (local.startsWith('.') || local.startsWith('/') || path.isAbsolute(local) || /^file:/i.test(text));
  if (!url && !pathLike) return evalForbiddenPackages.test(text);
  let segments;
  if (url) {
    try {
      segments = new URL(protocolRelative ? `https:${text}` : text).pathname.split('/');
    } catch {
      return false;
    }
  } else {
    segments = local.split(/[\\/]/);
  }
  segments = segments.filter(Boolean).map(safeDecode);
  const packageName = (index) => (segments[index].startsWith('@') && segments[index + 1]
    ? `${segments[index]}/${segments[index + 1]}` : segments[index]).replace(/(?<=.)@[^/@]*$/, '');
  const matches = (name) => evalForbiddenPackages.test(name)
    || evalForbiddenPackages.test(name.replace(/(?:\.(?:module|esm|min|bundle|cjs|development|production))*\.[cm]?js$/i, ''));
  if (!url) {
    const start = segments.lastIndexOf('node_modules') + 1;
    return start > 0 && start < segments.length && matches(packageName(start));
  }
  return segments.some((_, index) => matches(packageName(index)));
}

function isEvalSource(file) {
  return isWithin(file, evalRoot) && !isTestFile(file.slice(evalRoot.length + 1));
}

function pythonCandidates(options) {
  if (typeof options.python === 'string') return [[options.python, []]];
  const fromEnvironment = ['BEIMING_PYTHON', 'BEIMING_PY', 'PYTHON'].map((name) => process.env[name]).filter(Boolean);
  return [
    ...fromEnvironment.map((command) => [command, []]),
    ['python3', []],
    ['python', []],
    ...(process.platform === 'win32' ? [['py', ['-3']]] : []),
  ];
}

// 一次调用解析全部 .py 文件；返回内置模块名、标准库模块名和每个文件的解析结果，解析失败的文件不在结果中。
function scanPython(repoRoot, files, options) {
  const empty = { builtin: new Set(), stdlib: new Set(), files: new Map() };
  const targetFiles = files.filter((file) => !isReleaseNonShipping(file));
  if (!targetFiles.length || options.python === false) return empty;
  const input = JSON.stringify(targetFiles.map((file) => path.join(repoRoot, file)));
  const fieldConfig = JSON.stringify({
    words: [...forbiddenFieldWords],
  });
  for (const [command, prefix] of pythonCandidates(options)) {
    const run = spawnSync(command, [...prefix, '-I', '-c', pythonScanner, fieldConfig], {
      input, encoding: 'utf8', timeout: 120_000, maxBuffer: 256 * 1024 * 1024, windowsHide: true,
    });
    if (run.status !== 0) continue;
    let output;
    try {
      output = JSON.parse(run.stdout);
    } catch {
      continue;
    }
    if (!Array.isArray(output?.files) || output.files.length !== targetFiles.length || !Array.isArray(output.stdlib)) continue;
    const parsed = new Map();
    output.files.forEach((result, index) => {
      if (Array.isArray(result?.imports) && Array.isArray(result.fields)) parsed.set(targetFiles[index], result);
    });
    return { builtin: new Set(output.builtin ?? []), stdlib: new Set(output.stdlib), files: parsed };
  }
  return empty;
}

function isStaticNewUrlImport(tokens, parenIndex) {
  const start = parenIndex + 1;
  if (!(isToken(tokens[start], 'word', 'new') && isToken(tokens[start + 1], 'word', 'URL')
    && isToken(tokens[start + 2], 'symbol', '('))) return false;
  const relative = constantString(tokens, start + 3);
  if (!relative) return false;
  const base = [',', 'import', '.', 'meta', '.', 'url', ')'];
  if (!base.every((value, offset) => tokens[relative.end + offset]?.value === value)) return false;
  let after = relative.end + base.length;
  if (isToken(tokens[after], 'symbol', '.') && isToken(tokens[after + 1], 'word', 'href')) after += 2;
  return isToken(tokens[after], 'symbol', ')') || isToken(tokens[after], 'symbol', ',');
}

// 纯字面量的 import(pathToFileURL(path.join(REPO, '<仓库相对路径>')).href)：参数里没有任何变量、模板插值或表达式拼接，
// 目标路径完全由字符串字面量给出，因此是受审的静态依赖边，纳入 DAG 扫描（argIndex 是参数首 token 的下标）。
// 只要不是这个形状（哪怕只多一个变量）就返回 undefined，仍然按动态绕过强阻断。
function staticRepoPathImport(tokens, argIndex) {
  const at = (offset, kind, value) => isToken(tokens[argIndex + offset], kind, value);
  if (!at(0, 'word', 'pathToFileURL') || !at(1, 'symbol', '(')) return undefined;
  if (!at(2, 'word', 'path') || !at(3, 'symbol', '.') || !at(4, 'word', 'join') || !at(5, 'symbol', '(')) return undefined;
  if (!at(6, 'word', 'REPO') || !at(7, 'symbol', ',')) return undefined;
  const relative = tokens[argIndex + 8];
  if (relative?.kind !== 'string' || !relative.value) return undefined;
  if (!at(9, 'symbol', ')') || !at(10, 'symbol', ')')) return undefined;
  if (!at(11, 'symbol', '.') || !at(12, 'word', 'href')) return undefined;
  if (!isToken(tokens[argIndex + 13], 'symbol', ')') && !isToken(tokens[argIndex + 13], 'symbol', ',')) return undefined;
  return relative.value;
}

// path.join(REPO, '<仓库相对路径>') 的引用：按仓库根解析，严禁路径穿越（..）或越出仓库根目标。
function repoPathReference(repoRoot, repoPath) {
  const raw = String(repoPath ?? '').replaceAll('\\', '/');
  if (!raw || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    return { specifier: repoPath, invalidRepoPath: true };
  }
  const relative = path.posix.normalize(raw);
  if (!relative || relative === '.' || relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) {
    return { specifier: repoPath, invalidRepoPath: true };
  }
  const relFromRoot = path.relative(repoRoot, path.resolve(repoRoot, relative)).replaceAll('\\', '/');
  if (!relFromRoot || relFromRoot === '.' || relFromRoot === '..' || relFromRoot.startsWith('../') || path.isAbsolute(relFromRoot)) {
    return { specifier: repoPath, invalidRepoPath: true };
  }
  return { specifier: repoPath, ...resolveJsFile(repoRoot, relative) };
}

function checkDynamicBypass(file, directory, tokens, addProblem) {
  const isTest = isTestFile(file.includes('/') ? file.slice(file.indexOf('/') + 1) : file);
  if (isTest) return;
  let loadRepoFlagged = false;
  const strictDynamicScope = (isDagRoot(directory) && !isStandalonePackage(file)) || directory === newRoot || isWithin(file, 'tools/nightly');
  const allowRepoPath = STATIC_REPO_PATH_IMPORT_FILES.has(file);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!loadRepoFlagged && isToken(token, 'word', 'loadRepoModule') && !isToken(tokens[index - 1], 'symbol', '.')) {
      loadRepoFlagged = true;
      addProblem('no-dynamic-bypass', file, '禁止使用 loadRepoModule 动态跨壁加载模块，请改用受 guard 识别的显式静态入口');
    }
    if (!strictDynamicScope || DYNAMIC_IMPORT_LEGACY_ALLOWLIST.has(file)) continue;
    if (isToken(token, 'word', 'import') && !isToken(tokens[index - 1], 'symbol', '.')
      && isToken(tokens[index + 1], 'symbol', '(')) {
      const staticSpec = jsModuleSource(tokens, index);
      if (!staticSpec && !isStaticNewUrlImport(tokens, index + 1) && !(allowRepoPath && staticRepoPathImport(tokens, index + 2))) {
        addProblem('no-dynamic-bypass', file, '禁止未白名单的动态 import(非常量表达式) 绕过架构边界');
        return;
      }
    }
  }
}

const RANDOM_TMP_TOKENS = new Set(['randomBytes', 'randomUUID', 'mkdtemp', 'mkdtempSync']);
const STATEMENT_BOUNDARY_WORDS = new Set(['export', 'function', 'const', 'let', 'var', 'class', 'import']);

function matchBalancedBrace(tokens, openIndex) {
  if (!isToken(tokens[openIndex], 'symbol', '{')) return -1;
  let depth = 1;
  for (let cursor = openIndex + 1; cursor < tokens.length; cursor++) {
    if (isToken(tokens[cursor], 'symbol', '{')) depth++;
    else if (isToken(tokens[cursor], 'symbol', '}')) {
      depth--;
      if (depth === 0) return cursor;
    }
  }
  return -1;
}

// 从声明头部精确找到函数体范围 [start, end)：块体按 { / } 嵌套深度配对到闭合 }，箭头表达式体到语句边界。
// 非函数声明（如 const x = { … } 或 const x = call()）一律返回 null，绝不越过函数体向后泄漏。
function findFunctionBody(tokens, start, isFnDecl = false) {
  let cursor = start;
  if (!isFnDecl) {
    if (isToken(tokens[cursor], 'word', 'async')) cursor++;
    if (isToken(tokens[cursor], 'word', 'function')) {
      cursor++;
      if (isToken(tokens[cursor], 'symbol', '*')) cursor++;
      if (tokens[cursor]?.kind === 'word') cursor++;
      isFnDecl = true;
    }
  } else if (isToken(tokens[cursor], 'symbol', '*')) {
    cursor++;
  }
  if (isToken(tokens[cursor], 'symbol', '(')) {
    let parenDepth = 0;
    do {
      if (isToken(tokens[cursor], 'symbol', '(')) parenDepth++;
      else if (isToken(tokens[cursor], 'symbol', ')')) parenDepth--;
      cursor++;
    } while (parenDepth && cursor < tokens.length);
    if (parenDepth !== 0) return null;
  } else if (!isFnDecl && tokens[cursor]?.kind === 'word') {
    cursor++;
  } else {
    return null;
  }
  if (!isFnDecl && (!isToken(tokens[cursor], 'symbol', '=') || !isToken(tokens[cursor + 1], 'symbol', '>'))) return null;
  const bodyStart = isFnDecl ? cursor : cursor + 2;
  if (isToken(tokens[bodyStart], 'symbol', '{')) {
    const close = matchBalancedBrace(tokens, bodyStart);
    return close === -1 ? null : { start: bodyStart, end: close + 1 };
  }
  if (isFnDecl) return null;
  let depth = 0;
  for (let end = bodyStart; end < tokens.length; end++) {
    const token = tokens[end];
    const symbol = token.kind === 'symbol' ? token.value : null;
    if (depth === 0) {
      if (symbol && ',;)]}'.includes(symbol)) return { start: bodyStart, end };
      if (end > bodyStart && token.kind === 'word' && STATEMENT_BOUNDARY_WORDS.has(token.value)) return { start: bodyStart, end };
      const prev = tokens[end - 1];
      // 后缀 ++ / -- 结束时，前一个 + / - 不再是跨行二元续行运算符。
      // 必须 tokens[end-2] 与 prev 同为 + 或同为 - 且词法相邻，才算 ++ / --；否则 `seq+\nrandomUUID()` 这类
      // 无空格二元续行会被误判为后缀自增而提前截断箭头体（触发 no-fixed-tmp 误报）。
      const postfix = (isToken(prev, 'symbol', '+') || isToken(prev, 'symbol', '-'))
        && isToken(tokens[end - 2], 'symbol', prev.value) && isAdjacent(tokens[end - 2], prev);
      const prevIsCont = prev.kind === 'symbol' && '.?:&|+-*/%=!<>^~,([{'.includes(prev.value);
      const nextToken = tokens[end + 1];
      // 只有词法相邻的 ++ / -- 才是新行前缀更新；`+ ++x`、`+ +x`、`+\n+x` 都是二元续行接一元运算，箭头体必须续到语句边界。
      const prefixUpdate = token.newLine && isAdjacent(token, nextToken) && ((isToken(token, 'symbol', '+') && isToken(nextToken, 'symbol', '+')) ||
        (isToken(token, 'symbol', '-') && isToken(nextToken, 'symbol', '-')));
      const nextIsCont = symbol && '.?:&|+-*/%=<>^(['.includes(symbol) && !prefixUpdate;
      if (end > bodyStart && token.newLine && (postfix || !prevIsCont) && !nextIsCont) return { start: bodyStart, end };
    }
    if (token.kind === 'template-head' || (symbol && '([{'.includes(symbol))) depth++;
    if (token.kind === 'template-tail' || (symbol && ')]}'.includes(symbol))) depth--;
  }
  return { start: bodyStart, end: tokens.length };
}

// 同文件里经随机源构造后缀的辅助函数：调用它们（helper()）与直接写随机源等价。
// 严格按配对函数体范围判定，避免后文其他函数的 randomUUID() 误污染前文静态函数。
function randomSuffixHelpers(tokens) {
  const candidates = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    let name;
    let body;
    if (isToken(token, 'word', 'function') && tokens[index + 1]?.kind === 'word') {
      name = tokens[index + 1].value;
      body = findFunctionBody(tokens, index + 2, true);
    } else if (token.kind === 'word' && ['const', 'let', 'var'].includes(token.value)
      && tokens[index + 1]?.kind === 'word' && isToken(tokens[index + 2], 'symbol', '=')) {
      name = tokens[index + 1].value;
      body = findFunctionBody(tokens, index + 3, false);
    } else {
      continue;
    }
    if (body) candidates.push({ name, body });
  }
  const helpers = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const { name, body } of candidates) {
      if (helpers.has(name)) continue;
      for (let cursor = body.start; cursor < body.end; cursor++) {
        const token = tokens[cursor];
        if (token.kind === 'word' && (RANDOM_TMP_TOKENS.has(token.value)
          || (helpers.has(token.value) && isToken(tokens[cursor + 1], 'symbol', '(')))) {
          helpers.add(name);
          changed = true;
          break;
        }
      }
    }
  }
  return helpers;
}

function checkFixedTmp(file, tokens, addProblem) {
  const relative = file.includes('/') ? file.slice(file.indexOf('/') + 1) : file;
  if (isTestFile(relative)) return;
  // 所有文件（含 core/foundation/atomic-fs.mjs）统一逐处校验：每处 .tmp 模板/拼接必须自身含随机源或调用随机后缀辅助函数。
  const helpers = randomSuffixHelpers(tokens);
  let hits = 0;
  const stack = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind === 'template-head') {
      stack.push({ hasRandom: false });
    } else if (stack.length && token.kind === 'word'
      && (RANDOM_TMP_TOKENS.has(token.value) || (helpers.has(token.value) && isToken(tokens[index + 1], 'symbol', '(')))) {
      stack[stack.length - 1].hasRandom = true;
    } else if (token.kind === 'template-tail' && stack.length) {
      const frame = stack.pop();
      if (!frame.hasRandom && token.value.endsWith('.tmp')) hits++;
    } else if (token.kind === 'string' && token.value.endsWith('.tmp') && isToken(tokens[index - 1], 'symbol', '+')) {
      const windowStart = Math.max(0, index - 16);
      let hasRandom = false;
      for (let cursor = windowStart; cursor < index; cursor++) {
        if (tokens[cursor].kind === 'word' && (RANDOM_TMP_TOKENS.has(tokens[cursor].value)
          || (helpers.has(tokens[cursor].value) && isToken(tokens[cursor + 1], 'symbol', '(')))) {
          hasRandom = true;
          break;
        }
      }
      if (!hasRandom) hits++;
    }
  }
  const allowed = Object.hasOwn(FIXED_TMP_DEBT, file) ? FIXED_TMP_DEBT[file] : 0;
  if (hits > allowed) {
    addProblem(
      'no-fixed-tmp',
      file,
      `检测到 ${hits} 处硬编码 .tmp 临时文件拼接（允许债务上限 ${allowed}），请改用 core/foundation/atomic-fs.mjs 的唯一随机后缀原子写`,
    );
  }
}

function checkDirectEnv(file, tokens, addProblem) {
  const inCore = isWithin(file, 'core');
  const inPackages = isWithin(file, 'packages');
  if ((!inCore && !inPackages) || file === 'core/foundation/config.mjs') return;
  const relative = file.slice(file.indexOf('/') + 1);
  if (isTestFile(relative)) return;
  const owner = inCore ? 'core/*' : 'packages/*';
  const isProcessSpecifier = (spec) => spec === 'node:process' || spec === 'process';
  const processAliases = new Set(['process']);

  // 第一遍：检查直接导入 env（node:process 与 process），并收集默认导入 / 命名空间导入别名。
  for (let index = 0; index < tokens.length; index++) {
    if (!isToken(tokens[index], 'word', 'import') || isToken(tokens[index - 1], 'symbol', '.')) continue;
    let cursor = index + 1;
    let defaultAlias = null;
    let namespaceAlias = null;
    let importsEnv = false;
    if (tokens[cursor]?.kind === 'word' && !isToken(tokens[cursor], 'word', 'from')) {
      defaultAlias = tokens[cursor].value;
      cursor++;
      if (isToken(tokens[cursor], 'symbol', ',')) cursor++;
    }
    if (isToken(tokens[cursor], 'symbol', '*') && isToken(tokens[cursor + 1], 'word', 'as') && tokens[cursor + 2]?.kind === 'word') {
      namespaceAlias = tokens[cursor + 2].value;
      cursor += 3;
    } else if (isToken(tokens[cursor], 'symbol', '{')) {
      const close = matchBalancedBrace(tokens, cursor);
      if (close !== -1) {
        for (let inner = cursor + 1; inner < close; inner++) {
          if (isToken(tokens[inner], 'word', 'env')
            && !isToken(tokens[inner - 1], 'word', 'as')
            && !isToken(tokens[inner - 1], 'symbol', '.')) {
            importsEnv = true;
            break;
          }
        }
        cursor = close + 1;
      }
    }
    if (isToken(tokens[cursor], 'word', 'from') && tokens[cursor + 1]?.kind === 'string'
      && isProcessSpecifier(tokens[cursor + 1].value)) {
      if (importsEnv) {
        addProblem('no-direct-env', file, `${owner} 禁止从 ${tokens[cursor + 1].value} 直接导入 env，请统一经 core/foundation/config.mjs 读取`);
        return;
      }
      if (defaultAlias) processAliases.add(defaultAlias);
      if (namespaceAlias) processAliases.add(namespaceAlias);
    }
  }

  const matchesProcessRhs = (rhsStart) => {
    let targetEnd = -1;
    if (isToken(tokens[rhsStart], 'word', 'globalThis')
      && isToken(tokens[rhsStart + 1], 'symbol', '.')
      && isToken(tokens[rhsStart + 2], 'word', 'process')) {
      targetEnd = rhsStart + 3;
    } else if (tokens[rhsStart]?.kind === 'word' && processAliases.has(tokens[rhsStart].value)) {
      targetEnd = rhsStart + 1;
    }
    if (targetEnd === -1) return false;
    const next = tokens[targetEnd];
    if (isToken(next, 'symbol', '.') || isToken(next, 'symbol', '[')
      || (isToken(next, 'symbol', '?') && isToken(tokens[targetEnd + 1], 'symbol', '.'))) {
      return false;
    }
    return true;
  };

  // 第二遍：拦截别名成员读取（process.env / proc.env / globalThis.process.env）与对象解构（const { env } = process / proc）。
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (isToken(token, 'symbol', '{')) {
      const close = matchBalancedBrace(tokens, index);
      if (close !== -1 && isToken(tokens[close + 1], 'symbol', '=') && matchesProcessRhs(close + 2)) {
        let depth = 0;
        for (let inner = index + 1; inner < close; inner++) {
          if (isToken(tokens[inner], 'symbol', '{') || isToken(tokens[inner], 'symbol', '[') || isToken(tokens[inner], 'symbol', '(')) {
            depth++;
            continue;
          }
          if (isToken(tokens[inner], 'symbol', '}') || isToken(tokens[inner], 'symbol', ']') || isToken(tokens[inner], 'symbol', ')')) {
            depth--;
            continue;
          }
          if (depth !== 0) continue;
          const prev = tokens[inner - 1];
          const atPropKey = isToken(prev, 'symbol', '{') || isToken(prev, 'symbol', ',');
          if (atPropKey && (isToken(tokens[inner], 'word', 'env')
            || (tokens[inner].kind === 'string' && tokens[inner].value === 'env' && isToken(tokens[inner + 1], 'symbol', ':')))) {
            addProblem('no-direct-env', file, `${owner} 禁止解构读取 process.env，请统一经 core/foundation/config.mjs 读取`);
            return;
          }
        }
      }
      continue;
    }
    if (token.kind !== 'word' || !processAliases.has(token.value)) continue;
    // 裸 process、globalThis.process 与 node:process/process 导入别名都算；其它对象上的同名属性不算。
    if (isToken(tokens[index - 1], 'symbol', '.')) {
      if (!(token.value === 'process' && isToken(tokens[index - 2], 'word', 'globalThis'))) continue;
    }
    const dotEnv = isToken(tokens[index + 1], 'symbol', '.') && isToken(tokens[index + 2], 'word', 'env');
    const optDotEnv = isToken(tokens[index + 1], 'symbol', '?') && isToken(tokens[index + 2], 'symbol', '.') && isToken(tokens[index + 3], 'word', 'env');
    const bracketEnv = isToken(tokens[index + 1], 'symbol', '[')
      && tokens[index + 2]?.kind === 'string' && tokens[index + 2].value === 'env'
      && isToken(tokens[index + 3], 'symbol', ']');
    if (dotEnv || optDotEnv || bracketEnv) {
      addProblem('no-direct-env', file, `${owner} 禁止直读 process.env，请统一经 core/foundation/config.mjs 读取`);
      return;
    }
  }
}

function checkComponentCycles(edges, addProblem) {
  let nextIndex = 0;
  const indexOf = new Map();
  const lowLink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];
  const isDebtEdge = (from, to) => (
    from.startsWith(`${newRoot}/`) && to.startsWith(`${newRoot}/`)
    && LEGACY_BEIMING_CYCLE_EDGE_DEBT.has(`${from}->${to}`)
  );

  const visit = (node) => {
    indexOf.set(node, nextIndex);
    lowLink.set(node, nextIndex);
    nextIndex++;
    stack.push(node);
    onStack.add(node);
    for (const neighbor of [...(edges.get(node)?.keys() ?? [])].sort()) {
      if (isDebtEdge(node, neighbor)) continue;
      if (!indexOf.has(neighbor)) {
        visit(neighbor);
        lowLink.set(node, Math.min(lowLink.get(node), lowLink.get(neighbor)));
      } else if (onStack.has(neighbor)) {
        lowLink.set(node, Math.min(lowLink.get(node), indexOf.get(neighbor)));
      }
    }
    if (lowLink.get(node) === indexOf.get(node)) {
      const component = [];
      for (;;) {
        const member = stack.pop();
        onStack.delete(member);
        component.push(member);
        if (member === node) break;
      }
      if (component.length > 1) sccs.push(component.sort());
    }
  };

  for (const node of [...edges.keys()].sort()) {
    if (!indexOf.has(node)) visit(node);
  }
  for (const scc of sccs) {
    // 上报的必须是真正成环且非冻结债务的边：起点和终点都在同一个强连通分量里，且过滤冻结债务边。
    const members = new Set(scc);
    let sample = scc[0];
    for (const node of scc) {
      const target = [...(edges.get(node)?.keys() ?? [])]
        .sort()
        .find((neighbor) => members.has(neighbor) && !isDebtEdge(node, neighbor));
      if (target) {
        sample = edges.get(node).get(target);
        break;
      }
    }
    addProblem('dag-cycle', sample, `检测到组件级循环依赖环：${scc.join(' <-> ')}`);
  }
}

function buildOssRules(extraTerms = []) {
  const unixHome = new RegExp(`(?:${'/'}(?:Users|home)${'/'})[A-Za-z0-9._-]+/`, 'g');
  // Windows 盘符路径：源码里分隔符既可能是单反斜杠、双反斜杠（JSON / 转义字符串里），也可能是正斜杠；盘符不分大小写。
  const winDrive = new RegExp(String.raw`[A-Za-z]:(?:\\\\|\\|\/)(?:Users|beiming|Projects|work|home|Dev)(?:\\\\|\\|\/)`, 'gi');
  const tildeHome = new RegExp(`~/(?:Desktop|Documents|Downloads|\\.${'ssh'}|\\.${'aws'}|\\.${'claude'})\\b`, 'g');
  const privateIp = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/g;
  const internalHost = /(?:(?:https?|wss?|ssh|ftp):\/\/|@)[a-z0-9.-]+\.(?:internal|corp|lan|local|ts\.net|tailscale)\b|\b[a-z0-9-]+\.(?:ts\.net|tailscale)\b/gi;
  const fslText = new RegExp(`\\b${'FSL'}-1\\.1\\b|${'Functional'} ${'Source'} ${'License'}`, 'gi');
  const raeaBoundary = new RegExp(String.raw`\b${'RAEA'}_BIN\b|routes/${'b-native'}|engine/${'native'}|examples/${'raea'}|\bpackages/${'raea'}(?=$|[/\\'"\x60\s\]}):;?#<>,])`, 'gu');
  const spdxTag = ['SPDX', 'License', 'Identifier'].join('-');
  const closedRepo = new RegExp(`github\\.com/[^/\\s]+/[^/\\s]*-(?:private|closed|internal|enterprise|commercial)\\b|beiming-(?:private|closed|internal|enterprise|commercial|pro)\\b|${spdxTag}:\\s*(?:LicenseRef-Proprietary|UNLICENSED|Proprietary)|${'PROPRIETARY'} AND ${'CONFIDENTIAL'}`, 'gi');
  return { unixHome, winDrive, tildeHome, privateIp, internalHost, fslText, raeaBoundary, closedRepo, extraTerms };
}

const ossExtensions = new Set([...budgetSourceExtensions, '.json', '.toml', '.yaml', '.yml']);
// 非 git 目录（测试夹具）回退为目录遍历时必须跳过的构建产物与依赖目录。
const RELEASE_SKIP_DIRS = new Set(['target', 'out', 'node_modules', '.venv']);

function researchCitation(file, pattern, rules) {
  if (pattern === rules.fslText && file === `${researchRoot}/rag/build_rag.py`) {
    return new RegExp(`"license"\\s*:\\s*"${'FSL'}-1\\.1-MIT"`);
  }
  const name = path.basename(file, '.schema.json');
  if (pattern === rules.internalHost && researchSchemaNames.has(name) && file === `${researchRoot}/schemas/${name}.schema.json`) {
    const host = name === 'software' ? 'forma' : 'beiming-forma-print';
    return new RegExp(`"\\$id"\\s*:\\s*"https://${host}\\.local/schemas/${name}\\.schema\\.json"`);
  }
}
function normalizeSnapshotPath(relative) {
  const normalized = relative.replaceAll('\\', '/').replace(/\/+$/u, '');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null;
  return normalized.split('/').some((s) => !s || s === '.' || s === '..' || s.includes('\0')) ? null : normalized;
}

function hasSafePath(repoRoot, relative) {
  const normalized = normalizeSnapshotPath(relative);
  if (!normalized) return false;
  const segments = normalized.split('/');
  let current = repoRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    let stat;
    try { stat = lstatSync(current); } catch { return false; }
    if (stat.isSymbolicLink()) return false;
    if (i < segments.length - 1 ? !stat.isDirectory() : (!stat.isDirectory() && !stat.isFile())) return false;
  }
  return true;
}

function trackedReleaseSnapshot(repoRoot, options) {
  const run = gitLsFiles(repoRoot, options);
  if (!run.error && run.status === 0) {
    const files = [];
    const listRoots = new Set(['', '.', '..', ...managedRoots]);
    const trackedPaths = new Set();
    const hasSymlinkParent = createSymlinkParentChecker(repoRoot);
    for (const file of trackedRegularPaths(run.stdout)) {
      trackedPaths.add(file);
      let slash = file.indexOf('/');
      if (slash !== -1) listRoots.add(file.slice(0, slash));
      for (; slash !== -1; slash = file.indexOf('/', slash + 1)) trackedPaths.add(file.slice(0, slash));
      const directory = managedRoots.find((root) => isWithin(file, root)) ?? (file === 'package.json' ? '.' : null);
      if (!directory || isReleaseNonShipping(file) || !ossExtensions.has(path.extname(file))) continue;
      if (isTestFile(directory === '.' ? file : file.slice(directory.length + 1)) || hasSymlinkParent(file)) continue;
      if (isReadableRegularFile(repoRoot, file)) files.push({ directory, file });
    }
    const hasPath = (relative) => { const n = normalizeSnapshotPath(relative); return n !== null && trackedPaths.has(n); };
    return { files, listRoots, hasPath };
  }

  // 索引读取失败（如输出超 64 MiB 触发 ENOBUFS）不得静默降级成磁盘遍历；仅 git 不可用或非仓库目录才回退。
  if (!(run.error?.code === 'ENOENT' || /not a git repository/i.test(run.stderr ?? ''))) {
    throw new Error(`无法通过 git ls-files 列出跟踪文件（${run.error ? (run.error.code ?? run.error.message) : ((run.stderr || '').trim().split(/\r?\n/, 1)[0] || `exit ${run.status}`)}），发版边界扫描不会回退为目录遍历`);
  }
  const files = [];
  for (const directory of managedRoots) {
    const stack = [directory];
    while (stack.length) {
      const current = stack.pop();
      for (const entry of directoryEntries(path.join(repoRoot, current))) {
        const file = `${current}/${entry.name}`;
        if (entry.isDirectory()) {
          if (!archives.has(file) && !isReleaseNonShipping(file) && !RELEASE_SKIP_DIRS.has(entry.name)) stack.push(file);
        } else if (entry.isFile() && ossExtensions.has(path.extname(file)) && !isTestFile(file.slice(directory.length + 1))) {
          files.push({ directory, file });
        }
      }
    }
  }
  if (isReadableRegularFile(repoRoot, 'package.json')) files.push({ directory: '.', file: 'package.json' });
  return {
    files,
    listRoots: new Set(['', '.', '..', ...managedRoots, ...directoryNames(repoRoot)]),
    hasPath: (relative) => hasSafePath(repoRoot, relative),
  };
}

function lineNumberAt(text, offset) { return text.slice(0, offset).split('\n').length; }

function literalPatternFor(file) {
  const ext = path.extname(file);
  if (ext === '.json') return /"(?:\\[^\r\n]|[^"\\\r\n])*"/gu;
  if (ext === '.yaml' || ext === '.yml') return /(?:^|(?<=\s))#[^\r\n]*|"(?:\\[^\r\n]|[^"\\\r\n])*"|(?<![\p{L}\p{N}_])'(?:''|[^'\r\n])*'/gum;
  if (ext === '.py' || ext === '.toml') return /#[^\r\n]*|"(?:\\[^\r\n]|[^"\\\r\n])*"|(?<![\p{L}\p{N}_])'(?:\\[^\r\n]|[^'\\\r\n])*'/gu;
  if (jsLikeExtensions.has(ext)) return /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|(["`])(?:\\[^\r\n]|(?!\1)[^\\\r\n])*\1|(?<![\p{L}\p{N}_])'(?:\\[^\r\n]|[^'\\\r\n])*'/gu;
  return /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[^\r\n]|[^"\\\r\n])*"/gu;
}

function firstRaeaBoundary(content, pattern, snapshot, file) {
  const literals = content.matchAll(literalPatternFor(file));
  let literal;
  for (const match of content.matchAll(pattern)) {
    if (!nonShippingPackages.has(match[0])) return match;
    while (!literal || literal.index + literal[0].length <= match.index) {
      do { literal = literals.next().value; } while (literal && !/^["'`]/.test(literal[0]));
      if (!literal) return match;
    }
    if (literal.index >= match.index) return match;
    const offset = match.index - literal.index;
    if (!/(?:^|,)\s*$|[/\\]$/u.test(literal[0].slice(1, offset))) return match;
    const tail = literal[0].slice(offset + match[0].length, -1);
    const sibling = /^,([\p{L}\p{N}._+-]+)(?:\/(?!\/)|\\)([\s\S]+)$/u.exec(tail);
    if (!sibling) return match;
    const [, nextRoot, rest] = sibling;
    if (nextRoot === '.' || nextRoot === '..' || !rest.replaceAll('\\', '').trim() || /[\t:;?#<>&|'"`[\]{}]/u.test(rest.split(',', 1)[0])) return match;
    if (snapshot.listRoots.has(nextRoot)) {
      const parts = tail.slice(1).replaceAll('\\', '/').split(',');
      const next = parts.findIndex((part, index) => index > 0 && snapshot.listRoots.has(part.trimStart().split('/', 1)[0]));
      const second = (next === -1 ? parts : parts.slice(0, next)).join(',');
      if (second.split('/').includes('..')) return match;
      if (!snapshot.hasPath(`${match[0]},${second}`) || snapshot.hasPath(second)) return match;
    }
  }
}

function checkReleaseOss(repoRoot, options, addProblem) {
  const rules = buildOssRules(Array.isArray(options?.forbiddenTerms) ? options.forbiddenTerms.filter(Boolean) : []);
  const snapshot = trackedReleaseSnapshot(repoRoot, options);
  snapshot.files.sort((a, b) => a.file.localeCompare(b.file));
  for (const { directory, file } of snapshot.files) {
    const content = readFileSync(path.join(repoRoot, file), 'utf8');
    const checks = [
      ['oss-closed-source', rules.closedRepo, 'OSS 发版路径检测到闭源仓名或私有专有许可标识'],
      ['oss-host-path', rules.unixHome, 'OSS 发版路径检测到宿主机绝对路径'],
      ['oss-host-path', rules.winDrive, 'OSS 发版路径检测到 Windows 宿主机绝对路径'],
      ['oss-host-path', rules.tildeHome, 'OSS 发版路径检测到个人家目录敏感路径'],
      ['oss-private-ip', rules.privateIp, 'OSS 发版路径检测到私有内网 IP 地址'],
      ['oss-private-ip', rules.internalHost, 'OSS 发版路径检测到内网主机名'],
      ['oss-fsl-boundary', rules.fslText, 'OSS 发版路径检测到 FSL 许可或源码混入'],
    ];
    if (isDagRoot(directory)) {
      checks.push(['oss-fsl-boundary', rules.raeaBoundary, 'core/* / packages/* 发版路径禁止混入上游 FSL 原生运行时或 B 路线边界引用']);
    }
    for (const [rule, pattern, label] of checks) {
      pattern.lastIndex = 0;
      const citation = researchCitation(file, pattern, rules);
      const match = pattern === rules.raeaBoundary ? firstRaeaBoundary(content, pattern, snapshot, file)
        : pattern.exec(citation ? content.replace(citation, (text) => text.replace(/[^\r\n]/g, ' ')) : content);
      if (match) addProblem(rule, file, `${label}（第 ${lineNumberAt(content, match.index)} 行）`);
    }
    for (const term of rules.extraTerms) {
      const idx = content.indexOf(term);
      if (idx !== -1) {
        addProblem('oss-closed-source', file, `OSS 发版路径检测到禁用发版词（第 ${lineNumberAt(content, idx)} 行）`);
      }
    }
  }
}

export function checkArchitecture(repoRoot, options = {}) {
  const root = path.resolve(repoRoot);
  const problems = [];
  const addProblem = (rule, file, message) => problems.push({ rule, file, message });
  checkOwnership(root, addProblem);
  checkDagDirectories(root, addProblem);
  const activeEvalDebt = checkFileSizeRatchetAndEvalDebt(root, options, addProblem);
  const rootNames = new Set([...directoryNames(root), ...legacyRoots, ...managedRoots]);
  const files = [];
  for (const directory of [...legacyRoots, ...managedRoots]) {
    for (const file of [...sourceFiles(root, directory)].sort()) files.push({ directory, file });
  }
  const python = scanPython(
    root,
    files.filter(({ file }) => file.endsWith('.py') && !isReleaseNonShipping(file)).map(({ file }) => file),
    options ?? {},
  );
  const componentEdges = new Map();
  const recordEdge = (fromComp, toComp, file) => {
    if (!fromComp || !toComp || fromComp === toComp) return;
    if (!componentEdges.has(fromComp)) componentEdges.set(fromComp, new Map());
    if (!componentEdges.get(fromComp).has(toComp)) componentEdges.get(fromComp).set(toComp, file);
  };

  for (const { directory, file } of files) {
    const isPython = file.endsWith('.py');
    const isJsLike = jsLikeExtensions.has(path.extname(file));
    const inManaged = directory === newRoot || isDagRoot(directory);
    const inDag = isDagRoot(directory) && !isStandalonePackage(file);
    const evalSource = isEvalSource(file);
    const coreKernelSource = isWithin(file, coreKernelRoot) && !isTestFile(file.slice(coreKernelRoot.length + 1));
    const fileRelative = file.includes('/') ? file.slice(file.indexOf('/') + 1) : file;
    const isFileTest = isTestFile(fileRelative);
    let parsed = isPython ? python.files.get(file) : undefined;
    let tokens = null;
    if (!parsed) {
      tokens = tokenize(readFileSync(path.join(root, file), 'utf8'), isPython);
      parsed = {
        imports: isPython
          ? [...pythonTokenImports(tokens)]
          : [...jsReferences(tokens, inManaged, STATIC_REPO_PATH_IMPORT_FILES.has(file))],
        fields: evalSource ? [...forbiddenFields(tokens, isPython)] : [],
      };
    }
    if (isJsLike && tokens) {
      checkDynamicBypass(file, directory, tokens, addProblem);
      if (inManaged) checkFixedTmp(file, tokens, addProblem);
      if (inDag) checkDirectEnv(file, tokens, addProblem);
    }
    const fromComp = inManaged ? componentOfFile(file) : null;
    const fromRank = inDag ? dagRankOf(fromComp) : undefined;
    const references = new Map();
    for (const record of parsed.imports) {
      const resolved = isPython
        ? [...pythonReferences(root, file, record, rootNames, python)]
        : [typeof record === 'string' ? jsReference(root, file, record) : repoPathReference(root, record.repoPath)];
      for (const reference of resolved) references.set(`${reference.specifier}\0${reference.target}`, reference);
    }
    for (const reference of references.values()) {
      const { specifier, target, invalidRepoPath } = reference;
      if (invalidRepoPath) {
        addProblem('no-dynamic-bypass', file, `仓库根静态导入路径越界或含路径穿越（${specifier}）`);
        continue;
      }
      if (!inManaged && target !== undefined && managedRoots.some((managed) => isWithin(target, managed))) {
        const allowedBoundary = ALLOWED_LEGACY_STATIC_BOUNDARY.get(file);
        if (!allowedBoundary?.has(target)) {
          addProblem('no-reverse-import', file, `旧目录引用了 ${target}（${specifier}）`);
        }
      }
      if (inManaged && target !== undefined) {
        const targetInNew = isWithin(target, newRoot);
        const targetInDag = dagRoots.some((dag) => isWithin(target, dag));
        if (!targetInNew && !targetInDag) {
          addProblem('no-legacy-import', file, `新目录引用了目录外的仓库模块（${target || '.'}）`);
        } else if (inDag && targetInNew) {
          addProblem('dag-reverse-dep', file, `新 DAG 层 ${fromComp} 禁止反向依赖过渡目录 ${target}（${specifier}）`);
        } else if (!isFileTest) {
          const toComp = componentOfFile(target);
          recordEdge(fromComp, toComp, file);
          if (inDag && targetInDag && fromComp && toComp && fromComp !== toComp) {
            const toRank = dagRankOf(toComp);
            if (fromRank !== undefined && toRank !== undefined) {
              // 定向放行：同级 L2 之间仅 core/backends -> core/media 这一条单向边（后端消费纯同构网格），反向与其余同级互引照常拦截。
              const allowedL2Edge = fromComp === 'core/backends' && toComp === 'core/media';
              if (toRank > fromRank || (fromRank === 2 && toRank === 2 && !allowedL2Edge)) {
                addProblem('dag-layer', file, `违反 5 层 DAG 依赖方向：${fromComp}(L${fromRank}) 禁止依赖 ${toComp}(L${toRank})（${specifier}）`);
              }
            }
          }
        }
      }
      if ((evalSource || coreKernelSource) && (isForbiddenPackage(specifier, isPython)
        || (evalSource && target !== undefined && evalForbiddenPaths.some((forbidden) => isWithin(target, forbidden))))) {
        addProblem('eval-pure', file, `求值核引用了渲染器、宿主或图形库（${specifier}）`);
      }
    }
    if (evalSource) {
      for (const field of new Set(parsed.fields)) {
        if (!activeEvalDebt.has(`${file}\0${field}`)) {
          addProblem('eval-pure', file, `求值核使用了材质或灯光字段（${field}）`);
        }
      }
    }
  }
  checkComponentCycles(componentEdges, addProblem);
  if (options?.releaseOss) checkReleaseOss(root, options, addProblem);
  return { ok: problems.length === 0, problems, scannedFiles: files.length };
}

function main() {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      json: { type: 'boolean' },
      standalone: { type: 'boolean' },
      'release-oss': { type: 'boolean' },
    },
  });
  const result = checkArchitecture(values.root ?? fileURLToPath(new URL('../../', import.meta.url)), {
    standalone: values.standalone,
    releaseOss: values['release-oss'],
  });
  const lines = values.json
    ? [JSON.stringify(result, null, 2)]
    : [
      ...result.problems.map(({ rule, file, message }) => `[${rule}] ${file} ${message}`),
      `扫描 ${result.scannedFiles} 个文件，发现 ${result.problems.length} 个问题。`,
    ];
  process.stdout.write(`${lines.join('\n')}\n`);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
