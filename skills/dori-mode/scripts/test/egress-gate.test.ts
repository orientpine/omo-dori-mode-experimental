import { test } from "bun:test";
import { join } from "node:path";

const cwd = join(import.meta.dir, "../../setups/egress-gate");

async function run(command: string[]) {
  const p = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe", timeout: 5000 });
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if (code !== 0) throw new Error(`${command.at(-1)} exited ${code}\n${out}\n${err}`);
  return out;
}

// Discover each Linux unittest separately: every failure has a name and each case keeps
// Bun's normal per-test deadline, rather than giving the entire suite one enlarged timeout.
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
    test(`egress gate: ${id}`, async () => {
      await run(["python3", "-IB", "test_gate.py", "-q", id]);
    });
  }
}

// The adapter suite changes proxy environment variables; keep it out of the parent process.
test("egress gate: web-window adapter", async () => {
  await run([process.execPath, "test", "./omo-web-window.test.js"]);
});
