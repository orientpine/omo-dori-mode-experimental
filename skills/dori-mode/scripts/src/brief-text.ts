const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Where a heading stands as a line of its own (a brief that quotes the heading inside a field does not start that section).
export const headingAt = (text: string, heading: string): number => {
  const m = new RegExp(`(?:^|\\n)${escapeRe(heading)}[ \\t]*(?=\\n|$)`).exec(text);
  return m ? m.index + (m[0].startsWith("\n") ? 1 : 0) : -1;
};

// The sections dori launch writes after the lead's text (the repo's lessons, past signals, the tree, the footer): none of it
// is the owner's or the lead's words, and a brief launched again gets them fresh, not a second copy of the old ones.
const GENERATED_SECTION = /\n## (?:Lessons for every lane|Lessons for this repo|Past signals|Hypothesis tree|Lane footer) \(written by dori launch\)/;

// The lead's text of a brief: what dori launch appended is cut.
export const leadText = (brief: string): string => brief.split(GENERATED_SECTION)[0] ?? brief;
