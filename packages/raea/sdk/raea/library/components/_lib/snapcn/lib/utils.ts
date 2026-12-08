// From snapcn (https://github.com/shadcn-labs/snapcn), MIT, (c) 2026 Sri Nath: see ../../../CREDITS.md. Changed for beiming-raea: imports, fonts, an environment stand-in.
// stands in for shadcn's cn (clsx + tailwind-merge): class names joined, falsy ones dropped
export const cn = (...a: unknown[]) => a.flat(Infinity as 1).filter(Boolean).join(" ");
