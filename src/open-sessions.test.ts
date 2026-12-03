import { expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openSessionsSummary, sessionTurnStatus } from "./open-sessions";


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
    await writeFile(file, line({ role: "assistant", stopReason: "length", content: "长".repeat(800_000) }));
    expect(await sessionTurnStatus(file)).toBe("problem");
    await writeFile(file, "{}\n");
    expect(await sessionTurnStatus(file)).toBe("unknown");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("checks more than one batch of sessions using the real lease command", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omp-hud-leases-"));
  const sessionDir = path.join(dir, "sessions", "project");
  await mkdir(sessionDir, { recursive: true });
  const ids = Array.from({ length: 201 }, (_, i) => `${i.toString(16).padStart(8, "0")}-0000-0000-0000-000000000000`);
  try {
    await Promise.all(ids.map(id => writeFile(path.join(sessionDir, `session_${id}.jsonl`), "")));
    const result = await openSessionsSummary({ agentDir: dir } as Parameters<typeof openSessionsSummary>[0]);
    expect(result).toEqual({ open: 0, completed: 0, pending: 0, running: 0, problem: 0, unknown: 0, pendingFiles: [], problemFiles: [] });
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 30_000);
