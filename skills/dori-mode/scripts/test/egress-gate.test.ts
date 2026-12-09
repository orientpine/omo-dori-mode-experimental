import { test } from "bun:test";
import { join } from "node:path";

const cwd = join(import.meta.dir, "../../setups/egress-gate");

async function run(command: string[]) {
  const p = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe", timeout: 8000, killSignal: "SIGKILL" });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if (code !== 0) throw new Error(`${command.at(-1)} exited ${code}\n${out}\n${err}`);
  return out;
}

// The adapter changes proxy environment variables: keep it in its own process as well.
const cases: [string, string[]][] = [["web-window adapter", [process.execPath, "test", "./omo-web-window.test.js"]]];
if (process.platform === "linux") {
  const ids = await run(["python3", "-IB", "-c", `
import unittest
for module in unittest.defaultTestLoader.discover(".", pattern="test_gate.py"):
    for cls in module:
        for case in cls:
            print(case.id().removeprefix("test_gate."))
`]);
  if (!ids.trim()) throw new Error("No egress gate unittests discovered");
  for (const id of ids.trim().split("\n")) {
    cases.push([id, ["python3", "-IB", "test_gate.py", "-q", id]]);
  }
}

// Allow the child's own deadline to fire and its diagnostic pipes to drain before Bun ends the case.
for (const [name, command] of cases) test(`egress gate: ${name}`, async () => {
  await run(command);
}, 10_000);
