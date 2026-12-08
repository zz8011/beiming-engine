// What a render leaves on the box (server/media.ts unusedMedia): video and audio no source file names. 12-03: every
// StreetTalk run's first render sent footage/originals/ (several GB) to the farm, a still included, and ran past its
// 5 minutes. Run: node test/unused-media.ts (prints ok, or FAIL and exits 1)
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { unusedMedia } from "../server/media.ts"

const fail = (m: string): never => {
  console.error(`FAIL ${m}`)
  process.exit(1)
}
const project = (files: Record<string, string>) => {
  const root = mkdtempSync(path.join(tmpdir(), "beiming-raea-unused-"))
  for (const [f, c] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    writeFileSync(path.join(root, f), c)
  }
  return root
}
const same = (a: string[], b: string[], what: string) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort()) || fail(`${what}: ${JSON.stringify([...a].sort())}`)

// a cut on the light copies: the originals and the untouched takes stay; index.json (which lists every take) isn't source
const takes = {
  "footage/Angle1-Take1.mp4": "x", "footage/Angle1-Take2.mp4": "x", "footage/Angle2-Take1.mp4": "x",
  "footage/originals/Angle1-Take1.mov": "x", "footage/originals/Angle1-Take2.mov": "x", "footage/originals/Angle2-Take1.mov": "x",
  "footage/index.json": JSON.stringify(["Angle1-Take1.mp4", "Angle1-Take2.mp4", "Angle2-Take1.mp4"]),
  "media/music/bed.mp3": "x",
}
same(unusedMedia(project({ ...takes, "cut_a.tsx": `<Video src="footage/Angle1-Take1.mp4" /><Video src={"footage/" + "Angle1-Take2.mp4"} /><Audio src="media/music/bed.mp3" />` })),
  ["footage/Angle2-Take1.mp4", "footage/originals/Angle1-Take1.mov", "footage/originals/Angle1-Take2.mov", "footage/originals/Angle2-Take1.mov"], "a cut on the light copies")

// the final render on the originals by id: originals/ named, the stem from data. The take's light copy goes too
// ("footage/" is in "footage/originals/"): a few MB, against the GB of originals that stay
same(unusedMedia(project({ ...takes, "cut_a.tsx": "const src = (id: string) => `footage/originals/${id}.mov`", "cuts.json": JSON.stringify({ shots: ["Angle1-Take1"] }) })),
  ["footage/Angle1-Take2.mp4", "footage/Angle2-Take1.mp4", "footage/originals/Angle1-Take2.mov", "footage/originals/Angle2-Take1.mov", "media/music/bed.mp3"], "the final render on the originals")

// nothing names any media: all of it is used, as before
same(unusedMedia(project({ ...takes, "cut_a.tsx": "export default () => null" })), [], "no source names any")
console.log("ok")
