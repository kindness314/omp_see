/**
 * Read-only collectors for omp state: stats.db, config.yml, models.yml and
 * on-disk agent definitions. Every collector is cached and refreshes in the
 * background so HTTP snapshots never block on a subprocess.
 */

import { Database } from "bun:sqlite";
import { closeSync, openSync, readFileSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { apiServesKind, runnerApiKind, type ModelKind } from "@oh-my-pi/pi-catalog/types";
import { MAIN_CONFIG_FILENAMES } from "@oh-my-pi/pi-utils/dirs";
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
	const configOverride = process.env.OMP_DASHBOARD_CONFIG_FILE;
	const configFiles = MAIN_CONFIG_FILENAMES.map(name => path.join(agentDir, name));
	return {
		home,
		ompRoot: root,
		agentDir,
		statsDb: process.env.OMP_DASHBOARD_STATS_DB || path.join(root, "stats.db"),
		modelsFile: process.env.OMP_DASHBOARD_MODELS_FILE || path.join(agentDir, "models.yml"),
		get configFile() {
			if (configOverride) return configOverride;
			for (const file of configFiles) {
				try {
					if (statSync(file, { throwIfNoEntry: false })) return file;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") return file;
				}
			}
			return configFiles[0]!;
		},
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
	const at = Date.now();
	const day = new Date(at);
	day.setHours(0, 0, 0, 0);
	return {
		at,
		dayStart: day.getTime(),
		today: EMPTY_DAY(),
		series: [],
		byModel: [],
		recentAgents: { sessions: 0, messages: 0, toolCalls: 0 },
		activeSessions: 0,
	};
}

let statsCache: { file: string; at: number; value: StatsSnapshot } | null = null;
let statsDb: { file: string; db: Database } | null = null;

function statsDatabase(file: string): Database | null {
	if (statsDb?.file === file) return statsDb.db;
	statsDb?.db.close();
	statsDb = null;
	try {
		const db = new Database(file, { readonly: true });
		statsDb = { file, db };
		return db;
	} catch {
		return null;
	}
}

function rowNumber(row: Record<string, unknown> | null, key: string): number {
	const value = row?.[key];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

interface IndexedUsageSource {
	from: string;
	bindings: string[];
	keys: Map<string, string>;
	hasSessionFile: boolean;
	hasId: boolean;
}

function indexedUsageSource(db: Database, table: "messages" | "tool_calls"): IndexedUsageSource {
	const id = table === "messages" ? "entry_id" : "tool_call_id";
	const columns = db.query(`PRAGMA table_info(${table})`).values().map(column => column[1]);
	const keys = new Map<string, string>();
	const source: IndexedUsageSource = {
		from: table, bindings: [], keys, hasSessionFile: columns.includes("session_file"), hasId: columns.includes(id),
	};
	if (!source.hasSessionFile) return source;
	const first = new Map<string, string>();
	let aliases: Record<string, string> | undefined;
	for (const [file] of db.query(`SELECT DISTINCT session_file FROM ${table}`).values() as [string | null][]) {
		if (!file) continue;
		const key = sessionKey(file);
		keys.set(file, key);
		if (!source.hasId) continue;
		const previous = first.get(key);
		if (previous === undefined) first.set(key, file);
		else {
			aliases ??= Object.create(null) as Record<string, string>;
			aliases[previous] = key;
			aliases[file] = key;
		}
	}
	if (!aliases) return source;
	// Keep the first indexed message. For tools, preserve any recorded failure.
	// Only alias groups can have duplicate IDs in the indexed schema.
	const order = table === "tool_calls" ? "(is_error IS 1) DESC, recorded.rowid" : "recorded.rowid";
	const duplicates = db.query(`WITH ranked AS (
		SELECT recorded.rowid AS id, ROW_NUMBER() OVER (
			PARTITION BY alias.value, recorded.${id} ORDER BY ${order}
		) AS rank
		FROM json_each(?) AS alias CROSS JOIN ${table} AS recorded ON recorded.session_file = alias.key
		WHERE recorded.${id} != ''
	) SELECT json_group_array(CAST(id AS TEXT)) FROM ranked WHERE rank > 1`).values(JSON.stringify(aliases))[0][0] as string;
	if (duplicates !== "[]") {
		// Text preserves the full 64-bit rowid through JavaScript and JSON.
		source.from = `(SELECT * FROM ${table} WHERE rowid NOT IN (SELECT CAST(value AS INTEGER) FROM json_each(?))) AS ${table}`;
		source.bindings = [duplicates];
	}
	return source;
}

function readIndexedUsage(db: Database, modelLimit: number) {
	const messages = indexedUsageSource(db, "messages");
	let toolCalls: IndexedUsageSource | undefined;
	let toolError: string | undefined;
	try {
		toolCalls = indexedUsageSource(db, "tool_calls");
	} catch (error) {
		toolError = error instanceof Error ? error.message : String(error);
	}
	const stats = readStats(db, messages, toolCalls, modelLimit);
	stats.error ??= toolError;
	return { messages, toolCalls, stats };
}

function readStats(db: Database, messages: IndexedUsageSource, toolCalls: IndexedUsageSource | undefined, modelLimit: number): StatsSnapshot {
	const now = Date.now();
	const recentSince = now - 10 * 60_000;
	const activeSince = now - 5 * 60_000;
	const empty = emptyStats();
	const { dayStart } = empty;
	try {
		const totals = db
			.query(
				`SELECT COUNT(*) AS requests,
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
				FROM ${messages.from} WHERE timestamp >= ?`,
			)
			.get(...messages.bindings, dayStart) as Record<string, unknown> | null;

		let tools: Record<string, unknown> | null = null;
		let recentTools: Record<string, unknown> | null = null;
		let toolError: string | undefined;
		if (toolCalls) {
			try {
				tools = db.query(`SELECT COUNT(*) AS calls,
					COALESCE(SUM(CASE WHEN is_error = 1 THEN 1 ELSE 0 END),0) AS errors,
					COALESCE(SUM(CASE WHEN tool_name = 'task' THEN 1 ELSE 0 END),0) AS tasks
					FROM ${toolCalls.from} WHERE timestamp >= ?`).get(...toolCalls.bindings, dayStart) as Record<string, unknown> | null;
				recentTools = db.query(`SELECT COUNT(*) AS calls FROM ${toolCalls.from}
					WHERE agent_type != 'main' AND timestamp >= ?`).get(...toolCalls.bindings, recentSince) as Record<string, unknown> | null;
			} catch (error) {
				toolError = error instanceof Error ? error.message : String(error);
			}
		}

		const series = db
			.query(
				`SELECT CAST(timestamp / 60000 AS INTEGER) * 60000 AS t,
					COALESCE(SUM(total_tokens),0) AS tokens,
					COALESCE(SUM(cost_total),0) AS cost,
					COUNT(*) AS requests
				FROM ${messages.from} WHERE timestamp >= ?
				GROUP BY t ORDER BY t ASC`,
			)
			.all(...messages.bindings, now - 60 * 60_000) as Array<Record<string, unknown>>;

		const byModel = db
			.query(
				`SELECT provider, model, COUNT(*) AS requests,
					COALESCE(SUM(total_tokens),0) AS tokens,
					COALESCE(SUM(output_tokens),0) AS output,
					COALESCE(SUM(cost_total),0) AS cost,
					COALESCE(SUM(CASE WHEN cost_unpriced = 1 OR (cost_total = 0 AND total_tokens > 0) THEN 1 ELSE 0 END),0) AS unpriced,
					COALESCE(SUM(CASE WHEN duration > 0 AND output_tokens > 0 THEN duration ELSE 0 END),0) AS dur,
					COALESCE(SUM(CASE WHEN duration > 0 AND output_tokens > 0 THEN output_tokens ELSE 0 END),0) AS dur_out
				FROM ${messages.from} WHERE timestamp >= ?
				GROUP BY provider, model ORDER BY cost DESC LIMIT ?`,
			)
			.all(...messages.bindings, dayStart, modelLimit) as Array<Record<string, unknown>>;

		const activity = db.query(`SELECT session_file, MAX(timestamp) AS last_at,
			SUM(CASE WHEN agent_type != 'main' AND timestamp >= ? THEN 1 ELSE 0 END) AS recent_messages
			FROM ${messages.from} WHERE timestamp >= ? GROUP BY session_file`)
			.all(recentSince, ...messages.bindings, Math.min(dayStart, recentSince)) as { session_file: string | null; last_at: number; recent_messages: number }[];
		const todaySessions = new Set<string>();
		const recentSessions = new Set<string>();
		const activeSessions = new Set<string>();
		let recentMessages = 0;
		for (const { session_file: file, last_at: lastAt, recent_messages: count } of activity) {
			recentMessages += count;
			const key = file ? messages.keys.get(file) : undefined;
			if (key === undefined) continue;
			if (lastAt >= dayStart) todaySessions.add(key);
			if (lastAt >= activeSince) activeSessions.add(key);
			if (count) recentSessions.add(key);
		}

		const duration = rowNumber(totals, "dur");
		const durationOutput = rowNumber(totals, "dur_out");
		const value: StatsSnapshot = {
			at: Date.now(),
			dayStart,
			today: {
				requests: rowNumber(totals, "requests"),
				sessions: todaySessions.size,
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
				sessions: recentSessions.size,
				messages: recentMessages,
				toolCalls: rowNumber(recentTools, "calls"),
			},
			activeSessions: activeSessions.size,
			error: toolError,
		};
		return value;
	} catch (error) {
		return { ...empty, error: error instanceof Error ? error.message : String(error) };
	}
}

export function statsSnapshot(paths: Paths): StatsSnapshot {
	if (statsCache?.file === paths.statsDb && Date.now() - statsCache.at < 1200) return statsCache.value;
	const db = statsDatabase(paths.statsDb);
	let value: StatsSnapshot;
	try {
		value = db
			? db.transaction(() => readIndexedUsage(db, 12).stats)()
			: { ...emptyStats(), error: `stats.db not readable: ${paths.statsDb}` };
	} catch (error) {
		value = { ...emptyStats(), error: error instanceof Error ? error.message : String(error) };
	}
	statsCache = { file: paths.statsDb, at: Date.now(), value };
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
	key: string;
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

export interface SessionAggregateRow {
	provider: string;
	model: string;
	requests: number;
	tokens: number;
	output: number;
	cost: number;
	unpriced: number;
	tps: number | null;
}

export interface SessionsSnapshot {
	at: number;
	rows: SessionRow[];
	allTime: { sessions: number; requests: number; tokens: number; cost: number };
	today: DayStats;
	byModel: SessionAggregateRow[];
	currentFile?: string;
	error?: string;
}

export interface TranscriptUsageEntry {
	id: string;
	timestamp?: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
	cost: number;
	provider?: string;
	model?: string;
}

export interface TranscriptToolEntry {
	id: string;
	name: string;
	timestamp: number;
	isError: boolean;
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
	todayEntries?: TranscriptUsageEntry[];
	entries?: TranscriptUsageEntry[];
	toolEntries?: TranscriptToolEntry[];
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

export function sessionKey(file: string): string {
	const windowsStyle = process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(file) || file.startsWith("\\\\") || file.startsWith("//");
	if (windowsStyle) return path.win32.resolve(file).replaceAll("\\", "/").toLowerCase();
	return path.posix.resolve(file);
}

interface RawSessions {
	at: number;
	rows: SessionRow[];
	allTime: SessionsSnapshot["allTime"];
	stats: StatsSnapshot;
	toolsBySession: Map<string, IndexedSessionTools>;
	error?: string;
}

type IndexedTool = Pick<TranscriptToolEntry, "name" | "timestamp" | "isError">;
interface IndexedSessionTools {
	calls: number;
	errors: number;
	tasks: number;
	details: SessionToolRow[];
	ids?: Map<string, IndexedTool>;
}

function readSessionTools(db: Database, source: IndexedUsageSource, included: Set<string>, liveKeys: Set<string>, sessions: Map<string, IndexedSessionTools>): void {
	const aliases: Record<string, string> = Object.create(null);
	for (const [file, key] of source.keys) {
		if (included.has(key)) aliases[file] = key;
	}
	const details = db.query(`SELECT alias.value, tool_name, COUNT(*),
		SUM(CASE WHEN is_error = 1 THEN 1 ELSE 0 END)
		FROM json_each(?) AS alias CROSS JOIN ${source.from} ON tool_calls.session_file = alias.key
		GROUP BY alias.value, tool_name ORDER BY COUNT(*) DESC`)
		.values(JSON.stringify(aliases), ...source.bindings) as [string, string | null, number, number][];
	const liveAliases: Record<string, string> = Object.create(null);
	for (const [file, key] of Object.entries(aliases)) {
		if (liveKeys.has(key)) liveAliases[file] = key;
	}
	const indexed = source.hasId && liveKeys.size ? db.query(`SELECT alias.value, tool_call_id, is_error, timestamp, tool_name
		FROM json_each(?) AS alias CROSS JOIN ${source.from} ON tool_calls.session_file = alias.key
		WHERE tool_call_id != ''`)
		.values(JSON.stringify(liveAliases), ...source.bindings) as [string, string, number, number, string | null][] : [];
	for (const [key, name, calls, errors] of details) {
		let session = sessions.get(key);
		if (!session) sessions.set(key, session = { calls: 0, errors: 0, tasks: 0, details: [] });
		session.calls += calls;
		session.errors += errors;
		if (name === "task") session.tasks += calls;
		session.details.push({ name: name ?? "", calls, errors });
	}
	for (const [key, id, failed, timestamp, name] of indexed) {
		const session = sessions.get(key)!;
		const ids = session.ids ??= new Map();
		const previous = ids.get(id);
		if (!previous || (failed === 1 && !previous.isError)) ids.set(id, { name: name ?? "", isError: failed === 1, timestamp });
	}
}

function readSessions(paths: Paths, db: Database | null, liveKeys: Set<string>, indexedByFile: Map<string, Set<string>>): RawSessions {
	let stats = emptyStats();
	const toolsBySession = new Map<string, IndexedSessionTools>();
	const empty: RawSessions = {
		at: Date.now(),
		rows: [],
		allTime: { sessions: 0, requests: 0, tokens: 0, cost: 0 },
		stats,
		toolsBySession,
	};
	if (!db) {
		stats.error = `stats.db not readable: ${paths.statsDb}`;
		return { ...empty, error: stats.error };
	}
	const since = Date.now() - 30 * 86_400_000;
	try {
		const usage = readIndexedUsage(db, -1);
		const { messages, toolCalls } = usage;
		stats = usage.stats;
		const { dayStart } = stats;
		const files = new Map<string, string>();
		const recent = new Set<string>();
		const recorded = db.query(`SELECT session_file, MAX(timestamp) AS last_at FROM ${messages.from} GROUP BY session_file ORDER BY last_at DESC`)
			.all(...messages.bindings) as { session_file: string; last_at: number }[];
		for (const { session_file: file, last_at: lastAt } of recorded) {
			const key = messages.keys.get(file);
			if (key === undefined) continue;
			if (!files.has(key)) files.set(key, file);
			if (lastAt >= since && recent.size < 60) recent.add(key);
		}
		const included = new Set([...recent, ...liveKeys]);
		const aliases: Record<string, string> = Object.create(null);
		for (const [file, key] of messages.keys) {
			if (included.has(key)) aliases[file] = key;
		}
		const messageAliases = JSON.stringify(aliases);
		let toolError = stats.error;
		if (toolCalls?.hasSessionFile) {
			try {
				readSessionTools(db, toolCalls, included, liveKeys, toolsBySession);
			} catch (error) {
				toolError ??= error instanceof Error ? error.message : String(error);
			}
		}
		if (liveKeys.size && messages.hasId) {
			const liveAliases = JSON.stringify(Object.fromEntries(Object.entries(aliases).filter(([, key]) => liveKeys.has(key))));
			const indexed = db.query(`SELECT alias.value, entry_id FROM json_each(?) AS alias
				CROSS JOIN ${messages.from} ON messages.session_file = alias.key WHERE entry_id != ''`);
			for (const [key, id] of indexed.values(liveAliases, ...messages.bindings) as [string, string][]) {
				let ids = indexedByFile.get(key);
				if (!ids) indexedByFile.set(key, ids = new Set());
				ids.add(id);
			}
		}
		const rawRows = db
			.query(
				`SELECT alias.value AS session_key,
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
				FROM json_each(?) AS alias CROSS JOIN ${messages.from} ON messages.session_file = alias.key
				GROUP BY alias.value ORDER BY last_ts DESC`,
			)
			.all(messageAliases, ...messages.bindings) as Array<Record<string, unknown>>;

		const modelRows = db
			.query(
				`SELECT alias.value AS session_key, provider, model,
					COUNT(*) AS requests,
					COALESCE(SUM(total_tokens),0) AS tokens,
					COALESCE(SUM(cost_total),0) AS cost
				FROM json_each(?) AS alias CROSS JOIN ${messages.from} ON messages.session_file = alias.key
				GROUP BY alias.value, provider, model
				ORDER BY cost DESC`,
			)
			.all(messageAliases, ...messages.bindings) as Array<Record<string, unknown>>;
		const modelsBySession = new Map<string, SessionModelRow[]>();
		for (const row of modelRows) {
			const file = String(row.session_key);
			const list = modelsBySession.get(file) ?? [];
			list.push({
				provider: String(row.provider ?? ""),
				model: String(row.model ?? ""),
				requests: rowNumber(row, "requests"),
				tokens: rowNumber(row, "tokens"),
				cost: rowNumber(row, "cost"),
			});
			modelsBySession.set(file, list);
		}

		const todayRows = db
			.query(
				`SELECT session_file, COUNT(*) AS requests,
					COALESCE(SUM(total_tokens),0) AS tokens,
					COALESCE(SUM(cost_total),0) AS cost,
					COALESCE(SUM(CASE WHEN cost_unpriced = 1 OR (cost_total = 0 AND total_tokens > 0) THEN 1 ELSE 0 END),0) AS unpriced
				FROM ${messages.from} WHERE timestamp >= ? GROUP BY session_file`,
			)
			.all(...messages.bindings, dayStart) as Array<Record<string, unknown>>;
		const todayBySession = new Map<string, { requests: number; tokens: number; cost: number; unpriced: number }>();
		for (const row of todayRows) {
			const key = messages.keys.get(String(row.session_file));
			if (key === undefined) continue;
			let usage = todayBySession.get(key);
			if (!usage) todayBySession.set(key, usage = { requests: 0, tokens: 0, cost: 0, unpriced: 0 });
			for (const field of ["requests", "tokens", "cost", "unpriced"] as const) usage[field] += rowNumber(row, field);
		}

		const allTimeRow = db
			.query(
				`SELECT COUNT(*) AS requests,
					COALESCE(SUM(total_tokens),0) AS tokens, COALESCE(SUM(cost_total),0) AS cost
				FROM ${messages.from}`,
			)
			.get(...messages.bindings) as Record<string, unknown> | null;

		const now = Date.now();
		const rows: SessionRow[] = rawRows.map(row => {
			const key = String(row.session_key);
			const file = files.get(key)!;
			const meta = readSessionMeta(file);
			const tool = toolsBySession.get(key);
			const today = todayBySession.get(key);
			const lastAt = rowNumber(row, "last_ts");
			return {
				key,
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
				models: modelsBySession.get(key) ?? [],
				tools: tool?.details ?? [],
			};
		});

		return {
			at: Date.now(),
			rows,
			allTime: {
				sessions: files.size,
				requests: rowNumber(allTimeRow, "requests"),
				tokens: rowNumber(allTimeRow, "tokens"),
				cost: rowNumber(allTimeRow, "cost"),
			},
			stats,
			toolsBySession,
			error: toolError,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (stats === empty.stats) stats.error = message;
		return { ...empty, stats, error: message };
	}
}

export function sessionsSnapshot(
	paths: Paths,
	currentFile: string | undefined,
	live: LiveSessionTotals | LiveSessionTotals[] | null,
): SessionsSnapshot {
	return collectSessionUsage(paths, currentFile, live).sessions;
}

export function collectTranscriptUsage(paths: Paths) {
	const transcripts = activeTranscriptStats(paths);
	const first = transcripts[0];
	const { stats, sessions } = collectSessionUsage(paths, first?.file, transcripts);
	return { latest: first ? { file: first.file, model: first.model } : null, stats, sessions };
}

function collectSessionUsage(paths: Paths, currentFile: string | undefined, live: LiveSessionTotals | LiveSessionTotals[] | null) {
	const db = statsDatabase(paths.statsDb);
	const lives = Array.isArray(live) ? live : live ? [live] : [];
	const liveKeys = new Set(lives.map(entry => sessionKey(entry.file ?? currentFile ?? "live")));
	const indexedByFile = new Map<string, Set<string>>();
	const read = () => readSessions(paths, db, liveKeys, indexedByFile);
	const raw = db ? db.transaction(read)() : read();
	const rows = raw.rows;
	const { stats } = raw;
	const today = { ...stats.today };
	const byModel = stats.byModel.map(row => ({ ...row }));
	const { dayStart } = stats;
	const todayLiveKeys = new Set<string>();

	for (const entry of lives) {
		const file = entry.file ?? currentFile;
		const key = file ? sessionKey(file) : undefined;
		const row = key ? rows.find(item => item.key === key) : undefined;
		const originalRow = row;
		const liveMeta = file ? readSessionMeta(file) : {};
		const genericTitle = entry.title && /^(main|sub)$/i.test(entry.title);
		const updatedAt = entry.updatedAt ?? Date.now();
		const synthetic: SessionRow = {
			key: key ?? sessionKey("live"),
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
			if (file) row.file = file;
			row.title = synthetic.title;
			row.cwd = synthetic.cwd ?? row.cwd;
			row.id = synthetic.id ?? row.id;
			row.startedAt = Math.min(row.startedAt, synthetic.startedAt);
			row.active = row.active || synthetic.active;
			row.lastAt = Math.max(row.lastAt, synthetic.lastAt);
			if (!entry.entries && !entry.todayEntries) {
				for (const field of ["total", "cost", "unpriced", "requests", "input", "output", "cacheRead", "cacheWrite", "todayTokens", "todayCost", "todayUnpriced", "todayRequests"] as const) row[field] = Math.max(row[field], synthetic[field]);
				if (!row.models.length && synthetic.models.length) row.models = synthetic.models;
			}
			if (!entry.toolEntries) {
				row.toolCalls = Math.max(row.toolCalls, synthetic.toolCalls);
				row.taskCalls = Math.max(row.taskCalls, synthetic.taskCalls);
			}
		} else {
			rows.push(synthetic);
		}
		const todayUsage = entry.todayUsage ?? entry.usage;
		const todayRequests = entry.todayRequests ?? entry.requests;
		if ((entry.entries || entry.todayEntries) && key) {
			const ids = indexedByFile.get(key);
			const target = row ?? synthetic;
			if (!row) target.models = [];
			for (const item of entry.entries ?? entry.todayEntries ?? []) {
				if (item.id && ids?.has(item.id)) continue;
				const unpriced = Number(item.cost === 0 && item.total > 0);
				if (originalRow) {
					for (const field of ["input", "output", "cacheRead", "cacheWrite", "total", "cost"] as const) target[field] += item[field];
					target.requests++;
					target.unpriced += unpriced;
				}
				const provider = item.provider ?? "";
				const model = item.model ?? "";
				let details = target.models.find(value => value.provider === provider && value.model === model);
				if (!details) target.models.push(details = { provider, model, requests: 0, tokens: 0, cost: 0 });
				details.requests++;
				details.tokens += item.total;
				details.cost += item.cost;
				if ((item.timestamp ?? updatedAt) < dayStart) continue;
				for (const field of ["input", "output", "cacheRead", "cacheWrite", "total", "cost"] as const) today[field] += item[field];
				if (!todayLiveKeys.has(key) && !dbToday.requests) today.sessions++;
				todayLiveKeys.add(key);
				today.requests++;
				today.unpriced += unpriced;
				if (originalRow) {
					target.todayTokens += item.total;
					target.todayCost += item.cost;
					target.todayRequests++;
					target.todayUnpriced += unpriced;
				}
				let aggregate = byModel.find(value => value.provider === provider && value.model === model);
				if (!aggregate) byModel.push(aggregate = { provider, model, requests: 0, tokens: 0, output: 0, cost: 0, unpriced: 0, tps: null });
				aggregate.requests++;
				aggregate.tokens += item.total;
				aggregate.output += item.output;
				aggregate.cost += item.cost;
				aggregate.unpriced += unpriced;
			}
			target.models.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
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
		if (entry.toolEntries) {
			const target = row ?? synthetic;
			const indexedSession = key ? raw.toolsBySession.get(key) : undefined;
			if (!row) {
				target.toolCalls = indexedSession?.calls ?? 0;
				target.toolErrors = indexedSession?.errors ?? 0;
				target.taskCalls = indexedSession?.tasks ?? 0;
				target.tools = indexedSession?.details ?? [];
			}
			const ids = indexedSession?.ids;
			for (const tool of entry.toolEntries) {
				const indexed = ids?.get(tool.id);
				const calls = Number(indexed === undefined);
				const errors = Number(tool.isError && !indexed?.isError);
				if (!calls && !errors) continue;
				const tasks = tool.name === "task" ? calls : 0;
				target.toolCalls += calls;
				target.taskCalls += tasks;
				target.toolErrors += errors;
				const name = indexed?.name ?? tool.name;
				let details = target.tools.find(value => value.name === name);
				if (!details) target.tools.push(details = { name, calls: 0, errors: 0 });
				details.calls += calls;
				details.errors += errors;
				if ((indexed?.timestamp ?? tool.timestamp) < dayStart) continue;
				today.toolCalls += calls;
				today.taskCalls += tasks;
				today.toolErrors += errors;
			}
			target.tools.sort((a, b) => b.calls - a.calls);
		} else if (dbToday.requests === 0 && todayRequests > 0) {
			today.toolCalls += entry.todayToolCalls ?? entry.toolCalls;
			today.taskCalls += entry.todayTaskCalls ?? entry.taskCalls;
		}
	}

	rows.sort((a, b) => Number(b.live) - Number(a.live) || b.lastAt - a.lastAt);
	for (const row of rows) {
		row.models = row.models.slice(0, 6);
		row.tools = row.tools.slice(0, 8);
	}
	const sessions: SessionsSnapshot = {
		at: raw.at,
		rows,
		allTime: raw.allTime,
		today,
		byModel: byModel.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens).slice(0, 12),
		currentFile,
		error: raw.error,
	};
	return { stats: { ...stats, byModel: stats.byModel.slice(0, 12) }, sessions };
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
	"task.maxRecursionDepth": 1,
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

export function settingsValues(source: unknown): Record<TrackedSetting, unknown> {
	const values = { ...SETTING_DEFAULTS } as Record<TrackedSetting, unknown>;
	if (!source || typeof source !== "object") return values;
	const root = source as Record<string, unknown>;
	const task = root.task && typeof root.task === "object" ? root.task as Record<string, unknown> : {};
	for (const key of TRACKED_SETTINGS) {
		const from = key === "modelRoles" ? root : task;
		const property = key === "modelRoles" ? key : key.slice("task.".length);
		if (Object.hasOwn(from, property)) values[key] = from[property];
	}
	return values;
}

let settingsCache: { file: string; signature: string; snapshot: SettingsSnapshot } | undefined;

export function settingsSnapshot(paths: Paths): SettingsSnapshot {
	const file = paths.configFile;
	try {
		const stat = statSync(file);
		const signature = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
		if (settingsCache?.file === file && settingsCache.signature === signature) return settingsCache.snapshot;
		const raw: unknown = Bun.YAML.parse(readFileSync(file, "utf8"));
		if (raw != null && (typeof raw !== "object" || Array.isArray(raw))) throw new Error("expected a mapping");
		const snapshot: SettingsSnapshot = { at: Date.now(), source: "file", values: settingsValues(raw) };
		settingsCache = { file, signature, snapshot };
		return snapshot;
	} catch (error) {
		const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
		return {
			at: Date.now(), source: "defaults", values: settingsValues(undefined),
			error: missing ? undefined : `Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

export function invalidateSettings(): void {
	settingsCache = undefined;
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
	maxContextWindow?: number;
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

type CatalogAction = "list" | "refresh";
interface CatalogCache {
	file: string;
	value?: CatalogSnapshot;
	nextAttemptAt: number;
	pending?: { action: CatalogAction; result: Promise<CatalogSnapshot> };
}

let catalogCache: CatalogCache | undefined;
const CATALOG_TTL_MS = 300_000;
const CATALOG_RETRY_MS = 15_000;

function catalogState(paths: Paths): CatalogCache {
	if (catalogCache?.file !== paths.modelsFile) catalogCache = { file: paths.modelsFile, nextAttemptAt: 0 };
	return catalogCache;
}

function usesFileCatalog(paths: Paths): boolean {
	return Boolean(process.env.OMP_DASHBOARD_MODELS_FILE) || path.resolve(paths.modelsFile) !== path.resolve(resolvePaths().modelsFile);
}

function fileCatalog(paths: Paths, cliError?: string): CatalogSnapshot {
	const config = modelsConfigSnapshot(paths);
	const models = config.providers.flatMap(provider => provider.models.map(model => ({
		...model,
		provider: provider.id,
		selector: `${provider.id}/${model.id}`,
		name: model.name || model.id,
	})));
	const fileError = config.error ? `Cannot load catalog from ${paths.modelsFile}: ${config.error}` : undefined;
	return { at: config.at, source: "file", models, error: [cliError, fileError].filter(Boolean).join(". ") || undefined };
}

export function catalogSnapshot(paths: Paths): CatalogSnapshot {
	if (usesFileCatalog(paths)) return fileCatalog(paths);
	const cache = catalogState(paths);
	if (!cache.pending && Date.now() >= cache.nextAttemptAt) void refreshCatalog(paths);
	return cache.value ?? fileCatalog(paths);
}

export function refreshCatalog(paths: Paths, action: CatalogAction = "list"): Promise<CatalogSnapshot> {
	if (usesFileCatalog(paths)) {
		invalidateModelsConfig();
		return Promise.resolve(fileCatalog(paths));
	}
	const discover = action === "refresh";
	const cache = catalogState(paths);
	if (cache.pending && (!discover || cache.pending.action === action)) return cache.pending.result;
	const args = discover ? ["models", "refresh"] : ["models"];
	args.push("--json", "--no-extensions", "--kind", "all");
	const timeout = discover ? 180_000 : 40_000;
	const pending = (async () => {
		try {
			const result = await runOmp(args, timeout);
			if (result.timedOut) throw new Error(`Timed out after ${timeout / 1000}s`);
			if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim().slice(0, 300) || `Exited ${result.code}`);
			const configError = result.stderr.indexOf("Warning: models.yml validation failed");
			if (configError !== -1) throw new Error(result.stderr.slice(configError).trim());
			const { models } = JSON.parse(result.stdout) as { models?: CatalogModel[] };
			if (!Array.isArray(models)) throw new Error("Expected a models array");
			const discoveryErrors = result.stderr.match(/^Warning: .+ model discovery failed .+$/gm)?.join("\n");
			if (discoveryErrors && cache.value?.source === "cli") throw new Error(discoveryErrors);
			return { at: Date.now(), source: "cli" as const, models, error: discoveryErrors };
		} catch (error) {
			const message = `omp ${args.join(" ")} failed: ${error instanceof Error ? error.message : String(error)}`;
			return cache.value?.source === "cli" ? { ...cache.value, error: message } : fileCatalog(paths, message);
		}
	})();
	cache.pending = { action, result: pending };
	void pending.then(snapshot => {
		if (cache.pending?.result !== pending) return;
		cache.value = snapshot;
		cache.nextAttemptAt = Date.now() + (snapshot.error ? CATALOG_RETRY_MS : CATALOG_TTL_MS);
		cache.pending = undefined;
	});
	return pending;
}

export function invalidateCatalog(): void {
	if (catalogCache) {
		catalogCache.nextAttemptAt = 0;
		catalogCache.pending = undefined;
	}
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
	models: Array<Omit<CatalogModel, "provider" | "selector" | "name"> & { name?: string; api?: string }>;
	overrideIds: string[];
	error?: string;
}

export interface ModelsConfigSnapshot {
	at: number;
	file: string;
	providers: ProviderConfigView[];
	error?: string;
}

let modelsConfigCache: { signature: string; value: ModelsConfigSnapshot } | null = null;

function describeApiKey(value: unknown): Pick<ProviderConfigView, "apiKeyKind" | "apiKeyName"> {
	if (typeof value !== "string" || value.length === 0) return { apiKeyKind: "none" };
	if (value.startsWith("!")) return { apiKeyKind: "command" };
	if (/^[A-Z][A-Z0-9_]*$/.test(value)) return { apiKeyKind: "env", apiKeyName: value };
	return { apiKeyKind: "literal" };
}

function asModelCost(value: unknown): CatalogModel["cost"] {
	if (!value || typeof value !== "object") return undefined;
	const cost: NonNullable<CatalogModel["cost"]> = {};
	for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
		const leg = (value as Record<string, unknown>)[key];
		if (typeof leg === "number") cost[key] = leg;
	}
	return cost;
}

export function modelsConfigSnapshot(paths: Paths): ModelsConfigSnapshot & { text?: string } {
	const empty: ModelsConfigSnapshot = { at: Date.now(), file: paths.modelsFile, providers: [] };
	try {
		const stat = statSync(paths.modelsFile);
		const signature = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
		if (modelsConfigCache?.value.file === paths.modelsFile && modelsConfigCache.signature === signature) return modelsConfigCache.value;
		const parsed = Bun.YAML.parse(readFileSync(paths.modelsFile, "utf8")) as {
			providers?: Record<string, Record<string, unknown>>;
		} | null;
		if (parsed != null && (typeof parsed !== "object" || Array.isArray(parsed))) throw new Error("Expected a mapping in models.yml");
		if (parsed?.providers != null && (typeof parsed.providers !== "object" || Array.isArray(parsed.providers))) throw new Error("Expected a providers mapping");
		const providers: ProviderConfigView[] = [];
		for (const [id, raw] of Object.entries(parsed?.providers ?? {})) {
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
			const config = raw as Record<string, unknown>;
			const providerApi = typeof config.api === "string" ? config.api : undefined;
			const overrides = config.modelOverrides && typeof config.modelOverrides === "object" && !Array.isArray(config.modelOverrides)
				? config.modelOverrides as Record<string, Record<string, unknown>> : {};
			const models: ProviderConfigView["models"] = [];
			const definitions = Array.isArray(config.models) ? config.models as Array<Record<string, unknown>> : [];
			for (const base of definitions) {
				if (typeof base?.id !== "string") continue;
				const override = Object.hasOwn(overrides, base.id) ? overrides[base.id] : undefined;
				const model = override ? { ...base, ...override } : base;
				const baseApi = typeof base.api === "string" ? base.api : providerApi;
				const api = typeof model.api === "string" ? model.api : providerApi;
				let kind = typeof base.kind === "string" ? base.kind as ModelKind : runnerApiKind(baseApi ?? "") ?? "chat";
				if (typeof override?.kind === "string" && (!api || apiServesKind(api, override.kind as ModelKind))) {
					kind = override.kind as ModelKind;
				} else if (typeof override?.api === "string") {
					kind = runnerApiKind(override.api) ?? (apiServesKind(override.api, kind) ? kind : "chat");
				}
				const cost = { ...asModelCost(base.cost), ...asModelCost(override?.cost) };
				models.push({
					id: base.id,
					name: typeof model.name === "string" ? model.name : undefined,
					api,
					kind,
					contextWindow: typeof model.contextWindow === "number" ? model.contextWindow : undefined,
					maxTokens: typeof model.maxTokens === "number" ? model.maxTokens : undefined,
					maxContextWindow: typeof model.maxContextWindow === "number" ? model.maxContextWindow : undefined,
					reasoning: typeof model.reasoning === "boolean" ? model.reasoning : undefined,
					input: Array.isArray(model.input) ? model.input.filter(value => typeof value === "string") : undefined,
					cost: Object.keys(cost).length ? cost : undefined,
				});
			}
			const discovery = config.discovery as { type?: unknown } | undefined;
			providers.push({
				id,
				baseUrl: typeof config.baseUrl === "string" ? config.baseUrl : undefined,
				api: providerApi,
				auth: typeof config.auth === "string" ? config.auth : undefined,
				...describeApiKey(config.apiKey),
				discovery: typeof discovery?.type === "string" ? discovery.type : undefined,
				modelCount: models.length,
				models,
				overrideIds: Object.keys(overrides),
			});
		}
		const value: ModelsConfigSnapshot = { at: Date.now(), file: paths.modelsFile, providers };
		modelsConfigCache = { signature, value };
		return value;
	} catch (error) {
		const value = {
			...empty,
			error: error instanceof Error ? error.message : String(error),
		};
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
	inheritedModel?: string;
	modelOverride?: string | string[];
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

export function agentsSnapshot(paths: Paths, cwd: string | undefined, settings: SettingsSnapshot): AgentDefView[] {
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
		...(cwd ? readAgentDir(nearestProjectAgents(cwd), "project") : []),
		...readAgentDir(path.join(paths.agentDir, "agents"), "user"),
		...BUNDLED_AGENTS,
	]) {
		if (seen.has(agent.name)) continue;
		seen.add(agent.name);
		const override = Object.hasOwn(overrides, agent.name) ? overrides[agent.name] : undefined;
		const modelOverride = typeof override === "string" && override.trim() ? override
			: Array.isArray(override) && override.every(value => typeof value === "string") ? override : undefined;
		const displayOverride = Array.isArray(modelOverride) ? modelOverride.filter(value => value.trim()).join(", ") : modelOverride;
		out.push({
			...agent,
			inheritedModel: agent.model,
			modelOverride,
			model: displayOverride || agent.model,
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
	entries: TranscriptUsageEntry[];
	toolEntries: TranscriptToolEntry[];
	model?: { provider: string; id: string };
}

interface TranscriptFile {
	file: string;
	mtimeMs: number;
	size: number;
	ino: number;
	ctimeMs: number;
}

interface TranscriptCache {
	file: TranscriptFile;
	dayStart: number;
	value: TranscriptStats;
	records: Record<string, unknown>[];
	completeBytes: number;
	provisional: boolean;
	digest: string;
}

const transcriptFiles = new Map<string, TranscriptCache>();

function transcriptRecords(file: string, cached?: TranscriptCache): Pick<TranscriptCache, "records" | "completeBytes" | "digest" | "provisional"> {
	// Changed files require a full read to rule out a rewritten prefix. Hash it in
	// native code so validated appends only decode and parse the changed suffix.
	const bytes = readFileSync(file);
	const completeBytes = bytes.lastIndexOf(10) + 1;
	let hasher = new Bun.CryptoHasher("sha256");
	let offset = 0;
	let records: Record<string, unknown>[] = [];
	if (cached && cached.completeBytes > 0 && cached.completeBytes <= completeBytes) {
		hasher.update(bytes.subarray(0, cached.completeBytes));
		if (hasher.copy().digest("hex") === cached.digest) {
			offset = cached.completeBytes;
			records = cached.records;
			if (cached.provisional) records.pop();
		} else {
			hasher = new Bun.CryptoHasher("sha256");
		}
	}
	hasher.update(bytes.subarray(offset, completeBytes));
	const text = bytes.toString("utf8", offset);
	let provisional = false;
	for (let start = 0; start < text.length;) {
		const end = text.indexOf("\n", start);
		const line = text.slice(start, end === -1 ? undefined : end);
		start = end === -1 ? text.length : end + 1;
		const before = records.length;
		if (!line.trim()) continue;
		try {
			const item = JSON.parse(line);
			if (!item || typeof item !== "object") continue;
			const { type, id, timestamp, title, customType, data: payload, message } = item;
			if (type === "session" || type === "title") records.push({ type, timestamp, title });
			if (type === "custom" && customType === "tool_execution_start") records.push({ type, id, timestamp, customType, data: { toolName: payload?.toolName, toolCallId: payload?.toolCallId } });
			if (type === "message" && message?.role === "assistant") records.push({ type, id, timestamp, message: {
				role: message.role, usage: message.usage, provider: message.provider, model: message.model,
				content: Array.isArray(message.content) ? message.content.filter((part: { type?: string } | null) => part?.type === "toolCall").map(({ id, name }: { id: unknown; name: unknown }) => ({ id, name })) : [],
			} });
			if (type === "message" && message?.role === "toolResult") records.push({ type, timestamp, message: { role: message.role, toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError } });
			provisional = end === -1 && records.length > before;
		} catch {
			/* Skip malformed JSONL records. */
		}
	}
	return { records, completeBytes, digest: hasher.digest("hex"), provisional };
}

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
			if (stat.mtimeMs >= cutoff) out.push({ file: full, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, ctimeMs: stat.ctimeMs });
		} catch {
			/* skip unreadable */
		}
	}
}

function parseTranscript(entry: TranscriptFile, dayStart: number, records: Record<string, unknown>[]): TranscriptStats {
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
	const todayUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, cost: 0 };
	let requests = 0;
	let todayRequests = 0;
	const todayEntries: TranscriptStats["todayEntries"] = [];
	let unpriced = 0;
	let todayUnpriced = 0;
	const entries: TranscriptUsageEntry[] = [];
	const tools = new Map<string, TranscriptToolEntry>();
	const seenMessages = new Set<string>();
	let title: string | undefined;
	let startedAt = entry.mtimeMs;
	let model: { provider: string; id: string } | undefined;
	for (const item of records) {
		const at = typeof item.timestamp === "string" ? Date.parse(item.timestamp) || 0 : 0;
		const inToday = at >= dayStart;
		if (item.type === "title" && typeof item.title === "string" && item.title.trim()) title = item.title.trim();
		if (item.type === "session") {
			if (typeof item.title === "string" && item.title.trim()) title = item.title.trim();
			if (typeof item.timestamp === "string") startedAt = Date.parse(item.timestamp) || startedAt;
		}
		if (item.type === "custom" && item.customType === "tool_execution_start") {
			const data = item.data as { toolName?: unknown; toolCallId?: unknown };
			const id = typeof data.toolCallId === "string" ? data.toolCallId : item.id;
			if (typeof id === "string" && typeof data.toolName === "string" && !tools.has(id)) tools.set(id, { id, name: data.toolName, timestamp: at, isError: false });
		}
		if (item.type !== "message") continue;
		const message = item.message as Record<string, unknown>;
		if (message.role === "toolResult" && typeof message.toolCallId === "string") {
			const id = message.toolCallId;
			const tool = tools.get(id);
			if (tool) tool.isError ||= message.isError === true;
			else if (typeof message.toolName === "string") tools.set(id, { id, name: message.toolName, timestamp: at, isError: message.isError === true });
		}
		if (message.role !== "assistant") continue;
		for (const call of message.content as { id?: unknown; name?: unknown }[]) {
			if (typeof call.id === "string" && typeof call.name === "string" && !tools.has(call.id)) tools.set(call.id, { id: call.id, name: call.name, timestamp: at, isError: false });
		}
		if (typeof item.id === "string") {
			if (seenMessages.has(item.id)) continue;
			seenMessages.add(item.id);
		}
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
		const request = { id: typeof item.id === "string" ? item.id : "", timestamp: at, input, output, cacheRead, cacheWrite, total, cost: costTotal, provider, model: id };
		entries.push(request);
		if (inToday) todayEntries.push(request);
	}
	const toolEntries = [...tools.values()];
	const todayTools = toolEntries.filter(tool => tool.timestamp >= dayStart);
	return {
		file: entry.file,
		title,
		startedAt,
		updatedAt: entry.mtimeMs,
		usage,
		todayUsage,
		requests,
		todayRequests,
		toolCalls: toolEntries.length,
		todayToolCalls: todayTools.length,
		taskCalls: toolEntries.filter(tool => tool.name === "task").length,
		todayTaskCalls: todayTools.filter(tool => tool.name === "task").length,
		unpriced,
		todayUnpriced,
		todayEntries,
		entries,
		toolEntries,
		model,
	};
}


export function activeTranscriptStats(paths: Paths, withinMs = 30 * 60_000): TranscriptStats[] {
	const now = Date.now();
	const day = new Date(now);
	day.setHours(0, 0, 0, 0);
	const dayStart = day.getTime();
	const dir = path.join(paths.agentDir, "sessions");
	const cutoff = now - withinMs;
	const files: TranscriptFile[] = [];
	collectSessionFiles(dir, cutoff, files);
	files.sort((a, b) => b.mtimeMs - a.mtimeMs);
	const values: TranscriptStats[] = [];
	for (const entry of files) {
		const cached = transcriptFiles.get(entry.file);
		const unchanged = cached && cached.file.mtimeMs === entry.mtimeMs && cached.file.ctimeMs === entry.ctimeMs && cached.file.ino === entry.ino && cached.file.size === entry.size;
		if (unchanged && cached.dayStart === dayStart) {
			values.push(cached.value);
			continue;
		}
		try {
			const data = unchanged ? cached : transcriptRecords(entry.file, cached);
			const value = parseTranscript(entry, dayStart, data.records);
			transcriptFiles.set(entry.file, { ...data, file: entry, dayStart, value });
			values.push(value);
		} catch {
			/* The file disappeared during collection. */
		}
	}
	if (transcriptFiles.size > 120) {
		const activeFiles = new Set(files.map(entry => entry.file));
		for (const key of transcriptFiles.keys()) {
			if (!activeFiles.has(key)) transcriptFiles.delete(key);
		}
	}
	return values;
}

export function latestTranscriptStats(paths: Paths): TranscriptStats | null {
	return activeTranscriptStats(paths)[0] ?? null;
}
