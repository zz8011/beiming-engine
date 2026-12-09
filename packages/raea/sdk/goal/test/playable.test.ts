// The playable goal (docs/playables.feature PA19): its deliverables are each network's page, the preview and the
// export's manifest; the playable pack reads the manifest for both orientations, the 5 MB cap and a fresh export.
import { expect, test } from "bun:test"
import { goalCheck } from "../src/run.ts"
import { deliverables } from "../src/packs/playable.ts"
import { project, put, touch } from "./project.ts"

const goal = (playable: object) => ({ kind: "playable", aim: "a runner for a running brand", playable })
const comp = (id: string, width: number, height: number) => ({ id, width, height, fps: 30, frames: 900 })
const manifest = (compositions: object[], pages: { network: string; bytes: number }[]) =>
  JSON.stringify({ name: "runner", game: "runner.tsx", orientation: "both", kinds: [], compositions, pages: pages.map((p) => ({ ...p, file: `runner-${p.network}.html` })), cap: 5 * 1024 * 1024 })

test("its deliverables are each network's page, the preview and the manifest", () => {
  expect(deliverables({ game: "runner.tsx", networks: ["applovin", "tiktok"], video: true })).toEqual([
    "out/playable/runner-applovin.html", "out/playable/runner-tiktok.zip", "out/playable/runner-preview.html", "out/playable/runner.playable.json", "out/cuts/runner_9x16.mp4",
  ])
})

test("a game with one orientation, a page over the cap and a stale export are each found", async () => {
  const d = project(goal({ game: "runner.tsx", networks: ["applovin"] }))
  put(d, "out/playable/runner.playable.json", manifest([comp("portrait", 1080, 1920)], [{ network: "applovin", bytes: 6 * 1024 * 1024 }, { network: "preview", bytes: 1000 }]))
  touch(put(d, "runner.tsx", "export {}"), 60)
  const said = (await goalCheck({ cwd: d, at: "done" })).findings.filter((x) => x.check === "playable").map((x) => x.says)
  expect(said.some((s) => s.includes("no landscape composition"))).toBe(true)
  expect(said.some((s) => s.includes("over the 5120 KB cap"))).toBe(true)
  expect(said.some((s) => s.includes("changed after its last export"))).toBe(true)
})

test("an export in both orientations under the cap passes", async () => {
  const d = project(goal({ game: "runner.tsx", networks: ["applovin"] }))
  touch(put(d, "runner.tsx", "export {}"), -60)
  put(d, "out/playable/runner.playable.json", manifest([comp("portrait", 1080, 1920), comp("landscape", 1920, 1080)], [{ network: "applovin", bytes: 1000 }, { network: "preview", bytes: 1000 }]))
  const f = (await goalCheck({ cwd: d, at: "done" })).findings
  expect(f.filter((x) => x.check === "playable")).toEqual([])
  // the pages themselves still have to be there
  expect(f.filter((x) => x.check === "deliverables").map((x) => x.says)).toContain("missing: out/playable/runner-applovin.html")
})

test("no export yet says how to make one", async () => {
  const d = project(goal({ game: "runner.tsx", orientation: "portrait" }))
  const said = (await goalCheck({ cwd: d, at: "done" })).findings.filter((x) => x.check === "playable").map((x) => x.says)
  expect(said[0]).toContain("beiming-raea playable runner.tsx -o out/playable --orientation portrait")
})
