/** Global configuration mutations and explicit catalog refresh. */

import { readFileSync } from "node:fs";
import { THINKING_EFFORTS, type Effort } from "@oh-my-pi/pi-catalog/effort";
import { isMap, parseDocument } from "yaml";
import { invalidateSettings, refreshCatalog, resolvePaths, settingsValues, type Paths, type TrackedSetting } from "./collector";
import { withYamlEditLock, writeAtomicYaml, type EditResult } from "./models-config";

const validators: Record<TrackedSetting, (value: unknown) => boolean> = {
	modelRoles: isMappingValue,
	"task.maxConcurrency": value => Number.isSafeInteger(value) && Number(value) >= 1,
	"task.workerThreads": value => Number.isSafeInteger(value) && Number(value) >= 0,
	"task.maxRecursionDepth": value => Number.isSafeInteger(value) && Number(value) >= -1,
	"task.softRequestBudget": value => Number.isSafeInteger(value) && Number(value) >= 0,
	"task.maxRuntimeMs": value => Number.isSafeInteger(value) && Number(value) >= 0,
	"task.structured": isBoolean,
	"task.prewalk": isBoolean,
	"task.enableEffort": isBoolean,
	"task.showResolvedModelBadge": isBoolean,
	"task.batch": isBoolean,
	"task.perCallModel": value => value === "off" || value === "eval" || value === "on",
	"task.maxEffort": value => typeof value === "string" && THINKING_EFFORTS.includes(value as Effort),
	"task.disabledAgents": value => Array.isArray(value) && value.every(name => typeof name === "string"),
	"task.agentModelOverrides": value => isMappingValue(value) && Object.values(value as object).every(entry =>
		typeof entry === "string" || (Array.isArray(entry) && entry.every(candidate => typeof candidate === "string"))),
	"task.agentPrewalk": isMappingValue,
	"task.agentAdvisor": isMappingValue,
};

function isBoolean(value: unknown): boolean {
	return typeof value === "boolean";
}

function isMappingValue(value: unknown): boolean {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function updatedSelector(value: unknown, name: string, selector: string | null): Record<string, unknown> {
	if (!isMappingValue(value)) throw new Error("Expected the existing selector collection to be a mapping");
	const copy = { ...(value as Record<string, unknown>) };
	const next = selector?.trim();
	if (next) Object.defineProperty(copy, name, { value: next, enumerable: true, configurable: true, writable: true });
	else delete copy[name];
	return copy;
}

async function editSettings(paths: Paths, update: (current: Record<TrackedSetting, unknown>) => Record<string, unknown>): Promise<EditResult> {
	const configFile = paths.configFile;
	try {
		return await withYamlEditLock(configFile, async file => {
			if (paths.configFile !== configFile) throw new Error("Active config path changed while waiting for the lock");
			let original = "{}\n";
			try {
				original = readFileSync(file, "utf8");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			const doc = parseDocument(original);
			if (doc.errors.length) throw doc.errors[0];
			if (doc.contents !== null && !isMap(doc.contents)) throw new Error("Expected a config mapping");
			const current = settingsValues(doc.toJS());
			const edits = Object.entries(update(current));
			for (const [key, value] of edits) {
				if (!Object.hasOwn(validators, key)) return { ok: false, message: `Setting is not editable here: ${key}` };
				if (!validators[key as TrackedSetting](value)) return { ok: false, message: `Invalid value for ${key}` };
			}
			let changed = 0;
			for (const [key, value] of edits) {
				const previous = current[key as TrackedSetting];
				if (JSON.stringify(previous) === JSON.stringify(value)) continue;
				const location = key.split(".");
				if (isMappingValue(value) && isMap(doc.getIn(location, true))) {
					const oldEntries = previous as Record<string, unknown>;
					const newEntries = value as Record<string, unknown>;
					for (const name of Object.keys(oldEntries)) if (!Object.hasOwn(newEntries, name)) doc.deleteIn([...location, name]);
					for (const [name, entry] of Object.entries(newEntries)) {
						if (!Object.hasOwn(oldEntries, name) || JSON.stringify(oldEntries[name]) !== JSON.stringify(entry)) doc.setIn([...location, name], entry);
					}
				} else {
					doc.setIn(location, value);
				}
				changed++;
			}
			if (!changed) return { ok: true, message: "No settings changed", changed: false };
			await writeAtomicYaml(file, doc.toString());
			invalidateSettings();
			return { ok: true, message: `Updated ${changed} settings`, changed: true };
		});
	} catch (error) {
		return { ok: false, message: `Cannot update ${configFile}: ${error instanceof Error ? error.message : String(error)}` };
	}
}

export function applySetting(key: string, value: unknown, paths = resolvePaths()): Promise<EditResult> {
	return editSettings(paths, () => ({ [key]: value }));
}

export function applyTaskSettings(values: Record<string, unknown>, paths = resolvePaths()): Promise<EditResult> {
	return editSettings(paths, () => values);
}

export function applyRole(role: string, selector: string | null, paths = resolvePaths()): Promise<EditResult> {
	return editSettings(paths, current => ({ modelRoles: updatedSelector(current.modelRoles, role, selector) }));
}

export function applyAgentModel(agent: string, selector: string | null, paths = resolvePaths()): Promise<EditResult> {
	return applyAgentSettings(agent, { selector }, paths);
}

export function applyAgentSettings(agent: string, changes: { selector?: string | null; disabled?: boolean }, paths = resolvePaths()): Promise<EditResult> {
	return editSettings(paths, current => {
		const values: Record<string, unknown> = {};
		if (changes.selector !== undefined) {
			values["task.agentModelOverrides"] = updatedSelector(current["task.agentModelOverrides"], agent, changes.selector);
		}
		if (changes.disabled !== undefined) {
			const disabled = current["task.disabledAgents"];
			if (!Array.isArray(disabled) || !disabled.every(name => typeof name === "string")) {
				throw new Error("Expected task.disabledAgents to contain agent names");
			}
			if (changes.disabled !== disabled.includes(agent)) {
				values["task.disabledAgents"] = changes.disabled ? [...disabled, agent] : disabled.filter(name => name !== agent);
			}
		}
		return values;
	});
}

export function applyAgentDisabled(agent: string, disabled: boolean, paths = resolvePaths()): Promise<EditResult> {
	return applyAgentSettings(agent, { disabled }, paths);
}

const pendingRefreshes = new Map<string, Promise<EditResult>>();

export function refreshModelCatalog(paths = resolvePaths()): Promise<EditResult> {
	const pending = pendingRefreshes.get(paths.modelsFile);
	if (pending) return pending;
	const refresh = (async () => {
		const startedAt = Date.now();
		const catalog = await refreshCatalog(paths, "refresh");
		if (catalog.error) return { ok: false, message: catalog.error };
		return { ok: true, message: `Catalog refreshed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s` };
	})().finally(() => pendingRefreshes.delete(paths.modelsFile));
	pendingRefreshes.set(paths.modelsFile, refresh);
	return refresh;
}
