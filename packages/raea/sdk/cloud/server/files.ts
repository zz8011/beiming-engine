// GET and PUT /v1/files: a file of the work folder read or written, or a folder listed. Both ways stream: a body is
// never held in memory (12-03: a box's home folder, gigabytes, moved from a Sprite to a Fly Machine in one request).
import { createReadStream, createWriteStream, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import { pipeline } from "node:stream/promises"

type Json = (res: ServerResponse, v: unknown, status?: number) => unknown

export function files(req: IncomingMessage, res: ServerResponse, url: URL, o: { resolve: (p: string) => string; work: string; json: Json }) {
  const { json } = o
  const p = o.resolve(url.searchParams.get("path") ?? ".")
  if (req.method === "PUT") {
    // to disk as it comes, beside the file, then put in its place whole
    mkdirSync(path.dirname(p), { recursive: true })
    const part = `${p}.part-${process.pid}-${Date.now()}`
    return pipeline(req, createWriteStream(part)).then(
      () => {
        renameSync(part, p)
        json(res, { path: path.relative(o.work, p), bytes: statSync(p).size })
      },
      (e) => {
        rmSync(part, { force: true })
        if (!res.headersSent) json(res, { error: `the file didn't arrive whole: ${(e as Error).message}` }, 500)
      },
    )
  }
  let st
  try {
    st = statSync(p)
  } catch {
    return json(res, { error: `${url.searchParams.get("path")} doesn't exist` }, 404)
  }
  if (st.isDirectory()) return json(res, readdirSync(p, { withFileTypes: true }).map((d) => ({ name: d.name, dir: d.isDirectory(), bytes: d.isFile() ? statSync(path.join(p, d.name)).size : undefined })))
  res.writeHead(200, { "content-type": "application/octet-stream", "content-length": st.size })
  return pipeline(createReadStream(p), res).catch(() => res.destroy())
}
