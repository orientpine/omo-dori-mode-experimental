#!/usr/bin/env bun
// agy-review <owner/repo#N>: agy as the second reviewer of a PR, beside dori review (owner 1580241675505115208,
// 2026-12-09: "Agy도 함께 검토로 쓰게 해줘"; lead hc:t7m: the review harness stays as it is, the lane runs this before it
// asks for a merge and puts the last line in its report, and the lead reads that line before dori merge).
// The PR's diff goes to `dori-agy --task review` with the review prompt dori review gives its reviewer (merge-gate.ts),
// and the last stdout line is one AGY_REVIEW line: agy's verdict, its conversation id, the dori review receipt's verdict
// at the same head, and the combined verdict (BLOCK when either says BLOCK; when agy could not review, the first
// reviewer's verdict alone, marked "agy 못 봄"). Exit: 0 combined CLEAR, 1 BLOCK, 3 no combined verdict yet, 2 usage.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { parsePr, type PrRef, reviewPrompt, verdictOf, viewPr } from "../../scripts/src/merge-gate.ts";
import { run, type Runner } from "../../scripts/src/run.ts";

type Verdict = "CLEAR" | "BLOCK";
type Data = "public" | "personal" | "company";
type Weight = "light" | "normal";

// The review row of dori-agy's model table (README.md beside this file, "Models by job"; TASKS in dori-agy.ts):
// light -> Hydrogen, normal -> Neon, heavy -> Neon as well (heavy is kept for design and debug). Hydrogen scored 1 to 3
// points under Neon on the longer jobs of that comparison, so only a small diff goes light.
export const LIGHT_MAX_CHANGED_LINES = 40;

// a file header of the diff; git quotes a path with non-ASCII bytes ("a/private/\352...") and leaves one with spaces bare
const HEADER = /^(diff --git |--- ("?a\/|\/dev\/null)|\+\+\+ ("?b\/|\/dev\/null)|rename (from|to) |similarity index )/;

const changed = (diff: string): string[] => diff.split("\n").filter((l) => /^[+-]/.test(l) && !HEADER.test(l));

export const weightOf = (diff: string): Weight => (changed(diff).length <= LIGHT_MAX_CHANGED_LINES ? "light" : "normal");

// --data by a conservative rule (dori-agy itself only stops private/ paths and resident or mobile numbers under public):
// personal when a path in a file header is a private or personal-records folder or file, or any line of the diff (context
// included) or the PR title holds a resident or foreign registration number, a mobile number or a mail address other
// than noreply/example; company when a header path names a company, vault or internal system (a word inside a path part:
// vault_read, mis-status.ts), or the text is marked confidential. Personal wins when both hit.
const PERSONAL_PATH = /(^|\/)(private|people|personal|contacts?|family)\/|\.private\./i;
const PERSONAL_TEXT = /\b\d{6}-[1-8]\d{6}\b|\b01[016789]-?\d{3,4}-?\d{4}\b|[\w.+-]+@(?!(?:users\.)?noreply\.|example\.)[\w-]+(?:\.[\w-]+)+/i;
const COMPANY_PATH = /(?<![a-z0-9])(company|corp|corporate|confidential|vault|iris|mis|portal)(?![a-z0-9])/i;
const COMPANY_TEXT = /confidential|internal use only|대외비|사내\s?(?:한정|전용)|기밀/i;

export const dataOf = (diff: string, title = ""): { readonly data: Data; readonly why?: string } => {
  const all = diff.split("\n");
  const headers = all.filter((l) => HEADER.test(l)).join("\n");
  const text = [title, ...all.filter((l) => !HEADER.test(l))].join("\n");
  const personal = PERSONAL_PATH.exec(headers)?.[0];
  if (personal) return { data: "personal", why: `path part ${personal}` };
  if (PERSONAL_TEXT.test(text)) return { data: "personal", why: "the diff or title holds a number or mail address" };
  const company = COMPANY_PATH.exec(headers)?.[0];
  if (company) return { data: "company", why: `path part ${company}` };
  if (COMPANY_TEXT.test(text)) return { data: "company", why: "the diff or title is marked confidential" };
  return { data: "public" };
};

// dori-agy's exit codes (README.md beside this file); a reason carries only the code and dori-agy's status token, never
// agy's answer, the prompt or the rest of stderr
const EXIT_REASON: Readonly<Record<number, string>> = { 2: "usage", 3: "not installed", 4: "halted", 5: "timeout", 6: "agy error", 7: "empty answer", 8: "quota", 9: "material refused", 11: "workspace context", 75: "busy", 124: "timeout", 127: "not installed" };
const statusOf = (err: string): string => [/DORI_AGY_[A-Z_]+/.exec(err)?.[0], /\bkind=[a-z]+/.exec(err)?.[0]].filter(Boolean).join(" ");

export type Limits = { readonly timeoutS: number; readonly lockWaitS: number };
// dori-agy cuts agy at timeoutS and waits at most lockWaitS for the account lock; the call is killed a minute after both
export const LIMITS: Limits = { timeoutS: 600, lockWaitS: 300 };

// the dori review receipt (dori-superagent store.ts: <DORI_HOME>/receipts/<owner>__<repo>_<N>@<sha>.json)
export const receiptVerdict = (receipts: string, pr: PrRef, sha: string): Verdict | undefined => {
  const file = join(receipts, `${pr.id.replace("/", "__").replace("#", "_")}@${sha}.json`);
  if (!existsSync(file)) return undefined;
  let v: unknown;
  try {
    v = (JSON.parse(readFileSync(file, "utf8")) as { verdict?: unknown }).verdict;
  } catch {
    return undefined;
  }
  return v === "CLEAR" || v === "BLOCK" ? v : undefined;
};

export type AgyReview = { readonly lines: readonly string[]; readonly code: number };
export type ReviewOptions = { readonly agy: string; readonly receipts: string; readonly limits: Limits };

export const agyReview = async (deps: { readonly run: Runner }, prId: string, o: ReviewOptions): Promise<AgyReview> => {
  const pr = parsePr(prId);
  const v = await viewPr(deps, pr);
  const sha = v.headRefOid;
  const gpt = receiptVerdict(o.receipts, pr, sha);
  const done = (agy: Verdict | undefined, said: string, tail: string, answer = ""): AgyReview => {
    const combined = !gpt ? "none" : gpt === "BLOCK" || agy === "BLOCK" ? "BLOCK" : "CLEAR";
    const line = `AGY_REVIEW ${pr.id} head=${sha} ${said} review=${gpt ?? "none"} combined=${combined}${tail}`;
    return { lines: [...(answer ? [answer, ""] : []), line], code: combined === "CLEAR" ? 0 : combined === "BLOCK" ? 1 : 3 };
  };
  const d = await deps.run(["gh", "pr", "diff", pr.number, "--repo", pr.repo]);
  if (d.code !== 0) return done(undefined, `verdict=not-reviewed reason="agy 못 봄: the PR diff could not be read (exit ${d.code})"`, "");
  const weight = weightOf(d.out);
  const { data, why } = dataOf(d.out, v.title ?? "");
  const note = "You cannot read files or run tools here: the checkout named below is not available to you. Judge from the diff, and say so when the diff alone cannot settle a finding.";
  const prompt = `${note}\n\n${reviewPrompt(pr, sha, v.title ?? "", d.out, "(not available to you)", "(not available to you)")}`;
  const dir = mkdtempSync(join(tmpdir(), "agy-review-"));
  const file = join(dir, "prompt.md");
  let r: Awaited<ReturnType<Runner>>;
  try {
    writeFileSync(file, prompt, { mode: 0o600 });
    r = await deps.run([o.agy, "-f", file, "--data", data, "--task", "review", "--weight", weight, "--timeout", String(o.limits.timeoutS)],
      { env: { DORI_AGY_LOCK_WAIT: String(o.limits.lockWaitS) }, timeoutMs: (o.limits.timeoutS + o.limits.lockWaitS + 60) * 1000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const agy = r.code === 0 ? verdictOf(r.out) : undefined;
  const reason = r.code !== 0 ? `${EXIT_REASON[r.code] ?? "error"} (exit ${r.code}${statusOf(r.err) ? `, ${statusOf(r.err)}` : ""})` : agy ? "" : "no VERDICT line";
  const where = `conversation=${/\bconversation=(\S+)/.exec(r.err)?.[1] ?? "-"} model=${/\bmodel=(\S+)/.exec(r.err)?.[1] ?? "-"}`;
  const tail = ` weight=${weight} data=${data}${why ? ` data_why="${why}"` : ""}`;
  if (agy) return done(agy, `verdict=${agy} ${where}`, tail, r.out.trim());
  return done(undefined, `verdict=not-reviewed reason="agy 못 봄: ${reason}"${r.code === 0 ? ` ${where}` : ""}`, tail);
};

if (import.meta.main) {
  const [prId, ...rest] = process.argv.slice(2);
  const usage = "usage: agy-review <owner/repo#N>   (DORI_HOME names the dori review home whose receipts/ it reads; default ~/.dori-up)";
  if (!prId || rest.length) {
    console.error(usage);
    process.exit(2);
  }
  try {
    parsePr(prId);
  } catch (e) {
    console.error(`${e instanceof Error ? e.message : String(e)}\n${usage}`);
    process.exit(2);
  }
  const receipts = join(process.env["DORI_HOME"] || join(homedir(), ".dori-up"), "receipts");
  // an error before agy is asked (gh cannot read the PR) is no combined verdict: exit 3, never 1, which means BLOCK
  const r = await agyReview({ run }, prId, { agy: "dori-agy", receipts, limits: LIMITS }).catch((e: unknown): AgyReview => ({
    lines: [`AGY_REVIEW ${prId} verdict=not-reviewed reason="agy 못 봄: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]!.replaceAll('"', "'").slice(0, 200)}" combined=none`],
    code: 3,
  }));
  for (const l of r.lines) console.log(l);
  process.exit(r.code);
}
