type Session = {
	id: string;
	secret: string;
	label: string;
	controller: ReadableStreamDefaultController<Uint8Array>;
	cleanup: () => void;
};

type SessionResult = { label: string; ok: boolean; error?: string };
type Pending = {
	session: Session;
	resolve: (result: SessionResult) => void;
	cancelTimer: () => void;
};

const encoder = new TextEncoder();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Coordinates refresh commands and acknowledgements for connected sessions. */
export class SessionRefreshBroker {
	private sessions = new Map<string, Session>();
	private pending = new Map<string, Map<string, Pending>>();
	private stopped = false;

	constructor(private readonly profile: string, private readonly timeoutMs = 60_000) {}

	connect(id: string, secret: string, profile: string, label: string, signal: AbortSignal): Response {
		if (this.stopped) return new Response("server stopped", { status: 503 });
		if (!uuid.test(id) || !uuid.test(secret) || !label.trim() || label.length > 512 || profile !== this.profile) {
			return new Response("invalid session or profile", { status: 403 });
		}
		const previous = this.sessions.get(id);
		if (previous && previous.secret !== secret) return new Response("session already connected", { status: 409 });
		if (previous) this.disconnect(previous, "会话重新连接");

		let session: Session;
		let onAbort: () => void;
		const stream = new ReadableStream<Uint8Array>({
			start: controller => {
				onAbort = () => this.disconnect(session, "会话连接已断开");
				session = { id, secret, label: label.trim(), controller, cleanup: () => signal.removeEventListener("abort", onAbort) };
				this.sessions.set(id, session);
				signal.addEventListener("abort", onAbort, { once: true });
				if (signal.aborted) onAbort();
				else controller.enqueue(encoder.encode("retry: 2000\n\n"));
			},
			cancel: () => {
				signal.removeEventListener("abort", onAbort);
				this.disconnect(session, "会话连接已断开");
			},
		});
		return new Response(stream, { headers: {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-store",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		} });
	}

	acknowledge(body: Record<string, unknown>): boolean {
		if (typeof body.id !== "string" || typeof body.secret !== "string" || typeof body.requestId !== "string" || typeof body.ok !== "boolean") return false;
		const item = this.pending.get(body.requestId)?.get(body.id);
		if (!item || item.session.secret !== body.secret) return false;
		const error = typeof body.error === "string" ? body.error.slice(0, 1000) : undefined;
		this.finish(body.requestId, body.id, { label: item.session.label, ok: body.ok, ...(body.ok ? {} : { error: error || "刷新失败" }) });
		return true;
	}

	async refresh(): Promise<SessionResult[]> {
		const sessions = [...this.sessions.values()];
		const requestId = crypto.randomUUID();
		const requests = new Map<string, Pending>();
		this.pending.set(requestId, requests);
		const frame = encoder.encode(`data: ${JSON.stringify({ type: "refresh", requestId })}\n\n`);
		const results = sessions.map(session => {
			const { promise, resolve } = Promise.withResolvers<SessionResult>();
			const timer = setTimeout(() => this.finish(requestId, session.id, { label: session.label, ok: false, error: "等待会话响应超时" }), this.timeoutMs);
			requests.set(session.id, { session, resolve, cancelTimer: () => clearTimeout(timer) });
			return promise;
		});
		for (const session of sessions) {
			try {
				session.controller.enqueue(frame);
			} catch {
				this.disconnect(session, "会话连接已断开");
			}
		}
		if (sessions.length === 0) this.pending.delete(requestId);
		return Promise.all(results);
	}

	stop(): void {
		this.stopped = true;
		for (const session of [...this.sessions.values()]) this.disconnect(session, "服务已停止");
	}

	private finish(requestId: string, id: string, result: SessionResult): void {
		const requests = this.pending.get(requestId);
		const item = requests?.get(id);
		if (!requests || !item) return;
		item.cancelTimer();
		requests.delete(id);
		if (requests.size === 0) this.pending.delete(requestId);
		item.resolve(result);
	}

	private disconnect(session: Session, reason: string): void {
		if (this.sessions.get(session.id) !== session) return;
		this.sessions.delete(session.id);
		for (const [requestId, requests] of this.pending) {
			if (requests.get(session.id)?.session === session) this.finish(requestId, session.id, { label: session.label, ok: false, error: reason });
		}
		session.cleanup();
		try { session.controller.close(); } catch { /* already closed */ }
	}
}
