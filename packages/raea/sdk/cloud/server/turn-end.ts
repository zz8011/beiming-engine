// A turn's end, read off the agent's own records and said along its socket as a `_beiming_raea/turn_end` notification, so beiming-raea
// cloud closes the turn in seconds whether or not the agent answers its session/prompt (12-01: Gemini wrote its delivery
// message and never answered; the run stayed open 45 minutes, until the idle agent was ended here, and was then read
// as cut off and started again. Shane: "should not be more than a couple seconds to detect a stall").
//
// Antigravity keeps a transcript of each session, a JSON line a step. A model step that finished and called no tool is
// the end of its turn only when nothing it started still runs: it ends a step the same way to wait on a render it left
// in the background (123 of 131 such steps in one run), and is woken when that finishes. So both are read:
// the transcript's last line, and the processes that are the agent's own.
import { closeSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"

/** the step a transcript line ends a turn at, and when it was made (ms); null for any other line */
export function turnEndOf(line: string): { step: number; at: number } | null {
  let m: any
  try {
    m = JSON.parse(line)
  } catch {
    return null
  }
  if (!m || m.type !== "PLANNER_RESPONSE" || m.status !== "DONE" || m.source !== "MODEL") return null
  if (Array.isArray(m.tool_calls) && m.tool_calls.length) return null
  const at = Date.parse(m.created_at ?? "")
  return typeof m.step_index === "number" && Number.isFinite(at) ? { step: m.step_index, at } : null
}

/** a file's last whole line */
export function lastLine(file: string, most = 1 << 20): string {
  const size = statSync(file).size
  const n = Math.min(size, most)
  const b = Buffer.alloc(n)
  const fd = openSync(file, "r")
  try {
    readSync(fd, b, 0, n, size - n)
  } finally {
    closeSync(fd)
  }
  const lines = b.toString("utf8").split("\n").filter(Boolean)
  return lines.at(-1) ?? ""
}

/** a session's transcript under an Antigravity home (GEMINI_HOME): its folder is named by the ACP session's id */
export function transcriptOf(geminiHome: string, session: string): string | null {
  // an id is a name, never a path
  if (!/^[A-Za-z0-9_-]+$/.test(session)) return null
  return path.join(geminiHome, "antigravity-acp", "brain", session, ".system_generated", "logs", "transcript.jsonl")
}

/** the session an ACP message names: a caller's session/prompt or session/load, or the agent's answer to session/new */
export function sessionIn(line: string): string | null {
  // cheap first: most lines (text deltas, tool updates) are the session's own and name it too, which is as good
  if (!line.includes('"sessionId"')) return null
  try {
    const m = JSON.parse(line)
    const id = m?.params?.sessionId ?? m?.result?.sessionId
    return typeof id === "string" && id ? id : null
  } catch {
    return null
  }
}

/** What an agent has running that isn't the agent itself: every process in its session (it's started detached, so
 *  the session is its own), descended from it, or working under `work` (a job started with a session of its own),
 *  but for the agent's own programs (under `agentDir`) and beiming-raea cloud's (their command names .beiming-raea-cloud). Linux /proc. */
export function jobsOf(pid: number, agentDir: string, work: string, proc = "/proc"): number[] {
  const all: { pid: number; ppid: number; sid: number }[] = []
  let names: string[] = []
  try {
    names = readdirSync(proc)
  } catch {
    return []
  }
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue
    try {
      // "pid (comm) state ppid pgrp session ...": comm may hold spaces and brackets, so read from its last ")"
      const st = readFileSync(path.join(proc, n, "stat"), "utf8")
      const f = st.slice(st.lastIndexOf(")") + 2).split(" ")
      all.push({ pid: Number(n), ppid: Number(f[1]), sid: Number(f[3]) })
    } catch {}
  }
  const kids = new Set<number>([pid])
  for (let grew = true; grew; ) {
    grew = false
    for (const p of all) if (!kids.has(p.pid) && kids.has(p.ppid)) (kids.add(p.pid), (grew = true))
  }
  const link = (n: number, what: string) => {
    try {
      return readlinkSync(path.join(proc, String(n), what))
    } catch {
      return ""
    }
  }
  const cmd = (n: number) => {
    try {
      return readFileSync(path.join(proc, String(n), "cmdline"), "utf8").replace(/\0/g, " ")
    } catch {
      return ""
    }
  }
  return all
    .filter((p) => p.pid !== pid && p.pid !== process.pid)
    .filter((p) => p.sid === pid || kids.has(p.pid) || (link(p.pid, "cwd") + "/").startsWith(work.replace(/\/?$/, "/")))
    .filter((p) => !link(p.pid, "exe").startsWith(agentDir) && !cmd(p.pid).includes(".beiming-raea-cloud"))
    .map((p) => p.pid)
}

/** Claude Code's own word that its turn ended: a Stop hook in the agent's settings (CLAUDE_CONFIG_DIR/settings.json)
 *  that touches a file here. Other settings and hooks already there are kept. Returns the file. */
export function claudeStopHook(configDir: string): string {
  const mark = path.join(configDir, ".beiming-raea-turn-end")
  const file = path.join(configDir, "settings.json")
  let settings: any = {}
  try {
    settings = JSON.parse(readFileSync(file, "utf8"))
  } catch {}
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) settings = {}
  const command = `touch '${mark.replace(/'/g, "'\\''")}'`
  const hooks = (settings.hooks ??= {})
  const stop: any[] = Array.isArray(hooks.Stop) ? hooks.Stop : (hooks.Stop = [])
  if (!stop.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h: any) => h?.command === command))) {
    stop.push({ hooks: [{ type: "command", command }] })
    writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`)
  }
  return mark
}

/** when a Stop hook's file was last touched, as a turn's end; null before the first */
export function markedEnd(mark: string): { step: number; at: number } | null {
  try {
    const at = statSync(mark).mtimeMs
    return { step: at, at }
  } catch {
    return null
  }
}

/** Calls `said` once for each turn's end that `ended` reads (an agent's own record of it) after `told()` (when the
 *  agent was last sent anything: an end from before its newest prompt isn't this turn's), once `busy()` has been
 *  false two looks running. Returns its stop. */
export function watchEnd(ended: () => { step: number; at: number } | null, by: string, told: () => number, said: (by: string) => void, busy: () => boolean = () => false, everyMs = 1000): () => void {
  let seen = -1
  let idle = 0
  const t = setInterval(() => {
    try {
      const end = ended()
      // a second's slack: a transcript's times are whole seconds
      if (!end || end.step === seen || end.at < told() - 1000 || busy()) return void (idle = 0)
      if (++idle < 2) return
      seen = end.step
      said(`${by}, and nothing of its own running`)
    } catch {}
  }, everyMs)
  t.unref?.()
  return () => clearInterval(t)
}

/** watchEnd on an Antigravity agent's transcript: the one of `session()`, the ACP session this socket is on. Agents
 *  on one sign-in share a home, so the home's newest transcript is whichever of them wrote last: read that way
 *  (12-01), one chat's last message ended every other turn running beside it with nothing said (12-02: three of ten
 *  chats run two at a time). With no session known yet, nothing is said. */
export function watchTurnEnd(geminiHome: string, session: () => string | null, told: () => number, said: (by: string) => void, busy: () => boolean = () => false, everyMs = 1000): () => void {
  const ended = () => {
    const id = session()
    const file = id ? transcriptOf(geminiHome, id) : null
    if (!file) return null
    try {
      return turnEndOf(lastLine(file))
    } catch {
      return null
    }
  }
  return watchEnd(ended, "its transcript", told, said, busy, everyMs)
}
