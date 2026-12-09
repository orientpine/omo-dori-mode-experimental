// Runs as the intake UID, never as the gate. Only dori-gate can open the systemd socket.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
try {
  const tools = process.cwd();
  const { saveCard } = await import(pathToFileURL(join(tools, "src/cards/store.ts")).href);
  const { handoffFromEnv } = await import(pathToFileURL(join(tools, "src/inbox/contract.ts")).href);
  const card = JSON.parse(await Bun.stdin.text());
  if (!/^Q[1-9][0-9]{0,8}$/.test(card.id) || typeof card.answer !== "string") throw Error();
  const file = join(process.env.DORI_TOOLS_STATE, "fork-answers", `${card.id}.json`);
  if (existsSync(file)) throw Error(); // never replace a previous intake decision
  saveCard(card, file);
  const status = await handoffFromEnv()(card.answer, "discord");
  if (!["QUEUED", "DELIVERED", "SHADOW"].includes(status)) throw Error();
  process.stdout.write("OK\n");
} catch {
  process.stdout.write("FAILED\n"); process.exitCode = 1; // never log the answer or upstream stderr
}
