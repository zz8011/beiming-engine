// The component library's catalog (sdk/raea/library/components/catalog.json), given what an agent picks a component
// by: each item matched by content to the upstream component it was taken from (its name there kept as `upstream`, a
// search alias, never its name here), then what it draws and how it moves, when to use it and when not, the phrases
// people ask for it with, its props (name, type, default, one line) read from its own source, and the length, frame
// rate, size and feel it was designed at. Hand-written words in hand.json beside this win over upstream's.
//
//   bun tools/library-meta/enrich.ts UPSTREAM [--report]   UPSTREAM holds checkouts of remocn, snapcn, rve-templates
// (tools/library-meta.sh clones them and runs this). Run again after the library changes: it only rewrites these fields.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Prop, readProps } from "./props";
import { documented, similarity, tokens, type Up, upstream } from "./upstream";
import { phrases, relink, veil } from "./words";

type Hand = { what?: string; use_when?: string[]; avoid_when?: string[]; asked_as?: string[]; vibe?: string };
type Item = Record<string, unknown> & { name: string; category: string; type: string; says: string; component: string; files: string[]; from: string };

const [up, ...flags] = process.argv.slice(2);
if (!up) throw new Error("usage: bun tools/library-meta/enrich.ts UPSTREAM [--report]");
const lib = join(import.meta.dir, "../../sdk/raea/library/components");
const catPath = join(lib, "catalog.json");
const cat = JSON.parse(readFileSync(catPath, "utf8")) as { sources: unknown; items: Item[] };
const hand = JSON.parse(readFileSync(join(import.meta.dir, "hand.json"), "utf8")) as Record<string, Hand>;
const ups = upstream(up);

// each item's upstream original: the same source's component whose identifiers and strings it shares most
const match = new Map<string, { u: Up; score: number }>();
for (const i of cat.items) {
  const t = tokens(i.files.map((f) => readFileSync(join(lib, f), "utf8")).join("\n"));
  let best: { u: Up; score: number } | undefined;
  for (const u of ups) if (u.source === i.from) {
    const score = similarity(t, u.tokens);
    if (!best || score > best.score) best = { u, score };
  }
  if (best && best.score >= 0.3) match.set(i.name, best);
}
const ours = new Map([...cat.items].flatMap((i) => (match.has(i.name) ? [[match.get(i.name)!.u.name, `${i.category}/${i.name}`] as const] : [])));
const known = new Set([...ups.map((u) => u.name), ...documented(up).map((d) => d.name)]);

const sentences = (s: string) => s.split(/(?<=[.!?])\s+(?=[A-Z`"'(])/).filter(Boolean);
// upstream's words in ours: names out, pointers at our names, markdown's emphasis and links as plain words
const said = (s: string) => relink(veil(s.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")), ours, known);
const stop = (s: string) => (s && !/[.!?:]$/.test(s) ? `${s}.` : s);
/** what it draws and how it moves: the first sentences that describe, not the ones that list props or themes */
function what(i: Item, u?: Up): string {
  const pick = (s?: string) =>
    sentences(said(s ?? ""))
      .filter((x) => !/^(Pass|It ships|Ships|Install|Standalone|Use it|Import|Wrap|Set |Every |All )/.test(x) && !/`beiming-raea make component add`/.test(x))
      .slice(0, 2)
      .join(" ");
  if (i.from === "rve-templates") return [i.says.split(". ")[0].replace(/\.?$/, "."), u?.description && `(${u.description}.)`].filter(Boolean).join(" ") + " No props: its words and colours are written in the file.";
  // snapcn's description says what it draws and its Usage how it's built; remocn's Usage says how it moves
  const d = stop(pick(u?.description));
  let w = i.from === "snapcn" ? d : pick(u?.usage);
  if (!w || w.length < 100) w = [d, stop(pick(i.from === "snapcn" ? u?.usage : ""))].filter((x, k, a) => x && a.indexOf(x) === k).join(" ");
  if (!w) w = i.says;
  return w.length > 420 ? `${sentences(w)[0]}` : w;
}

function props(i: Item, u?: Up): Prop[] {
  const file = i.files.find((f) => f.endsWith("/index.tsx")) ?? i.files.find((f) => f.endsWith(".tsx")) ?? i.files[0];
  const rows = new Map((u?.rows ?? []).map((r) => [r.name, r]));
  return readProps(readFileSync(join(lib, file), "utf8"), i.component).map((p) => {
    const r = rows.get(p.name);
    const says = p.says ?? (r?.description ? said(r.description) : undefined);
    const dflt = p.default ?? r?.default;
    return { name: p.name, type: p.type, ...(dflt !== undefined ? { default: dflt } : {}), ...(says ? { says: veil(says) } : {}), ...(p.required ? { required: true } : {}) };
  });
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
const uniq = (xs: string[]) => {
  const seen = new Set<string>();
  return xs.filter((x) => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()));
};

const missing: string[] = [];
cat.items = cat.items.map((i) => {
  const m = match.get(i.name);
  const u = m?.u;
  const h = hand[i.name] ?? {};
  const base: Item = { ...i };
  for (const k of ["upstream", "what", "use_when", "avoid_when", "asked_as", "props", "length", "fps", "size", "aspect", "vibe"]) delete base[k];
  const use = h.use_when ?? (u?.useWhen ?? []).map(said);
  const avoid = h.avoid_when ?? (u?.avoidWhen ?? []).map(said);
  if (!use.length) missing.push(`${i.category}/${i.name}`);
  const g = u?.width && u.height ? gcd(u.width, u.height) : 0;
  return {
    ...base,
    ...(u ? { upstream: u.name } : {}),
    what: h.what ?? what(i, u),
    use_when: use,
    avoid_when: avoid,
    asked_as: uniq([...(h.asked_as ?? []), ...(u?.askedAs ?? []).map(veil), ...phrases({ ...i, section: u?.section, upstream: u?.name })]),
    props: props(i, u),
    ...(u?.frames ? { length: u.frames, fps: u.fps ?? 30 } : {}),
    ...(g ? { size: `${u!.width}x${u!.height}`, aspect: `${u!.width! / g}:${u!.height! / g}` } : { aspect: "any: it fills the frame it's given" }),
    ...((h.vibe ?? u?.vibe) ? { vibe: h.vibe ?? u?.vibe } : {}),
  };
});
// hand.json's names, and the components (or category/type) its words point at, must be the library's
const names = new Set(cat.items.flatMap((i) => [`${i.category}/${i.name}`, `${i.category}/${i.type}`]));
const bad = Object.entries(hand).flatMap(([n, h]) => [
  ...(cat.items.some((i) => i.name === n) ? [] : [`hand.json: no item ${n}`]),
  ...[...JSON.stringify(h).matchAll(/`([a-z]+\/[a-z0-9-]+)`/g)].filter(([, r]) => !names.has(r)).map(([, r]) => `hand.json ${n}: no item ${r}`),
]);
if (bad.length) throw new Error(bad.join("\n"));
// one prop to a line, so the file reads (and diffs) by item
const lines: string[] = [];
const text = JSON.stringify(cat, (k, v) => (k === "props" && Array.isArray(v) ? v.map((p) => `\u0001${lines.push(JSON.stringify(p)) - 1}`) : v), 1);
writeFileSync(catPath, `${text.replace(/"\\u0001(\d+)"/g, (_, n) => lines[Number(n)])}\n`);

const mapped = cat.items.filter((i) => i.upstream).length;
console.log(`${cat.items.length} items enriched, ${mapped} matched to an upstream component (${cat.items.filter((i) => i.upstream && i.upstream !== i.name).length} under another name there)`);
const unmatched = cat.items.filter((i) => !i.upstream).map((i) => `${i.category}/${i.name}`);
if (unmatched.length) console.log(`no upstream match (check by hand): ${unmatched.join(", ")}`);
if (missing.length) console.log(`no use_when (add it to hand.json): ${missing.length}: ${missing.join(", ")}`);
if (flags.includes("--report")) {
  // upstream components the library didn't take, by docs section
  const took = new Set(cat.items.filter((i) => i.upstream).map((i) => `${i.from}/${i.upstream}`));
  const left = new Map<string, string[]>();
  const regs = new Set(ups.map((u) => `${u.source}/${u.name}`));
  for (const d of documented(up))
    if (regs.has(`${d.source}/${d.name}`) && !took.has(`${d.source}/${d.name}`)) left.set(`${d.source} ${d.section}`, [...(left.get(`${d.source} ${d.section}`) ?? []), d.name]);
  for (const u of ups) if (u.source !== "rve-templates" && !u.section && !took.has(`${u.source}/${u.name}`)) left.set(`${u.source} (no docs page)`, [...(left.get(`${u.source} (no docs page)`) ?? []), u.name]);
  for (const u of ups) if (u.source === "rve-templates" && !took.has(`${u.source}/${u.name}`)) left.set("rve-templates", [...(left.get("rve-templates") ?? []), u.name]);
  console.log("\nnot vendored:");
  for (const [k, v] of [...left].sort()) console.log(`${k} (${v.length}): ${v.sort().join(", ")}`);
}
