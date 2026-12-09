// The critic a project's rules are judged by on this box (Shane, 12-03: "nothing should judge or check with another
// harness ... the context should never tell the agent to even have to decide what harness or model or provider"):
// a fresh session of the same agent the project runs on, with the same sign-in, asked one question and given nothing
// it could change. Each agent session started here (WS /v1/acp) gets BEIMING_RAEA_JUDGE_URL and BEIMING_RAEA_JUDGE_TOKEN in its
// environment; `beiming-raea goal judge` and `beiming-raea judge` in that agent's shell POST to it, and the critic runs as that agent.
//
//   POST /host/judge {cwd, prompt}   authorization: Bearer BEIMING_RAEA_JUDGE_TOKEN   ->   {text}
//
// The token is the session's: it names the agent and environment to start, and is forgotten when the session ends.
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import path from "node:path"

interface Critic {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  root: string
}

const critics = new Map<string, Critic>()

/** the environment an agent session adds so its shell can ask for a critic: the URL and the session's token */
export function register(c: Critic, port: number): { env: Record<string, string>; forget: () => void } {
  const token = randomBytes(24).toString("hex")
  critics.set(token, c)
  return { env: { BEIMING_RAEA_JUDGE_URL: `http://127.0.0.1:${port}/host/judge`, BEIMING_RAEA_JUDGE_TOKEN: token }, forget: () => critics.delete(token) }
}

/** the critic a token names, or null */
export const criticFor = (token: string | null | undefined): Critic | null => (token ? (critics.get(token) ?? null) : null)

/** a permission the critic asks for: what only reads is allowed once, anything else refused (it judges, it changes nothing) */
type Option = { optionId: string; kind: string }
export function answerPermission(p: { options: Option[]; toolCall?: { kind?: string } }): string {
  const reads = ["read", "search", "fetch", "think"].includes(String(p.toolCall?.kind ?? ""))
  const want = reads ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"]
  return (p.options.find((o) => want.includes(o.kind)) ?? p.options.find((o) => (reads ? o.kind.startsWith("allow") : o.kind.startsWith("reject"))) ?? p.options[0]).optionId
}

/** one question to a fresh session of the critic's agent in `cwd`: what it says back */
export function ask(c: Critic, cwd: string, prompt: string, timeoutMs = 10 * 60_000): Promise<string> {
  const dir = path.resolve(c.root, cwd)
  if (dir !== c.root && !dir.startsWith(c.root + path.sep)) return Promise.reject(new Error(`${cwd} isn't in the workspace`))
  return new Promise((done, fail) => {
    const child = spawn(c.command, c.args, { cwd: dir, env: c.env, stdio: ["pipe", "pipe", "pipe"], detached: true })
    let said = ""
    let err = ""
    let n = 0
    let finished = false
    const waiting = new Map<number, (m: { result?: unknown; error?: { message?: string } }) => void>()
    const stop = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM")
      } catch {}
    }
    const end = (e: Error | null) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      stop()
      e ? fail(e) : done(said)
    }
    const timer = setTimeout(() => end(new Error(`the critic said nothing final in ${Math.round(timeoutMs / 60_000)} min`)), timeoutMs)
    const send = (m: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`)
    const call = (method: string, params: object) =>
      new Promise<any>((ok, no) => {
        const id = ++n
        waiting.set(id, (m) => (m.error ? no(new Error(m.error.message ?? JSON.stringify(m.error))) : ok(m.result)))
        send({ id, method, params })
      })
    let buf = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      buf += chunk
      for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
        let m: any
        try {
          m = JSON.parse(buf.slice(0, i))
        } catch {
          continue
        }
        if (m.id != null && !m.method && waiting.has(m.id)) {
          const w = waiting.get(m.id)!
          waiting.delete(m.id)
          w(m)
        } else if (m.method === "session/update") {
          const u = m.params?.update
          if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") said += u.content.text ?? ""
        } else if (m.method === "session/request_permission") {
          send({ id: m.id, result: { outcome: { outcome: "selected", optionId: answerPermission(m.params) } } })
        } else if (m.id != null && m.method) {
          // a client method this critic doesn't offer (it reads with its own tools)
          send({ id: m.id, error: { code: -32601, message: `${m.method} isn't offered here` } })
        }
      }
    })
    child.stderr.setEncoding("utf8").on("data", (c: string) => (err = (err + c).slice(-4000)))
    child.on("error", (e) => end(new Error(`the critic didn't start: ${e.message}`)))
    child.on("exit", (code) => end(finished ? null : new Error(`the critic ended (${code}) before it answered: ${err.trim().slice(-300)}`)))
    ;(async () => {
      await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })
      const s = await call("session/new", { cwd: dir, mcpServers: [] })
      await call("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: prompt }] })
      end(null)
    })().catch((e) => end(e as Error))
  })
}
