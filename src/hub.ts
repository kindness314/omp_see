/**
 * In-process live state shared by every session of one omp process.
 *
 * Extension factories are re-bound for subagent sessions but module state is
 * shared, so the main session's HTTP server can see subagent activity.
 */

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	cost: number;
	requests: number;
}

export interface ModelLite {
	provider: string;
	id: string;
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
}

export interface LiveAgent {
	id: string;
	name: string;
	kind: "main" | "sub";
	depth: number;
	parentId?: string;
	status: "starting" | "running" | "idle" | "ended";
	startedAt: number;
	lastActivityAt: number;
	model?: ModelLite;
	currentTool?: string;
	toolArgsChars?: number;
	requests: number;
	toolCalls: number;
	taskCalls: number;
	errors: number;
	usage: UsageTotals;
}

export interface UsageEvent {
	at: number;
	tokens: number;
	cost: number;
	requests: number;
}

export interface ActivityEvent {
	at: number;
	agent: string;
	kind: "tool" | "message" | "agent" | "error";
	text: string;
}

export interface MainSession {
	id?: string;
	name?: string;
	file?: string;
	cwd?: string;
	startedAt: number;
	lastActivityAt: number;
	status: "starting" | "running" | "idle" | "ended";
	model?: ModelLite;
	thinkingLevel?: string;
	contextTokens?: number;
	contextLimit?: number;
	usage: UsageTotals;
	requests: number;
	toolCalls: number;
	taskCalls: number;
	errors: number;
}

export const emptyUsage = (): UsageTotals => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	total: 0,
	cost: 0,
	requests: 0,
});

export class Hub {
	readonly startedAt = Date.now();
	session: MainSession = {
		startedAt: Date.now(),
		lastActivityAt: Date.now(),
		status: "starting",
		usage: emptyUsage(),
		requests: 0,
		toolCalls: 0,
		taskCalls: 0,
		errors: 0,
	};

	agents = new Map<string, LiveAgent>();

	/** Rolling samples for "per minute" rates. */
	usageEvents: UsageEvent[] = [];
	/** Completed request speeds: output tokens / elapsed ms. */
	speeds: Array<{ at: number; tokens: number; ms: number }> = [];
	activity: ActivityEvent[] = [];

	mainId = "";

	resetSession(): void {
		this.session = {
			startedAt: Date.now(),
			lastActivityAt: Date.now(),
			status: "starting",
			usage: emptyUsage(),
			requests: 0,
			toolCalls: 0,
			taskCalls: 0,
			errors: 0,
		};
		this.usageEvents = [];
		this.speeds = [];
		this.activity = [];
	}

	upsertAgent(agent: LiveAgent): void {
		this.agents.set(agent.id, agent);
	}

	patchAgent(id: string, patch: Partial<LiveAgent>): void {
		const agent = this.agents.get(id);
		if (agent) Object.assign(agent, patch, { lastActivityAt: Date.now() });
	}

	noteUsage(agentId: string, kind: "main" | "sub", usage: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		totalTokens?: number;
		cost?: { total?: number };
	}, durationMs?: number): void {
		const u = {
			input: num(usage.input),
			output: num(usage.output),
			cacheRead: num(usage.cacheRead),
			cacheWrite: num(usage.cacheWrite),
			total: num(usage.totalTokens),
			cost: num(usage.cost?.total),
		};
		const tokens = u.total || u.input + u.output + u.cacheRead + u.cacheWrite;
		const target = kind === "main" ? this.session.usage : this.agents.get(agentId)?.usage;
		if (target) {
			target.input += u.input;
			target.output += u.output;
			target.cacheRead += u.cacheRead;
			target.cacheWrite += u.cacheWrite;
			target.total += tokens;
			target.cost += u.cost;
			target.requests += 1;
		}
		if (kind === "main") {
			this.session.requests += 1;
			this.session.lastActivityAt = Date.now();
			// subagent usage also lands in the per-minute rate so "实时消耗" is process-wide
		}
		this.usageEvents.push({ at: Date.now(), tokens, cost: u.cost, requests: 1 });
		this.prune();
		if (durationMs && durationMs > 250 && u.output > 0) {
			this.speeds.push({ at: Date.now(), tokens: u.output, ms: durationMs });
			if (this.speeds.length > 40) this.speeds.shift();
		}
	}

	noteTool(agentId: string, kind: "main" | "sub", toolName: string): void {
		const agent = this.agents.get(agentId);
		if (agent) {
			agent.toolCalls += 1;
			if (toolName === "task") agent.taskCalls += 1;
			agent.currentTool = toolName;
			agent.lastActivityAt = Date.now();
		}
		if (kind === "main") {
			this.session.toolCalls += 1;
			if (toolName === "task") this.session.taskCalls += 1;
			this.session.lastActivityAt = Date.now();
		}
		this.pushActivity(agentId, "tool", toolName);
	}

	noteError(agentId: string, kind: "main" | "sub", text: string): void {
		const agent = this.agents.get(agentId);
		if (agent) {
			agent.errors += 1;
			agent.lastActivityAt = Date.now();
		}
		if (kind === "main") {
			this.session.errors += 1;
			this.session.lastActivityAt = Date.now();
		}
		this.pushActivity(agentId, "error", text.slice(0, 240));
	}

	pushActivity(agentId: string, kind: ActivityEvent["kind"], text: string): void {
		this.activity.unshift({ at: Date.now(), agent: agentId, kind, text });
		if (this.activity.length > 60) this.activity.length = 60;
	}

	private prune(): void {
		const cutoff = Date.now() - 120_000;
		while (this.usageEvents.length && this.usageEvents[0]!.at < cutoff) this.usageEvents.shift();
		while (this.speeds.length && this.speeds[0]!.at < cutoff) this.speeds.shift();
	}

	/** Tokens/cost/requests added over the trailing window. */
	rates(windowMs = 60_000): { tokensPerMin: number; costPerHour: number; requestsPerMin: number } {
		const cutoff = Date.now() - windowMs;
		let tokens = 0;
		let cost = 0;
		let requests = 0;
		for (const e of this.usageEvents) {
			if (e.at < cutoff) continue;
			tokens += e.tokens;
			cost += e.cost;
			requests += e.requests;
		}
		const scale = 60_000 / windowMs;
		return {
			tokensPerMin: Math.round(tokens * scale),
			costPerHour: cost * (3_600_000 / windowMs),
			requestsPerMin: Math.round(requests * scale),
		};
	}

	/** Weighted output tok/s over the last few completed assistant messages. */
	speed(): number | null {
		if (!this.speeds.length) return null;
		let tokens = 0;
		let ms = 0;
		for (const s of this.speeds.slice(-12)) {
			tokens += s.tokens;
			ms += s.ms;
		}
		return ms > 0 ? (tokens / ms) * 1000 : null;
	}

	mainAgent(): LiveAgent | undefined {
		return this.agents.get(this.mainId);
	}
}

export function modelLite(model: unknown): ModelLite | null {
	if (!model || typeof model !== "object") return null;
	const provider = "provider" in model && typeof model.provider === "string" ? model.provider : "";
	const id = "id" in model && typeof model.id === "string" ? model.id : "";
	if (!provider || !id) return null;
	return {
		provider,
		id,
		name: "name" in model && typeof model.name === "string" ? model.name : undefined,
		contextWindow:
			"contextWindow" in model && typeof model.contextWindow === "number" ? model.contextWindow : undefined,
		maxTokens: "maxTokens" in model && typeof model.maxTokens === "number" ? model.maxTokens : undefined,
		reasoning: "reasoning" in model && typeof model.reasoning === "boolean" ? model.reasoning : undefined,
	};
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export const hub = new Hub();
