// Where a value is written in a project's TypeScript, so an edit can land there (source.ts, docs/goal.feature MK43):
// a literal of objects, arrays, strings ('...', "..." and `...` without ${}), numbers, true, false and null; keys bare
// or quoted; trailing commas; // and /* */ comments read past. Never how a value is read: the brief runs, and beiming-raea
// reads what it gives. A literal with code in it (a call, a spread, a variable) is code, which an edit never rewrites.

export type Value = string | number | boolean | null | Value[] | { [key: string]: Value }

/** The value in `text` from `at`: where it stops (`stop`) and where the space after it ends (`end`). Throws with the
 *  line and column of what isn't a plain value. */
export function readValue(text: string, at = 0): { value: Value; end: number; stop: number } {
  let i = at
  const fail = (what: string): never => {
    const before = text.slice(0, i).split("\n")
    throw new Error(`line ${before.length}, column ${before.at(-1)!.length + 1}: ${what}`)
  }
  const space = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i])) i++
      if (text.startsWith("//", i)) {
        const nl = text.indexOf("\n", i)
        i = nl < 0 ? text.length : nl + 1
      } else if (text.startsWith("/*", i)) {
        const close = text.indexOf("*/", i + 2)
        if (close < 0) fail("a /* comment that never ends")
        i = close + 2
      } else return
    }
  }
  const string = (): string => {
    const q = text[i++]
    let out = ""
    while (i < text.length && text[i] !== q) {
      const ch = text[i++]
      if (q === "`" && ch === "$" && text[i] === "{") fail("a template string with ${...} is code, not a value")
      if (ch !== "\\") {
        if (ch === "\n" && q !== "`") fail("a line break inside a string")
        out += ch
        continue
      }
      const e = text[i++]
      const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" }
      if (e in simple) out += simple[e]
      else if (e === "u") {
        const braced = text[i] === "{"
        const hex = braced ? text.slice(i + 1, text.indexOf("}", i)) : text.slice(i, i + 4)
        out += String.fromCodePoint(parseInt(hex, 16))
        i += braced ? hex.length + 2 : 4
      } else if (e === "x") {
        out += String.fromCharCode(parseInt(text.slice(i, i + 2), 16))
        i += 2
      } else if (e === "\n") continue
      else out += e
    }
    if (text[i] !== q) fail("a string that never ends")
    i++
    return out
  }
  const value = (): Value => {
    space()
    const ch = text[i]
    if (ch === "{") {
      i++
      const obj: { [key: string]: Value } = {}
      for (;;) {
        space()
        if (text[i] === "}") break
        let key: string
        if (text[i] === '"' || text[i] === "'") key = string()
        else {
          const m = /^[A-Za-z_$][\w$]*|^\d+/.exec(text.slice(i))
          if (!m) fail("a key: a name or a quoted string")
          key = m![0]
          i += key.length
        }
        space()
        if (text[i++] !== ":") fail(`a colon after the key ${key}`)
        obj[key] = value()
        space()
        if (text[i] === ",") i++
        else if (text[i] !== "}") fail("a comma or }")
      }
      i++
      return obj
    }
    if (ch === "[") {
      i++
      const arr: Value[] = []
      for (;;) {
        space()
        if (text[i] === "]") break
        arr.push(value())
        space()
        if (text[i] === ",") i++
        else if (text[i] !== "]") fail("a comma or ]")
      }
      i++
      return arr
    }
    if (ch === '"' || ch === "'" || ch === "`") return string()
    const word = /^(?:true|false|null|-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(text.slice(i))
    if (!word) fail("a value: an object, an array, a string, a number, true, false or null")
    i += word![0].length
    return word![0] === "true" ? true : word![0] === "false" ? false : word![0] === "null" ? null : Number(word![0])
  }
  const v = value()
  const stop = i
  space()
  return { value: v, end: i, stop }
}

const BARE = /^[A-Za-z_$][\w$]*$/

/** A value as TypeScript writes it: two spaces a level, bare keys where they can be, short arrays of plain values on
 *  one line. */
export function printValue(v: Value, indent = ""): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v)
  const inner = indent + "  "
  if (Array.isArray(v)) {
    if (!v.length) return "[]"
    const flat = v.every((x) => x === null || typeof x !== "object")
    const one = `[${v.map((x) => printValue(x)).join(", ")}]`
    if (flat && one.length + indent.length <= 100) return one
    return `[\n${v.map((x) => inner + printValue(x, inner)).join(",\n")},\n${indent}]`
  }
  const keys = Object.keys(v).filter((k) => v[k] !== undefined)
  if (!keys.length) return "{}"
  return `{\n${keys.map((k) => `${inner}${BARE.test(k) ? k : JSON.stringify(k)}: ${printValue(v[k], inner)}`).join(",\n")},\n${indent}}`
}
