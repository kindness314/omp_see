/** Ensures the single shared dashboard process for every omp session on this machine. */

import { tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnDetached } from "./proc";

const ROOT = path.join(import.meta.dir, "..");

export function dashboardPort(): number {
	const value = Number(process.env.OMP_DASHBOARD_PORT || 7317);
	return Number.isFinite(value) && value > 0 ? value : 7317;
}

export async function dashboardHealthy(port = dashboardPort()): Promise<boolean> {
	return await dashboardHealth(port) === "healthy";
}

async function dashboardHealth(port: number): Promise<"healthy" | "collecting" | "occupied" | "unreachable"> {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
			signal: AbortSignal.timeout(3000),
			redirect: "manual",
		});
		if (!response.ok) return "occupied";
		const health = await response.json().catch(() => null);
		if (health?.ok !== true || health.port !== port || !Number.isSafeInteger(health.pid) || health.pid <= 0) return "occupied";
		if (health.service === "omp-dashboard") return health.ready === false ? "collecting" : "healthy";
		if (health.service === undefined && health.mode === "standalone") {
			try {
				const pid = readFileSync(path.join(os.tmpdir(), `omp-dashboard-${port}.pid`), "utf8").trim();
				if (pid === String(health.pid)) {
					process.kill(health.pid, 0);
					return "healthy";
				}
			} catch { /* No matching running dashboard from an earlier version. */ }
		}
		return "occupied";
	} catch {
		return "unreachable";
	}
}

export interface CentralResult {
	ok: boolean;
	url: string;
	error?: string;
	warning?: string;
}

function centralLockTarget(port: number): string {
	return path.join(os.tmpdir(), `omp-dashboard-${port}`);
}

export async function ensureCentral(): Promise<CentralResult> {
	const port = dashboardPort();
	const url = `http://127.0.0.1:${port}/`;
	const checkHealth = async (): Promise<CentralResult | undefined> => {
		const health = await dashboardHealth(port);
		if (health === "healthy") return { ok: true, url };
		if (health === "collecting") return { ok: true, url, warning: "用量快照尚未就绪，面板会显示采集状态。" };
		if (health === "occupied") return { ok: false, url, error: `port ${port} is serving a different HTTP endpoint` };
	};
	const current = await checkHealth();
	if (current) return current;
	const lockTarget = centralLockTarget(port);
	let lease = tryAcquireFileLock(lockTarget);
	for (let attempt = 0; !lease && attempt < 48; attempt++) {
		await Bun.sleep(250);
		const current = await checkHealth();
		if (current) return current;
		lease = tryAcquireFileLock(lockTarget);
	}
	if (!lease) return { ok: false, url, error: "dashboard is still starting; retry /dashboard" };
	const bun = Bun.which("bun") ?? Bun.which("bun.exe");
	if (!bun) {
		lease.release();
		return { ok: false, url, error: "bun executable not found in PATH" };
	}
	try {
		const current = await checkHealth();
		if (current) return current;
		spawnDetached([bun, "run", path.join(ROOT, "src", "standalone.ts"), "--port", String(port), "--strict-port"], {
			cwd: ROOT,
			env: { OMP_DASHBOARD_PORT: String(port) },
		});
		for (let attempt = 0; attempt < 30; attempt += 1) {
			await Bun.sleep(350);
			const current = await checkHealth();
			if (current) return current;
		}
		return { ok: false, url, error: `dashboard did not become healthy on ${url}` };
	} catch (error) {
		return { ok: false, url, error: error instanceof Error ? error.message : String(error) };
	} finally {
		lease.release();
	}
}
