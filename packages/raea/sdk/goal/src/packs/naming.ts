// The naming pack (from beiming-raea cloud's naming check, #112/#115, now here alone): every video and still made is named
// client_concept_variant_v#_size (`dutch_grandma_hook2_v1_9x16.mp4`), so a person and the review read what's delivered
// from the names alone: an ad is a name without its version and size, its versions and sizes live inside it, its
// concept is the part its ads share (11-28, Shane: "it didn't create or use any naming conventions for the files").
// A higher-quality export of the same cut adds `_master`. What was handed over (media/) and what the job writes about
// itself (review/, previews/) aren't held to it.
import path from "node:path"
import { check, found } from "beiming-raea/check"
import type { FileFacts } from "../facts.ts"

const VERSION = /^v\d{1,3}$/i
const SIZE = /^\d{1,4}x\d{1,4}$/i
const EXTRA = /^(master|final|hq|lq|proxy|export)$/i

/** what's wrong with a picture's name, or "" when it's by the convention */
export function nameProblem(name: string): string {
  const base = path.basename(name).replace(/\.[a-z0-9]{2,4}$/i, "")
  if (/\s/.test(base)) return "has spaces"
  if (base !== base.toLowerCase()) return "isn't lower case"
  const parts = base.split("_").filter(Boolean)
  if (parts.length < 2) return "isn't client_concept_variant_v#_size"
  const words = parts.filter((p) => !VERSION.test(p) && !SIZE.test(p) && !EXTRA.test(p))
  if (!parts.some((p) => VERSION.test(p))) return "has no version (_v1)"
  if (!parts.some((p) => SIZE.test(p))) return "has no size (_9x16)"
  if (words.length < 2) return "needs the client and the concept before the version"
  return ""
}

/** the size a name says (`9x16`), or null */
export const sizeOf = (name: string) => path.basename(name).replace(/\.[a-z0-9]{2,4}$/i, "").split("_").find((p) => SIZE.test(p))?.toLowerCase() ?? null
/** the ad a name is: the name without its version, size and extras */
export const adOf = (name: string) => path.basename(name).replace(/\.[a-z0-9]{2,4}$/i, "").split("_").filter((p) => !VERSION.test(p) && !SIZE.test(p) && !EXTRA.test(p)).join("_")

/** the job's own writing about itself: review rounds, previews, sheets */
export const bookkeeping = (rel: string) => /^(\.\/)?(review|previews|\.beiming_raea)\//.test(rel) || /\.(sheet|seen|second|check)\.[a-z]+$/i.test(rel) || /\.looks\//.test(rel)

export default check<FileFacts>(
  { id: "naming", text: "files named client_concept_variant_v#_size", over: "file", at: ["edit", "render", "publish", "done"] },
  async (f) => {
    if (!f.made || bookkeeping(f.path) || (f.kind !== "video" && f.kind !== "image")) return
    const p = nameProblem(f.path)
    if (p) found({ says: `${path.basename(f.path)} ${p}: name it client_concept_variant_v#_size, like dutch_grandma_hook2_v1_9x16.mp4`, fix: "rename it, and keep the convention for every file in the project" })
  },
)
