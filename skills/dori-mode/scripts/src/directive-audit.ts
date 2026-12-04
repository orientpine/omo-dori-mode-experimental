import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import { checkReviewers, ChallengeError, reviewers } from "./challenge.ts";
import { runWithPrompt } from "./config.ts";
import { appliesWhy, type Directive, type Ledger, LINK_SOURCE, loadLedger, scopeContext } from "./directives.ts";
import type { DoriConfig } from "./config.ts";
import type { FlowDeps } from "./done-flow.ts";
import { laneRepo } from "./launch.ts";
import type { Lane } from "./registry.ts";
import { keepReviewerOutput } from "./reviewer-output.ts";
import { iso } from "./run.ts";
import { watchLog } from "./watch-log.ts";

// The directive ledger's checks that stay: dori directives check (each prompt against the owner's words), the directives
// in scope for a lane that intent-check reads, and the owner's links pushed to the other Dori. dori directive-audit, the
// daily audit of the lead's actions against the ledger, was removed with owner Q740 (2026-12-04).

// A lane launched before briefs were stored absolute keeps the path the lead typed, relative to the lane's cwd.
const briefOf = (lane: Pick<Lane, "brief" | "cwd">, defaultCwd: string): string => (isAbsolute(lane.brief) ? lane.brief : join(lane.cwd ?? defaultCwd, lane.brief));

const readBrief = async (path: string): Promise<string> => ((await Bun.file(path).exists()) ? await Bun.file(path).text() : "");

// The directives in scope for a lane, as the owner's words: intent-check reads them next to the brief.
export const laneDirectiveWords = async (deps: Pick<FlowDeps, "run" | "config">, lane: Lane, ledger: Ledger): Promise<string[]> => {
  const brief = await readBrief(briefOf(lane, deps.config.defaultCwd));
  const ctx = scopeContext(brief, ledger, { repo: await laneRepo(deps, lane.cwd ?? deps.config.defaultCwd) });
  return ledger.entries.filter((e) => e.words && appliesWhy(e, ctx)).map((e) => `[${e.id}, ${e.date}] "${e.words}"`);
};


// --- dori directives check: a reviewer of another family compares each prompt with his message ---

export const MEANING_SYSTEM = "You compare an owner's message with a directive a lead rewrote from it. You answer only in the requested format. You never ask questions and never translate quotes.";

export const meaningPrompt = (e: Pick<Directive, "id" | "name" | "basis" | "rule" | "words" | "original" | "prompt">): string => [
  "An owner gave a standing directive in Korean. WORDS is the directive as he said it: his message with only fillers and whole unrelated sentences left out. ORIGINAL is his whole message, for context. PROMPT is the lead's rewrite of WORDS as a standing rule for coding agents: what a lane does from now on, in general terms, imperative or declarative, no question, no spoken filler.",
  `CONTEXT (the lead's notes, not his words): the directive is called "${e.name}"; ${e.basis ?? ""}${e.rule ? ` The lead applies it as: ${e.rule}` : ""}`,
  "WORDS can hold a task he asked to be done once in that message, a description of that situation or an aside; those are not the standing directive, and PROMPT leaving them out is not MISSING. A remark about a past case (\"처음부터 있었어야 할 것 같아\") may become the rule it implies. The rewrite may change the form (question to order, spoken to written, \"해 줘\" to \"한다\"), say who \"나\" and \"너\" are (형 = the owner, 리드 = the agent he spoke to) and name what a bare reference (\"이런 스레드\") points at when CONTEXT says it, and nothing else: it takes no requirement from the lead's notes that WORDS does not state. Check that PROMPT keeps every condition, target, scope, exception, step and the strength of WORDS (반드시 / 항상 / 절대 / 모두 / 가끔 stay as strong or as weak), and adds no requirement, target or method he did not state.",
  `ORIGINAL:\n<<<\n${e.original ?? e.words}\n>>>`,
  `WORDS:\n<<<\n${e.words}\n>>>`,
  `PROMPT:\n<<<\n${e.prompt ?? ""}\n>>>`,
  "Answer with the first line exactly \"VERDICT: SAME\" when PROMPT means what WORDS means, or \"VERDICT: CHANGED\" followed by one line per problem:",
  "- MISSING: <what of WORDS is not in PROMPT>",
  "- ADDED: <what PROMPT asks that WORDS does not>",
  "- STRENGTH: <a word whose strength changed, WORDS vs PROMPT>",
  "- QUESTION: <a part of PROMPT that is still a question>",
  "Nothing else.",
].join("\n");

export type MeaningVerdict = { readonly same: boolean; readonly problems: readonly string[] };

export const parseMeaning = (reply: string): MeaningVerdict | undefined => {
  const m = /^\s*\**VERDICT:\**\s*(SAME|CHANGED)\b/im.exec(reply);
  if (!m) return undefined;
  const problems = reply.split("\n").map((l) => l.trim().replace(/^[-*]\s*/, "")).filter((l) => /^(?:MISSING|ADDED|STRENGTH|QUESTION):/.test(l));
  return { same: m[1] === "SAME" && !problems.length, problems };
};

const meaningKey = (e: Directive): string => createHash("sha256").update(JSON.stringify([e.id, e.original ?? "", e.words, e.prompt ?? ""])).digest("hex").slice(0, 32);
type MeaningCache = Record<string, { readonly id: string; readonly model: string; readonly at: string }>;
export const meaningCachePath = (stateDir: string): string => join(stateDir, "directives", "meaning.json");

// Every owner entry with a prompt, against his words, by a reviewer of another family than the lead's model (reviewers.models,
// reviewers.first first, the reviewers command). A SAME verdict is kept per (id, original, words, prompt) in the state
// directory, so only a new or changed prompt is read again. Lines: DIRECTIVES_MEANING_OK, DIRECTIVES_BAD (meaning changed),
// DIRECTIVES_MEANING_FAILED (no reviewer answered: not checked, and the check fails).
export const checkMeaning = async (deps: Pick<FlowDeps, "run" | "config" | "clock">, ledger: Ledger): Promise<{ readonly lines: readonly string[]; readonly ok: boolean }> => {
  const path = meaningCachePath(deps.config.stateDir);
  const file = Bun.file(path);
  const cache: MeaningCache = (await file.exists()) ? (JSON.parse(await file.text()) as MeaningCache) : {};
  const todo = ledger.entries.filter((e) => e.by === "owner" && e.words && e.prompt);
  const fresh = todo.filter((e) => !cache[meaningKey(e)]);
  const lines: string[] = todo.filter((e) => cache[meaningKey(e)]).map((e) => `DIRECTIVES_MEANING_OK ${e.id} (read before by ${cache[meaningKey(e)]?.model})`);
  if (!fresh.length) return { lines, ok: true };
  const oc = deps.config.reviewers;
  const listed = reviewers(deps.config.defaultModel, oc.first ? [oc.first, ...deps.config.reviewers.models.filter((m) => m !== oc.first)] : deps.config.reviewers.models);
  let calls: string[] = [];
  try {
    calls = (await checkReviewers(deps as FlowDeps, listed)).flatMap((c) => (c.call ? [c.call] : []));
  } catch (e) {
    if (!(e instanceof ChallengeError)) throw e;
  }
  if (!calls.length) return { ok: false, lines: [...lines, ...fresh.map((e) => `DIRECTIVES_MEANING_FAILED ${e.id}: no callable reviewer of another family than ${deps.config.defaultModel} in reviewers.models`)] };
  let ok = true;
  // four at a time: a reviewer call takes minutes, and thirty at once trips provider rate limits
  const results: string[] = new Array(fresh.length);
  let next = 0;
  const one = async (e: Directive): Promise<string> => {
    const tried: string[] = [];
    for (const model of calls) {
      const r = await runWithPrompt(deps.run, oc.command, { model, prompt: meaningPrompt(e), system: MEANING_SYSTEM }, { timeoutMs: oc.minutes * 60_000 });
      const v = r.code === 0 ? parseMeaning(r.out) : undefined;
      if (!v) {
        tried.push(`${model}: ${r.code !== 0 ? `exit ${r.code}` : "no VERDICT line"}; ${keepReviewerOutput(deps.config.stateDir, `directives-meaning-${e.id}`, r.out)}`);
        continue;
      }
      if (v.same) {
        cache[meaningKey(e)] = { id: e.id, model, at: iso(deps.clock) };
        return `DIRECTIVES_MEANING_OK ${e.id} [${model}]`;
      }
      ok = false;
      return `DIRECTIVES_BAD directive ${e.id}: prompt does not mean what his words mean: ${v.problems.join("; ") || "CHANGED"} [${model}]`;
    }
    ok = false;
    return `DIRECTIVES_MEANING_FAILED ${e.id}: no reviewer answered (${tried.join(" | ")})`;
  };
  await Promise.all(
    Array.from({ length: Math.min(4, fresh.length) }, async () => {
      while (next < fresh.length) {
        const i = next++;
        results[i] = await one(fresh[i]!);
      }
    }),
  );
  mkdirSync(dirname(path), { recursive: true });
  await Bun.write(path, `${JSON.stringify(cache, null, 2)}\n`);
  return { lines: [...lines, ...results], ok };
};

// --- links in one place: one Dori's local ledger holds the owner's message links of fork entries; it pushes them to the
// other Dori (directives.linkPeers), which read them as their links layer (directives.links). The fork holds no links. ---

// The { id, source } rows of the local ledger's lines for fork ids whose source carries a message link or id.
export const linkRows = (cfg: Pick<DoriConfig, "directives">): { readonly id: string; readonly source: string }[] => {
  if (!cfg.directives.local || !existsSync(cfg.directives.local)) return [];
  const common = new Set(loadLedger({ directives: { common: cfg.directives.common, local: "" } }).entries.map((e) => e.id));
  const raw = JSON.parse(readFileSync(cfg.directives.local, "utf8")) as { entries?: { id?: unknown; source?: unknown }[] };
  return (raw.entries ?? []).flatMap((e) => (typeof e?.id === "string" && common.has(e.id) && typeof e.source === "string" && LINK_SOURCE.test(e.source) ? [{ id: e.id, source: e.source }] : []));
};

const DAY_MS = 86_400_000;
export const linksStampPath = (stateDir: string): string => join(stateDir, "directives", "links-push.json");

// Writes the rows to every peer as that account (sudo -n -u <user>), only where the file differs; one line per peer.
export const pushLinks = async (deps: Pick<FlowDeps, "run" | "config" | "clock">): Promise<{ readonly lines: readonly string[]; readonly ok: boolean }> => {
  const peers = deps.config.directives.linkPeers ?? [];
  if (!peers.length) return { lines: ["DIRECTIVE_LINKS_NO_PEERS: directives.linkPeers is empty"], ok: true };
  const rows = linkRows(deps.config);
  const text = `${JSON.stringify({ about: "The owner's message links of fork directives, pushed by dori directives links --push from one Dori's local ledger. Only the source of an entry the fork ledger has is read from here; edit the links there, not here.", entries: rows }, null, 2)}\n`;
  const lines: string[] = [];
  let ok = true;
  for (const peer of peers) {
    const m = /^([a-z_][a-z0-9_-]*):(\/\S+)$/.exec(peer);
    if (!m) {
      ok = false;
      lines.push(`DIRECTIVE_LINKS_PUSH_FAIL ${peer}: give <user>:<absolute path>`);
      continue;
    }
    const [, user, path] = m as unknown as [string, string, string];
    const now = await deps.run(["sudo", "-n", "-u", user, "cat", path], { timeoutMs: 15_000 });
    if (now.code === 0 && now.out === text.trim()) {
      lines.push(`DIRECTIVE_LINKS_SAME ${user} ${path}: ${rows.length} links`);
      continue;
    }
    const r = await deps.run(["sudo", "-n", "-u", user, "sh", "-c", 'printf "%s" "$1" > "$2.tmp" && mv -f "$2.tmp" "$2"', "sh", text, path], { timeoutMs: 15_000 });
    if (r.code === 0) lines.push(`DIRECTIVE_LINKS_PUSHED ${user} ${path}: ${rows.length} links`);
    else {
      ok = false;
      lines.push(`DIRECTIVE_LINKS_PUSH_FAIL ${user} ${path}: ${(r.err || r.out || `exit ${r.code}`).slice(0, 200)}`);
    }
  }
  for (const line of lines) watchLog(deps.config.watchLog, deps.clock, { source: "directive-links", line });
  if (ok && existsSync(deps.config.directives.local)) {
    mkdirSync(dirname(linksStampPath(deps.config.stateDir)), { recursive: true });
    writeFileSync(linksStampPath(deps.config.stateDir), `${JSON.stringify({ at: iso(deps.clock), mtime: statSync(deps.config.directives.local).mtimeMs })}\n`);
  }
  return { lines, ok };
};

// The push is due when there are peers and the local ledger changed since the last good push, or that push is a day old
// (a peer's file put back by hand is written again).
export const linksDue = (cfg: Pick<DoriConfig, "directives" | "stateDir">, now: number): boolean => {
  if (!cfg.directives.linkPeers?.length || !cfg.directives.local || !existsSync(cfg.directives.local)) return false;
  try {
    const last = JSON.parse(readFileSync(linksStampPath(cfg.stateDir), "utf8")) as { at: string; mtime: number };
    return statSync(cfg.directives.local).mtimeMs !== last.mtime || now - Date.parse(last.at) >= DAY_MS;
  } catch {
    return true;
  }
};
