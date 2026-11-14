import { randomUUID } from "node:crypto";
import { ensureCentral } from "./central";

/** One connection per live extension session. Stopping it also cancels retries and acknowledgements. */
export function startSessionRefreshClient(options: {
	profile: string;
	label: string;
	refresh: () => Promise<void>;
}): () => void {
	const id = randomUUID();
	const secret = randomUUID();
	const controller = new AbortController();
	const signal = controller.signal;
	const seen = new Set<string>();
	let pending = Promise.resolve();

	function handleEvent(data: string, baseUrl: string): void {
		let event: { type?: unknown; requestId?: unknown };
		try {
			event = JSON.parse(data);
		} catch {
			return;
		}
		if (event?.type !== "refresh" || typeof event.requestId !== "string" || seen.has(event.requestId)) return;
		const requestId = event.requestId;
		seen.add(requestId);
		pending = pending.then(async () => {
			if (signal.aborted) return;
			let result: { ok: boolean; error?: string };
			try {
				await options.refresh();
				result = { ok: true };
			} catch (error) {
				result = { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
			if (signal.aborted) return;
			try {
				await fetch(new URL("/api/session-refresh/result", baseUrl), {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ id, secret, requestId, ...result }),
					signal,
				});
			} catch {
				// The server reports a disconnect or timeout if the acknowledgement cannot arrive.
			}
		}).catch(() => {});
	}

	async function connect(): Promise<void> {
		while (!signal.aborted) {
			try {
				const central = await ensureCentral();
				if (signal.aborted) break;
				if (!central.ok) throw new Error(central.error || "dashboard unavailable");
				const url = new URL("/api/session-refresh/events", central.url);
				url.search = new URLSearchParams({ id, secret, profile: options.profile, label: options.label }).toString();
				const response = await fetch(url, { signal });
				if (!response.ok || !response.body) throw new Error(`refresh connection failed: ${response.status}`);
				const reader = response.body.getReader();
				const decoder = new TextDecoder();
				let buffer = "";
				let data: string[] = [];
				try {
					while (!signal.aborted) {
						const chunk = await reader.read();
						if (chunk.done) break;
						buffer += decoder.decode(chunk.value, { stream: true });
						let newline: number;
						while ((newline = buffer.indexOf("\n")) !== -1) {
							const line = buffer.slice(0, newline).replace(/\r$/, "");
							buffer = buffer.slice(newline + 1);
							if (!line) {
								if (data.length) handleEvent(data.join("\n"), central.url);
								data = [];
							} else if (line.startsWith("data:")) {
								data.push(line.slice(5).replace(/^ /, ""));
							}
						}
					}
				} finally {
					reader.releaseLock();
				}
			} catch {
				// Re-establish the central service after it exits or restarts.
			}
			if (signal.aborted) break;
			const { promise, resolve } = Promise.withResolvers<void>();
			const timer = setTimeout(done, 2000);
			function done() {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				resolve();
			}
			signal.addEventListener("abort", done, { once: true });
			if (signal.aborted) done();
			await promise;
		}
	}
	void connect().catch(() => {});
	return () => controller.abort();
}
