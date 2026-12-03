import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TranscriptWorkerMessage, TranscriptWorkerSnapshot } from "./transcript-worker";

test("publishes indexed usage after the stats tables are created", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "omp-worker-recovery-"));
	const dir = path.join(root, "sessions", "project");
	const dbFile = path.join(root, "stats.db");
	const file = path.join(dir, "session.jsonl");
	const now = Date.now() + 6000;
	const db = new Database(dbFile);
	const worker = new Worker(new URL("./transcript-worker.ts", import.meta.url).href);
	try {
		await mkdir(dir, { recursive: true });
		await writeFile(file, JSON.stringify({ type: "message", id: "one", timestamp: new Date(now).toISOString(), message: { role: "assistant", usage: { input: 10, totalTokens: 10, cost: { total: 1 } } } }) + "\n");
		const firstAttempt = Promise.withResolvers<void>();
		const indexed = Promise.withResolvers<TranscriptWorkerSnapshot>();
		worker.onmessage = ({ data }: MessageEvent<TranscriptWorkerMessage>) => {
			firstAttempt.resolve();
			if (!("error" in data) && data.sessions.allTime.requests === 1) indexed.resolve(data);
		};
		worker.onerror = event => { event.preventDefault(); firstAttempt.resolve(); };
		worker.postMessage({ home: root, ompRoot: root, agentDir: root, statsDb: dbFile, modelsFile: "", configFile: "" });
		await firstAttempt.promise;
		db.run("CREATE TABLE messages (session_file TEXT, entry_id TEXT, timestamp INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_tokens INTEGER, cost_total REAL, cost_unpriced INTEGER, error_message TEXT, duration INTEGER, agent_type TEXT, provider TEXT, model TEXT)");
		db.run("CREATE TABLE tool_calls (session_file TEXT, timestamp INTEGER, is_error INTEGER, tool_name TEXT, agent_type TEXT)");
		db.run("INSERT INTO messages VALUES (?, 'one', ?, 10, 0, 0, 0, 10, 1, 0, NULL, 0, 'main', 'test', 'model')", [file, now]);
		const snapshot = await Promise.race([indexed.promise, Bun.sleep(4000).then(() => { throw new Error("Collector did not recover after database creation"); })]);
		expect(snapshot.sessions.today.total).toBe(10);
		expect(snapshot.stats.today.total).toBe(10);
	} finally {
		worker.terminate();
		db.close();
		await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
	}
}, 6000);
