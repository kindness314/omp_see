import { expect, test } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { sessionTurnStatus } from "./open-sessions";
import path from "node:path";

test("classifies the latest session turn without carrying old failures forward", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omp-hud-status-"));
  const file = path.join(dir, "session.jsonl");
  const line = (message: object) => JSON.stringify({ type: "message", message }) + "\n";
  try {
    await writeFile(file, line({ role: "assistant", stopReason: "error" }) + line({ role: "user", content: "retry" }) + line({ role: "assistant", stopReason: "stop" }));
    expect(await sessionTurnStatus(file)).toBe("completed");
    await writeFile(file, line({ role: "user", content: "work" }));
    expect(await sessionTurnStatus(file)).toBe("pending");
    await writeFile(file, line({ role: "assistant", stopReason: "error" }));
    expect(await sessionTurnStatus(file)).toBe("problem");
    await writeFile(file, line({ role: "assistant", stopReason: "toolUse" }));
    expect(await sessionTurnStatus(file)).toBe("running");
    await writeFile(file, "{}\n");
    expect(await sessionTurnStatus(file)).toBe("unknown");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
