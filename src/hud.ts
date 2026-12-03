/** Spawns the frameless transparent Electron HUD that talks to the local server. */

import { existsSync } from "node:fs";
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
	try {
		// Electron's per-port singleton lock forwards repeat launches to the existing HUD.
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
