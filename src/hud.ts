/** Spawns the frameless transparent Electron HUD that talks to the local server. */

import { existsSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnDetached } from "./proc";

const ROOT = path.join(import.meta.dir, "..");

function electronBinary(): string | null {
	const candidates =
		process.platform === "win32"
			? [path.join(ROOT, "node_modules", "electron", "dist", "electron.exe")]
			: process.platform === "darwin"
				? [path.join(ROOT, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron")]
				: [path.join(ROOT, "node_modules", "electron", "dist", "electron")];
	for (const candidate of candidates) if (existsSync(candidate)) return candidate;
	return null;
}

function hudPidFile(port: string): string {
	if (process.platform === "win32") {
		return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "omp-hud", port, "hud.pid");
	}
	if (process.platform === "darwin") {
		return path.join(os.homedir(), "Library", "Application Support", "omp-hud", port, "hud.pid");
	}
	return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "omp-hud", port, "hud.pid");
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function hudAlreadyRunning(port: string): boolean {
	const file = hudPidFile(port);
	if (!existsSync(file)) return false;
	try {
		const pid = Number(readFileSync(file, "utf8").trim());
		if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) return true;
	} catch {
		/* stale or unreadable pid file */
	}
	try {
		rmSync(file, { force: true });
	} catch {
		/* ignore */
	}
	return false;
}

export interface HudLaunch {
	ok: boolean;
	message: string;
}

export function launchHud(baseUrl: string): HudLaunch {
	const binary = electronBinary();
	if (!binary) {
		return {
			ok: false,
			message: "Electron is not installed; run `bun install` in the omp-dashboard plugin directory",
		};
	}
	const main = path.join(ROOT, "desktop", "main.cjs");
	let port = "7317";
	try {
		port = new URL(baseUrl).port || port;
	} catch {
		/* keep default */
	}
	if (hudAlreadyRunning(port)) return { ok: true, message: "HUD already running" };
	try {
		spawnDetached([binary, main], {
			cwd: ROOT,
			env: {
				OMP_DASHBOARD_URL: baseUrl,
				OMP_HUD_DEBUG_PORT: process.env.OMP_HUD_DEBUG_PORT,
			},
		});
		return { ok: true, message: "Floating HUD launched" };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : String(error) };
	}
}
