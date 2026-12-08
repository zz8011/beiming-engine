// A project as beiming-raea runs it (docs/goal.feature MK43): brief.ts is the one registered root, run once, and every beiming-raea
// SDK file in the folder is reached from it, or from taste.ts. A file is reached through the static imports of a
// reached file, or when a value the brief or the taste gives names it as a path ("compositions/shots.tsx", a
// deliverable's script, a taste line's check, `bun test tests/` in a goal rule: a folder named reaches every file in
// it). A file that imports beiming-raea (beiming-raea, beiming-raea/*, @beiming-raea/*) and is reached by nothing is never compiled or run, so it is
// a finding at every moment (the `registered` check, packs/job.ts): import it, name it in the brief, or delete it.
// Nothing reads a project's TS as text to learn what it says: what the brief says is the value its run gives.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

const SOURCE = /\.(m?[jt]sx?)$/
const SKIP = new Set(["node_modules", "out", "review", "dist", "build", "assets"])
/** a static import or re-export, a side-effect import, or import("...") with a literal */
const IMPORT = /(?:\bimport\s+(?:type\s+)?(?:[^'"`;]*?\sfrom\s*)?|\bexport\s+(?:type\s+)?[^'"`;]*?\sfrom\s*|\bimport\s*\(\s*)(['"])([^'"\n]+)\1/g
const BEIMING_RAEA = /^(?:beiming-raea|@beiming-raea\/[^/]+)(?:\/|$)/
/** a path string in a value: ./x.ts, dir/x.tsx, tests/ (a command's words are each tried) */
const PATHISH = /^(?:\.{0,2}\/)?[\w@.-][\w@./-]*$/

export interface Project {
  root: string
  /** brief.ts, absolute; null when the folder has none */
  brief: string | null
  /** the brief's run: its default export, as beiming-raea and the checks read it */
  value: Record<string, unknown> | null
  /** taste.ts's run, when the project has one */
  taste: unknown
  /** what went wrong running the brief, with its file and line; nothing is edited while it's set */
  problem?: string
}

/** brief.ts (and taste.ts) run: their default exports */
export async function loadProject(root: string): Promise<Project> {
  const brief = path.join(root, "brief.ts")
  const out: Project = { root, brief: existsSync(brief) ? brief : null, value: null, taste: undefined }
  try {
    if (out.brief) out.value = ((await import(pathToFileURL(brief).href)) as { default?: Record<string, unknown> }).default ?? null
    const taste = path.join(root, "taste.ts")
    if (existsSync(taste)) out.taste = ((await import(pathToFileURL(taste).href)) as { default?: unknown }).default
  } catch (e) {
    const err = e as Error
    const at = /\(?((?:\/|file:\/\/)[^\s():]+):(\d+)(?::\d+)?\)?/.exec(err.stack ?? "")
    out.problem = `${err.message}${at ? ` (${path.relative(root, at[1].replace(/^file:\/\//, ""))}:${at[2]})` : ""}`
  }
  return out
}

/** the specifiers a source imports */
export function importsOf(text: string): string[] {
  const out: string[] = []
  // comments hold example imports (beiming-raea's own headers do): they import nothing
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1")
  for (const m of code.matchAll(IMPORT)) out.push(m[2])
  return out
}

const CANDIDATES = ["", ".ts", ".tsx", ".mts", ".js", ".jsx", "/index.ts", "/index.tsx"]
function resolveFrom(dir: string, spec: string): string | null {
  const base = path.resolve(dir, spec)
  for (const c of CANDIDATES) {
    const p = base + c
    if (existsSync(p) && statSync(p).isFile()) return p
  }
  return null
}

/** every path string in a value, resolved against the root: the files and folders it names */
function pathsIn(v: unknown, root: string, out: Set<string>, depth = 0) {
  if (depth > 40 || v == null) return
  if (typeof v === "string") {
    for (const word of v.length < 400 ? v.split(/\s+/) : []) {
      // a path has a slash or an extension: a bare word in prose names nothing
      if (!word || !PATHISH.test(word) || /^\d/.test(word) || !/\/|\.\w+$/.test(word)) continue
      const p = path.resolve(root, word)
      if (p.startsWith(root + path.sep) && existsSync(p)) out.add(p)
    }
  } else if (Array.isArray(v)) for (const x of v) pathsIn(x, root, out, depth + 1)
  else if (typeof v === "object") for (const x of Object.values(v as object)) pathsIn(x, root, out, depth + 1)
}

function walk(dir: string, root: string, out: string[]) {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const n of names) {
    if (n.startsWith(".") || SKIP.has(n)) continue
    const p = path.join(dir, n)
    const st = statSync(p)
    // a folder with its own brief.ts is a project of its own, held by its own run
    if (st.isDirectory()) {
      if (dir !== root || !existsSync(path.join(p, "brief.ts"))) walk(p, root, out)
    } else if (SOURCE.test(n) && !n.endsWith(".d.ts")) out.push(p)
  }
}

/** every file the brief and the taste reach, absolute */
export function reached(p: Project): Set<string> {
  const seen = new Set<string>()
  const roots = new Set<string>()
  if (p.brief) roots.add(p.brief)
  const taste = path.join(p.root, "taste.ts")
  if (existsSync(taste)) roots.add(taste)
  pathsIn(p.value, p.root, roots)
  pathsIn(p.taste, p.root, roots)
  const queue = [...roots]
  while (queue.length) {
    const f = queue.pop()!
    if (seen.has(f)) continue
    seen.add(f)
    if (statSync(f).isDirectory()) {
      const inside: string[] = []
      walk(f, f, inside)
      queue.push(...inside)
      continue
    }
    if (!SOURCE.test(f) && !/\.(sh|json)$/.test(f)) continue
    let text: string
    try {
      text = readFileSync(f, "utf8")
    } catch {
      continue
    }
    if (/\.(sh|json)$/.test(f)) {
      // a script a rule runs names the files it runs
      const named = new Set<string>()
      pathsIn(text, p.root, named)
      queue.push(...named)
      continue
    }
    for (const spec of importsOf(text)) {
      if (!spec.startsWith(".") && !spec.startsWith("/")) continue
      const r = resolveFrom(path.dirname(f), spec)
      if (r && r.startsWith(p.root + path.sep)) queue.push(r)
    }
  }
  return seen
}

/** the files that use beiming-raea's SDK and that nothing the brief runs reaches, relative to the root */
export function unregistered(p: Project, reach = reached(p)): string[] {
  const files: string[] = []
  walk(p.root, p.root, files)
  return files
    .filter((f) => !reach.has(f) && importsOf(readFileSync(f, "utf8")).some((s) => BEIMING_RAEA.test(s)))
    .map((f) => path.relative(p.root, f))
    .sort()
}
