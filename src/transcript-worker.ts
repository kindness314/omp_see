import { collectTranscriptUsage, type Paths, type SessionsSnapshot, type StatsSnapshot } from "./collector";

export interface TranscriptWorkerSnapshot {
	latest: { file: string; model?: { provider: string; id: string } } | null;
	stats: StatsSnapshot;
	sessions: SessionsSnapshot;
	collectedAt: number;
}

export type TranscriptWorkerMessage = TranscriptWorkerSnapshot | { error: string };

self.onmessage = (event: MessageEvent<Paths>) => {
	const paths = event.data;
	const refresh = () => {
		const snapshot: TranscriptWorkerSnapshot = {
			...collectTranscriptUsage(paths),
			collectedAt: Date.now(),
		};
		self.postMessage(snapshot);
	};
	const attempt = () => {
		try {
			refresh();
		} catch (error) {
			self.postMessage({ error: error instanceof Error ? error.message : String(error) });
		}
	};
	setInterval(attempt, 3000);
	attempt();
};
