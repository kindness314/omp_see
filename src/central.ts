/** Ensures the single shared dashboard process for every omp session on this machine. */

import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnDetached } from "./proc";

const ROOT = path.join(import.meta.dir, "..");

export function dashboardPort(): number {
	const value = Number(process.env.OMP_DASHBOARD_PORT || 7317);
	return Number.isFinite(value) && value > 0 ? value : 7317;
}

export async function dashboardHealthy(port = dashboardPort()): Promise<boolean> {
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
			signal: AbortSignal.timeout(3000),
		});
		return response.ok;
	} catch {
		return false;
	}
}

export interface CentralResult {
	ok: boolean;
	url: string;
	error?: string;
}

function centralLockFile(port: number): string {
	return path.join(os.tmpdir(), `omp-dashboard-${port}.lock`);
}

function centralPidFile(port: number): string {
	return path.join(os.tmpdir(), `omp-dashboard-${port}.pid`);
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function centralRunning(port: number): boolean {
	const file = centralPidFile(port);
	try {
		const pid = Number(readFileSync(file, "utf8").trim());
		if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) return true;
		unlinkSync(file);
	} catch {
		/* missing or unreadable */
	}
	return false;
}

function tryLock(file: string): boolean {
	try {
		const fd = openSync(file, "wx");
		writeSync(fd, String(process.pid));
		closeSync(fd);
		return true;
	} catch {
		return false;
	}
}

function removeStaleLock(file: string): void {
	try {
		if (Date.now() - statSync(file).mtimeMs > 8_000) unlinkSync(file);
	} catch {
		/* missing or inaccessible */
	}
}

export async function ensureCentral(): Promise<CentralResult> {
	const port = dashboardPort();
	const url = `http://127.0.0.1:${port}/`;
	if (await dashboardHealthy(port)) return { ok: true, url };
	if (centralRunning(port)) {
		for (let wait = 0; wait < 16; wait += 1) {
			await Bun.sleep(250);
			if (await dashboardHealthy(port)) return { ok: true, url };
		}
		return { ok: false, url, error: "dashboard process is running but not responding" };
	}
	const lock = centralLockFile(port);
	let owned = false;
	for (let attempt = 0; attempt < 2 && !owned; attempt += 1) {
		owned = tryLock(lock);
		if (owned) break;
		for (let wait = 0; wait < 40; wait += 1) {
			await Bun.sleep(250);
			if (await dashboardHealthy(port)) return { ok: true, url };
		}
		removeStaleLock(lock);
	}
	if (!owned) return { ok: false, url, error: "dashboard is still starting; retry /dashboard" };
	const bun = Bun.which("bun") ?? Bun.which("bun.exe");
	if (!bun) {
		try {
			unlinkSync(lock);
		} catch {
			/* ignore */
		}
		return { ok: false, url, error: "bun executable not found in PATH" };
	}
	try {
		spawnDetached([bun, "run", path.join(ROOT, "src", "standalone.ts"), "--port", String(port), "--strict-port"], {
			cwd: ROOT,
			env: { OMP_DASHBOARD_PORT: String(port) },
		});
		for (let attempt = 0; attempt < 30; attempt += 1) {
			await Bun.sleep(350);
			if (await dashboardHealthy(port)) return { ok: true, url };
		}
		return { ok: false, url, error: `dashboard did not become healthy on ${url}` };
	} catch (error) {
		return { ok: false, url, error: error instanceof Error ? error.message : String(error) };
	} finally {
		try {
			unlinkSync(lock);
		} catch {
			/* ignore */
		}
	}
}
