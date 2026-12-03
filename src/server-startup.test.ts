import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sessionsSnapshot, statsSnapshot } from "./collector";
import { startServer } from "./server";
import type { TranscriptWorkerSnapshot } from "./transcript-worker";

test("keeps the same event stream until the first usage snapshot arrives", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "omp-startup-"));
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: path.join(root, "stats.db"), modelsFile: "", configFile: "" };
	let snapshot: TranscriptWorkerSnapshot | null = null;
	const server = await startServer({
		mode: "standalone", cwd: root, snapshots: () => snapshot,
		currentModel: () => null, availableModels: () => [], contextUsage: () => null,
		setModel: async () => ({ ok: false, message: "standalone" }),
	}, 0, { strictPort: true, paths });
	try {
		const signal = AbortSignal.timeout(3500);
		const stream = await fetch(new URL("/api/events", server.url), { signal });
		const health = await fetch(new URL("/api/health", server.url), { signal });
		expect(await health.json()).toMatchObject({ service: "omp-dashboard", ready: false });
		expect(stream.status).toBe(200);
		expect(stream.headers.get("content-type")).toContain("text/event-stream");
		for (const [route, body] of [
			["/api/providers/upsert", { provider: { id: "fixture", auth: 123 } }],
			["/api/models/add", { provider: "fixture", model: { id: "one", api: {} } }],
		] as const) {
			const invalid = await fetch(new URL(route, server.url), { method: "POST", body: JSON.stringify(body), signal });
			expect(invalid.status).toBe(400);
		}
		const reader = stream.body!.getReader();
		try {
			const pending = await fetch(new URL("/api/live", server.url), { signal });
			expect(pending.status).toBe(503);
			const collectedAt = Date.now() - 100;
			snapshot = { collectedAt, latest: null, stats: statsSnapshot(paths), sessions: sessionsSnapshot(paths, undefined, []) };
			const decoder = new TextDecoder();
			let data = "";
			while (!data.includes("data: ") || !data.endsWith("\n\n")) {
				const { done, value } = await reader.read();
				if (done) throw new Error("Event stream closed before the first snapshot");
				data += decoder.decode(value, { stream: true });
			}
			const frame = JSON.parse(data.split("\n").find(line => line.startsWith("data: "))!.slice(6));
			expect(frame.type).toBe("live");
			const ready = await fetch(new URL("/api/health", server.url), { signal });
			expect(await ready.json()).toMatchObject({ ready: true });
			expect(frame.data.aggregateAt).toBe(collectedAt);
			snapshot.collectedAt = Date.now() - 16_000;
			const stale = await fetch(new URL("/api/health", server.url), { signal });
			expect(await stale.json()).toMatchObject({ ready: false, collection: { ageMs: expect.any(Number) } });
			const lastGood = await fetch(new URL("/api/live", server.url), { signal });
			expect(lastGood.status).toBe(200);
		} finally { await reader.cancel(); }
	} finally {
		server.stop();
		await rm(root, { recursive: true, force: true });
	}
});