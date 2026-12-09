// The upstream libraries the component library was taken from, read from plain checkouts of them (tools/library-meta.sh
// clones them): each upstream component's source (for matching by content), its docs page (what it is, when to use
// it and when not, how people ask for it, its props table, the motion described under Usage) and its preview's size
// and length. Nothing here runs upstream code: the files are read as text.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";

export type Row = { name: string; type?: string; default?: string; description?: string };
export type Up = {
  source: string; // the catalog's `from`
  name: string; // upstream's own name for it
  section?: string; // its docs section (ai, numbers, product-scenes, ...)
  tokens: Set<string>;
  description?: string;
  useWhen: string[];
  avoidWhen: string[];
  askedAs: string[];
  vibe?: string;
  usage?: string; // the first paragraph of prose under Usage
  rows: Row[]; // its docs' props table
  frames?: number;
  fps?: number;
  width?: number;
  height?: number;
};

const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const dirs = (p: string) => (existsSync(p) ? readdirSync(p).filter((d) => !d.startsWith("_") && statSync(join(p, d)).isDirectory()) : []);
const walk = (p: string): string[] => (existsSync(p) ? readdirSync(p).flatMap((f) => (statSync(join(p, f)).isDirectory() ? walk(join(p, f)) : [join(p, f)])) : []);

/** What a source file is made of, for matching: its identifiers and its strings, without comments or imports */
export function tokens(src: string): Set<string> {
  const body = src
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1")
    .replace(/^\s*import[\s\S]*?from\s+["'][^"']+["'];?/gm, " ");
  const out = new Set<string>();
  for (const [, s] of body.matchAll(/"([^"\n]{3,80})"|'([^'\n]{3,80})'/g)) if (s) out.add(`"${s}`);
  for (const [w] of body.matchAll(/[A-Za-z_$][\w$]{2,}/g)) out.add(w);
  return out;
}

export function similarity(a: Set<string>, b: Set<string>): number {
  let both = 0;
  for (const t of a) if (b.has(t)) both++;
  return both / (a.size + b.size - both || 1);
}

/** A docs page's frontmatter: scalars and lists of strings, the only YAML these pages use */
function frontmatter(text: string): Record<string, string | string[]> {
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  const out: Record<string, string | string[]> = {};
  let key = "";
  const unq = (v: string) => {
    v = v.trim();
    if (v.startsWith('"')) {
      try {
        return JSON.parse(v) as string;
      } catch {
        return v.slice(1, -1);
      }
    }
    return v.startsWith("'") ? v.slice(1, -1).replace(/''/g, "'") : v;
  };
  for (const line of (m?.[1] ?? "").split("\n")) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (kv) {
      key = kv[1];
      out[key] = kv[2].trim() ? unq(kv[2]) : [];
    } else if (/^\s+-\s/.test(line) && Array.isArray(out[key])) (out[key] as string[]).push(unq(line.replace(/^\s+-\s/, "")));
  }
  return out;
}

/** A docs page's <PropsTable rows={[...]}>: each row's string fields */
function propsTable(text: string): Row[] {
  const at = text.indexOf("<PropsTable");
  if (at < 0) return [];
  const end = text.indexOf("/>", at);
  const block = text.slice(at, end < 0 ? undefined : end);
  const rows: Row[] = [];
  for (const [obj] of block.matchAll(/\{[^{}]*\}/g)) {
    const row: Record<string, string> = {};
    for (const [, k, v] of obj.matchAll(/(\w+):\s*("(?:[^"\\]|\\.)*")/g)) {
      try {
        row[k] = JSON.parse(v);
      } catch {
        row[k] = v.slice(1, -1);
      }
    }
    if (row.name) rows.push(row as Row);
  }
  return rows;
}

/** The first paragraph of prose under ## Usage, after its code block */
function usage(text: string): string | undefined {
  const at = text.search(/^## Usage/m);
  if (at < 0) return undefined;
  const rest = text.slice(at).replace(/^## Usage\n/, "").replace(/```[\s\S]*?```/g, "\n\n");
  const para = rest
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .find((p) => p && !p.startsWith("<") && !p.startsWith("#") && !p.startsWith("|") && !p.startsWith("import "));
  return para?.replace(/\s+/g, " ");
}

/** A preview config's length and size (W, H and FPS are the libraries' shared 1280x720 at 30) */
function config(text: string): Pick<Up, "frames" | "fps" | "width" | "height"> {
  const num = (k: string, named: Record<string, number>) => {
    const v = text.match(new RegExp(`\\b${k}:\\s*([\\w.]+)`))?.[1];
    return v === undefined ? undefined : /^\d/.test(v) ? Number(v) : named[v];
  };
  return { frames: num("durationInFrames", {}), fps: num("fps", { FPS: 30 }), width: num("compositionWidth", { W: 1280 }), height: num("compositionHeight", { H: 720 }) };
}

function page(docs: string, name: string, byComponent: Map<string, string>): Partial<Up> {
  const file = byComponent.get(name);
  if (!file) return {};
  const text = read(file);
  const fm = frontmatter(text);
  const list = (k: string) => (Array.isArray(fm[k]) ? (fm[k] as string[]) : []);
  return {
    section: relative(docs, file).split("/")[0],
    description: typeof fm.description === "string" ? fm.description : undefined,
    useWhen: list("useWhen"),
    avoidWhen: list("avoidWhen"),
    askedAs: list("askedAs"),
    vibe: typeof fm.vibe === "string" ? fm.vibe : undefined,
    usage: usage(text),
    rows: propsTable(text),
  };
}

/** Each docs page by the component it documents (its frontmatter's `component`, else its file name) */
function docsIndex(docs: string): Map<string, string> {
  const by = new Map<string, string>();
  for (const f of walk(docs).filter((f) => f.endsWith(".mdx") && !f.endsWith("/index.mdx"))) {
    const c = read(f).match(/^component:\s*"?([\w-]+)"?/m)?.[1] ?? basename(f, ".mdx");
    if (!by.has(c)) by.set(c, f);
  }
  return by;
}

function registry(source: string, root: string, regs: string[], docs: string): Up[] {
  const byComponent = docsIndex(docs);
  return regs.flatMap((reg) =>
    dirs(join(root, reg)).map((name) => {
      const dir = join(root, reg, name);
      const src = readdirSync(dir)
        .filter((f) => /\.tsx?$/.test(f) && f !== "config.ts")
        .map((f) => read(join(dir, f)))
        .join("\n");
      return { source, name, tokens: tokens(src), useWhen: [], avoidWhen: [], askedAs: [], rows: [], ...config(read(join(dir, "config.ts"))), ...page(docs, name, byComponent) };
    }),
  );
}

/** Every upstream component, from checkouts at UP/remocn, UP/snapcn and UP/rve-templates (React Video Editor's) */
export function upstream(up: string): Up[] {
  const rve = join(up, "rve-templates");
  const table = new Map<string, string>();
  for (const [, file, said] of read(join(rve, "README.md")).matchAll(/^\|[^|]+\|\s*`([\w-]+)\.tsx`\s*\|\s*([^|]+?)\s*\|/gm)) table.set(file, said);
  const templates = walk(join(rve, "templates"))
    .filter((f) => f.endsWith(".tsx"))
    .map((f) => {
      const name = basename(f, ".tsx");
      return { source: "rve-templates", name, tokens: tokens(read(f)), description: table.get(name), useWhen: [], avoidWhen: [], askedAs: [], rows: [] } as Up;
    });
  return [
    ...registry("remocn", join(up, "remocn"), ["registry/remocn"], join(up, "remocn/content/docs")),
    ...registry("snapcn", join(up, "snapcn"), ["registry/snap-cn", "registry/snap-cn-ui"], join(up, "snapcn/content/docs")),
    ...templates,
  ];
}

/** Docs pages with no registry folder behind them (a section's overview, a guide) aren't components; these are */
export function documented(up: string): { source: string; name: string; section: string; description?: string }[] {
  const out: { source: string; name: string; section: string; description?: string }[] = [];
  for (const [source, docs, skip] of [
    ["remocn", join(up, "remocn/content/docs"), /^(guides|getting-started|craft|icons)$/],
    ["snapcn", join(up, "snapcn/content/docs"), /^(getting-started|collections)$/],
  ] as const)
    for (const [name, file] of docsIndex(docs)) {
      const section = relative(docs, file).split("/")[0];
      if (skip.test(section) || !file.includes("/", docs.length + 1)) continue;
      const fm = frontmatter(read(file));
      out.push({ source, name, section, description: typeof fm.description === "string" ? fm.description : undefined });
    }
  return out;
}
