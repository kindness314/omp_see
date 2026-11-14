/**
 * Comment-preserving edits to models.yml using the `yaml` document AST.
 * Every write keeps a timestamped backup of the previous file.
 */

import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { parseDocument, isMap } from "yaml";
import { invalidateCatalog, invalidateModelsConfig, resolvePaths } from "./collector";

export interface ModelOverridePatch {
	name?: string | null;
	contextWindow?: number | null;
	maxTokens?: number | null;
	maxContextWindow?: number | null;
	reasoning?: boolean | null;
	api?: string | null;
}

export interface NewModelInput {
	id: string;
	name?: string;
	api?: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
}

export interface ProviderInput {
	id: string;
	baseUrl?: string;
	api?: string;
	apiKey?: string;
	auth?: string;
	discovery?: string;
}

export interface EditResult {
	ok: boolean;
	message: string;
}

function readModelsFile(file: string): string {
	if (!existsSync(file)) return "providers: {}\n";
	return readFileSync(file, "utf8");
}

function parseOrThrow(text: string) {
	const doc = parseDocument(text, { keepSourceTokens: true });
	if (doc.errors.length > 0) throw new Error(doc.errors[0]!.message);
	if (doc.contents !== null && !isMap(doc.contents)) throw new Error("models.yml root is not a mapping");
	return doc;
}

function pairValue(pair: unknown): unknown {
	return pair && typeof pair === "object" && "value" in pair ? pair.value : pair;
}

function isSeqNode(value: unknown): value is { items: unknown[] } {
	return Boolean(value) && typeof value === "object" && "items" in value && Array.isArray(value.items);
}

function seqItems(value: unknown): unknown[] | null {
	if (Array.isArray(value)) return value;
	return isSeqNode(value) ? value.items : null;
}

function nodeId(item: unknown): unknown {
	if (item && typeof item === "object" && "get" in item && typeof item.get === "function") return item.get("id");
	if (item && typeof item === "object" && "id" in item) return item.id;
	return undefined;
}

function numeric(value: number | null | undefined, label: string): number | null | undefined {
	if (value === null) return null;
	if (value === undefined) return undefined;
	if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer`);
	return value;
}

function providerNode(doc: ReturnType<typeof parseOrThrow>, provider: string) {
	const node = doc.getIn(["providers", provider]);
	if (node === undefined || node === null) throw new Error(`Unknown provider: ${provider}`);
	if (!isMap(node)) throw new Error(`Provider ${provider} is not a mapping`);
	return node;
}

async function saveModelsFile(file: string, original: string, text: string): Promise<void> {
	try {
		Bun.YAML.parse(text);
	} catch (error) {
		throw new Error(`refusing to write invalid YAML: ${error instanceof Error ? error.message : String(error)}`);
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	await Bun.write(`${file}.bak-${stamp}-${randomUUID().slice(0, 6)}`, original);
	await Bun.write(file, text);
	invalidateModelsConfig();
	invalidateCatalog();
}

export async function upsertModelOverride(
	provider: string,
	modelId: string,
	patch: ModelOverridePatch,
): Promise<EditResult> {
	const paths = resolvePaths();
	const file = paths.modelsFile;
	const original = readModelsFile(file);
	const doc = parseOrThrow(original);
	providerNode(doc, provider);
	const base = ["providers", provider, "modelOverrides", modelId];
	const current = doc.getIn(base);
	const currentMap = isMap(current) ? current : undefined;
	const next = { ...(currentMap ? Object.fromEntries(currentMap.items.map(item => [String(item.key), pairValue(item)])) : {}) };
	let changed = 0;
	for (const [key, value] of Object.entries(patch) as Array<[keyof ModelOverridePatch, unknown]>) {
		if (value === undefined) continue;
		if (value === null || value === "") {
			if (key in next) {
				delete next[key];
				changed += 1;
			}
			continue;
		}
		next[key] = key === "contextWindow" || key === "maxTokens" || key === "maxContextWindow"
			? numeric(typeof value === "number" ? value : undefined, key)
			: value;
		changed += 1;
	}
	if (!changed) return { ok: false, message: "No fields to change" };
	if (Object.keys(next).length === 0) {
		doc.deleteIn(base);
	} else {
		doc.setIn(base, next);
	}
	await saveModelsFile(file, original, doc.toString());
	return { ok: true, message: `Updated modelOverrides.${modelId} on ${provider}` };
}

export async function addProviderModel(provider: string, model: NewModelInput): Promise<EditResult> {
	const paths = resolvePaths();
	const file = paths.modelsFile;
	const original = readModelsFile(file);
	const doc = parseOrThrow(original);
	const node = providerNode(doc, provider);
	const apiValue = node.get("api");
	const providerApi = typeof apiValue === "string" ? apiValue : undefined;
	const id = model.id.trim();
	if (!id) throw new Error("model id is required");
	if (!model.api && !providerApi) throw new Error("model api is required when the provider has no api");
	const entry: Record<string, unknown> = { id };
	if (model.name) entry.name = model.name;
	if (model.api) entry.api = model.api;
	const contextWindow = numeric(model.contextWindow, "contextWindow");
	const maxTokens = numeric(model.maxTokens, "maxTokens");
	if (contextWindow) entry.contextWindow = contextWindow;
	if (maxTokens) entry.maxTokens = maxTokens;
	if (typeof model.reasoning === "boolean") entry.reasoning = model.reasoning;

	const models = doc.getIn(["providers", provider, "models"]);
	if (models !== undefined && models !== null && !Array.isArray(models) && !isSeqNode(models)) {
		throw new Error(`Provider ${provider}.models is not a sequence`);
	}
	const list = seqItems(models);
	if (list) {
		const exists = list.some(item => nodeId(item) === id);
		if (exists) {
			for (const [key, value] of Object.entries(entry)) {
				if (key !== "id") doc.setIn(["providers", provider, "modelOverrides", id, key], value);
			}
			await saveModelsFile(file, original, doc.toString());
			return { ok: true, message: `${id} already existed; wrote a modelOverrides entry instead` };
		}
		const index = list.length;
		doc.setIn(["providers", provider, "models", index], entry);
	} else {
		doc.setIn(["providers", provider, "models"], [entry]);
	}
	await saveModelsFile(file, original, doc.toString());
	return { ok: true, message: `Added ${id} to ${provider}.models` };
}

export async function upsertProvider(input: ProviderInput): Promise<EditResult> {
	const paths = resolvePaths();
	const file = paths.modelsFile;
	const original = readModelsFile(file);
	const doc = parseOrThrow(original);
	const id = input.id.trim();
	if (!id) throw new Error("provider id is required");
	const existing = doc.getIn(["providers", id]);
	const base = ["providers", id];
	if (input.baseUrl !== undefined && input.baseUrl !== "") doc.setIn([...base, "baseUrl"], input.baseUrl.trim());
	if (input.api !== undefined && input.api !== "") doc.setIn([...base, "api"], input.api.trim());
	if (input.auth !== undefined && input.auth !== "") doc.setIn([...base, "auth"], input.auth.trim());
	if (input.discovery !== undefined && input.discovery !== "") {
		const existingDiscovery = doc.getIn([...base, "discovery"]);
		if (isMap(existingDiscovery)) doc.setIn([...base, "discovery", "type"], input.discovery.trim());
		else doc.setIn([...base, "discovery"], { type: input.discovery.trim() });
	}
	if (input.apiKey !== undefined && input.apiKey !== "") doc.setIn([...base, "apiKey"], input.apiKey.trim());
	if (!existing) {
		const baseUrl = doc.getIn([...base, "baseUrl"]);
		if (!baseUrl) throw new Error("baseUrl is required for a new provider");
	}
	await saveModelsFile(file, original, doc.toString());
	return { ok: true, message: existing ? `Updated provider ${id}` : `Created provider ${id}` };
}
