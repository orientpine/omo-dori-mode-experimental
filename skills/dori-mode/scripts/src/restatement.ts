const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const missingHeadings = (text: string, headings: readonly string[]): string[] => headings.filter((h) => !new RegExp(`^##\\s+${escapeRegExp(h)}\\s*$`, "mi").test(text));

// an escaped quote (\") counts as a plain one on both sides, so a quote inside a quote stays one line
export const flat = (s: string): string => s.replace(/\\"/g, '"').replace(/\s+/g, " ").trim().toLowerCase();
export const quoted = (all: string, s: string): boolean => all.includes(flat(s).slice(0, 80));
export const ROUND_TRIES = 36;
