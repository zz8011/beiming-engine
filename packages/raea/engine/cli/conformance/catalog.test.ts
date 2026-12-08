// The component library (sdk/raea/library/components, catalog.ts): every listed file is there, every relative import
// in it lands on a file of the library, nothing imports another video framework, the search finds by use and by the
// words people ask with, and each item carries what an agent picks by (tools/library-meta.sh writes it).
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { listed, searched, shown, terms, type Item } from "../src/catalog";

const lib = join(import.meta.dir, "../../../sdk/raea/library/components");
const cat = JSON.parse(readFileSync(join(lib, "catalog.json"), "utf8")) as { sources: Record<string, { licence: string }>; items: Item[] };

describe("the component library", () => {
  test("each item's files and the shared files it needs are there, and each item names a known source", () => {
    const missing = cat.items.flatMap((i) => [...i.files, ...i.needs].filter((f) => !existsSync(join(lib, f))).map((f) => `${i.name}: ${f}`));
    expect(missing).toEqual([]);
    expect(cat.items.filter((i) => !cat.sources[i.from]?.licence).map((i) => i.name)).toEqual([]);
  });

  test("an item's relative imports land inside what it copies, and none is another framework's", () => {
    const bad: string[] = [];
    for (const i of cat.items) {
      const copied = new Set([...i.files, ...i.needs]);
      for (const f of i.files.concat(i.needs).filter((f) => /\.tsx?$/.test(f))) {
        const src = readFileSync(join(lib, f), "utf8");
        if (/from\s+["']@?remotion/.test(src)) bad.push(`${f}: imports remotion`);
        // a package it imports is one `add` installs (its packages), or beiming-raea's own, or React
        for (const [, pkg] of src.matchAll(/from\s+"([^".][^"]*)"/g)) if (!/^(beiming-raea|beiming-raea\/[\w/]+|react|react-dom)$/.test(pkg) && !(i.packages ?? []).includes(pkg)) bad.push(`${f}: imports ${pkg}, not in its packages`);
        for (const [, spec] of src.matchAll(/(?:from\s+|import\s*\(?)"(\.[^"<]*)"/g)) {
          const base = normalize(join(dirname(f), spec));
          if (![base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].some((c) => copied.has(c))) bad.push(`${i.name}: ${f} -> ${spec}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  test("names are unique, so `add NAME` means one thing", () => {
    const names = cat.items.map((i) => i.name);
    expect(names.filter((n, k) => names.indexOf(n) !== k)).toEqual([]);
  });

  test("search: a category, a category/type, and words in what it does", () => {
    expect(listed(cat.items, [])).toContain("text");
    expect(listed(cat.items, ["text/reveal"])).toContain("text/soft-blur-in");
    expect(listed(cat.items, ["text/reveal"])).not.toContain("numbers/");
    expect(listed(cat.items, ["count", "up"]).split("\n")[0]).toContain("count");
    expect(listed(cat.items, ["zzqx"])).toContain("no component in the library");
  });

  test("each item says what it draws, when to use it and not, how it's asked for, and its props", () => {
    const thin = cat.items.filter((i) => !i.what || !i.use_when?.length || !i.avoid_when?.length || !i.asked_as?.length || !Array.isArray(i.props) || !i.aspect);
    expect(thin.map((i) => i.name)).toEqual([]);
    // its props are the ones its file declares
    const flash = cat.items.find((i) => i.name === "flash-count")!;
    expect(flash.props!.find((p) => p.name === "value")).toMatchObject({ type: "number", default: "3600" });
  });

  test("its words name no other library or its tooling: the components are beiming-raea's", () => {
    const named = cat.items.flatMap((i) => [i.what ?? "", ...(i.use_when ?? []), ...(i.avoid_when ?? [])].filter((s) => /\b(remotion|remocn|snapcn|snap-cn|shadcn)\b/i.test(s)).map((s) => `${i.name}: ${s}`));
    expect(named).toEqual([]);
  });

  test("search by the words people use: a product's UI, a composer, a chat input, a template, an AI prompt", () => {
    const top = (q: string, n = 3) => searched(cat.items, terms([q])).slice(0, n).map((i) => `${i.category}/${i.name}`);
    expect(top("claude code").every((n) => /terminal|agent/.test(n))).toBe(true);
    expect(top("composer")).toEqual(expect.arrayContaining(["ui/prompt-send"]));
    expect(top("chat input", 5)).toEqual(expect.arrayContaining(["ui/input", "ui/prompt-send"]));
    expect(top("AI prompt").every((n) => n.startsWith("ui/prompt-"))).toBe(true);
    expect(top("composer animations with claude")).toEqual(expect.arrayContaining(["ui/prompt-send"]));
    // the upstream name is a search alias: snapcn's terminal-simulator is ui/terminal-session here
    expect(top("terminal simulator", 2).sort()).toEqual(["ui/terminal-session", "ui/terminal-simulator"]);
    // "template" alone: the items that are one, and how to narrow it
    expect(listed(cat.items, ["template"])).toContain("say what it shows to narrow it");
    expect(listed(cat.items, ["cli"])).not.toContain("click-type");
  });

  test("show: one item in full, with its props and when to use it", () => {
    const i = cat.items.find((i) => i.name === "prompt-send")!;
    const s = shown(i);
    for (const want of ["ui/prompt-send", "use it when:", "not when:", "props:", "text?: string", "beiming-raea make component add prompt-send", 'import { PromptSend } from "./components/ui/prompt-send"']) expect(s).toContain(want);
  });
});
