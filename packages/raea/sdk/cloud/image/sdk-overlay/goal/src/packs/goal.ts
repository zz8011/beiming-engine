// The rule packs (MK29, MK38; Rust's goal gates until 11-29, now here alone): any goal held to its rules,
// from what's on disk and what a fresh critic said, never from the agent that did the work (11-26, Shane: "it can't
// stop unless all the goals pass").
//   run    the command exits 0 in the brief's folder, within its timeout (300 s by default), run again each time
//   says   a fresh critic (`beiming-raea goal judge`) found it true of the work, after the work's last change
//   (file rules are deliverables: the deliverables pack holds them)
// The critic's verdict is review/judge/NAME.json (the goal's name): {at, by, goal, rules: {ID: {pass, why}}}.
// a namespace import: beiming-raea's own runtime (engine/native/src/node.js) has spawnSync and no spawn, and a named import of
// spawn failed the whole module there, so every `beiming-raea goal check` on a box died before it read a file (12-03, beiming-raea
// 0.1.17-rc4: no StreetTalk cut could publish)
import * as cp from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { check, found } from "beiming-raea/check"
import { type Contract, nameOf, type Said, saysOf } from "../contract.ts"
import type { Job } from "../facts.ts"
import { BEIMING_RAEA } from "../media.ts"

/** where a goal's critic verdict is kept, relative to the brief */
export const verdictPath = (g: Contract) => `review/judge/${nameOf(g)}.json`
export const TIMEOUT = 300
/** folders that aren't the work: what the job writes about itself, and what tools keep */
const NOT_WORK = new Set(["review", ".git", "node_modules", ".beiming-raea", "target", ".cache", ".beiming-raea-cloud"])

/** what a check keeps beside a file it read (its report, its words, its scene): a reading of the work, not a change
 *  to it. A done check that heard a cut's words wrote them beside it, and the critic's verdict of a minute before read
 *  as older than the work (12-01) */
const READING = /\.(check|words|scene|floor|montage)\.json$/

/** when the work last changed (ms): the newest file under dir, its own bookkeeping left out (a bounded walk) */
export function newest(dir: string): number | null {
  let best: number | null = null
  const stack = [dir]
  let seen = 0
  while (stack.length) {
    const d = stack.pop()!
    let names: string[] = []
    try {
      names = readdirSync(d)
    } catch {
      continue
    }
    for (const name of names) {
      if (++seen > 20_000) return best
      const p = path.join(d, name)
      let st
      try {
        st = statSync(p)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (!(d === dir && NOT_WORK.has(name)) && name !== "node_modules" && name !== ".git") stack.push(p)
      } else if (st.isFile() && name !== "NOTES.md" && !READING.test(name)) best = Math.max(best ?? 0, st.mtimeMs)
    }
  }
  return best
}

type Verdict = { at: number; by: string; goal?: string; rules: Record<string, { pass: boolean; why: string } | undefined> }
export function verdict(dir: string, g: Contract): Verdict | null {
  try {
    return JSON.parse(readFileSync(path.join(dir, verdictPath(g)), "utf8")) as Verdict
  } catch {
    return null
  }
}

const goalOf = (j: Job): Contract | null => j.contract

export const runPack = check<Job>({ id: "run", text: "each command rule exits 0", over: "job", at: ["done"] }, async (j) => {
  for (const r of goalOf(j)?.rules ?? []) {
    if (!r.run) continue
    const { ok, said } = await j.run(r.run, r.timeout ?? TIMEOUT)
    if (!ok) found({ says: `${r.id}: \`${r.run}\` ${said}`, about: [r.id] })
  }
})

export const saysPack = check<Job>({ id: "says", text: "each `says` rule found true by a fresh critic after the work's last change", over: "job", at: ["done"] }, async (j) => {
  const says = saysOf(goalOf(j) ?? null)
  if (!says.length) return
  let v = verdict(j.root, j.contract!)
  // at whole seconds, as the verdict keeps its time: work saved in the second the critic was asked counts as judged
  const freshOf = (x: Verdict | null) => !!x && (newest(j.root) === null || x.at >= Math.floor(newest(j.root)! / 1000))
  // a verdict missing, stale or short of a rule is asked for here (the check is the one command; the agent never
  // judges by hand), where this session has a critic to ask
  if (!(freshOf(v) && says.every((r) => v!.rules?.[r.id])) && hasCritic(j.root, says)) {
    try {
      v = await judge(j.contract!, j.root)
    } catch (e) {
      found({ says: `the critic couldn't judge: ${(e as Error).message}` })
      return
    }
  }
  const fresh = freshOf(v)
  for (const r of says) {
    const one = v?.rules?.[r.id]
    const fix = NO_CRITIC
    if (!v) found({ says: `${r.id}: not judged yet`, about: [r.id], fix })
    else if (!one) found({ says: `${r.id}: the last judging didn't cover it`, about: [r.id], fix })
    else if (!fresh) found({ says: `${r.id}: the work changed after the critic judged it`, about: [r.id], fix })
    else if (!one.pass) found({ says: `${r.id}: a fresh critic found it not true yet: ${one.why}`, about: [r.id] })
  }
})

/** what the critic is asked: the goal, each `says` rule by id, and the answer's shape. It reads; it changes nothing */
export function prompt(g: Contract, dir: string, only: Said[] = saysOf(g)): string {
  const rules = only.map((r) => `- ${r.id}: ${r.says}`)
  return `You are a fresh critic. You did none of this work and owe it nothing. The work is in ${dir}: read whatever you need there (its files, its renders, NOTES.md), and change nothing.\n\nThe goal, as the person said it: ${g.aim ?? nameOf(g)}\n\nFor each rule below, decide whether it is true of the work as it is on disk now. Count it true only when you have seen it hold; if you can't tell, it isn't true yet. Say why in one sentence, naming what you looked at.\n\n${rules.join("\n")}\n\nAnswer last with one JSON object and nothing after it: {"rules": {"ID": {"pass": true, "why": "..."}}}`
}

/** the verdict: the object around the text's last "rules" key (a critic may think aloud, or quote the shape, first) */
export function lastVerdict(text: string): Verdict | null {
  const key = text.lastIndexOf('"rules"')
  if (key < 0) return null
  for (let open = text.lastIndexOf("{", key); open >= 0; open = text.lastIndexOf("{", open - 1)) {
    let depth = 0
    let inStr = false
    for (let i = open; i < text.length; i++) {
      const ch = text[i]
      if (inStr) {
        if (ch === "\\") i++
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === "{") depth++
      else if (ch === "}" && --depth === 0) {
        try {
          const v = JSON.parse(text.slice(open, i + 1))
          if (v && typeof v.rules === "object") return v
        } catch {}
        break
      }
    }
  }
  return null
}

/** where a rule is judged, chosen here and never by the agent (Shane, 12-03): a rule with a piece to watch or hear
 *  (a file it names, or the videos under out/) by Clef-Omni; any other by a fresh session of the agent this project
 *  runs on, which the host that started the agent offers as BEIMING_RAEA_JUDGE_URL (beiming-raea cloud's box, critic.ts; the beiming-raea app) */
const criticUrl = () => process.env.BEIMING_RAEA_JUDGE_URL || null
export const NO_CRITIC = "it's judged by a fresh session of the agent this project runs on, which only an agent session the beiming-raea app or beiming-raea cloud started has: it's judged when that session checks the goal"
/** whether every rule here can be judged in this session */
export function hasCritic(dir: string, rules: Said[]): boolean {
  return !!criticUrl() || rules.every((r) => piecesOf(r, dir).length > 0)
}
const PIECE = /[\w@./-]+\.(?:mp4|mov|webm|m4v|png|jpe?g|webp|wav|mp3|m4a)\b/gi
const VIDEO = /\.(?:mp4|mov|webm|m4v)$/i
/** the videos under out/, newest first */
function made(dir: string): string[] {
  const out: { f: string; at: number }[] = []
  const walk = (d: string) => {
    for (const e of existsSync(d) ? readdirSync(d, { withFileTypes: true }) : []) {
      const f = path.join(d, e.name)
      if (e.isDirectory()) walk(f)
      else if (VIDEO.test(e.name)) out.push({ f, at: statSync(f).mtimeMs })
    }
  }
  walk(path.join(dir, "out"))
  return out.sort((x, y) => y.at - x.at).map((x) => path.relative(dir, x.f))
}
/** clef-omni as the critic (`beiming-raea ask`, paid as ask is): it watches and hears a piece, and reads no folder. A rule is
 *  asked of the files it names, in its "from A s to B s" window if it has one, else of every video under out/ (the
 *  newest CLEF_PIECES), and passes when it's true of each; the rules about one piece go in one call */
const CLEF_PIECES = 12
/** the pieces a rule is about: the files it names that are on disk, else the newest videos under out/ */
function piecesOf(r: Said, dir: string): string[] {
  const named = [...new Set(r.says.match(PIECE) ?? [])].filter((f) => existsSync(path.join(dir, f)))
  return named.length ? named : made(dir).slice(0, CLEF_PIECES)
}
/** how many `beiming-raea ask`s run at once: each is one cut (or one stretch of it) heard and watched; one after another, a
 *  project's beats took 6-17 minutes of every goal check (12-03, StreetTalk: 18 of them, a cut's beats each a stretch) */
export const CLEF_AT_ONCE = 6

/** `f` on each item, at most `n` at once, the answers in the items' order */
async function pool<T, R>(items: T[], n: number, f: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await f(items[i])
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker))
  return out
}

export async function clefVerdict(g: Contract, dir: string, ask: Ask = askClef, only: Said[] = saysOf(g)): Promise<Verdict["rules"]> {
  const groups = new Map<string, { file: string; from?: string; to?: string; rules: Said[] }>()
  const pieces = new Map<string, string[]>()
  for (const r of only) {
    const files = piecesOf(r, dir)
    const w = /from (\d+(?:\.\d+)?) s to (?:(\d+(?:\.\d+)?) s|its end)/.exec(r.says)
    pieces.set(r.id, files)
    for (const file of files) {
      const key = [file, w?.[1], w?.[2]].join("\u001f")
      const at = groups.get(key) ?? { file, from: w?.[1], to: w?.[2], rules: [] }
      at.rules.push(r)
      groups.set(key, at)
    }
  }
  const got = new Map<string, { pass: boolean; why: string }[]>()
  const list = [...groups.values()]
  const heard = ask === askClef && !asyncSpawn()
    ? askClefMany(dir, list.map((k) => ({ file: k.file, says: k.rules.map((r) => r.says), from: k.from, to: k.to })))
    : await pool(list, CLEF_AT_ONCE, async (k) => ask(dir, k.file, k.rules.map((r) => r.says), k.from, k.to))
  for (const [j, k] of list.entries()) {
    const answers = heard[j]
    k.rules.forEach((r, i) => got.set(r.id, [...(got.get(r.id) ?? []), { pass: answers[i]?.choice === "true" && !answers[i]?.problem, why: `${k.file}: ${answers[i]?.problem ?? answers[i]?.says ?? "no answer"}` }]))
  }
  const rules: Verdict["rules"] = {}
  for (const r of only) {
    const a = got.get(r.id) ?? []
    const open = a.filter((x) => !x.pass)
    rules[r.id] = !pieces.get(r.id)?.length
      ? { pass: false, why: "it names no file on disk and out/ holds no video yet, so there's nothing to watch or hear" }
      : { pass: !open.length, why: (open.length ? open : a).map((x) => x.why).join("; ") }
  }
  return rules
}
type Answer = { choice?: string; says?: string; problem?: string | null }
type Ask = (dir: string, file: string, says: string[], from?: string, to?: string) => Answer[] | Promise<Answer[]>
const askArgs = (file: string, says: string[], from?: string, to?: string) => ["ask", file, ...says, "--choose", "true,false", "--json", ...(from ? ["--from", from] : []), ...(to ? ["--to", to] : [])]
const rowsOf = (out: string) => out.split("\n").flatMap((l) => { try { const o = JSON.parse(l); return o.answer ? [o as Answer] : [] } catch { return [] } })
/** whether this runtime has an async spawn (beiming-raea's own has only spawnSync) */
const asyncSpawn = () => typeof (cp as { spawn?: unknown }).spawn === "function"
/** every ask at once where there's no async spawn (beiming-raea's runtime): one shell runs them CLEF_AT_ONCE at a time, each
 *  into its own file under review/ (12-04, StreetTalk round 18: asked one after another, a stop's 18 beats took 7.7 of
 *  its 10.5 minutes) */
export function askClefMany(dir: string, jobs: { file: string; says: string[]; from?: string; to?: string }[]): Answer[][] {
  if (!jobs.length) return []
  const tmp = path.join(dir, "review", `.ask-${process.pid}-${Date.now()}`)
  mkdirSync(tmp, { recursive: true })
  const sq = (t: string) => `'${t.replace(/'/g, `'\\''`)}'`
  const lines = jobs.map((k, i) => `${[BEIMING_RAEA, ...askArgs(k.file, k.says, k.from, k.to)].map(sq).join(" ")} > ${sq(`${tmp}/${i}.out`)} 2> ${sq(`${tmp}/${i}.err`)} &${(i + 1) % CLEF_AT_ONCE === 0 ? "\nwait" : ""}`)
  try {
    const r = cp.spawnSync("sh", ["-c", [...lines, "wait"].join("\n")], { cwd: dir, encoding: "utf8" }) as { error?: Error }
    if (r.error) throw new Error(`couldn't run beiming-raea ask: ${r.error.message}`)
    const read = (f: string) => (existsSync(f) ? String(readFileSync(f, "utf8")) : "")
    return jobs.map((k, i) => {
      const rows = rowsOf(read(`${tmp}/${i}.out`))
      if (rows.length !== k.says.length) throw new Error(`beiming-raea ask answered ${rows.length} of ${k.says.length} about ${k.file}: ${read(`${tmp}/${i}.err`).trim().slice(-300) || read(`${tmp}/${i}.out`).trim().slice(-300)}`)
      return rows
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
/** `beiming-raea ask` on one file (or a stretch of it): run as a child, so several hear at once */
function askClef(dir: string, file: string, says: string[], from?: string, to?: string): Promise<Answer[]> {
  const args = askArgs(file, says, from, to)
  // where there's no async spawn (beiming-raea's runtime), one at a time (clefVerdict asks them all at once: askClefMany)
  if (!asyncSpawn()) {
    const r = cp.spawnSync(BEIMING_RAEA, args, { cwd: dir, encoding: "utf8" }) as { stdout?: string; stderr?: string; error?: Error }
    if (r.error) return Promise.reject(new Error(`couldn't run beiming-raea ask: ${r.error.message}`))
    const rows = rowsOf(String(r.stdout ?? ""))
    if (rows.length !== says.length) return Promise.reject(new Error(`beiming-raea ask answered ${rows.length} of ${says.length} about ${file}: ${String(r.stderr ?? "").trim().slice(-300) || String(r.stdout ?? "").trim().slice(-300)}`))
    return Promise.resolve(rows)
  }
  return new Promise((ok, no) => {
    const c = cp.spawn(BEIMING_RAEA, args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] })
    let out = "", err = ""
    c.stdout.setEncoding("utf8").on("data", (t: string) => (out += t))
    c.stderr.setEncoding("utf8").on("data", (t: string) => (err = (err + t).slice(-4000)))
    c.on("error", (e) => no(new Error(`couldn't run beiming-raea ask: ${e.message}`)))
    c.on("close", () => {
      const rows = rowsOf(out)
      if (rows.length !== says.length) return no(new Error(`beiming-raea ask answered ${rows.length} of ${says.length} about ${file}: ${err.trim().slice(-300) || out.trim().slice(-300)}`))
      ok(rows)
    })
  })
}

/** the goal's `says` rules judged (`beiming-raea goal check` asks this itself; `beiming-raea goal judge` too): each where it's judged
 *  (criticUrl above), its verdict kept at review/judge/NAME.json, stamped with when it was asked (so work changed while
 *  it judged counts as changed after) */
export async function judge(g: Contract, dir: string, o: { ask?: typeof askClef; agent?: (cwd: string, prompt: string) => Promise<string> } = {}): Promise<Verdict> {
  const all = saysOf(g)
  if (!all.length) throw new Error(`goal ${nameOf(g)} has no \`says\` rules; its \`run\` and \`file\` rules are held by beiming-raea goal check`)
  const asked = Math.floor(Date.now() / 1000)
  const watched = all.filter((r) => piecesOf(r, dir).length > 0)
  const read = all.filter((r) => !watched.includes(r))
  // what's watched and heard, and what's read, at once: neither waits on the other
  const [heard, said] = await Promise.all([
    watched.length ? clefVerdict(g, dir, o.ask ?? askClef, watched) : Promise.resolve({} as Verdict["rules"]),
    read.length ? (o.agent ?? askAgent)(dir, prompt(g, dir, read)) : Promise.resolve(null),
  ])
  const rules: Verdict["rules"] = { ...heard }
  if (said !== null) {
    const v = lastVerdict(said)
    if (!v) throw new Error(`the critic gave no verdict: ${said.slice(-300).trim()}`)
    for (const r of read) rules[r.id] = v.rules?.[r.id] ?? { pass: false, why: "the critic didn't answer this rule" }
  }
  return keep(g, dir, { at: asked, by: [watched.length ? "clef" : "", read.length ? "agent" : ""].filter(Boolean).join("+"), goal: g.aim ?? nameOf(g), rules })
}
/** a fresh session of this project's own agent, through the host that started it (BEIMING_RAEA_JUDGE_URL): what it says */
async function askAgent(cwd: string, p: string): Promise<string> {
  const url = criticUrl()
  if (!url) throw new Error(NO_CRITIC)
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${process.env.BEIMING_RAEA_JUDGE_TOKEN ?? ""}` }, body: JSON.stringify({ cwd, prompt: p }), signal: AbortSignal.timeout(15 * 60_000) })
  const j = (await r.json().catch(() => ({}))) as { text?: string; error?: string }
  if (!r.ok || typeof j.text !== "string") throw new Error(j.error ?? `the critic answered ${r.status}`)
  return j.text
}
function keep(g: Contract, dir: string, out: Verdict): Verdict {
  const file = path.join(dir, verdictPath(g))
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`)
  return out
}

export const hasVerdict = (dir: string, g: Contract) => existsSync(path.join(dir, verdictPath(g)))
