import type { Paths } from "./collector";
import type { TranscriptWorkerMessage, TranscriptWorkerSnapshot } from "./transcript-worker";

export interface CollectionStatus {
	lastSuccess: number | null;
	error: string | null;
	recovering: boolean;
}

export function superviseTranscript(
	paths: Paths,
	createWorker = () => new Worker(new URL("./transcript-worker.ts", import.meta.url).href),
	deadlineMs = 30_000,
) {
	let snapshot: TranscriptWorkerSnapshot | null = null;
	let worker: Worker | undefined;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let error: string | null = null;
	let recovering = false;

	function restart(reason: string) {
		error = reason;
		recovering = true;
		clearTimeout(timeout);
		const current = worker;
		worker = undefined;
		current?.terminate();
		retry = setTimeout(start, 1000);
	}

	function expectSnapshot() {
		clearTimeout(timeout);
		timeout = setTimeout(() => restart(error || "会话采集超过时限，正在重启"), deadlineMs);
	}

	function start() {
		try {
			const current = createWorker();
			worker = current;
			current.onmessage = ({ data }: MessageEvent<TranscriptWorkerMessage>) => {
				if (worker !== current) return;
				if ("error" in data) {
					error = data.error;
					return;
				}
				snapshot = data;
				error = null;
				recovering = false;
				expectSnapshot();
			};
			current.onerror = event => {
				event.preventDefault();
				if (worker === current) restart(event.message || "会话采集线程异常退出");
			};
			current.postMessage(paths);
			expectSnapshot();
		} catch (failure) {
			restart(failure instanceof Error ? failure.message : String(failure));
		}
	}

	start();
	return {
		snapshot: () => snapshot,
		status: (): CollectionStatus => ({ lastSuccess: snapshot?.collectedAt ?? null, error, recovering }),
		stop() {
			clearTimeout(timeout);
			clearTimeout(retry);
			const current = worker;
			worker = undefined;
			current?.terminate();
		},
	};
}
