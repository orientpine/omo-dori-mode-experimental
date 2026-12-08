#!/usr/bin/env bun
// dori-agy: one bounded call to the Antigravity CLI (agy) in headless (print) mode, stream-json in and out
// (https://antigravity.google/docs/cli/headless). Setup, login and terms: README.md beside this file.
// Runs under the flock taken by the dori-agy wrapper, so calls are serial.
// The prompt comes from a file and goes to agy on stdin: never on argv, never in the log.
// Limits: a per-call time cap, a halt after a ToS-style refusal, and a stop with no retry when Google says the quota is used up.
// There is no count cap: Google's own 5-hour and weekly quota is the limit (owner, 2026-12-08, Q757).
// --data says whose material the prompt is; personal and company material is refused until the owner decides the
// Interactions training setting (terms 5) and a person creates $STATE/PRIVATE_OK.
// No --dangerously-skip-permissions: actions that need approval are soft-denied by agy itself.
// With no agy installed it prints DORI_AGY_NOT_INSTALLED and how to set it up, sends nothing and exits 3.
// First used on ZzangDori's account (2026-11-26 to 2026-12-08), moved into the fork unchanged apart from finding agy.
import { parseArgs } from "node:util";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const env = process.env;
// where agy is: DORI_AGY_BIN, else the official installer's place (curl -fsSL https://antigravity.google/cli | bash puts it
// in ~/.local/bin), else the place ZzangDori's first install used, else agy on PATH
const findAgy = (): string | undefined => {
  if (env["DORI_AGY_BIN"]) return existsSync(env["DORI_AGY_BIN"]) ? env["DORI_AGY_BIN"] : undefined;
  return [join(homedir(), ".local/bin/agy"), join(homedir(), ".local/share/antigravity-cli/bin/agy")].find((p) => existsSync(p)) ?? Bun.which("agy") ?? undefined;
};
const STATE = env["DORI_AGY_STATE"] ?? join(homedir(), ".local/state/dori-agy");
const TIMEOUT_MAX = Number(env["DORI_AGY_TIMEOUT_MAX"] ?? 1200);
const EXIT = { ok: 0, usage: 2, missing: 3, halted: 4, timeout: 5, agy: 6, empty: 7, quota: 8, private: 9, permissions: 10, context: 11 } as const;
// headless plan mode soft-denies any tool the model asks for and ends the turn with no text (2026-11-26, 82af13ee),
// so by default the prompt opens with this line; --raw sends the prompt file as it is
const GUARD = "도구·파일·명령을 쓰지 말고 계획도 세우지 말고, 아래 부탁에 글로만 바로 답해 줘.\n\n";
// what Google's suspension answers say (11/16 report cases): stop, never retry or switch accounts
const BANNED = /violation of terms of service|TOS_VIOLATION|PERMISSION_DENIED|service has been disabled|account (has been )?(suspended|disabled)/i;
const HALTED = join(STATE, "HALTED");
// Google's quota answer (RESOURCE_EXHAUSTED / 429); after one, calls stay refused until `agy usage` shows the quota back
const QUOTA = /RESOURCE_EXHAUSTED|quota|rate.?limit|\b429\b/i;
const QUOTA_STOP = join(STATE, "QUOTA_STOP");
const PRIVATE_OK = join(STATE, "PRIVATE_OK");
const DATA = ["public", "personal", "company"] as const;
// a last net under a wrong --data public: private/ paths, resident numbers, mobile numbers
const PRIVATE_PATH = /(^|\/)private\/|\.private\./;
const PRIVATE_TEXT = /\b\d{6}-[1-4]\d{6}\b|\b01[016789]-\d{3,4}-\d{4}\b/;

const fail = (code: number, line: string): never => {
  console.error(line);
  process.exit(code);
};

const USAGE = "usage: dori-agy -f <prompt file> --data public|personal|company [--conversation <id>] [--model <slug>] [--timeout <s>] [--raw]";
const opts = (() => {
  try {
    return parseArgs({ options: { file: { type: "string", short: "f" }, data: { type: "string" }, conversation: { type: "string" }, model: { type: "string" }, timeout: { type: "string" }, raw: { type: "boolean" } }, strict: true }).values;
  } catch (e) {
    return fail(EXIT.usage, `DORI_AGY_USAGE ${(e as Error).message}\n${USAGE}`);
  }
})();
if (!opts.file) fail(EXIT.usage, `DORI_AGY_USAGE -f <prompt file> is required\n${USAGE}`);
if (!DATA.includes(opts.data as (typeof DATA)[number])) fail(EXIT.usage, `DORI_AGY_USAGE --data must be one of ${DATA.join("|")}: public = public documents, our own code and test text; personal = the owner's, his wife's or anyone else's personal material; company = company material\n${USAGE}`);
const BIN = findAgy() ?? fail(EXIT.missing, `DORI_AGY_NOT_INSTALLED no agy here (${env["DORI_AGY_BIN"] ? `DORI_AGY_BIN=${env["DORI_AGY_BIN"]} does not exist` : "not in ~/.local/bin nor on PATH"}): nothing was sent. To connect Antigravity, install it (curl -fsSL https://antigravity.google/cli | bash), log in once with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy, as skills/dori-mode/setups/agy/README.md says; otherwise go on without agy`);
mkdirSync(STATE, { recursive: true, mode: 0o700 });
if (existsSync(HALTED)) fail(EXIT.halted, `DORI_AGY_HALTED an earlier call got a suspension-style refusal (${readFileSync(HALTED, "utf8").trim()}); a person must check the account and remove ${HALTED}`);

const prompt = (() => {
  try {
    return readFileSync(opts.file!, "utf8");
  } catch (e) {
    return fail(EXIT.usage, `DORI_AGY_USAGE cannot read the prompt file ${opts.file} (${(e as NodeJS.ErrnoException).code ?? "unreadable"})\n${USAGE}`);
  }
})();
if (!prompt.trim()) fail(EXIT.usage, "DORI_AGY_USAGE the prompt file is empty");
if (!existsSync(PRIVATE_OK)) {
  // the path as given, from the working folder, and through any link: a prompt inside private/ is refused however it is named
  const inPrivate = [opts.file!, resolve(opts.file!), realpathSync(opts.file!)].some((p) => PRIVATE_PATH.test(p));
  const why = opts.data !== "public" ? `--data ${opts.data}` : inPrivate ? "the prompt file is under private/ or named *.private.*" : PRIVATE_TEXT.test(prompt) ? "the prompt holds a resident or mobile number" : "";
  if (why) fail(EXIT.private, `DORI_AGY_PRIVATE ${why}: personal and company material does not go to agy until the owner decides the training-use setting (terms 5); nothing was sent`);
}
const timeoutS = Math.min(opts.timeout ? Number(opts.timeout) : TIMEOUT_MAX, TIMEOUT_MAX);
if (!(timeoutS > 0)) fail(EXIT.usage, `DORI_AGY_USAGE --timeout must be a positive number of seconds (at most ${TIMEOUT_MAX})`);

const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date());
// agy reads files in its workspace even in plan mode, so it always works in this empty folder of the tool's own
const cwd = join(STATE, "work");
mkdirSync(cwd, { recursive: true, mode: 0o700 });
// only what agy needs from the environment: no tokens or dori settings of this account leak into it
// agy keeps its login in its own file store (~/.gemini/antigravity-cli), not the GNOME keyring, which is locked after every reboot (owner Q729, 2026-12-03)
const childEnv: Record<string, string> = { HOME: homedir(), PATH: "/usr/local/bin:/usr/bin:/bin", LANG: env["LANG"] ?? "C.UTF-8", TERM: "dumb", AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" };

// after a quota answer, ask `agy usage` (not a model call) before sending anything; the stop lifts by itself once the group's quota is back
// agy's saved settings (~/.gemini/antigravity-cli/settings.json) outrank plan mode: an allow rule, outside-workspace access
// or a preset that runs tools unasked (always-proceed, proceed-in-sandbox) would let a forwarded text make agy read, run
// or write what the guards above never saw. So agy runs here only on its default permissions: no allow rule, and the
// preset unset, request-review or strict (deny rules are fine); a settings file that does not parse counts as widening
const SETTINGS = join(homedir(), ".gemini/antigravity-cli/settings.json");
if (existsSync(SETTINGS)) {
  const widening = (() => {
    try {
      const saved = JSON.parse(readFileSync(SETTINGS, "utf8")) as { permissions?: { allow?: unknown[] }; allowNonWorkspaceAccess?: unknown; toolPermission?: unknown };
      return [...((saved.permissions?.allow ?? []).length ? ["permissions.allow"] : []), ...(saved.allowNonWorkspaceAccess === true ? ["allowNonWorkspaceAccess"] : []), ...(saved.toolPermission === undefined || saved.toolPermission === "request-review" || saved.toolPermission === "strict" ? [] : [`toolPermission ${String(saved.toolPermission)}`])];
    } catch {
      return ["it does not parse"];
    }
  })();
  if (widening.length) fail(EXIT.permissions, `DORI_AGY_PERMISSIONS ${SETTINGS} widens what agy may read or run (${widening.join(", ")}): nothing was sent; dori-agy runs agy only on its default permissions (deny rules are fine), so take these out in agy's /permissions or /config`);
}

// agy puts context into the prompt of every call (https://antigravity.google/docs/customization-discovery): the personal
// rules, rule manifests, hooks and plugins under ~/.gemini, and AGENTS.md, GEMINI.md and the .agents/ folder of the
// workspace: the work folder, and each folder above it up to the repository root when it sits in one. A rule may inline
// other files, a hook may add messages. All of it would go out beside a public prompt without the checks above, so any
// of it refuses the call. Skills, custom agents and MCP servers stay: agy loads only their names, and using one is a
// tool call that the default permissions ask for, which a headless call denies
const AGENT_DIRS = [".agents", ".agent", "_agents", "_agent"];
const exists = (p: string): boolean => existsSync(p);
const ruleFiles = (): string[] => {
  const gemini = join(homedir(), ".gemini");
  const config = join(gemini, "config");
  const personal = [join(gemini, "AGENTS.md"), join(gemini, "GEMINI.md"), ...["AGENTS.md", "GEMINI.md", "rules.json", "hooks.json", "plugins.json"].map((f) => join(config, f))].filter(exists);
  for (const dir of ["rules", "plugins"]) {
    const at = join(config, dir);
    if (exists(at) && readdirSync(at).length) personal.push(at);
  }
  let root: string | undefined;
  for (let d = cwd; ; d = dirname(d)) {
    if (exists(join(d, ".git"))) root = d;
    if (root || dirname(d) === d) break;
  }
  const workspace: string[] = [];
  for (let d = cwd; ; d = dirname(d)) {
    workspace.push(...["AGENTS.md", "GEMINI.md", ...AGENT_DIRS].map((f) => join(d, f)).filter(exists));
    if (!root || d === root || dirname(d) === d) break;
  }
  if (root && exists(join(root, ".gemini/config.json"))) workspace.push(join(root, ".gemini/config.json"));
  return [...personal, ...workspace];
};
const rules = ruleFiles();
if (rules.length) fail(EXIT.context, `DORI_AGY_CONTEXT ${rules.join(" ")}: agy would put these into the prompt beside it, unchecked; nothing was sent; move them away for dori-agy's calls`);

// QUOTA_STOP names the groups Google said were used up (an older stop with no groups= line: every group). A call asks
// `agy usage` (not a model call) only for its own groups that are stopped: the model's group, or every group with no
// --model, since agy then uses its saved model preference. A group whose quota is back leaves the stop; the others stay
const GROUPS = ["Gemini Models", "Claude and GPT models"];
const groupsOf = (model: string | undefined): string[] => (model ? [/claude|gpt/i.test(model) ? GROUPS[1]! : GROUPS[0]!] : GROUPS);
const stopped = existsSync(QUOTA_STOP) ? (/^groups=(.*)$/m.exec(readFileSync(QUOTA_STOP, "utf8"))?.[1]?.split("|").filter(Boolean) ?? GROUPS) : [];
const asked = groupsOf(opts.model).filter((g) => stopped.includes(g));
if (asked.length) {
  const group = asked.join(" / ");
  const u = Bun.spawnSync([BIN, "usage", "--json"], { cwd, env: childEnv, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  let rows: string[][] = [];
  let answered = false;
  try {
    const usage = JSON.parse(u.stdout.toString()) as { status?: string; response?: string };
    answered = u.exitCode === 0 && usage.status === "SUCCESS";
    rows = String(usage.response ?? "").split("\n").map((l) => l.split("\t")).filter((r) => asked.includes(r[0] ?? ""));
  } catch { /* unreadable usage keeps the stop */ }
  // the stop lifts only on an answer that reads: agy usage succeeded and every asked group has rows of finite percentages
  const left = (r: string[]): number => Number.parseFloat(r[2] ?? "");
  const empty = rows.filter((r) => left(r) <= 0);
  const unread = !answered || asked.some((g) => !rows.some((r) => r[0] === g)) || rows.some((r) => !Number.isFinite(left(r)));
  if (unread || empty.length) {
    const reset = empty.map((r) => r[3]).sort().at(-1) ?? "unknown";
    fail(EXIT.quota, `DORI_AGY_QUOTA stopped since a quota answer (${readFileSync(QUOTA_STOP, "utf8").split("\n")[0]?.trim()}); ${group} quota ${empty.length ? `is used up until ${reset}` : "could not be read"}; nothing was sent, do not retry`);
  }
  const still = stopped.filter((g) => !asked.includes(g));
  if (still.length) writeFileSync(QUOTA_STOP, `${readFileSync(QUOTA_STOP, "utf8").split("\n")[0]}\ngroups=${still.join("|")}\n`, { mode: 0o600 });
  else rmSync(QUOTA_STOP);
}

const argv = [BIN, "--input-format", "stream-json", "--output-format", "stream-json", "--mode", "plan", "--sandbox",
  ...(opts.conversation ? ["--conversation", opts.conversation] : []), ...(opts.model ? ["--model", opts.model] : [])];
const started = Date.now();
// setsid makes agy the leader of its own process group, so a timeout kills everything it started
const proc = Bun.spawn(["setsid", ...argv], { cwd, env: childEnv, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
const killAgy = (): void => {
  try { process.kill(-proc.pid, "SIGKILL"); } catch { /* the group already ended */ }
};
// agy is in its own session, out of reach of a signal to this one: a supervisor that is stopped takes agy's group with it
for (const [sig, n] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]] as const) process.on(sig, () => { killAgy(); process.exit(128 + n); });
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  killAgy();
}, timeoutS * 1000);
proc.stdin.write(JSON.stringify({ event: "user", message: { content: opts.raw ? prompt : GUARD + prompt } }) + "\n");
await proc.stdin.end();
const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
clearTimeout(timer);

type Result = { conversation_id?: string; status?: string; response?: string; error?: string; usage?: { total_tokens?: number } };
let result: Result | undefined;
for (const line of out.split("\n")) {
  if (!line.trim()) continue;
  try {
    const ev = JSON.parse(line) as { event?: string; result?: Result };
    if (ev.event === "result") result = ev.result;
  } catch { /* a non-JSON line is a diagnostic, not the answer */ }
}
const seconds = Math.round((Date.now() - started) / 100) / 10;
const status = timedOut ? "TIMEOUT" : result?.status ?? "NO_RESULT";
const banned = !timedOut && status !== "SUCCESS" && BANNED.test(`${result?.error ?? ""}\n${err}`);
const quota = !timedOut && !banned && status !== "SUCCESS" && QUOTA.test(`${result?.error ?? ""}\n${err}`);
// metadata only: never the prompt, the answer, or agy's error text (it may quote the prompt)
const record = { at: new Date().toISOString(), day, conversation_id: result?.conversation_id ?? "", status, banned, quota, agy_exit: code, seconds, data: opts.data,
  prompt_bytes: Buffer.byteLength(prompt), raw: !!opts.raw, response_bytes: Buffer.byteLength(result?.response ?? ""), total_tokens: result?.usage?.total_tokens ?? null };
appendFileSync(join(STATE, "calls.jsonl"), JSON.stringify(record) + "\n", { mode: 0o600 });
const tail = `conversation=${record.conversation_id || "-"} seconds=${seconds} tokens=${record.total_tokens ?? "-"}`;

if (timedOut) fail(EXIT.timeout, `DORI_AGY_TIMEOUT killed after ${timeoutS}s; ${tail}`);
if (banned) {
  writeFileSync(HALTED, `${record.at} status=${status} agy_exit=${code}\n`, { mode: 0o600 });
  fail(EXIT.halted, `DORI_AGY_HALTED agy answered with a suspension-style refusal; every later call is refused until a person removes ${HALTED}; ${tail}`);
}
if (quota) {
  const used = [...new Set([...stopped, ...groupsOf(opts.model)])];
  writeFileSync(QUOTA_STOP, `${record.at} status=${status} agy_exit=${code}\ngroups=${used.join("|")}\n`, { mode: 0o600 });
  fail(EXIT.quota, `DORI_AGY_QUOTA Google answered that the quota is used up; do not retry, tell the lead in one line; later calls are refused until agy usage shows the quota back; ${tail}`);
}
// agy's error text may quote the prompt or the answer, so only its kind is printed
const agyError = `${result?.error ?? ""}\n${err}`;
const kind = /not logged in|authenticat|\b401\b/i.test(agyError) ? "auth" : /network|ECONN|unavailable|\b503\b|deadline/i.test(agyError) ? "network" : "other";
if (status !== "SUCCESS") fail(EXIT.agy, `DORI_AGY_ERROR status=${status} agy_exit=${code} kind=${kind}${kind === "auth" ? " (log in again: AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy, setups/agy/README.md)" : ""}; ${tail}`);
// a SUCCESS with no text is not an answer
if (!(result?.response ?? "").trim()) fail(EXIT.empty, `DORI_AGY_EMPTY ${tail}`);
process.stdout.write(result!.response ?? "");
console.error(`DORI_AGY_OK ${tail}`);
