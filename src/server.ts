/**
 * Local HTTP + SSE dashboard server. Bound to loopback only; mutating requests
 * must come from the dashboard's own origin.
 */

import path from "node:path";
import {
	agentsSnapshot,
	catalogSnapshot,
	modelsConfigSnapshot,
	refreshCatalog,
	resolvePaths,
	sessionsSnapshot,
	settingsSnapshot,
	statsSnapshot,
	type CatalogModel,
	type LiveSessionTotals,
	type Paths,
	type SettingsSnapshot,
	type TranscriptStats,
} from "./collector";
import { sessionTasks } from "./session-tasks";
import { openSessionsSummary } from "./open-sessions";
import { statsSyncSnapshot } from "./stats-sync";
import { hub, type LiveAgent, type ModelLite } from "./hub";
import { SessionRefreshBroker } from "./session-refresh-broker";
import {
	applyAgentDisabled,
	applyAgentModel,
	applyRole,
	applySetting,
	refreshModelCatalog,
} from "./actions";
import {
	addProviderModel,
	upsertModelOverride,
	upsertProvider,
	type ModelOverridePatch,
	type NewModelInput,
	type ProviderInput,
} from "./models-config";

export interface DashboardAdapter {
	mode: string;
	sessionId?: string;
	sessionName?: string;
	cwd: string;
	thinkingLevel?: string;
	currentModel(): ModelLite | null;
	availableModels(): ModelLite[];
	contextUsage(): { tokens?: number; limit?: number } | null;
	setModel(selector: string): Promise<{ ok: boolean; message: string }>;
	sessionFile?(): string | undefined;
	transcripts?(): TranscriptStats[];
}

export interface ServerHandle {
	port: number;
	url: string;
	stop(): void;
	broadcastInvalidate(): void;
}

const encoder = new TextEncoder();
const WEB_DIR = path.join(import.meta.dir, "..", "web");

function json(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
	});
}

function isLoopbackHost(req: Request, port: number): boolean {
	const host = (req.headers.get("host") ?? "").toLowerCase();
	return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

function isOwnOrigin(req: Request, port: number): boolean {
	const origin = req.headers.get("origin");
	if (!origin) return true; // curl and same-origin navigations without Origin
	return origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) out[key] = item;
	return out;
}

function subAgents(): LiveAgent[] {
	return [...hub.agents.values()]
		.filter(agent => agent.kind === "sub")
		.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

function processTotals(adapter: DashboardAdapter): LiveSessionTotals[] {
	const transcripts = adapter.transcripts?.();
	if (transcripts && transcripts.length) {
		return transcripts.map(transcript => ({
			file: transcript.file,
			title: transcript.title,
			startedAt: transcript.startedAt,
			updatedAt: transcript.updatedAt,
			model: transcript.model,
			usage: transcript.usage,
			todayUsage: transcript.todayUsage,
			requests: transcript.requests,
			todayRequests: transcript.todayRequests,
			toolCalls: transcript.toolCalls,
			todayToolCalls: transcript.todayToolCalls,
			taskCalls: transcript.taskCalls,
			todayTaskCalls: transcript.todayTaskCalls,
			unpriced: transcript.unpriced,
			todayUnpriced: transcript.todayUnpriced,
			todayEntries: transcript.todayEntries,
		}));
	}
	if (!hub.mainId) return [];
	const usage = { ...hub.session.usage };
	let requests = hub.session.requests;
	let toolCalls = hub.session.toolCalls;
	let taskCalls = hub.session.taskCalls;
	for (const agent of hub.agents.values()) {
		if (agent.kind !== "sub") continue;
		usage.input += agent.usage.input;
		usage.output += agent.usage.output;
		usage.cacheRead += agent.usage.cacheRead;
		usage.cacheWrite += agent.usage.cacheWrite;
		usage.total += agent.usage.total;
		usage.cost += agent.usage.cost;
		requests += agent.requests;
		toolCalls += agent.toolCalls;
		taskCalls += agent.taskCalls;
	}
	const model = adapter.currentModel() ?? hub.session.model ?? undefined;
	return [
		{
			file: adapter.sessionFile?.() ?? hub.session.file,
			title: adapter.sessionName ?? hub.session.name,
			startedAt: hub.session.startedAt,
			model: model ? { provider: model.provider, id: model.id } : undefined,
			usage,
			requests,
			toolCalls,
			taskCalls,
		},
	];
}

function liveSnapshot(adapter: DashboardAdapter, paths: Paths) {
	const stats = statsSnapshot(paths);
	const settings = settingsSnapshot(paths);
	const usage = hub.session.usage;
	const currentModel = adapter.currentModel() ?? hub.session.model ?? null;
	const context = adapter.contextUsage();
	const currentFile = adapter.sessionFile?.() ?? hub.session.file;
	const sessions = sessionsSnapshot(paths, currentFile, processTotals(adapter));
	return {
		now: Date.now(),
		pid: process.pid,
		uptimeMs: Date.now() - hub.startedAt,
		mode: adapter.mode,
		session: {
			id: adapter.sessionId ?? hub.session.id,
			name: adapter.sessionName ?? hub.session.name,
			file: currentFile,
			cwd: adapter.cwd || hub.session.cwd,
			thinkingLevel: adapter.thinkingLevel ?? hub.session.thinkingLevel,
			startedAt: hub.session.startedAt,
			status: hub.session.status,
			model: currentModel,
			context: context ? { tokens: context.tokens ?? null, limit: context.limit ?? null } : null,
			usage,
			requests: hub.session.requests,
			toolCalls: hub.session.toolCalls,
			taskCalls: hub.session.taskCalls,
			errors: hub.session.errors,
		},
		rates: hub.rates(),
		speed: hub.speed(),
		agents: subAgents().map(agent => ({
			...agent,
			elapsedMs: Date.now() - agent.startedAt,
			activeMs: Date.now() - agent.lastActivityAt,
		})),
		activity: hub.activity.slice(0, 24),
		today: sessions.today,
		series: stats.series,
		statsSync: statsSyncSnapshot(),
		recentAgents: stats.recentAgents,
		activeSessions: stats.activeSessions,
		sessionsSummary: {
			count: sessions.rows.length,
			today: sessions.today.sessions,
			allTime: sessions.allTime,
			currentFile,
			live: sessions.rows.filter(row => row.live).length,
			active: sessions.rows.filter(row => row.live && row.active).length,
		},
		settingsSource: settings.source,
		agentSettingsVerification: {
			correct: null,
			reason: settings.source === "cli" && !settings.error
				? "可读取当前配置，但无法验证各会话的实际生效设置或判断是否符合预期。"
				: "当前配置来自文件或默认值，不能确认各会话的实际生效设置。",
			source: settings.source,
			at: settings.at,
			values: {
				maxConcurrency: settings.values["task.maxConcurrency"],
				workerThreads: settings.values["task.workerThreads"],
				maxRecursionDepth: settings.values["task.maxRecursionDepth"],
				disabledAgents: settings.values["task.disabledAgents"],
				agentModelOverrides: settings.values["task.agentModelOverrides"],
				modelRoles: settings.values.modelRoles,
			},
		},
		aggregateAt: stats.at,
	};
}

function catalogRows(models: CatalogModel[]): CatalogModel[] {
	return [...models].sort((a, b) =>
		a.provider === b.provider ? a.selector.localeCompare(b.selector) : a.provider.localeCompare(b.provider),
	);
}

function providerRows(paths: Paths) {
	const config = modelsConfigSnapshot(paths);
	const catalog = catalogSnapshot(paths);
	const counts = new Map<string, number>();
	for (const model of catalog.models) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
	const rows = config.providers.map(provider => ({
		...provider,
		configured: true,
		catalogCount: counts.get(provider.id) ?? 0,
	}));
	for (const [id, count] of counts) {
		if (rows.some(row => row.id === id)) continue;
		rows.push({
			id,
			configured: false,
			catalogCount: count,
			apiKeyKind: "none" as const,
			modelCount: 0,
			models: [],
			overrideIds: [],
		});
	}
	rows.sort((a, b) => a.id.localeCompare(b.id));
	return { rows, error: config.error, file: config.file };
}

function buildFull(adapter: DashboardAdapter, paths: Paths) {
	const settings = settingsSnapshot(paths);
	const catalog = catalogSnapshot(paths);
	const liveModels = adapter.availableModels();
	const models = liveModels.length
		? liveModels
		: catalog.models
				.filter(model => model.kind === "chat")
				.map(model => ({
					provider: model.provider,
					id: model.id,
					name: model.name,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					reasoning: model.reasoning,
				}));
	const unique = new Map<string, ModelLite>();
	for (const model of models) unique.set(`${model.provider}/${model.id}`, model);
	const providers = providerRows(paths);
	const stats = statsSnapshot(paths);
	const currentFile = adapter.sessionFile?.() ?? hub.session.file;
	const sessions = sessionsSnapshot(paths, currentFile, processTotals(adapter));
	return {
		live: liveSnapshot(adapter, paths),
		controls: Boolean(hub.mainId),
		sessions,
		byModel: stats.byModel,
		models: {
			current: adapter.currentModel(),
			roles: settings.values.modelRoles ?? {},
			available: [...unique.values()].sort((a, b) =>
				`${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`),
			),
		},
		settings: {
			at: settings.at,
			source: settings.source,
			error: settings.error,
			values: settings.values,
		},
		agentDefs: agentsSnapshot(paths, adapter.cwd, settings),
		catalog: {
			at: catalog.at,
			source: catalog.source,
			count: catalog.models.length,
			error: catalog.error,
			models: catalogRows(catalog.models),
		},
		providers: providers.rows,
		providersError: providers.error,
		paths: {
			agentDir: paths.agentDir,
			modelsFile: paths.modelsFile,
			configFile: paths.configFile,
			statsDb: paths.statsDb,
		},
	};
}

function configView(settings: SettingsSnapshot) {
	const v = settings.values;
	return {
		maxConcurrency: v["task.maxConcurrency"],
		workerThreads: v["task.workerThreads"],
		maxRecursionDepth: v["task.maxRecursionDepth"],
		softRequestBudget: v["task.softRequestBudget"],
		maxRuntimeMs: v["task.maxRuntimeMs"],
		structured: v["task.structured"],
		prewalk: v["task.prewalk"],
		enableEffort: v["task.enableEffort"],
		showResolvedModelBadge: v["task.showResolvedModelBadge"],
		batch: v["task.batch"],
		perCallModel: v["task.perCallModel"],
		maxEffort: v["task.maxEffort"],
		disabledAgents: v["task.disabledAgents"],
		agentModelOverrides: v["task.agentModelOverrides"],
		agentPrewalk: v["task.agentPrewalk"],
		agentAdvisor: v["task.agentAdvisor"],
		source: settings.source,
		at: settings.at,
		error: settings.error,
	};
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
	const text = await req.text();
	if (text.length > 256_000) throw new Error("request body too large");
	if (!text.trim()) return {};
	const parsed = asRecord(JSON.parse(text));
	if (!parsed) throw new Error("expected a JSON object");
	return parsed;
}

let active: { handle: ServerHandle; adapter: DashboardAdapter } | null = null;

export function currentServer(): ServerHandle | null {
	return active?.handle ?? null;
}

export function attachAdapter(adapter: DashboardAdapter): void {
	if (active) active.adapter = adapter;
}

export async function startServer(
	adapter: DashboardAdapter,
	preferredPort?: number,
	options: { strictPort?: boolean } = {},
): Promise<ServerHandle> {
	if (active) {
		active.adapter = adapter;
		return active.handle;
	}
	const paths = resolvePaths();
	const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
	const refreshBroker = new SessionRefreshBroker(path.resolve(paths.modelsFile));
	let refreshing: Promise<{ ok: boolean; message: string; extra?: unknown }> | null = null;
	const base = preferredPort ?? Number(process.env.OMP_DASHBOARD_PORT || 7317);

	const send = (payload: unknown) => {
		const frame = encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
		for (const client of [...clients]) {
			try {
				client.enqueue(frame);
			} catch {
				clients.delete(client);
			}
		}
	};
	const refreshModels = () => {
		if (refreshing) return refreshing;
		refreshing = (async () => {
			const result = await refreshModelCatalog();
			if (!result.ok) return result;
			await refreshCatalog(paths);
			send({ type: "invalidate" });
			const results = await refreshBroker.refresh();
			const failures = results.filter(item => !item.ok);
			const extra = { total: results.length, succeeded: results.length - failures.length, failed: failures.length, results };
			if (results.length === 0) return { ok: true, message: "目录已刷新；当前没有已连接的会话。", extra };
			const details = results.map(item => item.ok ? `${item.label.slice(-8)}：成功` : `${item.label.slice(-8)}：失败（${item.error}）`).join("；");
			return {
				ok: true,
				message: `目录已刷新；会话成功 ${extra.succeeded} 个，失败 ${extra.failed} 个。${details}`,
				extra,
			};
		})().finally(() => { refreshing = null; });
		return refreshing;
	};

	let server: ReturnType<typeof Bun.serve> | null = null;
	let lastError: unknown = null;
	const lastPort = options.strictPort ? base : base + 24;
	for (let port = base; port <= lastPort; port += 1) {
		try {
			server = Bun.serve({
				hostname: "127.0.0.1",
				port,
				development: false,
				// SSE connections and refresh requests may remain idle for over a minute.
				idleTimeout: 0,
				async fetch(req, self) {
					const url = new URL(req.url);
					const portNow = self.port ?? port;
					if (!isLoopbackHost(req, portNow)) return new Response("forbidden", { status: 403 });
					const mutating = req.method !== "GET" && req.method !== "HEAD";
					if (mutating && !isOwnOrigin(req, portNow)) return new Response("forbidden", { status: 403 });

					try {
						if (url.pathname === "/api/session-refresh/events") {
							if (req.method !== "GET") return json({ ok: false, message: "method not allowed" }, 405);
							if (!isOwnOrigin(req, portNow)) return new Response("forbidden", { status: 403 });
							return refreshBroker.connect(url.searchParams.get("id") ?? "", url.searchParams.get("secret") ?? "", url.searchParams.get("profile") ?? "", url.searchParams.get("label") ?? "", req.signal);
						}
						if (url.pathname === "/api/session-refresh/result") {
							if (req.method !== "POST") return json({ ok: false, message: "method not allowed" }, 405);
							const accepted = refreshBroker.acknowledge(await readBody(req));
							return json({ ok: accepted }, accepted ? 200 : 409);
						}
						if (url.pathname === "/api/health") {
							return json({ ok: true, pid: process.pid, port: portNow, mode: (active?.adapter ?? adapter).mode });
						}
						if (url.pathname === "/api/state") return json(buildFull(active?.adapter ?? adapter, paths));
						if (url.pathname === "/api/live") return json(liveSnapshot(active?.adapter ?? adapter, paths));
						if (url.pathname === "/api/open-sessions" && req.method === "GET") return json(await openSessionsSummary(paths));
						if (url.pathname === "/api/session-tasks" && req.method === "GET") {
							const file = url.searchParams.get("file");
							if (!file) return json({ file: null, tasks: null, source: null, reason: "请先选择会话。", updatedAt: null }, 400);
							const currentAdapter = active?.adapter ?? adapter;
							const rows = sessionsSnapshot(paths, currentAdapter.sessionFile?.() ?? hub.session.file, processTotals(currentAdapter)).rows;
							const selected = rows.find(row => row.file === file);
							if (!selected || selected.file === "live") return json({ file, tasks: null, source: null, reason: "所选会话不可用。", updatedAt: null }, 404);
							return json(await sessionTasks(selected.file));
						}
						if (url.pathname === "/api/config") return json(configView(settingsSnapshot(paths)));
						if (url.pathname === "/api/events") {
							let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
							const stream = new ReadableStream<Uint8Array>({
								start(c) {
									controller = c;
									clients.add(c);
									c.enqueue(encoder.encode("retry: 2000\n\n"));
									c.enqueue(
										encoder.encode(
											`data: ${JSON.stringify({ type: "live", data: liveSnapshot(active?.adapter ?? adapter, paths) })}\n\n`,
										),
									);
								},
								cancel() {
									if (controller) clients.delete(controller);
								},
							});
							return new Response(stream, {
								headers: {
									"content-type": "text/event-stream; charset=utf-8",
									"cache-control": "no-store",
									connection: "keep-alive",
									"x-accel-buffering": "no",
								},
							});
						}
						if (url.pathname.startsWith("/api/")) {
							if (req.method !== "POST") return json({ ok: false, message: "method not allowed" }, 405);
							return await handleAction(req, url.pathname, send, paths, refreshModels);
						}
						if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
						const assets: Record<string, string> = {
							"/": "index.html",
							"/index.html": "index.html",
							"/app.js": "app.js",
							"/styles.css": "styles.css",
							"/hud.html": "hud.html",
							"/hud.js": "hud.js",
							"/glass.js": "glass.js",
							"/hud.css": "hud.css",
						};
						const asset = assets[url.pathname] ?? null;
						if (!asset) return new Response("not found", { status: 404 });
						const file = Bun.file(path.join(WEB_DIR, asset));
						if (!(await file.exists())) return new Response("not found", { status: 404 });
						return new Response(file, {
							headers: {
								"content-type": asset.endsWith(".html")
									? "text/html; charset=utf-8"
									: asset.endsWith(".css")
										? "text/css; charset=utf-8"
										: "text/javascript; charset=utf-8",
								"cache-control": "no-store",
							},
						});
					} catch (error) {
						return json({ ok: false, message: error instanceof Error ? error.message : String(error) }, 500);
					}
				},
			});
			break;
		} catch (error) {
			lastError = error;
			const message = error instanceof Error ? error.message : String(error);
			if (!message.includes("EADDRINUSE") && !message.includes("address already in use")) throw error;
		}
	}
	if (!server) {
		throw new Error(
			`could not bind dashboard port ${base}..${base + 24}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
		);
	}

	const actualPort = server.port ?? base;
	void catalogSnapshot(paths);
	void settingsSnapshot(paths);
	const ticker = setInterval(() => {
		if (clients.size === 0) return;
		try {
			send({ type: "live", data: liveSnapshot(active?.adapter ?? adapter, paths) });
		} catch (error) {
			for (const client of clients) {
				try {
					client.enqueue(
						encoder.encode(
							`data: ${JSON.stringify({ type: "error", message: error instanceof Error ? error.message : String(error) })}\n\n`,
						),
					);
				} catch {
					clients.delete(client);
				}
			}
		}
	}, 1000);
	ticker.unref?.();

	const handle: ServerHandle = {
		port: actualPort,
		url: `http://127.0.0.1:${actualPort}/`,
		stop() {
			clearInterval(ticker);
			refreshBroker.stop();
			for (const client of clients) {
				try {
					client.close();
				} catch {
					/* already closed */
				}
			}
			clients.clear();
			server?.stop(true);
			if (active?.handle === handle) active = null;
		},
		broadcastInvalidate() {
			send({ type: "invalidate" });
		},
	};
	active = { handle, adapter };
	return handle;
}

async function handleAction(
	req: Request,
	pathname: string,
	send: (payload: unknown) => void,
	paths: Paths,
	refreshModels: () => Promise<{ ok: boolean; message: string; extra?: unknown }>,
): Promise<Response> {
	const body = await readBody(req);
	const adapter = active?.adapter;
	let result: { ok: boolean; message: string; extra?: unknown };
	switch (pathname) {
		case "/api/model": {
			if (!adapter) return json({ ok: false, message: "no live omp session attached" }, 409);
			const selector = typeof body.selector === "string" ? body.selector : "";
			if (!selector) return json({ ok: false, message: "selector is required" }, 400);
			result = await adapter.setModel(selector);
			break;
		}
		case "/api/setting": {
			const key = typeof body.key === "string" ? body.key : "";
			if (!key) return json({ ok: false, message: "key is required" }, 400);
			if (!("value" in body)) return json({ ok: false, message: "value is required" }, 400);
			result = await applySetting(key, body.value);
			break;
		}
		case "/api/role": {
			const role = typeof body.role === "string" ? body.role.trim() : "";
			if (!role) return json({ ok: false, message: "role is required" }, 400);
			const selector = body.selector === null ? null : typeof body.selector === "string" ? body.selector : null;
			result = await applyRole(role, selector);
			break;
		}
		case "/api/agent-model": {
			const agent = typeof body.agent === "string" ? body.agent.trim() : "";
			if (!agent) return json({ ok: false, message: "agent is required" }, 400);
			const selector = body.selector === null ? null : typeof body.selector === "string" ? body.selector : null;
			result = await applyAgentModel(agent, selector);
			break;
		}
		case "/api/agent-disabled": {
			const agent = typeof body.agent === "string" ? body.agent.trim() : "";
			if (!agent) return json({ ok: false, message: "agent is required" }, 400);
			result = await applyAgentDisabled(agent, body.disabled === true);
			break;
		}
		case "/api/refresh-models": {
			result = await refreshModels();
			break;
		}
		case "/api/models/override": {
			const provider = typeof body.provider === "string" ? body.provider : "";
			const id = typeof body.id === "string" ? body.id : "";
			if (!provider || !id) return json({ ok: false, message: "provider and id are required" }, 400);
			const rawPatch = asRecord(body.patch);
			const patch: ModelOverridePatch = {
				name: typeof rawPatch?.name === "string" ? rawPatch.name : undefined,
				contextWindow: typeof rawPatch?.contextWindow === "number" ? rawPatch.contextWindow : undefined,
				maxTokens: typeof rawPatch?.maxTokens === "number" ? rawPatch.maxTokens : undefined,
				maxContextWindow:
					typeof rawPatch?.maxContextWindow === "number" ? rawPatch.maxContextWindow : undefined,
				reasoning: typeof rawPatch?.reasoning === "boolean" ? rawPatch.reasoning : undefined,
				api: typeof rawPatch?.api === "string" ? rawPatch.api : undefined,
			};
			result = await upsertModelOverride(provider, id, patch);
			if (result.ok) await refreshCatalog(paths);
			break;
		}
		case "/api/models/add": {
			const provider = typeof body.provider === "string" ? body.provider : "";
			const raw = asRecord(body.model);
			if (!provider || !raw) return json({ ok: false, message: "provider and model are required" }, 400);
			const id = typeof raw.id === "string" ? raw.id : "";
			if (!id) return json({ ok: false, message: "model.id is required" }, 400);
			const model: NewModelInput = {
				id,
				name: typeof raw.name === "string" ? raw.name : undefined,
				api: typeof raw.api === "string" ? raw.api : undefined,
				contextWindow: typeof raw.contextWindow === "number" ? raw.contextWindow : undefined,
				maxTokens: typeof raw.maxTokens === "number" ? raw.maxTokens : undefined,
				reasoning: typeof raw.reasoning === "boolean" ? raw.reasoning : undefined,
			};
			result = await addProviderModel(provider, model);
			if (result.ok) await refreshCatalog(paths);
			break;
		}
		case "/api/providers/upsert": {
			const raw = asRecord(body.provider);
			const id = typeof raw?.id === "string" ? raw.id : "";
			if (!raw || !id) return json({ ok: false, message: "provider.id is required" }, 400);
			const input: ProviderInput = {
				id,
				baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl : undefined,
				api: typeof raw.api === "string" ? raw.api : undefined,
				apiKey: typeof raw.apiKey === "string" ? raw.apiKey : undefined,
				auth: typeof raw.auth === "string" ? raw.auth : undefined,
				discovery: typeof raw.discovery === "string" ? raw.discovery : undefined,
			};
			result = await upsertProvider(input);
			if (result.ok) await refreshCatalog(paths);
			break;
		}
		default:
			return json({ ok: false, message: `unknown action: ${pathname}` }, 404);
	}
	if (result.ok) send({ type: "invalidate" });
	return json(result);
}

