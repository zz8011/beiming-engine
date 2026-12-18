// Words as a brief's rules compare them (from core/brief cut.rs and Rust's cut gates, now here alone).

/** lower case, apostrophes dropped ("it's" one word, "its" another), every other run of non-letters one space */
export function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
}

/** `phrase` in `text` as whole words (both normed) */
export const has = (text: string, phrase: string) => phrase !== "" && ` ${text} `.includes(` ${phrase} `)

/** `got`'s words with each compound the brief writes as one word joined back ("wish list" heard, "Wishlist" written),
 *  each with the index of its first word in `got` */
export function joined(got: string[], want: string[]): [string, number][] {
  const out: [string, number][] = []
  for (let i = 0; i < got.length; ) {
    const k = [3, 2].find((k) => i + k <= got.length && want.includes(got.slice(i, i + k).join(""))) ?? 1
    out.push([got.slice(i, i + k).join(""), i])
    i += k
  }
  return out
}

/** how far apart a `say` phrase's words may be heard */
export const SAY_GAP = 2

/** where `phrase` (normed) is first said in `got`: the index of its first word. Its words in order, compounds joined,
 *  each at most `gap` words after the one before (1: word for word; "it's free, it's fun, and it's easy" says "free,
 *  fun, and easy" at a gap of 2, and a reordered "fun, free, and easy" doesn't) */
export function saidAt(got: string[], phrase: string, gap: number): number | null {
  const want = phrase.split(" ").filter(Boolean)
  if (!want.length) return null
  const g = joined(got, want)
  for (let s = 0; s < g.length; s++) {
    if (g[s][0] !== want[0]) continue
    let at = s
    const all = want.slice(1).every((w) => {
      for (let j = at + 1; j < Math.min(at + 1 + gap, g.length); j++)
        if (g[j][0] === w) {
          at = j
          return true
        }
      return false
    })
    if (all) return g[s][1]
  }
  return null
}

/** the share of `want`'s words that `got` has in order (longest common subsequence): a CTA with a word misheard lands */
export function inOrder(want: string[], got: string[]): number {
  if (!want.length) return 1
  const row = new Array(got.length + 1).fill(0)
  for (const w of want) {
    let prev = 0
    for (let j = 0; j < got.length; j++) {
      const keep = row[j + 1]
      row[j + 1] = w === got[j] ? prev + 1 : Math.max(row[j + 1], row[j])
      prev = keep
    }
  }
  return row[got.length] / want.length
}

// A finding's quoted text, safe to print. 12-05, Dutch run 9: a caption's text cut at 40 UTF-16 units split an emoji, the
// report held half of it, and printing it broke the check ("Conversion from string failed: invalid utf-8 sequence").

/** a lone half of a surrogate pair: no character, and nothing UTF-8 can hold */
const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** `s` with any half character replaced by U+FFFD */
export const wellFormed = (s: string): string => s.replace(LONE, "�")

/** `s` cut to at most `n` characters (whole code points, never half an emoji), with "..." when it was longer */
export function quote(s: string, n: number): string {
  const cs = Array.from(s)
  return cs.length > n ? `${cs.slice(0, n).join("")}...` : s
}
