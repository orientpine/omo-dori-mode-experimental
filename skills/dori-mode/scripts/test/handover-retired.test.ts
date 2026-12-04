import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test.each(["audit", "gap", "audit-summary"])("dori handover %s (removed, owner Q740) is refused before any handover file or unit", async (word) => {
  // Given: a configured lead, so a word that fell through would start the lead handover
  const dir = mkdtempSync(join(tmpdir(), "dori-handover-retired-"));
  const stateDir = join(dir, "state");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ stateDir, leadPane: "aoe_Dori_0a1b2c3d", watchLog: join(dir, "watch.log") }));
  const env: Record<string, string | undefined> = { ...process.env, DORI_CONFIG: join(dir, "config.json"), DORI_ENV_FILE: join(dir, "none.env"), TMUX: undefined, TMUX_PANE: undefined };
  delete env["DORI_STATE_DIR"];
  // When
  const proc = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "handover", word, "lead", "--dry-run"], { env, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  // Then
  expect(code).not.toBe(0);
  expect(`${out}${err}`).toContain(`HANDOVER_REFUSED unknown subcommand ${word}`);
  expect(existsSync(join(stateDir, "handover"))).toBe(false);
});
