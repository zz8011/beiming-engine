// A plan's dates (docs/goal.feature MK40): 2026-11-14, 2026-11-14 16:40, 2026-11-14 10:00-11:00, with a repeat (+1w,
// .+1d, ++1m) and a warning (-2d) after them. Scheduled and deadline dates are active (an agenda shows them); closed
// is a record.
export interface Timestamp {
  active: boolean
  /** YYYY-MM-DD */
  date: string
  /** HH:MM */
  time?: string
  /** HH:MM, the end of a range on the same day */
  end?: string
  /** +1w, .+1d or ++1m; a habit's .+2d/3d */
  repeat?: string
  /** -2d or --2d */
  warn?: string
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const STAMP = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}:\d{2})(?:-(\d{1,2}:\d{2}))?)?((?:[ \t]+(?:\.\+|\+\+|\+|--|-)\d+[hdwmy](?:\/\d+[hdwmy])?)*)$/

/** A date as a plan writes it, or undefined when it isn't one. Active, as a scheduled or deadline date is. */
export function parseStamp(s: string): Timestamp | undefined {
  const m = STAMP.exec(s.trim())
  if (!m) return undefined
  const t: Timestamp = { active: true, date: m[1] }
  if (m[2]) t.time = m[2].padStart(5, "0")
  if (m[3]) t.end = m[3].padStart(5, "0")
  for (const part of m[4].trim().split(/[ \t]+/).filter(Boolean)) {
    if (part.startsWith("-")) t.warn = part
    else t.repeat = part
  }
  return t
}

/** The English day name of a YYYY-MM-DD date. */
export function dayName(date: string): string {
  const [y, m, d] = date.split("-").map(Number)
  return DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]
}

/** A date as a plan writes it: 2026-11-14 10:00-11:00 +1w -2d. */
export function formatStamp(t: Timestamp): string {
  const parts = [t.date]
  if (t.time) parts.push(t.end ? `${t.time}-${t.end}` : t.time)
  if (t.repeat) parts.push(t.repeat)
  if (t.warn) parts.push(t.warn)
  return parts.join(" ")
}

const pad = (n: number) => String(n).padStart(2, "0")

/** A local date as YYYY-MM-DD. */
export const dateOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/** Now as a plan records a change (a task closed): the date and the time, 2026-11-14 16:40. */
export function nowStamp(now = new Date()): Timestamp {
  return { active: false, date: dateOf(now), time: `${pad(now.getHours())}:${pad(now.getMinutes())}` }
}

/** A day as a person or an agent writes it: YYYY-MM-DD, MM-DD (this year, as a brief wrote due dates), or a whole
 *  plan date (2026-11-14 10:00 +1w). Undefined when it is none of those. */
export function dayOf(s: string, now = new Date()): Timestamp | undefined {
  const v = s.trim()
  if (/^\d{4}-\d{2}-\d{2}[ T]/.test(v)) return parseStamp(v)
  const full = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v)
  const short = /^(\d{2})-(\d{2})$/.exec(v)
  const date = full ? v : short ? `${now.getFullYear()}-${short[1]}-${short[2]}` : undefined
  if (!date) return undefined
  const [y, m, d] = date.split("-").map(Number)
  const back = new Date(Date.UTC(y, m - 1, d))
  if (back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return undefined
  return { active: true, date }
}
