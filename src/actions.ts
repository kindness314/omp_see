/** Settings mutations and catalog refresh. All writes go through the omp CLI. */

import {
	invalidateSettings,
	refreshCatalog,
	resolvePaths,
	settingsSnapshot,
	TRACKED_SETTINGS,
} from "./collector";
import type { EditResult } from "./models-config";
import { runOmp } from "./proc";

const SETTINGS = new Set<string>(TRACKED_SETTINGS);

export async function applySetting(key: string, value: unknown): Promise<EditResult> {
	if (!SETTINGS.has(key)) return { ok: false, message: `Setting is not editable here: ${key}` };
	const argument =
		typeof value === "string"
			? value
			: typeof value === "number" || typeof value === "boolean"
				? String(value)
				: JSON.stringify(value);
	const result = await runOmp(["config", "set", key, argument], 25_000);
	invalidateSettings();
	if (result.code !== 0) {
		return {
			ok: false,
			message: (result.stderr || result.stdout || `omp config set exited ${result.code}`).trim().slice(0, 500),
		};
	}
	return { ok: true, message: (result.stdout || `Set ${key}`).trim().slice(0, 500) };
}

export async function applyRole(role: string, selector: string | null): Promise<EditResult> {
	const settings = settingsSnapshot(resolvePaths());
	const roles =
		settings.values.modelRoles && typeof settings.values.modelRoles === "object"
			? { ...(settings.values.modelRoles as Record<string, unknown>) }
			: {};
	if (selector && selector.trim()) roles[role] = selector.trim();
	else delete roles[role];
	return applySetting("modelRoles", roles);
}

export async function applyAgentModel(agent: string, selector: string | null): Promise<EditResult> {
	const settings = settingsSnapshot(resolvePaths());
	const overrides =
		settings.values["task.agentModelOverrides"] &&
		typeof settings.values["task.agentModelOverrides"] === "object"
			? { ...(settings.values["task.agentModelOverrides"] as Record<string, unknown>) }
			: {};
	if (selector && selector.trim()) overrides[agent] = selector.trim();
	else delete overrides[agent];
	return applySetting("task.agentModelOverrides", overrides);
}

export async function applyAgentDisabled(agent: string, disabled: boolean): Promise<EditResult> {
	const settings = settingsSnapshot(resolvePaths());
	const list = Array.isArray(settings.values["task.disabledAgents"])
		? (settings.values["task.disabledAgents"] as unknown[]).filter((v): v is string => typeof v === "string")
		: [];
	const next = new Set(list);
	if (disabled) next.add(agent);
	else next.delete(agent);
	return applySetting("task.disabledAgents", [...next].sort());
}

let refreshInflight: Promise<EditResult> | null = null;

export function refreshModelCatalog(): Promise<EditResult> {
	if (refreshInflight) return refreshInflight;
	refreshInflight = (async () => {
		const startedAt = Date.now();
		const result = await runOmp(["models", "refresh", "--no-extensions"], 180_000);
		if (result.code !== 0) {
			return {
				ok: false,
				message: (
					result.stderr ||
					result.stdout ||
					(result.timedOut ? "omp models refresh timed out" : `omp models refresh exited ${result.code}`)
				)
					.trim()
					.slice(0, 800),
			};
		}
		await refreshCatalog(resolvePaths());
		return {
			ok: true,
			message: `Catalog refreshed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
		};
	})().finally(() => {
		refreshInflight = null;
	});
	return refreshInflight;
}
