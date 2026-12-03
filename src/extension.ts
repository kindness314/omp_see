/**
 * omp extension: ensure the one shared dashboard process and the one floating
 * HUD window. All session data is aggregated from stats.db + recent transcripts,
 * so multiple omp processes share a single interface.
 */

import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { ensureCentral } from "./central";
import { resolvePaths } from "./collector";
import { launchHud } from "./hud";
import { startSessionRefreshClient } from "./session-refresh-client";

type AnyContext = ExtensionContext & {
	mode: string;
	agent?: { kind?: string };
	ui: { notify(message: string, level?: string): void };
};

async function openDashboard(ctx: AnyContext): Promise<void> {
	try {
		const central = await ensureCentral();
		if (!central.ok) throw new Error(central.error || "dashboard unavailable");
		const wantHud = process.env.OMP_HUD !== "0";
		const hud = wantHud ? launchHud(central.url) : { ok: true, message: "HUD disabled" };
		if (!hud.ok) ctx.ui.notify(`omp HUD: ${hud.message}`, "warning");
		ctx.ui.notify(`omp dashboard · ${central.url}${central.warning ? ` · ${central.warning}` : ""}`, central.warning ? "warning" : "info");
	} catch (error) {
		ctx.ui.notify(`omp dashboard failed: ${error instanceof Error ? error.message : String(error)}`, "error");
	}
}

export default function dashboardExtension(pi: ExtensionAPI) {
	pi.setLabel("omp dashboard");
	let stopRefresh: (() => void) | undefined;
	const startRefresh = (ctx: AnyContext) => {
		stopRefresh?.();
		stopRefresh = undefined;
		if (ctx.agent?.kind === "sub") return;
		stopRefresh = startSessionRefreshClient({
			profile: path.resolve(resolvePaths().modelsFile),
			label: ctx.sessionManager.getSessionId(),
			refresh: () => ctx.modelRegistry.refresh("online"),
		});
	};

	pi.registerCommand("dashboard", {
		description: "Open the shared omp HUD (all sessions, usage, models, subagents)",
		handler: async (_args, commandCtx) => {
			await openDashboard(commandCtx as unknown as AnyContext);
		},
	});

	pi.on("session_start", async (_event, rawCtx) => {
		const ctx = rawCtx as AnyContext;
		startRefresh(ctx);
		if (ctx.agent?.kind === "sub") return;
		if (process.env.OMP_DASHBOARD_AUTOSTART === "1") await openDashboard(ctx);
	});
	pi.on("session_switch", (_event, ctx) => startRefresh(ctx as AnyContext));
	pi.on("session_branch", (_event, ctx) => startRefresh(ctx as AnyContext));
	pi.on("session_shutdown", () => {
		stopRefresh?.();
		stopRefresh = undefined;
	});
}
