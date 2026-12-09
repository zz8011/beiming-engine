// An agent socket kept alive, and ended when its caller is gone (the /v1/acp socket, main.ts).
// A message every 20 s, so the socket is never idle: between beiming-raea cloud and the box it's closed after about two minutes
// without traffic, and an agent waiting on a long render sends nothing (11-25: five of StreetTalk's seven "socket
// closed" ends came 114-125 s into a silence). beiming-raea cloud skips notifications it doesn't know; the agent never sees it.
// And a ping with it: a caller that answers none for CALLER_GONE_MS is gone though its half of the socket stayed open
// (an API restart), and the socket is ended, which stops its agent (12-03: a stopped project's Gemini, busy, so never
// idle, went on an hour running goal checks on beiming-raea-5).
import type { WebSocket } from "ws"

export const CALLER_GONE_MS = 3 * 60_000
const EVERY_MS = 20_000

/** the keepalive's timer: clear it when the socket closes */
export function keepAlive(ws: WebSocket, who: string, goneMs = CALLER_GONE_MS, everyMs = EVERY_MS): ReturnType<typeof setInterval> {
  let pong = Date.now()
  ws.on("pong", () => (pong = Date.now()))
  return setInterval(() => {
    if (ws.readyState !== ws.OPEN) return
    if (Date.now() - pong > goneMs) {
      process.stderr.write(`beiming-raea-cloud: ${who}'s caller answered no ping in ${Math.round(goneMs / 1000)} s: ended\n`)
      ws.terminate()
      return
    }
    ws.send('{"jsonrpc":"2.0","method":"_beiming_raea/keepalive"}')
    ws.ping()
  }, everyMs)
}
