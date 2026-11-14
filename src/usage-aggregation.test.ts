import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { activeTranscriptStats, sessionsSnapshot } from "./collector";

test("adds only unindexed transcript messages even when the database contains other entries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "omp-usage-"));
  const dir = path.join(root, "sessions", "project");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "2026-01-01_00000000-0000-0000-0000-000000000001.jsonl");
  const dbPath = path.join(root, "stats.db");
  const db = new Database(dbPath);
  db.run(`CREATE TABLE messages (session_file TEXT, entry_id TEXT, timestamp INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_tokens INTEGER, cost_total REAL, cost_unpriced INTEGER, error_message TEXT, duration INTEGER, agent_type TEXT, provider TEXT, model TEXT)`);
  db.run(`CREATE TABLE tool_calls (session_file TEXT, timestamp INTEGER, is_error INTEGER, tool_name TEXT, agent_type TEXT)`);
  const now = Date.now();
  for (const [id, tokens, cost] of [["a", 100, 2], ["z", 50, 1], ["d", 40, 0]] as const) {
    db.run("INSERT INTO messages VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, 0, NULL, 0, 'main', 'test', 'model')", [file, id, now, tokens, tokens, cost]);
  }
  db.close();
  const message = (id: string, tokens: number, cost: number) => JSON.stringify({ type: "message", id, timestamp: new Date(now).toISOString(), message: { role: "assistant", usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, cost: { total: cost } } } });
  await writeFile(file, [message("a", 100, 2), message("b", 10, 1), message("c", 25, 0)].join("\n") + "\n");
  const paths = { home: root, ompRoot: root, agentDir: root, statsDb: dbPath, modelsFile: "", configFile: "" };
  try {
    const live = activeTranscriptStats(paths);
    const snapshot = sessionsSnapshot(paths, file, live);
    const today = snapshot.today;
    expect(today.total).toBe(225);
    expect(today.input).toBe(225);
    expect(today.cost).toBe(4);
    expect(today.requests).toBe(5);
    expect(today.unpriced).toBe(2);
    expect(snapshot.rows[0].todayUnpriced).toBe(2);
  } finally { await rm(root, { recursive: true, force: true }).catch(() => {}); }
});
