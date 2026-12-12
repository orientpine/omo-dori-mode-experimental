import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { UpdateFollow } from "./config-types.ts";
import type { UpdateDeps, UpdateOptions } from "./update.ts";

class FollowError extends Error {}

const isArgv = (value: unknown): boolean => Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string");

export const followProblem = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return "update.follow must be a list of {repo, branch?, check?, checkTimeoutSec?}";
  for (const [i, entry] of value.entries()) {
    const f: Record<string, unknown> = entry !== null && typeof entry === "object" ? entry : {};
    if (typeof f["repo"] !== "string" || f["repo"] === "") return `update.follow[${i}].repo must be a clone path`;
    if (f["branch"] !== undefined && typeof f["branch"] !== "string") return `update.follow[${i}].branch must be a branch name`;
    const check = f["check"];
    if (check !== undefined && !(Array.isArray(check) && check.every(isArgv))) return `update.follow[${i}].check must be a list of argv lists, e.g. [["bun", "run", "ci"]]`;
    const timeout = f["checkTimeoutSec"];
    if (timeout !== undefined && !(typeof timeout === "number" && timeout > 0)) return `update.follow[${i}].checkTimeoutSec must be a number of seconds above 0`;
  }
  return undefined;
};

type Report = { readonly emit: (line: string) => void; readonly alert: (line: string) => Promise<void> };

// A check runs another project's own suite: it must not see this Dori's token, inbox or hc core (dori.env, which the
// update unit loads), or a test could act as this Dori.
const checkEnv = (): Record<string, undefined> =>
  Object.fromEntries(Object.keys(process.env).filter((name) => name.startsWith("DORI_") || name.startsWith("HC_")).map((name) => [name, undefined]));

// The line a failed check is told by: bun test's first failing test, else an error line, else its last line. The alert
// goes through dori send, which types nothing that holds a backtick or $( (UNSAFE_TEXT), so neither is kept.
const safe = (text: string): string => text.replaceAll("`", "'").replaceAll("$(", "$ (");
const failLine = (text: string): string => {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  return safe((lines.find((line) => line.startsWith("(fail)")) ?? lines.find((line) => line.startsWith("error:")) ?? lines.at(-1) ?? "").slice(0, 200));
};

/**
 * One followed clone (update.follow): fetch its branch's upstream, run the checks in a throwaway worktree of the new
 * commit, and fast-forward the clone only when every check passed. A failing commit leaves the clone where it was,
 * alerts once and is not checked again until the upstream moves on.
 */
const followOne = async (deps: UpdateDeps, follow: UpdateFollow, report: Report): Promise<boolean> => {
  const { repo } = follow;
  const run = (argv: readonly string[], timeoutMs = 60_000) => deps.git(argv, { timeoutMs });
  const git = async (args: readonly string[]): Promise<string> => {
    const result = await run(["git", "-C", repo, ...args]);
    if (result.code !== 0) throw new FollowError(`git ${args[0]}: ${result.err || result.out || `exit ${result.code}`}`);
    return result.out;
  };
  const onBranch = await run(["git", "-C", repo, "symbolic-ref", "-q", "--short", "HEAD"]);
  if (onBranch.code > 1) throw new FollowError(`git symbolic-ref: ${onBranch.err || onBranch.out || `exit ${onBranch.code}`}`);
  if ((onBranch.code === 0 ? onBranch.out : "") !== follow.branch) {
    report.emit(`FOLLOW_SKIPPED ${repo} off-branch ${onBranch.out || "detached"}: only ${follow.branch} is followed`);
    return true;
  }
  await git(["fetch", "--quiet"]);
  const head = await git(["rev-parse", "HEAD"]);
  const next = await git(["rev-parse", "@{upstream}"]);
  if (head === next) { deps.print(`FOLLOW_UP_TO_DATE ${repo} ${head.slice(0, 7)}`); return true; }
  const ahead = await run(["git", "-C", repo, "merge-base", "--is-ancestor", head, next]);
  if (ahead.code !== 0) throw new FollowError(`${next.slice(0, 7)} is not a fast-forward of ${head.slice(0, 7)}`);
  const slug = repo.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const held = join(deps.config.stateDir, `follow-${slug}.held`);
  if (existsSync(held) && readFileSync(held, "utf8").trim() === next) {
    deps.print(`FOLLOW_HELD ${repo} ${next.slice(0, 7)} already failed its checks; ${head.slice(0, 7)} stays`);
    return false;
  }
  if (follow.check.length > 0) {
    const dir = join(deps.config.stateDir, `follow-${slug}-check`);
    const clear = async (): Promise<void> => {
      await run(["git", "-C", repo, "worktree", "remove", "--force", dir]);
      rmSync(dir, { recursive: true, force: true });
      await run(["git", "-C", repo, "worktree", "prune"]);
    };
    await clear();
    await git(["worktree", "add", "--detach", dir, next]);
    try {
      for (const argv of follow.check) {
        const result = await deps.git(argv, { cwd: dir, timeoutMs: follow.checkTimeoutSec * 1000, env: checkEnv() });
        if (result.code === 0) continue;
        writeFileSync(held, `${next}\n`);
        const why = failLine(`${result.out}\n${result.err}`);
        const line = `FOLLOW_HELD ${repo} ${next.slice(0, 7)} failed '${safe(argv.join(" "))}' (exit ${result.code}${why ? `: ${why}` : ""}); ${head.slice(0, 7)} stays`;
        report.emit(line);
        await report.alert(line);
        return false;
      }
    } finally {
      await clear();
    }
  }
  await git(["merge", "--ff-only", "--quiet", next]);
  rmSync(held, { force: true });
  report.emit(`FOLLOWED ${repo} ${head.slice(0, 7)}..${next.slice(0, 7)} checks=${follow.check.length}`);
  return true;
};

/** Every update.follow clone, after the Dori's own clone; only `--pull` follows (the path unit applies, it never fetches). */
export const followAll = async (deps: UpdateDeps, options: UpdateOptions, report: Report): Promise<boolean> => {
  if (!options.pull) return true;
  let ok = true;
  for (const follow of deps.config.update.follow) {
    if (options.dryRun) { deps.print(`DRY_RUN follow ${follow.repo}: fetch, ${follow.check.length} check(s), merge --ff-only (not executed)`); continue; }
    try {
      if (!(await followOne(deps, follow, report))) ok = false;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const line = `FOLLOW_FAIL ${follow.repo} ${error.message}`;
      report.emit(line);
      await report.alert(line);
      ok = false;
    }
  }
  return ok;
};
