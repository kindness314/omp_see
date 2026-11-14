import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

test("statistics recover when the database is created after startup", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "omp-db-recovery-"));
	try {
		const script = `
			import { Database } from "bun:sqlite";
			import { statsSnapshot } from "./src/collector";
			const root = process.env.TEST_ROOT;
			const file = root + "/stats.db";
			let now = Date.now();
			Date.now = () => now;
			const paths = { home: root, ompRoot: root, agentDir: root, statsDb: file, modelsFile: "", configFile: "" };
			if (!statsSnapshot(paths).error) throw Error("missing database was not reported");
			const db = new Database(file);
			db.run("CREATE TABLE messages (session_file TEXT, timestamp INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER, total_tokens INTEGER, cost_total REAL, cost_unpriced INTEGER, error_message TEXT, duration INTEGER, agent_type TEXT, provider TEXT, model TEXT)");
			db.run("CREATE TABLE tool_calls (timestamp INTEGER, is_error INTEGER, tool_name TEXT, agent_type TEXT)");
			db.run("INSERT INTO messages VALUES ('s', ?, 5, 0, 0, 0, 5, 1, 0, NULL, 0, 'main', 'test', 'model')", [Date.now()]);
			db.close();
			now += 1300;
			const result = statsSnapshot(paths);
			if (result.error || result.today.total !== 5) throw Error(JSON.stringify(result));
		`;
		const child = Bun.spawn([process.execPath, "-e", script], { cwd: path.join(import.meta.dir, ".."), env: { ...process.env, TEST_ROOT: dir }, stdout: "pipe", stderr: "pipe" });
		const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 30_000);
