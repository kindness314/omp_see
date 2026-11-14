/**
 * Read-only collectors for omp state: stats.db, config.yml, models.yml and
 * on-disk agent definitions. Every collector is cached and refreshes in the
 * background so HTTP snapshots never block on a subprocess.
 */

import { Database } from "bun:sqlite";
import { closeSync, openSync, readFileSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { runOmp } from "./proc";

export interface Paths {
	home: string;
	ompRoot: string;
	agentDir: string;
	statsDb: string;
	modelsFile: string;
	configFile: string;
}

export function resolvePaths(): Paths {
	const home = homedir();
	const profile = process.env.OMP_PROFILE ?? process.env.PI_PROFILE;
	const root =
		profile && profile !== "default" ? path.join(home, ".omp", "profiles", profile) : path.join(home, ".omp");
	const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(root, "agent");
	return {
		home,
		ompRoot: root,
		agentDir,
		statsDb: process.env.OMP_DASHBOARD_STATS_DB || path.join(root, "stats.db"),
		modelsFile: process.env.OMP_DASHBOARD_MODELS_FILE || path.join(agentDir, "models.yml"),
		configFile: process.env.OMP_DASHBOARD_CONFIG_FILE || path.join(agentDir, "config.yml"),
	};
}

// ─────────────────────────── stats.db ───────────────────────────

export interface DayStats {
	requests: number;
	sessions: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	cost: number;
	unpriced: number;
	failed: number;
	avgTps: number | null;
	toolCalls: number;
	toolErrors: number;
	taskCalls: number;
}

export interface StatsSnapshot {
	at: number;
	dayStart: number;
	today: DayStats;
	series: Array<{ t: number; tokens: number; cost: number; requests: number }>;
	byModel: Array<{
		provider: string;
		model: string;
		requests: number;
		tokens: number;
		output: number;
		cost: number;
		unpriced: number;
		tps: number | null;
	}>;
	recentAgents: { sessions: number; messages: number; toolCalls: number };
	activeSessions: number;
	error?: string;
}

const EMPTY_DAY = (): DayStats => ({
	requests: 0,
	sessions: 0,
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	total: 0,
	cost: 0,
	unpriced: 0,
	failed: 0,
	avgTps: null,
	toolCalls: 0,
	toolErrors: 0,
	taskCalls: 0,
});

function emptyStats(): StatsSnapshot {
	const day = new Date();
	day.setHours(0, 0, 0, 0);
	return {
		at: Date.now(),
		dayStart: day.getTime(),
		today: EMPTY_DAY(),
		series: [],
		byModel: [],
		recentAgents: { sessions: 0, messages: 0, toolCalls: 0 },
		activeSessions: 0,
	};
}

let statsCache: { at: number; value: StatsSnapshot } | null = null;
let statsDb: Database | null | undefined;

function statsDatabase(file: string): Database | null {
	if (statsDb) return statsDb;
	try {
		statsDb = new Database(file, { readonly: true });
	} catch {
		statsDb = null;
	}
	return statsDb;
}

function rowNumber(row: Record<string, unknown> | null, key: string): number {
	const value = row?.[key];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readStats(paths: Paths): StatsSnapshot {
	const db = statsDatabase(paths.statsDb);
	if (!db) return { ...emptyStats(), error: `stats.db not readable: ${paths.statsDb}` };
	const day = new Date();
	day.setHours(0, 0, 0, 0);
	const dayStart = day.getTime();
	const now = Date.now();
	const empty = emptyStats();
	try {
		const totals = db
			.query(
				`SELECT COUNT(*) AS requests,
					COUNT(DISTINCT session_file) AS sessions,
					COALESCE(SUM(input_tokens),0) AS input,
					COALESCE(SUM(output_tokens),0) AS output,
					COALESCE(SUM(cache_read_tokens),0) AS cache_read,
					COALESCE(SUM(cache_write_tokens),0) AS cache_write,
					COALESCE(SUM(total_tokens),0) AS total,
					COALESCE(SUM(cost_total),0) AS cost,
					COALESCE(SUM(CASE WHEN cost_unpriced = 1 OR (cost_total = 0 AND total_tokens > 0) THEN 1 ELSE 0 END),0) AS unpriced,
					COALESCE(SUM(CASE WHEN error_message IS NOT NULL THEN 1 ELSE 0 END),0) AS failed,
					COALESCE(SUM(CASE WHEN duration > 0 AND output_tokens > 0 THEN duration ELSE 0 END),0) AS dur,
					COALESCE(SUM(CASE WHEN duration > 0 AND output_tokens > 0 THEN output_tokens ELSE 0 END),0) AS dur_out
				FROM messages WHERE timestamp >= ?`,
			)
			.get(dayStart) as Record<string, unknown> | null;

		const tools = db
			.query(
				`SELECT COUNT(*) AS calls,
					COALESCE(SUM(CASE WHEN is_error = 1 THEN 1 ELSE 0 END),0) AS errors,
					COALESCE(SUM(CASE WHEN tool_name = 'task' THEN 1 ELSE 0 END),0) AS tasks
				FROM tool_calls WHERE timestamp >= ?`,
			)
			.get(dayStart) as Record<string, unknown> | null;

		const series = db
			.query(
				`SELECT CAST(timestamp / 60000 AS INTEGER) * 60000 AS t,
					COALESCE(SUM(total_tokens),0) AS tokens,
					COALESCE(SUM(cost_total),0) AS cost,
					COUNT(*) AS requests
				FROM messages WHERE timestamp >= ?
				GROUP BY t ORDER BY t ASC`,
			)
			.all(now - 60 * 60_000) as Array<Record<string, unknown>>;

		const byModel = db
			.query(
				`SELECT provider, model, COUNT(*) AS requests,
					COALESCE(SUM(total_tokens),0) AS tokens,
					COALESCE(SUM(output_tokens),0) AS output,
					COALESCE(SUM(cost_total),0) AS cost,
					COALESCE(SUM(CASE WHEN cost_unpriced = 1 OR (cost_total = 0 AND total_tokens > 0) THEN 1 ELSE 0 END),0) AS unpriced,
					COALESCE(SUM(CASE WHEN duration > 0 AND output_tokens > 0 THEN duration ELSE 0 END),0) AS dur,
					COALESCE(SUM(CASE WHEN duration > 0 AND output_tokens > 0 THEN output_tokens ELSE 0 END),0) AS dur_out
				FROM messages WHERE timestamp >= ?
				GROUP BY provider, model ORDER BY cost DESC LIMIT 12`,
			)
			.all(dayStart) as Array<Record<string, unknown>>;

		const recent = db
			.query(
				`SELECT COUNT(DISTINCT session_file) AS sessions, COUNT(*) AS messages
				FROM messages WHERE agent_type != 'main' AND timestamp >= ?`,
			)
			.get(now - 10 * 60_000) as Record<string, unknown> | null;

		const recentTools = db
			.query(
				`SELECT COUNT(*) AS calls FROM tool_calls
				WHERE agent_type != 'main' AND timestamp >= ?`,
			)
			.get(now - 10 * 60_000) as Record<string, unknown> | null;

		const active = db
			.query("SELECT COUNT(DISTINCT session_file) AS sessions FROM messages WHERE timestamp >= ?")
			.get(now - 5 * 60_000) as Record<string, unknown> | null;

		const duration = rowNumber(totals, "dur");
		const durationOutput = rowNumber(totals, "dur_out");
		const value: StatsSnapshot = {
			at: Date.now(),
			dayStart,
			today: {
				requests: rowNumber(totals, "requests"),
				sessions: rowNumber(totals, "sessions"),
				input: rowNumber(totals, "input"),
				output: rowNumber(totals, "output"),
				cacheRead: rowNumber(totals, "cache_read"),
				cacheWrite: rowNumber(totals, "cache_write"),
				total: rowNumber(totals, "total"),
				cost: rowNumber(totals, "cost"),
				unpriced: rowNumber(totals, "unpriced"),
				failed: rowNumber(totals, "failed"),
				avgTps: duration > 0 && durationOutput > 0 ? (durationOutput / duration) * 1000 : null,
				toolCalls: rowNumber(tools, "calls"),
				toolErrors: rowNumber(tools, "errors"),
				taskCalls: rowNumber(tools, "tasks"),
			},
			series: series.map(row => ({
				t: rowNumber(row, "t"),
				tokens: rowNumber(row, "tokens"),
				cost: rowNumber(row, "cost"),
				requests: rowNumber(row, "requests"),
			})),
			byModel: byModel.map(row => {
				const dur = rowNumber(row, "dur");
				const out = rowNumber(row, "dur_out");
				return {
					provider: String(row.provider ?? ""),
					model: String(row.model ?? ""),
					requests: rowNumber(row, "requests"),
					tokens: rowNumber(row, "tokens"),
					output: rowNumber(row, "output"),
					cost: rowNumber(row, "cost"),
					unpriced: rowNumber(row, "unpriced"),
					tps: dur > 0 && out > 0 ? (out / dur) * 1000 : null,
				};
			}),
			recentAgents: {
				sessions: rowNumber(recent, "sessions"),
				messages: rowNumber(recent, "messages"),
				toolCalls: rowNumber(recentTools, "calls"),
			},
			activeSessions: rowNumber(active, "sessions"),
		};
		return value;
	} catch (error) {
		return { ...empty, error: error instanceof Error ? error.message : String(error) };
	}
}

export function statsSnapshot(paths: Paths): StatsSnapshot {
	if (statsCache && Date.now() - statsCache.at < 1200) return statsCache.value;
	const value = readStats(paths);
	statsCache = { at: Date.now(), value };
	return value;
}

// ─────────────────────────── sessions ───────────────────────────

export interface SessionModelRow {
	provider: string;
	model: string;
	requests: number;
	tokens: number;
	cost: number;
}

export interface SessionToolRow {
	name: string;
	calls: number;
	errors: number;
}

export interface SessionRow {
	file: string;
	title: string;
	folder: string;
	cwd?: string;
	id?: string;
	startedAt: number;
	lastAt: number;
	active: boolean;
	live: boolean;
	requests: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	cost: number;
	unpriced: number;
	failed: number;
	toolCalls: number;
	toolErrors: number;
	taskCalls: number;
	agentMessages: number;
	todayTokens: number;
	todayCost: number;
	todayUnpriced: number;
	todayRequests: number;
	models: SessionModelRow[];
	tools: SessionToolRow[];
}

export interface SessionsSnapshot {
	at: number;
	rows: SessionRow[];
	allTime: { sessions: number; requests: number; tokens: number; cost: number };
	today: DayStats;
	currentFile?: string;
	error?: string;
}

export interface LiveSessionTotals {
	file?: string;
	title?: string;
	startedAt?: number;
	updatedAt?: number;
	model?: { provider: string; id: string };
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number };
	requests: number;
	toolCalls: number;
	taskCalls: number;
	unpriced?: number;
	todayUsage?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number };
	todayRequests?: number;
	todayToolCalls?: number;
	todayTaskCalls?: number;
	todayUnpriced?: number;
	todayEntries?: Array<{ id: string; input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number }>;
}

interface SessionMeta {
	title?: string;
	cwd?: string;
	id?: string;
	startedAt?: number;
}

const sessionMetaCache = new Map<string, { mtimeMs: number; size: number; meta: SessionMeta }>();

function readSessionMeta(file: string): SessionMeta {
	try {
		const stat = statSync(file);
		const cached = sessionMetaCache.get(file);
		if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.meta;
		const buffer = Buffer.alloc(16_384);
		const fd = openSync(file, "r");
		let read = 0;
		try {
			read = readSync(fd, buffer, 0, buffer.length, 0);
		} finally {
			closeSync(fd);
		}
		const text = buffer.subarray(0, read).toString("utf8");
		const meta: SessionMeta = {};
		for (const line of text.split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				const entry = JSON.parse(line) as Record<string, unknown>;
				if (entry.type === "title" && typeof entry.title === "string") meta.title = entry.title.trim();
				if (entry.type === "session") {
					if (typeof entry.title === "string" && entry.title.trim()) meta.title = entry.title.trim();
					if (typeof entry.cwd === "string") meta.cwd = entry.cwd;
					if (typeof entry.id === "string") meta.id = entry.id;
					if (typeof entry.timestamp === "string") meta.startedAt = Date.parse(entry.timestamp) || undefined;
				}
			} catch {
				/* a header line can be truncated at the read boundary */
			}
		}
		sessionMetaCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
		return meta;
	} catch {
		return {};
	}
}

function normalizeFile(file: string): string {
	return path.resolve(file).replaceAll("\\", "/").toLowerCase();
}

interface RawSessions {
	at: number;
	rows: SessionRow[];
	allTime: SessionsSnapshot["allTime"];
	todayBase: DayStats;
	error?: string;
}

let sessionsCache: RawSessions | null = null;

function readSessions(paths: Paths): RawSessions {
	const db = statsDatabase(paths.statsDb);
	const stats = statsSnapshot(paths);
	const empty: RawSessions = {
		at: Date.now(),
		rows: [],
		allTime: { sessions: 0, requests: 0, tokens: 0, cost: 0 },
		todayBase: stats.today,
		error: stats.error,
	};
	if (!db) return empty;
	const day = new Date();
	day.setHours(0, 0, 0, 0);
	const dayStart = day.getTime();
	const since = Date.now() - 30 * 86_400_000;
	try {
		const rawRows = db
			.query(
				`SELECT session_file,
					COUNT(*) AS requests,
					COALESCE(SUM(input_tokens),0) AS input,
					COALESCE(SUM(output_tokens),0) AS output,
					COALESCE(SUM(cache_read_tokens),0) AS cache_read,
					COALESCE(SUM(cache_write_tokens),0) AS cache_write,
					COALESCE(SUM(total_tokens),0) AS total,
					COALESCE(SUM(cost_total),0) AS cost,
					COALESCE(SUM(CASE WHEN cost_unpriced = 1 OR (cost_total = 0 AND total_tokens > 0) THEN 1 ELSE 0 END),0) AS unpriced,
					COALESCE(SUM(CASE WHEN error_message IS NOT NULL THEN 1 ELSE 0 END),0) AS failed,
					COALESCE(SUM(CASE WHEN agent_type != 'main' THEN 1 ELSE 0 END),0) AS agent_messages,
					MIN(timestamp) AS first_ts,
					MAX(timestamp) AS last_ts
				FROM messages WHERE timestamp >= ?
				GROUP BY session_file ORDER BY last_ts DESC LIMIT 60`,
			)
			.all(since) as Array<Record<string, unknown>>;

		const toolRows = db
			.query(
				`SELECT session_file,
					COUNT(*) AS calls,
					COALESCE(SUM(CASE WHEN is_error = 1 THEN 1 ELSE 0 END),0) AS errors,
					COALESCE(SUM(CASE WHEN tool_name = 'task' THEN 1 ELSE 0 END),0) AS tasks
				FROM tool_calls WHERE timestamp >= ?
				GROUP BY session_file`,
			)
			.all(since) as Array<Record<string, unknown>>;
		const toolBySession = new Map<string, { calls: number; errors: number; tasks: number }>();
		for (const row of toolRows) {
			toolBySession.set(String(row.session_file), {
				calls: rowNumber(row, "calls"),
				errors: rowNumber(row, "errors"),
				tasks: rowNumber(row, "tasks"),
			});
		}

		const modelRows = db
			.query(
				`SELECT session_file, provider, model,
					COUNT(*) AS requests,
					COALESCE(SUM(total_tokens),0) AS tokens,
					COALESCE(SUM(cost_total),0) AS cost
				FROM messages WHERE timestamp >= ?
				GROUP BY session_file, provider, model
				ORDER BY cost DESC`,
			)
			.all(since) as Array<Record<string, unknown>>;
		const modelsBySession = new Map<string, SessionModelRow[]>();
		for (const row of modelRows) {
			const file = String(row.session_file);
			const list = modelsBySession.get(file) ?? [];
			if (list.length >= 6) continue;
			list.push({
				provider: String(row.provider ?? ""),
				model: String(row.model ?? ""),
				requests: rowNumber(row, "requests"),
				tokens: rowNumber(row, "tokens"),
				cost: rowNumber(row, "cost"),
			});
			modelsBySession.set(file, list);
		}

		const detailToolRows = db
			.query(
				`SELECT session_file, tool_name,
					COUNT(*) AS calls,
					COALESCE(SUM(CASE WHEN is_error = 1 THEN 1 ELSE 0 END),0) AS errors
				FROM tool_calls WHERE timestamp >= ?
				GROUP BY session_file, tool_name ORDER BY calls DESC`,
			)
			.all(since) as Array<Record<string, unknown>>;
		const toolsBySession = new Map<string, SessionToolRow[]>();
		for (const row of detailToolRows) {
			const file = String(row.session_file);
			const list = toolsBySession.get(file) ?? [];
			if (list.length >= 8) continue;
			list.push({
				name: String(row.tool_name ?? ""),
				calls: rowNumber(row, "calls"),
				errors: rowNumber(row, "errors"),
			});
			toolsBySession.set(file, list);
		}

		const todayRows = db
			.query(
				`SELECT session_file, COUNT(*) AS requests,
					COALESCE(SUM(total_tokens),0) AS tokens,
					COALESCE(SUM(cost_total),0) AS cost,
					COALESCE(SUM(CASE WHEN cost_unpriced = 1 OR (cost_total = 0 AND total_tokens > 0) THEN 1 ELSE 0 END),0) AS unpriced
				FROM messages WHERE timestamp >= ? GROUP BY session_file`,
			)
			.all(dayStart) as Array<Record<string, unknown>>;
		const todayBySession = new Map<string, { requests: number; tokens: number; cost: number; unpriced: number }>();
		for (const row of todayRows) {
			todayBySession.set(String(row.session_file), {
				requests: rowNumber(row, "requests"),
				tokens: rowNumber(row, "tokens"),
				cost: rowNumber(row, "cost"),
				unpriced: rowNumber(row, "unpriced"),
			});
		}

		const allTimeRow = db
			.query(
				`SELECT COUNT(DISTINCT session_file) AS sessions, COUNT(*) AS requests,
					COALESCE(SUM(total_tokens),0) AS tokens, COALESCE(SUM(cost_total),0) AS cost
				FROM messages`,
			)
			.get() as Record<string, unknown> | null;

		const now = Date.now();
		const rows: SessionRow[] = rawRows.map(row => {
			const file = String(row.session_file);
			const meta = readSessionMeta(file);
			const tool = toolBySession.get(file);
			const today = todayBySession.get(file);
			const lastAt = rowNumber(row, "last_ts");
			return {
				file,
				title: meta.title || path.basename(path.dirname(file)) || file,
				folder: path.basename(path.dirname(file)),
				cwd: meta.cwd,
				id: meta.id,
				startedAt: meta.startedAt ?? rowNumber(row, "first_ts"),
				lastAt,
				active: now - lastAt < 5 * 60_000,
				live: false,
				requests: rowNumber(row, "requests"),
				input: rowNumber(row, "input"),
				output: rowNumber(row, "output"),
				cacheRead: rowNumber(row, "cache_read"),
				cacheWrite: rowNumber(row, "cache_write"),
				total: rowNumber(row, "total"),
				cost: rowNumber(row, "cost"),
				unpriced: rowNumber(row, "unpriced"),
				failed: rowNumber(row, "failed"),
				toolCalls: tool?.calls ?? 0,
				toolErrors: tool?.errors ?? 0,
				taskCalls: tool?.tasks ?? 0,
				agentMessages: rowNumber(row, "agent_messages"),
				todayTokens: today?.tokens ?? 0,
				todayCost: today?.cost ?? 0,
				todayUnpriced: today?.unpriced ?? 0,
				todayRequests: today?.requests ?? 0,
				models: modelsBySession.get(file) ?? [],
				tools: toolsBySession.get(file) ?? [],
			};
		});

		return {
			at: Date.now(),
			rows,
			allTime: {
				sessions: rowNumber(allTimeRow, "sessions"),
				requests: rowNumber(allTimeRow, "requests"),
				tokens: rowNumber(allTimeRow, "tokens"),
				cost: rowNumber(allTimeRow, "cost"),
			},
			todayBase: stats.today,
		};
	} catch (error) {
		return { ...empty, error: error instanceof Error ? error.message : String(error) };
	}
}

export function sessionsSnapshot(
	paths: Paths,
	currentFile: string | undefined,
	live: LiveSessionTotals | LiveSessionTotals[] | null,
): SessionsSnapshot {
	const raw = sessionsCache && Date.now() - sessionsCache.at < 2000 ? sessionsCache : readSessions(paths);
	sessionsCache = raw;
	const rows = raw.rows.map(row => ({ ...row, live: false }));
	const today: DayStats = { ...raw.todayBase };
	const lives = Array.isArray(live) ? live : live ? [live] : [];

	for (const entry of lives) {
		const file = entry.file ?? currentFile;
		const key = file ? normalizeFile(file) : undefined;
		const row = key ? rows.find(item => normalizeFile(item.file) === key) : undefined;
		const originalRow = row ? { ...row } : undefined;
		const liveMeta = file ? readSessionMeta(file) : {};
		const genericTitle = entry.title && /^(main|sub)$/i.test(entry.title);
		const updatedAt = entry.updatedAt ?? Date.now();
		const synthetic: SessionRow = {
			file: file || "live",
			title: liveMeta.title || (genericTitle ? undefined : entry.title) || row?.title || "当前会话",
			folder: file ? path.basename(path.dirname(file)) : "live",
			cwd: liveMeta.cwd,
			id: liveMeta.id,
			startedAt: liveMeta.startedAt ?? entry.startedAt ?? updatedAt,
			lastAt: Math.max(updatedAt, row?.lastAt ?? 0),
			active: Date.now() - updatedAt < 5 * 60_000,
			live: true,
			requests: entry.requests,
			input: entry.usage.input,
			output: entry.usage.output,
			cacheRead: entry.usage.cacheRead,
			cacheWrite: entry.usage.cacheWrite,
			total: entry.usage.total,
			cost: entry.usage.cost,
			unpriced: entry.unpriced ?? (entry.usage.cost === 0 && entry.usage.total > 0 ? entry.requests : 0),
			failed: 0,
			toolCalls: entry.toolCalls,
			toolErrors: 0,
			taskCalls: entry.taskCalls,
			agentMessages: 0,
			todayTokens: entry.todayUsage?.total ?? entry.usage.total,
			todayCost: entry.todayUsage?.cost ?? entry.usage.cost,
			todayUnpriced: entry.todayUnpriced ?? entry.unpriced ?? 0,
			todayRequests: entry.todayRequests ?? entry.requests,
			models: entry.model
				? [{ provider: entry.model.provider, model: entry.model.id, requests: entry.requests, tokens: entry.usage.total, cost: entry.usage.cost }]
				: [],
			tools: [],
		};
		const dbToday = row
			? {
					tokens: row.todayTokens,
					cost: row.todayCost,
					requests: row.todayRequests,
					unpriced: row.todayUnpriced,
				}
			: { tokens: 0, cost: 0, requests: 0, unpriced: 0 };
		if (row) {
			row.live = true;
			row.active = row.active || synthetic.active;
			row.lastAt = Math.max(row.lastAt, synthetic.lastAt);
			row.total = Math.max(row.total, synthetic.total);
			row.cost = Math.max(row.cost, synthetic.cost);
			row.unpriced = Math.max(row.unpriced, synthetic.unpriced);
			row.requests = Math.max(row.requests, synthetic.requests);
			row.output = Math.max(row.output, synthetic.output);
			row.input = Math.max(row.input, synthetic.input);
			row.toolCalls = Math.max(row.toolCalls, synthetic.toolCalls);
			row.taskCalls = Math.max(row.taskCalls, synthetic.taskCalls);
			row.todayTokens = Math.max(row.todayTokens, synthetic.todayTokens);
			row.todayCost = Math.max(row.todayCost, synthetic.todayCost);
			row.todayUnpriced = Math.max(row.todayUnpriced, synthetic.todayUnpriced);
			row.todayRequests = Math.max(row.todayRequests, synthetic.todayRequests);
			if (!row.models.length && synthetic.models.length) row.models = synthetic.models;
		} else {
			rows.push(synthetic);
		}
		const todayUsage = entry.todayUsage ?? entry.usage;
		const todayRequests = entry.todayRequests ?? entry.requests;
		if (entry.todayEntries && file) {
			const day = new Date();
			day.setHours(0, 0, 0, 0);
			const indexed = statsDatabase(paths.statsDb)?.query("SELECT entry_id FROM messages WHERE session_file = ? AND timestamp >= ?").all(file, day.getTime()) as Array<{ entry_id: string }> | undefined;
			const ids = new Set(indexed?.map(item => item.entry_id) ?? []);
			const missing = entry.todayEntries.filter(item => !ids.has(item.id));
			for (const item of missing) {
				today.input += item.input;
				today.output += item.output;
				today.cacheRead += item.cacheRead;
				today.cacheWrite += item.cacheWrite;
				today.total += item.total;
				today.cost += item.cost;
				today.requests++;
				if (item.cost === 0 && item.total > 0) today.unpriced++;
			}
			if (originalRow && missing.length) {
				row!.todayTokens = Math.max(synthetic.todayTokens, originalRow.todayTokens + missing.reduce((sum, item) => sum + item.total, 0));
				row!.todayCost = Math.max(synthetic.todayCost, originalRow.todayCost + missing.reduce((sum, item) => sum + item.cost, 0));
				row!.todayRequests = Math.max(synthetic.todayRequests, originalRow.todayRequests + missing.length);
				row!.todayUnpriced = Math.max(synthetic.todayUnpriced, originalRow.todayUnpriced + missing.filter(item => item.cost === 0 && item.total > 0).length);
				row!.unpriced = Math.max(synthetic.unpriced, originalRow.unpriced + missing.filter(item => item.cost === 0 && item.total > 0).length);
				row!.total = Math.max(synthetic.total, originalRow.total + missing.reduce((sum, item) => sum + item.total, 0));
				row!.cost = Math.max(synthetic.cost, originalRow.cost + missing.reduce((sum, item) => sum + item.cost, 0));
			}
			if (!indexed?.length && missing.length) today.sessions++;
		} else {
			today.total += Math.max(0, todayUsage.total - dbToday.tokens);
			today.cost += Math.max(0, todayUsage.cost - dbToday.cost);
			today.requests += Math.max(0, todayRequests - dbToday.requests);
			today.unpriced += Math.max(0, (entry.todayUnpriced ?? entry.unpriced ?? 0) - dbToday.unpriced);
			if (dbToday.requests === 0 && todayRequests > 0) {
				today.sessions++;
				today.input += todayUsage.input;
				today.output += todayUsage.output;
				today.cacheRead += todayUsage.cacheRead;
				today.cacheWrite += todayUsage.cacheWrite;
			}
		}
		if (dbToday.requests === 0 && todayRequests > 0) {
			today.toolCalls += entry.todayToolCalls ?? entry.toolCalls;
			today.taskCalls += entry.todayTaskCalls ?? entry.taskCalls;
		}
	}

	rows.sort((a, b) => Number(b.live) - Number(a.live) || b.lastAt - a.lastAt);
	return {
		at: raw.at,
		rows,
		allTime: raw.allTime,
		today,
		currentFile,
		error: raw.error,
	};
}

// ─────────────────────── effective settings ───────────────────────

export const TRACKED_SETTINGS = [
	"modelRoles",
	"task.maxConcurrency",
	"task.workerThreads",
	"task.maxRecursionDepth",
	"task.softRequestBudget",
	"task.maxRuntimeMs",
	"task.structured",
	"task.prewalk",
	"task.enableEffort",
	"task.showResolvedModelBadge",
	"task.batch",
	"task.perCallModel",
	"task.maxEffort",
	"task.disabledAgents",
	"task.agentModelOverrides",
	"task.agentPrewalk",
	"task.agentAdvisor",
] as const;

export type TrackedSetting = (typeof TRACKED_SETTINGS)[number];

const SETTING_DEFAULTS: Record<string, unknown> = {
	modelRoles: {},
	"task.maxConcurrency": 32,
	"task.workerThreads": 4,
	"task.maxRecursionDepth": 2,
	"task.softRequestBudget": 200,
	"task.maxRuntimeMs": 0,
	"task.structured": false,
	"task.prewalk": false,
	"task.enableEffort": false,
	"task.showResolvedModelBadge": false,
	"task.batch": true,
	"task.perCallModel": "off",
	"task.maxEffort": "max",
	"task.disabledAgents": [],
	"task.agentModelOverrides": {},
	"task.agentPrewalk": {},
	"task.agentAdvisor": {},
};

export interface SettingsSnapshot {
	at: number;
	source: "cli" | "file" | "defaults";
	values: Record<string, unknown>;
	error?: string;
}

let settingsCache: SettingsSnapshot | null = null;
let settingsInflight: Promise<void> | null = null;

function getPath(source: unknown, dotted: string): unknown {
	let node = source;
	for (const key of dotted.split(".")) {
		if (typeof node !== "object" || node === null) return undefined;
		node = (node as Record<string, unknown>)[key];
	}
	return node;
}

async function loadSettingsFromCli(): Promise<void> {
	const result = await runOmp(["config", "list", "--json"], 25_000);
	if (result.code !== 0) {
		settingsCache = {
			at: Date.now(),
			source: "file",
			values: { ...SETTING_DEFAULTS },
			error: (result.stderr || result.stdout || "omp config list failed").trim().slice(0, 300),
		};
		return;
	}
	try {
		const parsed = JSON.parse(result.stdout) as Record<string, { value?: unknown }>;
		const values: Record<string, unknown> = { ...SETTING_DEFAULTS };
		for (const key of TRACKED_SETTINGS) {
			const entry = parsed[key];
			if (entry && "value" in entry) values[key] = entry.value;
		}
		settingsCache = { at: Date.now(), source: "cli", values };
	} catch (error) {
		settingsCache = {
			at: Date.now(),
			source: "defaults",
			values: { ...SETTING_DEFAULTS },
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

async function loadSettingsFromFile(paths: Paths): Promise<void> {
	try {
		const text = await Bun.file(paths.configFile).text();
		const parsed = Bun.YAML.parse(text) as Record<string, unknown> | null;
		const values: Record<string, unknown> = { ...SETTING_DEFAULTS };
		for (const key of TRACKED_SETTINGS) {
			const found = getPath(parsed, key);
			if (found !== undefined) values[key] = found;
		}
		settingsCache = { at: Date.now(), source: "file", values };
	} catch (error) {
		settingsCache = {
			at: Date.now(),
			source: "defaults",
			values: { ...SETTING_DEFAULTS },
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export function settingsSnapshot(paths: Paths): SettingsSnapshot {
	if (settingsCache && Date.now() - settingsCache.at < 60_000) return settingsCache;
	if (!settingsInflight) {
		settingsInflight = (async () => {
			await loadSettingsFromCli();
			if (!settingsCache || settingsCache.error) await loadSettingsFromFile(paths);
		})().finally(() => {
			settingsInflight = null;
		});
	}
	if (settingsCache) return settingsCache;
	return { at: Date.now(), source: "defaults", values: { ...SETTING_DEFAULTS } };
}

export function invalidateSettings(): void {
	settingsCache = null;
}

// ─────────────────────────── catalog ───────────────────────────

export interface CatalogModel {
	provider: string;
	kind: string;
	id: string;
	selector: string;
	name: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	input?: string[];
	cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
	pricingStatus?: string;
	thinking?: unknown;
}

export interface CatalogSnapshot {
	at: number;
	source: "cli" | "file";
	models: CatalogModel[];
	error?: string;
}

let catalogCache: CatalogSnapshot | null = null;
let catalogInflight: Promise<void> | null = null;

function catalogFromModelsFile(paths: Paths, text: string): CatalogSnapshot {
	const parsed = Bun.YAML.parse(text) as {
		providers?: Record<
			string,
			{
				api?: string;
				models?: Array<{
					id?: string;
					name?: string;
					api?: string;
					contextWindow?: number;
					maxTokens?: number;
					reasoning?: boolean;
				}>;
			}
		>;
	} | null;
	const models: CatalogModel[] = [];
	for (const [provider, config] of Object.entries(parsed?.providers ?? {})) {
		for (const model of config.models ?? []) {
			if (!model.id) continue;
			models.push({
				provider,
				kind: "chat",
				id: model.id,
				selector: `${provider}/${model.id}`,
				name: model.name || model.id,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				reasoning: model.reasoning,
			});
		}
	}
	return { at: Date.now(), source: "file", models };
}

async function loadCatalogFromCli(): Promise<void> {
	const result = await runOmp(["models", "--json", "--no-extensions"], 40_000);
	if (result.code !== 0) {
		catalogCache = {
			at: Date.now(),
			source: "file",
			models: [],
			error: (result.stderr || result.stdout || "omp models failed").trim().slice(0, 300),
		};
		return;
	}
	try {
		const parsed = JSON.parse(result.stdout) as { models?: CatalogModel[] };
		catalogCache = { at: Date.now(), source: "cli", models: parsed.models ?? [] };
	} catch (error) {
		catalogCache = {
			at: Date.now(),
			source: "file",
			models: [],
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

export function catalogSnapshot(paths: Paths): CatalogSnapshot {
	if (catalogCache && Date.now() - catalogCache.at < 300_000) return catalogCache;
	if (!catalogInflight) {
		catalogInflight = (async () => {
			await loadCatalogFromCli();
			if (!catalogCache || catalogCache.error) {
				try {
					const text = await Bun.file(paths.modelsFile).text();
					catalogCache = catalogFromModelsFile(paths, text);
				} catch {
					catalogCache = { at: Date.now(), source: "file", models: [] };
				}
			}
		})().finally(() => {
			catalogInflight = null;
		});
	}
	if (catalogCache) return catalogCache;
	return { at: Date.now(), source: "file", models: [] };
}

export async function refreshCatalog(paths: Paths): Promise<CatalogSnapshot> {
	catalogCache = null;
	await loadCatalogFromCli();
	if (!catalogCache || catalogCache.error) {
		try {
			catalogCache = catalogFromModelsFile(paths, await Bun.file(paths.modelsFile).text());
		} catch {
			catalogCache = { at: Date.now(), source: "file", models: [] };
		}
	}
	return catalogCache;
}

export function invalidateCatalog(): void {
	catalogCache = null;
}

// ────────────────────── models.yml management ──────────────────────

export interface ProviderConfigView {
	id: string;
	baseUrl?: string;
	api?: string;
	auth?: string;
	apiKeyKind: "none" | "env" | "literal" | "command";
	apiKeyName?: string;
	discovery?: string;
	modelCount: number;
	models: Array<{
		id: string;
		name?: string;
		api?: string;
		contextWindow?: number;
		maxTokens?: number;
		reasoning?: boolean;
	}>;
	overrideIds: string[];
	error?: string;
}

export interface ModelsConfigSnapshot {
	at: number;
	file: string;
	providers: ProviderConfigView[];
	error?: string;
}

let modelsConfigCache: { at: number; value: ModelsConfigSnapshot } | null = null;

function describeApiKey(value: unknown): Pick<ProviderConfigView, "apiKeyKind" | "apiKeyName"> {
	if (typeof value !== "string" || value.length === 0) return { apiKeyKind: "none" };
	if (value.startsWith("!")) return { apiKeyKind: "command" };
	if (/^[A-Z][A-Z0-9_]*$/.test(value)) return { apiKeyKind: "env", apiKeyName: value };
	return { apiKeyKind: "literal" };
}

export function modelsConfigSnapshot(paths: Paths): ModelsConfigSnapshot & { text?: string } {
	if (modelsConfigCache && Date.now() - modelsConfigCache.at < 1500) return modelsConfigCache.value;
	const empty: ModelsConfigSnapshot = { at: Date.now(), file: paths.modelsFile, providers: [] };
	try {
		const parsed = Bun.YAML.parse(readFileSync(paths.modelsFile, "utf8")) as {
			providers?: Record<string, Record<string, unknown>>;
		} | null;
		const providers: ProviderConfigView[] = [];
		for (const [id, raw] of Object.entries(parsed?.providers ?? {})) {
			if (!raw || typeof raw !== "object") continue;
			const config = raw as Record<string, unknown>;
			const models = Array.isArray(config.models)
				? (config.models as Array<Record<string, unknown>>)
						.filter(model => typeof model?.id === "string")
						.map(model => ({
							id: String(model.id),
							name: typeof model.name === "string" ? model.name : undefined,
							api: typeof model.api === "string" ? model.api : undefined,
							contextWindow: typeof model.contextWindow === "number" ? model.contextWindow : undefined,
							maxTokens: typeof model.maxTokens === "number" ? model.maxTokens : undefined,
							reasoning: typeof model.reasoning === "boolean" ? model.reasoning : undefined,
						}))
				: [];
			const discovery = config.discovery as { type?: unknown } | undefined;
			const overrides =
				config.modelOverrides && typeof config.modelOverrides === "object"
					? Object.keys(config.modelOverrides as Record<string, unknown>)
					: [];
			providers.push({
				id,
				baseUrl: typeof config.baseUrl === "string" ? config.baseUrl : undefined,
				api: typeof config.api === "string" ? config.api : undefined,
				auth: typeof config.auth === "string" ? config.auth : undefined,
				...describeApiKey(config.apiKey),
				discovery: typeof discovery?.type === "string" ? discovery.type : undefined,
				modelCount: models.length,
				models,
				overrideIds: overrides,
			});
		}
		const value: ModelsConfigSnapshot = { at: Date.now(), file: paths.modelsFile, providers };
		modelsConfigCache = { at: Date.now(), value };
		return value;
	} catch (error) {
		const value = {
			...empty,
			error: error instanceof Error ? error.message : String(error),
		};
		modelsConfigCache = { at: Date.now(), value };
		return value;
	}
}

export function invalidateModelsConfig(): void {
	modelsConfigCache = null;
}

// ─────────────────────────── agents ───────────────────────────

export interface AgentDefView {
	name: string;
	description: string;
	source: "user" | "project" | "bundled";
	model?: string;
	thinking?: string;
	tools?: string[];
	spawns?: string;
	prewalk?: boolean | string;
	advisor?: boolean | string;
	filePath?: string;
	invalid?: boolean;
}

const BUNDLED_AGENTS: AgentDefView[] = [
	{ name: "task", description: "General-purpose subagent with the full toolset.", source: "bundled" },
	{ name: "sonic", description: "Low-reasoning agent for strictly mechanical work.", source: "bundled" },
	{ name: "scout", description: "Fast read-only codebase exploration.", source: "bundled" },
	{ name: "reviewer", description: "Code review specialist for quality and security.", source: "bundled" },
	{ name: "security-reviewer", description: "Read-only security vulnerability discovery.", source: "bundled" },
];

function parseFrontmatter(text: string): Record<string, unknown> | null {
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	if (!match) return null;
	try {
		const parsed = Bun.YAML.parse(match[1]!) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function toolsField(value: unknown): string[] | undefined {
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
	if (typeof value === "string") {
		const items = value
			.split(",")
			.map(item => item.trim())
			.filter(Boolean);
		return items.length ? items : undefined;
	}
	return undefined;
}

function readAgentDir(dir: string, source: "user" | "project"): AgentDefView[] {
	const out: AgentDefView[] = [];
	let entries: string[];
	try {
		entries = readdirSync(dir).filter((name: string) => name.endsWith(".md"));
	} catch {
		return out;
	}
	entries.sort();
	for (const entry of entries) {
		const filePath = path.join(dir, entry);
		let text: string;
		try {
			text = readFileSync(filePath, "utf8");
		} catch {
			continue;
		}
		const front = parseFrontmatter(text);
		const name = typeof front?.name === "string" ? front.name.trim() : "";
		if (!name || name === "main" || name === "sub") continue;
		out.push({
			name,
			description: typeof front?.description === "string" ? front.description : "",
			source,
			model: typeof front?.model === "string" ? front.model : Array.isArray(front?.model) ? front.model.join(", ") : undefined,
			thinking:
				typeof front?.["thinking-level"] === "string"
					? (front["thinking-level"] as string)
					: typeof front?.thinking === "string"
						? (front.thinking as string)
						: undefined,
			tools: toolsField(front?.tools),
			spawns: typeof front?.spawns === "string" || Array.isArray(front?.spawns) ? String(front?.spawns) : undefined,
			prewalk: front?.prewalk as boolean | string | undefined,
			advisor: front?.advisor as boolean | string | undefined,
			filePath,
		});
	}
	return out;
}

function nearestProjectAgents(cwd: string): string {
	let current = path.resolve(cwd);
	for (let depth = 0; depth < 24; depth += 1) {
		const candidate = path.join(current, ".omp", "agents");
		try {
			readdirSync(candidate);
			return candidate;
		} catch {
			/* keep walking up */
		}
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return path.join(cwd, ".omp", "agents");
}

export function agentsSnapshot(paths: Paths, cwd: string, settings: SettingsSnapshot): AgentDefView[] {
	const disabled = new Set(
		Array.isArray(settings.values["task.disabledAgents"])
			? (settings.values["task.disabledAgents"] as unknown[]).filter((v): v is string => typeof v === "string")
			: [],
	);
	const overrides =
		settings.values["task.agentModelOverrides"] &&
		typeof settings.values["task.agentModelOverrides"] === "object"
			? (settings.values["task.agentModelOverrides"] as Record<string, unknown>)
			: {};
	const seen = new Set<string>();
	const out: AgentDefView[] = [];
	for (const agent of [
		...readAgentDir(nearestProjectAgents(cwd), "project"),
		...readAgentDir(path.join(paths.agentDir, "agents"), "user"),
		...BUNDLED_AGENTS,
	]) {
		if (seen.has(agent.name)) continue;
		seen.add(agent.name);
		const override = overrides[agent.name];
		out.push({
			...agent,
			model: typeof override === "string" ? override : agent.model,
			invalid: disabled.has(agent.name),
		});
	}
	return out;
}
// ───────────────────── live transcripts (multi-session) ─────────────────────

export interface TranscriptStats {
	file: string;
	title?: string;
	startedAt: number;
	updatedAt: number;
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number };
	todayUsage: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cost: number };
	requests: number;
	todayRequests: number;
	toolCalls: number;
	todayToolCalls: number;
	taskCalls: number;
	todayTaskCalls: number;
	unpriced: number;
	todayUnpriced: number;
	todayEntries: NonNullable<LiveSessionTotals["todayEntries"]>;
	model?: { provider: string; id: string };
}

interface TranscriptFile {
	file: string;
	mtimeMs: number;
	size: number;
}

const transcriptFiles = new Map<string, { mtimeMs: number; size: number; value: TranscriptStats }>();

function collectSessionFiles(dir: string, cutoff: number, out: TranscriptFile[], depth = 0): void {
	let entries: import("node:fs").Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true }) as import("node:fs").Dirent[];
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (depth < 2) collectSessionFiles(full, cutoff, out, depth + 1);
			continue;
		}
		if (!entry.name.endsWith(".jsonl")) continue;
		try {
			const stat = statSync(full);
			if (stat.mtimeMs >= cutoff) out.push({ file: full, mtimeMs: stat.mtimeMs, size: stat.size });
		} catch {
			/* skip unreadable */
		}
	}
}

function parseTranscript(entry: TranscriptFile): TranscriptStats {
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
	const todayUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
	const day = new Date();
	day.setHours(0, 0, 0, 0);
	const dayStart = day.getTime();
	let requests = 0;
	let todayRequests = 0;
	const todayEntries: TranscriptStats["todayEntries"] = [];
	let unpriced = 0;
	let todayUnpriced = 0;
	let toolCalls = 0;
	let todayToolCalls = 0;
	let taskCalls = 0;
	let todayTaskCalls = 0;
	let title: string | undefined;
	let startedAt = entry.mtimeMs;
	let model: { provider: string; id: string } | undefined;
	try {
		const text = readFileSync(entry.file, "utf8");
		for (const line of text.split(/\r?\n/)) {
			if (!line.trim()) continue;
			let item: Record<string, unknown>;
			try {
				item = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			const at = typeof item.timestamp === "string" ? Date.parse(item.timestamp) || 0 : 0;
			const inToday = at >= dayStart;
			if (item.type === "title" && typeof item.title === "string" && item.title.trim()) title = item.title.trim();
			if (item.type === "session") {
				if (typeof item.title === "string" && item.title.trim()) title = item.title.trim();
				if (typeof item.timestamp === "string") startedAt = Date.parse(item.timestamp) || startedAt;
			}
			if (item.type === "custom" && item.customType === "tool_execution_start") {
				const data = item.data;
				const name = data && typeof data === "object" && "toolName" in data && typeof data.toolName === "string" ? data.toolName : "";
				if (name) {
					toolCalls += 1;
					if (inToday) todayToolCalls += 1;
					if (name === "task") {
						taskCalls += 1;
						if (inToday) todayTaskCalls += 1;
					}
				}
			}
			if (item.type !== "message") continue;
			const message = item.message;
			if (!message || typeof message !== "object" || !("role" in message) || message.role !== "assistant") continue;
			const messageUsage = "usage" in message ? message.usage : undefined;
			if (!messageUsage || typeof messageUsage !== "object") continue;
			requests += 1;
			if (inToday) todayRequests += 1;
			const read = (key: string): number => {
				if (!(key in messageUsage)) return 0;
				const value = messageUsage[key];
				return typeof value === "number" && Number.isFinite(value) ? value : 0;
			};
			const input = read("input");
			const output = read("output");
			const cacheRead = read("cacheRead");
			const cacheWrite = read("cacheWrite");
			const total = read("totalTokens") || input + output + cacheRead + cacheWrite;
			const cost = "cost" in messageUsage && messageUsage.cost && typeof messageUsage.cost === "object" ? messageUsage.cost : null;
			const costTotal = cost && "total" in cost && typeof cost.total === "number" ? cost.total : 0;
			if (costTotal === 0 && total > 0) { unpriced++; if (inToday) todayUnpriced++; }
			if (inToday && typeof item.id === "string") todayEntries.push({ id: item.id, input, output, cacheRead, cacheWrite, total, cost: costTotal });
			usage.input += input;
			usage.output += output;
			usage.cacheRead += cacheRead;
			usage.cacheWrite += cacheWrite;
			usage.total += total;
			usage.cost += costTotal;
			if (inToday) {
				todayUsage.input += input;
				todayUsage.output += output;
				todayUsage.cacheRead += cacheRead;
				todayUsage.cacheWrite += cacheWrite;
				todayUsage.total += total;
				todayUsage.cost += costTotal;
			}
			const provider = "provider" in message && typeof message.provider === "string" ? message.provider : undefined;
			const id = "model" in message && typeof message.model === "string" ? message.model : undefined;
			if (provider && id) model = { provider, id };
		}
	} catch {
		/* file disappeared mid-read */
	}
	return {
		file: entry.file,
		title,
		startedAt,
		updatedAt: entry.mtimeMs,
		usage,
		todayUsage,
		requests,
		todayRequests,
		toolCalls,
		todayToolCalls,
		taskCalls,
		todayTaskCalls,
		unpriced,
		todayUnpriced,
		todayEntries,
		model,
	};
}

let activeTranscriptCache: { at: number; values: TranscriptStats[] } | null = null;

export function activeTranscriptStats(paths: Paths, withinMs = 30 * 60_000): TranscriptStats[] {
	if (activeTranscriptCache && Date.now() - activeTranscriptCache.at < 3000) return activeTranscriptCache.values;
	const cutoff = Date.now() - withinMs;
	const files: TranscriptFile[] = [];
	collectSessionFiles(path.join(paths.agentDir, "sessions"), cutoff, files);
	files.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const values: TranscriptStats[] = [];
	for (const entry of files.slice(0, 12)) {
		const cached = transcriptFiles.get(entry.file);
		if (cached && cached.mtimeMs === entry.mtimeMs && cached.size === entry.size) {
			values.push(cached.value);
			continue;
		}
		const value = parseTranscript(entry);
		transcriptFiles.set(entry.file, { mtimeMs: entry.mtimeMs, size: entry.size, value });
		values.push(value);
	}
	if (transcriptFiles.size > 120) {
		for (const key of transcriptFiles.keys()) {
			if (!values.some(value => value.file === key)) transcriptFiles.delete(key);
		}
	}
	activeTranscriptCache = { at: Date.now(), values };
	return values;
}

export function latestTranscriptStats(paths: Paths): TranscriptStats | null {
	return activeTranscriptStats(paths)[0] ?? null;
}
