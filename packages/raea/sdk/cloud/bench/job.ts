// One farm job, measured (docs/cloud-render.feature CR27): a folder sent the way a CPU box sends one, its log timed
// from the submit, and what the farm said about it read back as numbers. BEIMING_RAEA_CLOUD_GPU_URL and BEIMING_RAEA_CLOUD_GPU_TOKEN
// name the farm (~/.config/beiming-raea-cloud/farm.env), so the same job runs on the live farm and on a test deploy of it:
//
//   node bench/job.ts DIR OUT.json [--gpus N] [--keep FILE] -- render film.tsx --composition cut -o out/film.mp4
//
// OUT.json: wall (s from the submit to the video here, on disk), sent and back (bytes), frames, w, h, frame_ms and
// start_s (the farm's timed first run), runs ([{frames, kind, s}]), join_s, billed_usd, up_s (its containers' life
// in all), cores and peak_gb (the busiest run's), first_s (when the first run of frames had landed), exit.
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { BeimingRaeaCloud } from "../src/index.ts"

/** What a farm job's log says, as numbers: `lines` are [seconds from the submit, the line]. */
export function read(lines: [number, string][]) {
  const o: Record<string, unknown> = { runs: [] as { frames: number; kind: string; s: number; at: number }[] }
  const num = (s: string) => Number(s)
  for (const [at, l] of lines) {
    let m: RegExpMatchArray | null
    if ((m = l.match(/(\d+) frames at (\d+)x(\d+), ([\d.]+) fps; frame 0 on a (\S+) in ([\d.]+) s/))) Object.assign(o, { frames: num(m[1]), w: num(m[2]), h: num(m[3]), fps: num(m[4]), kind: m[5], probe_s: num(m[6]) })
    else if ((m = l.match(/([\d.]+) ms a frame, ([\d.]+) s to start; (\d+) frames left on (\d+) (\S+?)s?(?: with no GPU \(no 3D in it\))?(?: in (\d+) parts)?, about \$([\d.]+)/))) Object.assign(o, { frame_ms: num(m[1]), start_s: num(m[2]), gpus: num(m[4]), parts: num(m[6] ?? m[4]), estimate_usd: num(m[7]) })
    else if ((m = l.match(/(\d+) frames on a (\S+) in ([\d.]+) s/))) (o.runs as object[]).push({ frames: num(m[1]), kind: m[2], s: num(m[3]), at })
    else if ((m = l.match(/joined .* in ([\d.]+) s/))) Object.assign(o, { join_s: num(m[1]), joined_at: at })
    else if ((m = l.match(/billed about \$([\d.]+): (\d+) GPU(?: and (\d+) CPU)? containers up ([\d.]+) s in all(?:; at most ([\d.]+) of (\d+) cores busy and ([\d.]+) of (\d+) GB)?/)))
      Object.assign(o, { billed_usd: num(m[1]), containers: num(m[2]), cpu_containers: m[3] ? num(m[3]) : 0, up_s: num(m[4]), cores: m[5] ? num(m[5]) : undefined, reserved_cores: m[6] ? num(m[6]) : undefined, peak_gb: m[7] ? num(m[7]) : undefined, reserved_gb: m[8] ? num(m[8]) : undefined })
    else if ((m = l.match(/(\d+) runs kept from an earlier render hold (\d+) of (\d+) frames/))) Object.assign(o, { kept_runs: num(m[1]), kept_frames: num(m[2]) })
    else if (l.includes("nothing to draw: every frame is in a run kept")) o.all_kept = true
    else if ((m = l.match(/its frames' keys read in ([\d.]+) s/))) Object.assign(o, { keys_s: num(m[1]) })
    else if ((m = l.match(/first picture at (\S+)/))) Object.assign(o, { first_picture: m[1], first_picture_at: at })
  }
  const runs = o.runs as { at: number }[]
  if (runs.length) o.first_s = runs[0].at
  return o
}

/** The job as a box sends it: server/offload.ts in DIR (its media by hash through the farm's cache, the manifest it
 *  asks for), the box's own check after it left out. Resolves with the timed lines and the exit code. */
function offload(dir: string, args: string[], gpus: string | undefined, cpus: string | undefined, kept: string | undefined, said: (at: number, l: string) => void): Promise<number> {
  const here = path.dirname(new URL(import.meta.url).pathname)
  const t0 = performance.now()
  const env = { ...process.env, BEIMING_RAEA_REAL: "/usr/bin/true", ...(gpus ? { BEIMING_RAEA_CLOUD_GPUS: gpus } : {}), ...(cpus ? { BEIMING_RAEA_CLOUD_CPUS: cpus } : {}), ...(kept === "0" ? { BEIMING_RAEA_CLOUD_KEPT: "0" } : {}) }
  const child = spawn(process.execPath, [path.join(here, "..", "server", "offload.ts"), ...args], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] })
  let rest = ""
  const eat = (b: Buffer) => {
    const parts = (rest + b.toString()).split("\n")
    rest = parts.pop() ?? ""
    for (const l of parts) if (l.trim()) said((performance.now() - t0) / 1000, l)
  }
  child.stdout.on("data", eat)
  child.stderr.on("data", eat)
  return new Promise((done) => child.on("close", (code) => done(code ?? 1)))
}

async function main() {
  const argv = process.argv.slice(2)
  const cut = argv.indexOf("--")
  if (cut < 2) throw new Error("usage: node bench/job.ts DIR OUT.json [--gpus N] [--cpus N] [--kept 0] [--keep FILE] [--offload] -- ARGS")
  const [dir, outJson, ...flags] = argv.slice(0, cut)
  const args = argv.slice(cut + 1)
  const flag = (n: string) => (flags.includes(n) ? flags[flags.indexOf(n) + 1] : undefined)
  const url = process.env.BEIMING_RAEA_CLOUD_GPU_URL
  const token = process.env.BEIMING_RAEA_CLOUD_GPU_TOKEN
  if (!url || !token) throw new Error("set BEIMING_RAEA_CLOUD_GPU_URL and BEIMING_RAEA_CLOUD_GPU_TOKEN (the farm's)")
  if (flags.includes("--offload")) {
    const lines: [number, string][] = []
    const t0 = performance.now()
    const exit = await offload(dir, args, flag("--gpus"), flag("--cpus"), flag("--kept"), (at, l) => {
      lines.push([at, l])
      console.log(`${at.toFixed(1).padStart(6)} s  ${l}`)
    })
    const wall = (performance.now() - t0) / 1000
    const o = args.indexOf("-o")
    const video = o >= 0 ? path.resolve(dir, args[o + 1]) : ""
    const size = video && existsSync(video) ? statSync(video).size : 0
    const sentMb = lines.map(([, l]) => l.match(/\(([\d.]+) MB\) sent/)).find(Boolean)
    const res = { args, farm: new URL(url).host, via: "offload", exit, wall: Number(wall.toFixed(1)), sent: sentMb ? Math.round(Number(sentMb[1]) * 1e6) : undefined, ...read(lines), bytes: size, log: lines.map(([t, l]) => `${t.toFixed(1)} ${l}`) }
    writeFileSync(outJson, JSON.stringify(res, null, 2))
    console.log(`${wall.toFixed(1).padStart(6)} s  exit ${exit}; ${JSON.stringify({ ...res, log: undefined, args: undefined })}`)
    const keep = flag("--keep")
    if (keep && size) spawnSync("cp", [video, keep])
    process.exitCode = exit
    return
  }
  const tmp = mkdtempSync(path.join(os.tmpdir(), "beiming-raea-farm-bench-"))
  try {
    const sent = path.join(tmp, "in.tgz")
    const pack = spawnSync("tar", ["-czf", sent, "--no-mac-metadata", "--exclude=./out", "--exclude=./.git", "-C", dir, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" }, encoding: "utf8" })
    if (pack.status) throw new Error(`the folder didn't pack: ${pack.stderr}`)
    const folder = new Uint8Array(readFileSync(sent))
    const cloud = new BeimingRaeaCloud({ url, token })
    const t0 = performance.now()
    const now = () => (performance.now() - t0) / 1000
    const lines: [number, string][] = []
    console.log(`${now().toFixed(1).padStart(6)} s  ${(folder.length / 1e6).toFixed(2)} MB to ${new URL(url).host}: beiming-raea ${args.join(" ")}`)
    const gpus = flag("--gpus")
    const { exit, files } = await cloud.job(args, folder, {
      as: "gz",
      farm: { ...(gpus ? { gpus: Number(gpus) } : {}), ...(flag("--cpus") ? { cpus: Number(flag("--cpus")) } : {}) },
      onOutput: (t) =>
        t.split("\n").filter(Boolean).forEach((l) => {
          lines.push([now(), l])
          console.log(`${now().toFixed(1).padStart(6)} s  ${l}`)
        }),
    })
    const back = path.join(tmp, "out.tgz")
    writeFileSync(back, files)
    spawnSync("tar", ["-xzf", back, "-C", tmp])
    const wall = now()
    const o = args.indexOf("-o")
    const video = o >= 0 ? path.join(tmp, args[o + 1]) : ""
    const probe = video ? spawnSync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v", "-show_entries", "stream=nb_read_frames,width,height:format=size", "-of", "json", video], { encoding: "utf8" }) : null
    let got: Record<string, unknown> = {}
    try {
      const j = JSON.parse(probe?.stdout || "{}")
      got = { got_frames: Number(j.streams?.[0]?.nb_read_frames), got_w: j.streams?.[0]?.width, got_h: j.streams?.[0]?.height, bytes: Number(j.format?.size) }
    } catch {}
    const res = { args, farm: new URL(url).host, exit, wall: Number(wall.toFixed(1)), sent: folder.length, back: files.length, ...read(lines), ...got, log: lines.map(([t, l]) => `${t.toFixed(1)} ${l}`) }
    writeFileSync(outJson, JSON.stringify(res, null, 2))
    console.log(`${wall.toFixed(1).padStart(6)} s  exit ${exit}; ${JSON.stringify({ ...res, log: undefined, args: undefined })}`)
    const keep = flag("--keep")
    if (keep && video) spawnSync("cp", [video, keep])
    process.exitCode = exit
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) await main()
