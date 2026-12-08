// A GPU job's media by hash (docs/cloud-render.feature CR23), on the box's side. When the project is a beiming-raea repo (its
// .lfsconfig points at beiming-raea's LFS) and this box is signed in (BEIMING_RAEA_AGENT_KEY, an agent key with the repos scope, or
// BEIMING_RAEA_TOKEN), its media doesn't go to the farm in the tar:
//   inputs   each LFS file whose copy here is its committed one (or still a pointer) goes by its object id, with a
//            download URL beiming-raea's LFS signs for it; the farm fetches it from R2 itself (farm_media.py). A media file
//            changed here and not pushed goes in the tar as before.
//   outputs  the job's media stays on the farm; beiming-raea's LFS signs an upload URL for each, the farm PUTs it to R2, the
//            upload is verified (so it counts in the account's storage), and here it becomes a pointer file, so its
//            bytes never pass through this box. `git lfs pull PATH` brings one here when something wants it.

import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import type { Media } from "../src/index.ts"

const LFS = "application/vnd.git-lfs+json"
const POINTER = "version https://git-lfs.github.com/spec/v1"

interface Action {
  href: string
  header?: Record<string, string>
}
interface BatchObject {
  oid: string
  size: number
  actions?: { download?: Action; upload?: Action; verify?: Action }
  error?: { code: number; message: string }
}

export interface Lfs {
  url: string
  token: string
}

/** The project's beiming-raea LFS and this box's sign-in, or why its media goes in the tar. */
export function lfsOf(root: string): Lfs | string {
  if (process.env.BEIMING_RAEA_CLOUD_GPU_MEDIA === "0") return "BEIMING_RAEA_CLOUD_GPU_MEDIA=0"
  const token = process.env.BEIMING_RAEA_AGENT_KEY ?? process.env.BEIMING_RAEA_TOKEN
  if (!token) return "no beiming-raea sign-in here (BEIMING_RAEA_AGENT_KEY)"
  const cfg = path.join(root, ".lfsconfig")
  if (!existsSync(cfg)) return "the project has no .lfsconfig"
  const url = spawnSync("git", ["config", "-f", cfg, "--get", "lfs.url"], { encoding: "utf8" }).stdout.trim()
  if (!url) return "the project's .lfsconfig names no LFS"
  if (spawnSync("git", ["lfs", "version"]).status !== 0) return "git-lfs isn't here"
  return { url, token }
}

async function batch(lfs: Lfs, operation: "download" | "upload", objects: { oid: string; size: number }[]): Promise<BatchObject[]> {
  if (!objects.length) return []
  const r = await fetch(`${lfs.url}/objects/batch`, {
    method: "POST",
    headers: { authorization: `Bearer ${lfs.token}`, accept: LFS, "content-type": LFS },
    body: JSON.stringify({ operation, transfers: ["basic"], objects }),
  })
  if (!r.ok) throw new Error(`beiming-raea's LFS answered ${r.status} for a ${operation}: ${(await r.text()).slice(0, 200)}`)
  return ((await r.json()) as { objects: BatchObject[] }).objects
}

function sha256(file: string): Promise<string> {
  return new Promise((ok, fail) => {
    const h = createHash("sha256")
    createReadStream(file).on("data", (b) => h.update(b)).on("end", () => ok(h.digest("hex"))).on("error", fail)
  })
}

const isPointer = (file: string) => {
  try {
    return readFileSync(file).subarray(0, POINTER.length).toString() === POINTER
  } catch {
    return false
  }
}

/** tar --exclude patterns (./out/*, ./.git) as a test of a path in the project, the way tar applies them: its
 *  wildcards cross /, and a folder left out takes its files with it */
export function excluded(patterns: string[]): (p: string) => boolean {
  const res = patterns.map((e) => new RegExp("^" + e.replace(/^\.\//, "").replace(/[.+^${}()|\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$"))
  return (p) => {
    const parts = p.split("/")
    for (let i = 1; i <= parts.length; i++) if (res.some((r) => r.test(parts.slice(0, i).join("/")))) return true
    return false
  }
}

/** The project's media that can go by hash, each with its signed download URL: all but what `skip` leaves out (the
 *  tar's excludes, so an old render in out/ isn't fetched for a new one). */
export async function inputs(root: string, lfs: Lfs, skip: (p: string) => boolean = () => false): Promise<Media[]> {
  const ls = spawnSync("git", ["-C", root, "lfs", "ls-files", "--json"], { encoding: "utf8", maxBuffer: 64 << 20 })
  if (ls.status !== 0) return []
  const files = ((JSON.parse(ls.stdout || "{}") as { files?: { name: string; oid: string; size: number }[] }).files ?? [])
  const same: { path: string; oid: string; size: number }[] = []
  for (const f of files) {
    if (skip(f.name)) continue
    const p = path.join(root, f.name)
    if (!existsSync(p)) continue
    if (isPointer(p) || (await sha256(p)) === f.oid) same.push({ path: f.name, oid: f.oid, size: f.size })
  }
  const got = new Map((await batch(lfs, "download", same.map(({ oid, size }) => ({ oid, size })))).map((o) => [o.oid, o]))
  return same.flatMap((f) => {
    const d = got.get(f.oid)?.actions?.download
    return d ? [{ ...f, href: d.href, header: d.header ?? {} }] : []
  })
}

/** The job's media outputs with where in R2 each goes; `done` then verifies them and writes their pointers here. */
export async function outputs(root: string, lfs: Lfs, made: Media[]): Promise<{ send: Media[]; done: () => Promise<number> }> {
  const asked = new Map((await batch(lfs, "upload", made.map(({ oid, size }) => ({ oid, size })))).map((o) => [o.oid, o]))
  const send = made.map((m) => {
    const up = asked.get(m.oid)?.actions?.upload
    return up ? { ...m, href: up.href, header: up.header ?? {} } : m
  })
  const done = async () => {
    let bytes = 0
    for (const m of made) {
      const v = asked.get(m.oid)?.actions?.verify
      if (v) {
        const r = await fetch(v.href, { method: "POST", headers: { ...v.header, accept: LFS, "content-type": LFS }, body: JSON.stringify({ oid: m.oid, size: m.size }) })
        if (!r.ok) throw new Error(`beiming-raea's LFS didn't verify ${m.path}: ${r.status}`)
      }
      const p = path.join(root, m.path)
      mkdirSync(path.dirname(p), { recursive: true })
      writeFileSync(p, `${POINTER}\noid sha256:${m.oid}\nsize ${m.size}\n`)
      const attr = spawnSync("git", ["-C", root, "check-attr", "filter", "--", m.path], { encoding: "utf8" }).stdout
      if (!/: lfs$/m.test(attr)) spawnSync("git", ["-C", root, "lfs", "track", "--filename", m.path])
      bytes += m.size
    }
    // its objects are in R2, not in this clone's LFS store: a push sends the pointers and git-lfs leaves the rest
    if (made.length) spawnSync("git", ["-C", root, "config", "lfs.allowincompletepush", "true"])
    return bytes
  }
  return { send, done }
}

// what goes by hash when the project isn't in beiming-raea's LFS (farmInputs): media by type, and anything large, as the farm's
// farm_media.py MEDIA and LARGE judge it; a file under SMALL stays in the tar, where it costs less than a lookup
const MEDIA = new Set(
  "mp4 mov m4v webm mkv avi mxf mp3 wav aiff aif flac m4a ogg opus caf png jpg jpeg heic heif webp gif tif tiff exr hdr psd blend glb gltf fbx obj usd usdz abc ply splat spz ktx2 ttf otf woff woff2 zip tar gz zst safetensors onnx bin npz npy pdf".split(" "),
)
const LARGE = 4 << 20
const SMALL = 256 << 10

/** the farm's cache of media (farm.py POST /v1/blobs/have, PUT /v1/blobs/OID), over its own token */
export interface FarmBlobs {
  /** which of these it holds; null when this farm has no cache (an older one): the media goes in the tar */
  have(objects: { oid: string; size: number }[]): Promise<Set<string> | null>
  put(file: string, oid: string, size: number): Promise<void>
}

export function farmBlobs(url: string, token: string): FarmBlobs {
  const auth = { authorization: `Bearer ${token}` }
  return {
    async have(objects) {
      const r = await fetch(`${url}/v1/blobs/have`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ objects }) })
      if (r.status === 404) return null
      if (!r.ok) throw new Error(`the farm's media cache answered ${r.status}: ${(await r.text()).slice(0, 200)}`)
      return new Set(((await r.json()) as { have: string[] }).have)
    },
    async put(file, oid, size) {
      // streamed from the disk: a file is never held in memory (a project's interviews are gigabytes)
      const body = Readable.toWeb(createReadStream(file)) as unknown as ReadableStream
      const r = await fetch(`${url}/v1/blobs/${oid}?size=${size}`, { method: "PUT", headers: { ...auth, "content-type": "application/octet-stream", "content-length": String(size) }, body, duplex: "half" } as RequestInit)
      if (!r.ok) throw new Error(`the farm didn't keep ${path.basename(file)}: ${r.status} ${(await r.text()).slice(0, 200)}`)
    },
  }
}

/** each file's hash, kept by the file itself (its device and inode) with its size and time, so a project's footage is
 *  hashed once, not on every render, nor again in a new thread's folder that links the same files (11-25: StreetTalk's
 *  restart hard-linked its 1.9 GB of interviews into a new folder, and they were hashed again) */
function hashes(file: string) {
  let known: Record<string, { size: number; mtime: number; oid: string }> = {}
  try {
    known = JSON.parse(readFileSync(file, "utf8"))
  } catch {}
  let changed = false
  return {
    async of(p: string, id: string, size: number, mtime: number): Promise<string> {
      const k = known[id]
      if (k && k.size === size && k.mtime === mtime) return k.oid
      const oid = await sha256(p)
      known[id] = { size, mtime, oid }
      changed = true
      return oid
    },
    save() {
      if (!changed) return
      mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}`
      writeFileSync(tmp, JSON.stringify(known))
      renameSync(tmp, file)
    },
  }
}

/** A project's media when it isn't in beiming-raea's LFS (11-25): each media or large file by its hash, sent once into the
 *  farm's cache and named in the job's manifest with no href, so a render's tar holds the code and not the footage
 *  (StreetTalk's 1.9 GB of interviews went in every render's tar, even one frame's). null when the farm has no cache.
 *  `skip`: the tar's excludes. Links are left to the tar, as before. */
export async function farmInputs(root: string, farm: FarmBlobs, skip: (p: string) => boolean = () => false, said: (s: string) => void = () => {}, store = path.join(os.homedir(), ".cache", "beiming-raea-offload", "hashes.json")): Promise<{ media: Media[]; sent: number } | null> {
  const found: { path: string; abs: string; id: string; size: number; mtime: number }[] = []
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name)
      const rel = path.relative(root, abs).split(path.sep).join("/")
      if (skip(rel)) continue
      if (e.isDirectory()) walk(abs)
      else if (e.isFile()) {
        const st = statSync(abs)
        const ext = e.name.includes(".") ? e.name.split(".").pop()!.toLowerCase() : ""
        if (st.size >= LARGE || (st.size >= SMALL && MEDIA.has(ext))) found.push({ path: rel, abs, id: `${st.dev}:${st.ino}`, size: st.size, mtime: st.mtimeMs })
      }
    }
  }
  walk(root)
  if (!found.length) return { media: [], sent: 0 }
  const h = hashes(store)
  const media: (Media & { abs: string })[] = []
  for (const f of found) media.push({ path: f.path, oid: await h.of(f.abs, f.id, f.size, f.mtime), size: f.size, abs: f.abs })
  h.save()
  const have = await farm.have(media.map(({ oid, size }) => ({ oid, size })))
  if (!have) return null
  let sent = 0
  const todo = media.filter((m, i) => !have.has(m.oid) && media.findIndex((x) => x.oid === m.oid) === i)
  if (todo.length) said(`sending ${todo.length} media files (${(todo.reduce((n, m) => n + m.size, 0) / 1e6).toFixed(1)} MB) to the farm's cache, once`)
  // four at a time: one by one, 50 takes took minutes on a box whose uplink sits mostly idle
  let next = 0
  const one = async () => {
    for (let i = next++; i < todo.length; i = next++) {
      await farm.put(todo[i].abs, todo[i].oid, todo[i].size)
      sent += todo[i].size
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, todo.length) }, one))
  return { media: media.map(({ abs: _, ...m }) => m), sent }
}

/** the project's video and audio that no source file names, which a render doesn't need: neither sent to the farm nor
 *  packed. 12-03: footage/originals/ (the full-size takes, several GB) went to the farm on the first render of every
 *  StreetTalk run, a still included, and the render ran past its 5 minutes. A file is named by its path, its file name,
 *  or its stem with its folder's name ("originals/" + `${id}.mov`). When no source names any, all of it is used, as
 *  before; BEIMING_RAEA_CLOUD_GPU_ALL_MEDIA=1 sends it all regardless */
export function unusedMedia(root: string, skip: (p: string) => boolean = () => false): string[] {
  if (process.env.BEIMING_RAEA_CLOUD_GPU_ALL_MEDIA === "1") return []
  const AV = new Set(["mp4", "mov", "m4v", "webm", "mkv", "mxf", "avi", "wav", "mp3", "m4a", "aac", "flac", "ogg"])
  const SRC = new Set(["tsx", "ts", "jsx", "js", "mjs", "json", "css"])
  // folders of what's made for the agent or by a render, not what a composition reads from (footage/index.json lists
  // every take)
  const NOT_SOURCE = new Set(["footage", "brief_docs", "review", "out", "node_modules", "previews"])
  const av: string[] = []
  let text = ""
  const walk = (dir: string, source: boolean) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name)
      const rel = path.relative(root, abs).split(path.sep).join("/")
      if (skip(rel) || e.name === ".git" || e.name.startsWith(".beiming-raea-cloud")) continue
      const ext = e.name.includes(".") ? e.name.split(".").pop()!.toLowerCase() : ""
      if (e.isDirectory()) walk(abs, source && !(dir === root && NOT_SOURCE.has(e.name)))
      else if (e.isFile() && AV.has(ext)) av.push(rel)
      else if (e.isFile() && source && SRC.has(ext) && statSync(abs).size < 2 << 20) text += readFileSync(abs, "utf8") + "\n"
    }
  }
  walk(root, true)
  const named = (rel: string) => {
    const name = rel.split("/").pop()!
    const stem = name.replace(/\.[^.]+$/, "")
    const folder = rel.includes("/") ? rel.split("/").slice(-2, -1)[0] + "/" : ""
    return text.includes(rel) || text.includes(name) || (stem.length >= 3 && text.includes(stem) && (!folder || text.includes(folder)))
  }
  const used = av.filter(named)
  return used.length ? av.filter((f) => !used.includes(f)) : []
}

/** tar's exclude-from lines for paths that go by hash: each matched as written (glob characters escaped) */
export const excludes = (media: Media[]) => media.map((m) => "./" + m.path.replace(/[\\*?[\]]/g, (c) => "\\" + c)).join("\n") + "\n"

/** A farm render's manifest with its sound clips named as this machine has them (12-03). Media that went by hash is a
 *  link on the farm to its cache, so the farm's manifest names each take by the cache's file (.../blobs/OID): beiming-raea goal
 *  check's sound pack found none of them here and checked no edit point of any farm render, so words cut off at a
 *  clip's end passed every check (StreetTalk's Elfster: "really goo-", "ever sin-"). Each such source becomes the path
 *  the take has in the project; anything else is left as it is. The count of clips renamed. */
export function localSources(manifest: { sounds?: { clips?: { src: string }[] } }, media: Pick<Media, "path" | "oid">[], root: string): number {
  const byOid = new Map(media.map((m) => [m.oid, m.path]))
  let n = 0
  for (const c of manifest.sounds?.clips ?? []) {
    const oid = /(?:^|\/)(?:blobs\/)?([0-9a-f]{64})$/.exec(c.src)?.[1]
    const p = oid ? byOid.get(oid) : undefined
    if (p) {
      c.src = path.join(root, p)
      n++
    }
  }
  return n
}
