import { expect, test } from "bun:test";
import { dashboardHealthy, ensureCentral } from "./central";

test("distinguishes starting, ready, and unrelated services on the same port", async () => {
	let service: string | undefined = "omp-dashboard";
	let ready = false;
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(_request, bound) {
		return Response.json({ ok: true, service, port: bound.port, pid: process.pid, ready });
	} });
	const envKey = "OMP_DASHBOARD_PORT";
	const previous = process.env[envKey];
	try {
		process.env[envKey] = String(server.port);
		const pending = await ensureCentral();
		expect(pending.ok).toBe(true);
		expect(pending.warning).toBeDefined();
		expect(await dashboardHealthy()).toBe(false);
		ready = true;
		expect(await dashboardHealthy()).toBe(true);
		expect((await ensureCentral()).warning).toBeUndefined();
		service = "another-service";
		expect(await dashboardHealthy()).toBe(false);
		expect(await ensureCentral()).toMatchObject({ ok: false, error: expect.stringContaining("different HTTP endpoint") });
	} finally {
		server.stop(true);
		if (previous === undefined) delete process.env[envKey];
		else process.env[envKey] = previous;
	}
});
