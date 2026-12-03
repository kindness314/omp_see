import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFile, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { activeTranscriptStats, sessionKey, sessionsSnapshot, statsSnapshot } from "./collector";
import type { TranscriptWorkerMessage, TranscriptWorkerSnapshot } from "./transcript-worker";

test("adds only unindexed transcript messages even when the database contains other entries", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "omp-usage-"));
  const dir = path.join(root, "sessions", "project");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "2026-01-01_00000000-0000-0000-0000-000000000001.jsonl");
  const dbPath = path.join(root, "stats.db");
  const db = new Database(dbPath);
  db.run(`CREATE TABLE messages (session_file TEXT, entry_id TEXT, timestamp INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_tokens INTEGER, cost_total REAL, cost_unpriced INTEGER, error_message TEXT, duration INTEGER, agent_type TEXT, provider TEXT, model TEXT)`);
  db.run(`CREATE TABLE tool_calls (session_file TEXT, entry_id TEXT, tool_call_id TEXT, timestamp INTEGER, is_error INTEGER, tool_name TEXT, agent_type TEXT, UNIQUE(session_file, tool_call_id))`);
  const now = Date.now();
  for (const [id, tokens, cost] of [["a", 100, 2], ["z", 50, 1], ["d", 40, 0]] as const) {
    db.run("INSERT INTO messages VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, 0, NULL, 0, 'main', 'test', 'model')", [file, id, now, tokens, tokens, cost]);
  }
  db.close();
  const message = (id: string, tokens: number, cost: number) => JSON.stringify({ type: "message", id, timestamp: new Date(now).toISOString(), message: { role: "assistant", usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, cost: { total: cost } } } });
  await writeFile(file, [message("a", 100, 2), message("b", 10, 1), message("c", 25, 0)].join("\n") + "\n");
  for (let i = 0; i < 15; i++) {
    const other = path.join(dir, `2026-01-01_00000000-0000-0000-0000-${String(i + 2).padStart(12, "0")}.jsonl`);
    await writeFile(other, [message(`indexed-${i}`, 10, 1), message(`live-${i}`, 20, 0)].join("\n") + "\n");
    const indexed = new Database(dbPath);
    indexed.run("INSERT INTO messages VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, 0, NULL, 0, 'main', 'test', 'model')", [other, `indexed-${i}`, now, 10, 10, 1]);
    indexed.close();
  }
  const paths = { home: root, ompRoot: root, agentDir: root, statsDb: dbPath, modelsFile: "", configFile: "" };
  try {
    const live = activeTranscriptStats(paths);
    const snapshot = sessionsSnapshot(paths, file, live);
    const today = snapshot.today;
    expect(live).toHaveLength(16);
    expect(today.total).toBe(675);
    expect(today.input).toBe(675);
    expect(today.cost).toBe(19);
    expect(today.requests).toBe(35);
    expect(today.unpriced).toBe(17);
    expect(snapshot.rows.find(row => row.file === file)?.todayUnpriced).toBe(2);
  } finally { await rm(root, { recursive: true, force: true }).catch(() => {}); }
});

test("reconciles path aliases, partial request and tool imports, and full session history", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "omp-partial-sync-"));
  const dir = path.join(root, "sessions", "project");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "session.jsonl");
  const alternate = process.platform === "win32"
    ? file.toUpperCase().replaceAll("\\", "/")
    : `${dir}/./session.jsonl`;
  const paths = { home: root, ompRoot: root, agentDir: root, statsDb: path.join(root, "stats.db"), modelsFile: "", configFile: "" };
  const db = new Database(paths.statsDb);
  try {
    db.run(`CREATE TABLE messages (session_file TEXT, entry_id TEXT, timestamp INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_tokens INTEGER, cost_total REAL, cost_unpriced INTEGER, error_message TEXT, duration INTEGER, agent_type TEXT, provider TEXT, model TEXT, UNIQUE(session_file, entry_id))`);
    db.run(`CREATE TABLE tool_calls (session_file TEXT, entry_id TEXT, tool_call_id TEXT, timestamp INTEGER, is_error INTEGER, tool_name TEXT, agent_type TEXT, UNIQUE(session_file, tool_call_id))`);
    const now = Date.now();
    const old = now - 90 * 86_400_000;
    const insertMessage = (id: string, at: number, model: string, input: number, cost: number, unpriced = 0, output = 2, indexedFile = alternate) =>
      db.run("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 3, 4, ?, ?, ?, NULL, 0, 'main', 'test', ?)", [indexedFile, id, at, input, output, input + output + 7, cost, unpriced, model]);
    const insertTool = (entry: string, id: string, at: number, errors: number, name: string) =>
      db.run("INSERT INTO tool_calls VALUES (?, ?, ?, ?, ?, ?, 'main')", [alternate, entry, id, at, errors, name]);
    insertMessage("historic", old, "old-model", 80, 1, 0, 2, file);
    insertTool("historic", "old-tool", old, 1, "read");
    expect(statsSnapshot(paths).today.requests).toBe(0);
    insertMessage("imported", now, "model-a", 10, 2, 1);
    insertTool("imported", "task-a", now, 0, "task");

    const message = (id: string, model: string, output: number, cost: number, content: object[] = []) => JSON.stringify({ type: "message", id, timestamp: new Date(now).toISOString(), message: { role: "assistant", provider: "test", model, usage: { input: 10, output, cacheRead: 3, cacheWrite: 4, cost: { total: cost } }, content } });
    const call = (id: string, name: string) => ({ type: "toolCall", id, name });
    const start = (toolCallId: string) => JSON.stringify({ type: "custom", customType: "tool_execution_start", id: `start-${toolCallId}`, timestamp: new Date(now).toISOString(), data: { toolCallId, toolName: "task" } });
    await writeFile(file, [
      message("imported", "model-a", 2, 2, [call("task-a", "task"), call("task-b", "task")]),
      start("task-a"), start("task-b"),
      message("live-a", "model-a", 5, 3),
      message("live-b", "model-b", 7, 0),
      JSON.stringify({ type: "message", id: "result", timestamp: new Date(now).toISOString(), message: { role: "toolResult", toolCallId: "task-b", isError: true } }),
    ].join("\n") + "\n");
    const live = activeTranscriptStats(paths);
    const result = sessionsSnapshot(paths, file, live);
    expect(sessionKey("C:/Work/./Project/session.jsonl")).toBe(sessionKey("c:\\work\\project\\SESSION.JSONL"));
    expect(result.today).toMatchObject({ requests: 3, sessions: 1, input: 30, output: 14, cacheRead: 9, cacheWrite: 12, total: 65, cost: 5, unpriced: 2, toolCalls: 2, toolErrors: 1, taskCalls: 2 });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ key: sessionKey(file), requests: 4, input: 110, output: 16, cacheRead: 12, cacheWrite: 16, total: 154, cost: 6, unpriced: 2, startedAt: old, toolCalls: 3, toolErrors: 2, taskCalls: 2, todayTokens: 65, todayRequests: 3 });
    expect(result.rows[0]?.models).toEqual([
      { provider: "test", model: "model-a", requests: 2, tokens: 41, cost: 5 },
      { provider: "test", model: "old-model", requests: 1, tokens: 89, cost: 1 },
      { provider: "test", model: "model-b", requests: 1, tokens: 24, cost: 0 },
    ]);
    expect(result.byModel).toMatchObject([
      { provider: "test", model: "model-a", requests: 2, tokens: 41, output: 7, cost: 5, unpriced: 1 },
      { provider: "test", model: "model-b", requests: 1, tokens: 24, output: 7, cost: 0, unpriced: 1 },
    ]);

    insertMessage("live-a", now, "model-a", 10, 3, 0, 5);
    insertTool("imported", "task-b", now, 1, "task");
    expect(sessionsSnapshot(paths, file, live).today).toEqual(result.today);
    expect(result.allTime.sessions).toBe(1);
    for (let index = 0; index < 60; index++) {
      insertMessage("newer", now + 1, "model-a", 1, 0, 0, 0, path.join(dir, `newer-${index}.jsonl`));
    }
    const crowded = sessionsSnapshot(paths, file, live);
    expect(crowded.rows.find(row => row.key === sessionKey(file))).toEqual(result.rows[0]);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test("counts persisted aliases by session and entry identity", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "omp-db-aliases-"));
  const dir = path.join(root, "sessions", "project");
  const file = path.join(dir, "session.jsonl");
  const alias = process.platform === "win32" ? file.toUpperCase().replaceAll("\\", "/") : `${dir}/./session.jsonl`;
  const other = path.join(root, "other.jsonl");
  const paths = { home: root, ompRoot: root, agentDir: root, statsDb: path.join(root, "stats.db"), modelsFile: "", configFile: "" };
  const db = new Database(paths.statsDb);
  try {
    db.run(`CREATE TABLE messages (session_file TEXT, entry_id TEXT, timestamp INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_tokens INTEGER, cost_total REAL, cost_unpriced INTEGER, error_message TEXT, duration INTEGER, agent_type TEXT, provider TEXT, model TEXT, UNIQUE(session_file, entry_id))`);
    db.run(`CREATE TABLE tool_calls (session_file TEXT, tool_call_id TEXT, timestamp INTEGER, is_error INTEGER, tool_name TEXT, agent_type TEXT, UNIQUE(session_file, tool_call_id))`);
    const now = Date.now();
    const old = now - 90 * 86_400_000;
    const message = (session: string, id: string | null, at: number, tokens: number, cost: number, model = "a") => {
      const output = tokens / 5;
      db.run("INSERT INTO messages VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, 0, NULL, 100, 'sub', 'test', ?)", [session, id, at, tokens - output, output, tokens, cost, model]);
    };
    const tool = (session: string, id: string | null, at: number, name: string, error = 0) =>
      db.run("INSERT INTO tool_calls VALUES (?, ?, ?, ?, ?, 'sub')", [session, id, at, error, name]);
    message(file, "shared", now, 10, 2);
    message(alias, "shared", now, 10, 2);
    message(alias, "unique", now, 20, 3, "b");
    message(other, "shared", now, 30, 4);
    message(file, null, now, 5, 0);
    message(alias, null, now, 5, 0);
    message(file, "old", old, 80, 8);
    message(alias, "old", old, 80, 8);
    tool(file, "shared", now, "task");
    tool(alias, "shared", now, "task", 1);
    tool(alias, "unique", now, "read");
    tool(other, "shared", now, "task");
    tool(file, null, now, "read");
    tool(alias, null, now, "read");
    tool(file, "old", old, "read");
    tool(alias, "old", old, "read");

    const stats = statsSnapshot(paths);
    expect(stats.error).toBeUndefined();
    expect(stats.today).toMatchObject({ requests: 5, sessions: 2, input: 56, output: 14, total: 70, cost: 9, unpriced: 2, avgTps: 28, toolCalls: 5, toolErrors: 1, taskCalls: 2 });
    expect(stats.series).toMatchObject([{ requests: 5, tokens: 70, cost: 9 }]);
    expect(stats.byModel).toMatchObject([
      { provider: "test", model: "a", requests: 4, tokens: 50, output: 10, cost: 6, unpriced: 2, tps: 25 },
      { provider: "test", model: "b", requests: 1, tokens: 20, output: 4, cost: 3, unpriced: 0, tps: 40 },
    ]);
    expect(stats.recentAgents).toEqual({ sessions: 2, messages: 5, toolCalls: 5 });
    expect(stats.activeSessions).toBe(2);

    const sessions = sessionsSnapshot(paths, undefined, null);
    expect(sessions.error).toBeUndefined();
    expect(sessions.today).toEqual(stats.today);
    expect(sessions.byModel).toEqual(stats.byModel);
    expect(sessions.allTime).toEqual({ sessions: 2, requests: 6, tokens: 150, cost: 17 });
    expect(sessions.rows.find(row => row.key === sessionKey(file))).toMatchObject({
      requests: 5, total: 120, cost: 13, unpriced: 2, agentMessages: 5,
      todayRequests: 4, todayTokens: 40, todayCost: 5, todayUnpriced: 2,
      toolCalls: 5, toolErrors: 1, taskCalls: 1,
      models: [
        { model: "a", requests: 4, tokens: 100, cost: 10 },
        { model: "b", requests: 1, tokens: 20, cost: 3 },
      ],
      tools: [{ name: "read", calls: 4, errors: 0 }, { name: "task", calls: 1, errors: 1 }],
    });

    await mkdir(dir, { recursive: true });
    const timestamp = new Date(now).toISOString();
    await writeFile(file, [
      { type: "message", id: "shared", timestamp, message: { role: "assistant", usage: { totalTokens: 10, cost: { total: 2 } }, content: [{ type: "toolCall", id: "shared", name: "task" }] } },
      { type: "message", timestamp, message: { role: "toolResult", toolCallId: "shared", isError: true } },
      { type: "message", id: "live-only", timestamp, message: { role: "assistant", provider: "test", model: "b", usage: { input: 11, totalTokens: 11, cost: { total: 1 } } } },
    ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
    const live = sessionsSnapshot(paths, file, activeTranscriptStats(paths));
    expect(live.today).toMatchObject({ requests: 6, sessions: 2, total: 81, cost: 10, toolCalls: 5, toolErrors: 1 });
    expect(live.allTime).toEqual(sessions.allTime);
    expect(db.query("SELECT COUNT(*) AS count FROM messages").get()).toEqual({ count: 8 });
    expect(db.query("SELECT COUNT(*) AS count FROM tool_calls").get()).toEqual({ count: 8 });
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test.each(["missing", "incompatible"])("retains indexed message usage with a %s tool table", async (schema) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "omp-partial-schema-"));
  const file = path.join(root, "sessions", "project", "session.jsonl");
  const paths = { home: root, ompRoot: root, agentDir: root, statsDb: path.join(root, "stats.db"), modelsFile: "", configFile: "" };
  const db = new Database(paths.statsDb);
  try {
    db.run(`CREATE TABLE messages (session_file TEXT, entry_id TEXT, timestamp INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_tokens INTEGER, cost_total REAL, cost_unpriced INTEGER, error_message TEXT, duration INTEGER, agent_type TEXT, provider TEXT, model TEXT)`);
    if (schema === "incompatible") db.run(`CREATE TABLE tool_calls (session_file TEXT, tool_call_id TEXT, timestamp INTEGER, tool_name TEXT, agent_type TEXT)`);
    const now = Date.now() + 1000;
    db.run("INSERT INTO messages VALUES (?, 'indexed', ?, 10, 0, 0, 0, 10, 1, 0, NULL, 0, 'main', 'test', 'model')", [file, now]);
    await mkdir(path.dirname(file), { recursive: true });
    const message = (id: string, total: number) => JSON.stringify({ type: "message", id, timestamp: new Date(now).toISOString(), message: { role: "assistant", usage: { input: total, totalTokens: total } } });
    await writeFile(file, `${message("indexed", 10)}\n${message("live", 5)}\n`);
    const stats = statsSnapshot(paths);
    expect(stats.error).toContain(schema === "missing" ? "no such table" : "no such column");
    expect(stats.today).toMatchObject({ requests: 1, total: 10 });
    expect(stats.series).toMatchObject([{ requests: 1, tokens: 10 }]);
    const sessions = sessionsSnapshot(paths, file, activeTranscriptStats(paths));
    expect(sessions.error).toBe(stats.error);
    expect(sessions.today).toMatchObject({ requests: 2, total: 15 });
    expect(sessions.rows[0]).toMatchObject({ requests: 2, total: 15 });
    expect(sessions.allTime).toMatchObject({ requests: 1, tokens: 10 });
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test("reconciles tools indexed before messages across local midnight", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "omp-tool-first-"));
  const file = path.join(root, "sessions", "project", "session.jsonl");
  const paths = { home: root, ompRoot: root, agentDir: root, statsDb: path.join(root, "stats.db"), modelsFile: "", configFile: "" };
  const db = new Database(paths.statsDb);
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const dayStart = midnight.getTime();
  try {
    db.run(`CREATE TABLE messages (session_file TEXT, entry_id TEXT, timestamp INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_tokens INTEGER, cost_total REAL, cost_unpriced INTEGER, error_message TEXT, duration INTEGER, agent_type TEXT, provider TEXT, model TEXT)`);
    db.run(`CREATE TABLE tool_calls (session_file TEXT, tool_call_id TEXT, timestamp INTEGER, is_error INTEGER, tool_name TEXT, agent_type TEXT)`);
    db.run("INSERT INTO tool_calls VALUES (?, 'indexed', ?, 0, 'task', 'main')", [file, dayStart - 1]);
    db.run("INSERT INTO tool_calls VALUES (?, 'indexed-today', ?, 0, 'task', 'main')", [file, dayStart]);
    db.run("INSERT INTO tool_calls VALUES (?, 'indexed-only', ?, 1, 'read', 'main')", [file, dayStart]);
    await mkdir(path.dirname(file), { recursive: true });
    const message = (id: string, at: number, tool: string) => ({ type: "message", id, timestamp: new Date(at).toISOString(), message: { role: "assistant", usage: { input: 10, totalTokens: 10 }, content: [{ type: "toolCall", id: tool, name: "task" }] } });
    const result = (id: string) => ({ type: "message", timestamp: midnight.toISOString(), message: { role: "toolResult", toolCallId: id, isError: true } });
    const entries = [message("yesterday", dayStart - 1, "indexed-today"), message("today", dayStart, "indexed"), result("indexed")];
    await writeFile(file, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
    const first = sessionsSnapshot(paths, file, activeTranscriptStats(paths));
    expect(first.today).toMatchObject({ toolCalls: 2, toolErrors: 1 });
    await appendFile(file, JSON.stringify(result("indexed-today")) + "\n");
    const sessions = sessionsSnapshot(paths, file, activeTranscriptStats(paths));
    expect(sessions.today).toMatchObject({ requests: 1, total: 10, toolCalls: 2, toolErrors: 2, taskCalls: 1 });
    expect(sessions.rows[0]).toMatchObject({ requests: 2, total: 20, toolCalls: 3, toolErrors: 3, taskCalls: 2, tools: [{ name: "task", calls: 2, errors: 2 }, { name: "read", calls: 1, errors: 1 }] });
    expect(sessions.allTime).toEqual({ sessions: 0, requests: 0, tokens: 0, cost: 0 });
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});

test("refreshes a growing rewrite with unchanged head and old tail", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "omp-transcript-rewrite-"));
  const dir = path.join(root, "sessions", "project");
  const file = path.join(dir, "session.jsonl");
  const paths = { home: root, ompRoot: root, agentDir: root, statsDb: path.join(root, "missing.db"), modelsFile: "", configFile: "" };
  try {
    await mkdir(dir, { recursive: true });
    const timestamp = new Date().toISOString();
    const row = (id: string, tokens: number) => JSON.stringify({ type: "message", id, timestamp, message: { role: "assistant", usage: { input: tokens, totalTokens: tokens } } }) + "\n";
    const padding = JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(1024) } }) + "\n";
    const refresh = () => activeTranscriptStats(paths)[0];
    await writeFile(file, padding + row("middle", 40) + padding);
    expect(refresh()?.usage.total).toBe(40);
    await writeFile(file, padding + row("middle", 90) + padding + row("additional", 7));
    expect(refresh()?.usage.total).toBe(97);
    expect(refresh()?.entries.map(entry => [entry.id, entry.total])).toEqual([["middle", 90], ["additional", 7]]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refreshes appended and rewritten transcripts across local midnight", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "omp-transcript-tail-"));
  const dir = path.join(root, "sessions", "project");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "session.jsonl");
  const paths = { home: root, ompRoot: root, agentDir: root, statsDb: path.join(root, "missing.db"), modelsFile: "", configFile: "" };
  const midnight = new Date();
  midnight.setHours(24, 0, 0, 0);
  const clock = spyOn(Date, "now");
  const row = (id: string, tokens: number, at: number) => JSON.stringify({ type: "message", id, timestamp: new Date(at).toISOString(), message: { role: "assistant", usage: { input: tokens, totalTokens: tokens } } });
  const refresh = () => activeTranscriptStats(paths, 2 * 86_400_000)[0];
  try {
    clock.mockReturnValue(midnight.getTime() - 5000);
    const first = row("first", 10, Date.now());
    const second = row("second", 20, Date.now());
    await writeFile(file, `${first}\n${second.slice(0, -4)}`);
    expect(refresh()?.usage.total).toBe(10);
    clock.mockReturnValue(midnight.getTime() - 1000);
    await appendFile(file, second.slice(-4));
    expect(refresh()?.todayUsage.total).toBe(30);
    await appendFile(file, " invalid");
    expect(refresh()?.todayUsage.total).toBe(10);
    await writeFile(file, `${first}\n${second}\n`);
    expect(refresh()?.todayUsage.total).toBe(30);
    clock.mockReturnValue(midnight.getTime() + 1000);
    expect(refresh()?.todayUsage.total).toBe(0);
    expect(refresh()?.usage.total).toBe(30);
    clock.mockReturnValue(midnight.getTime() + 5000);
    await appendFile(file, `${row("third", 40, Date.now())}\n`);
    expect(refresh()?.todayUsage.total).toBe(40);
    expect(refresh()?.usage.total).toBe(70);
    clock.mockReturnValue(midnight.getTime() + 9000);
    await writeFile(file, `${row("replacement", 90, Date.now())}\n`);
    expect(refresh()?.usage.total).toBe(90);
    clock.mockReturnValue(midnight.getTime() + 13_000);
    await writeFile(file, `${row("grown", 7, Date.now())}\n${row("rewritten", 8, Date.now())}\n`);
    expect(refresh()?.usage.total).toBe(15);
  } finally {
    clock.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("background collector publishes usage before stats tables exist", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "omp-worker-"));
  const dir = path.join(root, "sessions", "project");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "session.jsonl");
  const statsDb = path.join(root, "stats.db");
  new Database(statsDb).close();
  const timestamp = new Date(Date.now() + 15_000).toISOString();
  const message = (total: number) => JSON.stringify({ type: "message", id: String(total), timestamp, message: { role: "assistant", usage: { input: total, totalTokens: total, cost: { total: 1 } } } }) + "\n";
  await writeFile(file, message(10));
  const worker = new Worker(new URL("./transcript-worker.ts", import.meta.url).href);
  const closed = Promise.withResolvers<void>();
  worker.addEventListener("close", () => closed.resolve(), { once: true });
  try {
    const nextTotal = (expected: number) => {
      const { promise, resolve, reject } = Promise.withResolvers<TranscriptWorkerSnapshot>();
      worker.onmessage = ({ data }: MessageEvent<TranscriptWorkerMessage>) => {
        if ("error" in data) reject(new Error(data.error));
        else if (data.sessions.today.total === expected) resolve(data);
      };
      worker.onerror = event => { event.preventDefault(); reject(new Error(event.message)); };
      return promise;
    };
    const first = nextTotal(10);
    worker.postMessage({ home: root, ompRoot: root, agentDir: root, statsDb, modelsFile: "", configFile: "" });
    const initial = await first;
    expect(initial.stats.error).toContain("no such table");
    expect(initial.sessions.error).toContain("no such table");
    const updated = nextTotal(30);
    await writeFile(file, message(10) + message(20));
    await updated;
  } finally {
    worker.terminate();
    await closed.promise;
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}, 15_000);
