import { type OwnerSpeech, ownerSpeechOf } from "./config.ts";
import type { DoriConfig } from "./config-types.ts";
import { literalNewlineProblem } from "./messenger/literal-newline.ts";

// What the owner reads in a lane's work thread when the lane closes: the lane's own few plain lines (dori claim-done --summary,
// dori close --summary) on what changed, what is left and when it reaches where it is used, in the owner's language. No
// model writes one for it and a close without one posts nothing (owner Q740, 2026-12-04).

export const MAX_SUMMARY = 700;

const HANGUL = /[\uac00-\ud7a3]/;

// Korean polite speech at the end of a sentence (~요, ~죠, ~십시오, ~ㅂ니다, ~ㅂ니까), nouns that end in 요 (필요, 중요, …) aside. Polite 니다/니까
// follow a syllable that ends in ㅂ (합니다, 습니까, 입니까); after any other one they are 반말 (몫이니까, 그러니까, 다니다), 2026-10-20 the lead's
// "…그건 유돌 몫이니까." was refused as 존댓말.
const POLITE_END = /(?:[\uac00-\ud7a3]요|죠|십시오)$|([\uac00-\ud7a3])니(?:다|까)$/;
const BIEUP_FINAL = 17;
const politeEnd = (s: string): boolean => {
  const m = POLITE_END.exec(s);
  return !!m && (m[1] === undefined || (m[1].charCodeAt(0) - 0xac00) % 28 === BIEUP_FINAL);
};
const NOUN_YO = /(?:필요|중요|주요|수요|개요|강요|소요|요요)$/;

// The first sentence of a text that ends in Korean polite speech, or undefined.
export const politeSentence = (text: string): string | undefined => {
  for (const raw of text.split(/(?<=[.!?…])\s+|\n+/)) {
    const s = raw.trim().replace(/\s*\([^()]*\)[^\uac00-\ud7a3]*$/, "").replace(/[^\uac00-\ud7a3]+$/, "");
    if (politeEnd(s) && !NOUN_YO.test(s)) return raw.trim();
  }
  return undefined;
};

// Why a text this Dori posts to the owner is not in the speech it uses with him, or undefined: polite speech when it talks to
// him in 반말 (discord.ownerSpeech casual, or "" with a Korean discord.locale). Quoted lines (> ...) and code are someone
// else's words or a command's output, not this Dori's speech, so they are not read (2026-10-20 a lane's progress post
// "…결과 카드를 여기 올릴게요." went to the owner's thread, owner "얗는 왜 말투 안 바꼈냐?").
export const ownerSpeechProblem = (text: string, locale = "", speech: OwnerSpeech = ""): string | undefined => {
  if (ownerSpeechOf(locale, speech) !== "casual") return undefined;
  const own = text.replace(/```[\s\S]*?```/g, "\n").replace(/`[^`\n]*`/g, " ").split("\n").filter((l) => !/^\s*>/.test(l)).join("\n");
  const polite = politeSentence(own);
  return polite ? `it is in 존댓말 ("${polite.slice(-40)}"), and this Dori talks to the owner in 반말 (discord.ownerSpeech casual): write it in 반말` : undefined;
};

// Why a text is not fit for the owner's thread, or undefined when it is: the lane's notes for the lead (paths, commit
// hashes, report heads, backticks) are not what the owner reads, nor their polite speech when this Dori talks to him in
// 반말 (discord.ownerSpeech, "" follows discord.locale): the post goes out under this Dori's name.
export const plainSummaryProblem = (text: string, locale = "", speech: OwnerSpeech = ""): string | undefined => {
  const t = text.trim();
  if (!t) return "it is empty";
  if (t.length > MAX_SUMMARY) return `it is longer than ${MAX_SUMMARY} characters (${t.length})`;
  if (t.includes("`")) return "it has backticks";
  if (literalNewlineProblem(t)) return "it has a literal \\n and no real line break";
  if (/\[(REPORT|LEAD|DORI)\]/.test(t)) return "it is a report line for the lead, not words for the owner";
  if (/(^|[\s(])(~\/|\/home\/|\/Users\/|\/tmp\/|\/root\/)/.test(t)) return "it has a local path";
  if ((t.match(/\b[0-9a-f]{7,40}\b/g) ?? []).some((h) => /\d/.test(h) && /[a-f]/.test(h))) return "it has a commit hash";
  if (locale.toLowerCase().startsWith("ko") && !HANGUL.test(t)) return "it is not in Korean (discord.locale is ko)";
  return ownerSpeechProblem(t, locale, speech);
};

export type OwnerSummary = { readonly text?: string; readonly why?: string };

// The lane's own summary when it reads as plain words in the owner's speech (posted as it is); one that does not is
// refused with why; none is nothing to post.
export const ownerSummary = (discord: Pick<DoriConfig["discord"], "locale" | "ownerSpeech">, given: string | undefined): OwnerSummary => {
  if (!given?.trim()) return {};
  const why = plainSummaryProblem(given, discord.locale, discord.ownerSpeech);
  return why ? { why } : { text: given.trim() };
};
