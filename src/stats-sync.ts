import { runOmp } from "./proc";

const state: { running: boolean; lastSuccess: number | null; error: string | null } = { running: false, lastSuccess: null, error: null };

export function statsSyncSnapshot() {
	return { ...state };
}

export function startStatsSync(): void {
	async function sync() {
		if (state.running) return;
		state.running = true;
		try {
			const result = await runOmp(["stats", "--summary"], 120_000);
			if (result.code !== 0 || result.timedOut) throw new Error(result.timedOut ? "统计同步超时" : "统计同步失败");
			state.lastSuccess = Date.now();
			state.error = null;
		} catch (error) {
			state.error = error instanceof Error ? error.message : String(error);
		} finally {
			state.running = false;
		}
	}
	void sync();
	setInterval(sync, 60_000).unref();
}
