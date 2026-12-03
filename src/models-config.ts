/**
 * Comment-preserving edits to models.yml using the `yaml` document AST.
 * Every write keeps a timestamped backup of the previous file.
 */

import { readFileSync, statSync } from "node:fs";
import { realpath, readlink, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { apiServesKind, MODEL_KINDS, RUNNER_API_KINDS, type ModelKind } from "@oh-my-pi/pi-catalog/types";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { type Document, parseDocument, isMap } from "yaml";
import { invalidateCatalog, invalidateModelsConfig, resolvePaths, type Paths } from "./collector";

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
	changed?: boolean;
}

function readModelsFile(file: string): string {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return "providers: {}\n";
	}
}

function parseOrThrow(text: string) {
	const doc = parseDocument(text, { keepSourceTokens: true });
	if (doc.errors.length > 0) throw new Error(doc.errors[0]!.message);
	if (doc.contents !== null && !isMap(doc.contents)) throw new Error("models.yml root is not a mapping");
	return doc;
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

function numeric(value: unknown, label: string): number | null | undefined {
	if (value === null) return null;
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer`);
	return value;
}

function providerNode(doc: Document, provider: string) {
	const node = doc.getIn(["providers", provider]);
	if (node === undefined || node === null) throw new Error(`Unknown provider: ${provider}`);
	if (!isMap(node)) throw new Error(`Provider ${provider} is not a mapping`);
	return node;
}

// The models.yml schema permits the extra runner APIs only on individual models.
const PROVIDER_APIS = [
	"openai-completions", "openai-responses", "openai-codex-responses", "azure-openai-responses",
	"anthropic-messages", "bedrock-converse-stream", "google-generative-ai", "google-vertex",
	"openrouter-decisions", "openai-decisions", "google-decisions", "workers-ai-systemone",
	"liquid-systemone", "nace-systemone", "typesafe",
];
const MODEL_APIS = [...PROVIDER_APIS, ...Object.keys(RUNNER_API_KINDS).filter(api => api !== "web-search" && !PROVIDER_APIS.includes(api))];
const AUTH_MODES = ["apiKey", "none", "oauth"];
const DISCOVERY_TYPES = [
	"ollama", "llama.cpp", "lm-studio", "openai-models-list", "proxy", "litellm", "openrouter", "apple-foundation-models",
];

function enumValue(value: unknown, options: readonly string[], field: string): string {
	const trimmed = typeof value === "string" ? value.trim() : "";
	if (!options.includes(trimmed)) throw new Error(`Invalid ${field}. Expected one of ${options.join(", ")}`);
	return trimmed;
}

function validateModelFields(model: Record<string, unknown>, api: unknown, field: string): void {
	if (model.kind !== undefined) {
		const kind = model.kind as ModelKind;
		if (kind === "search" || !MODEL_KINDS.includes(kind)) throw new Error(`${field}.kind is invalid`);
		if (typeof api === "string" && !apiServesKind(api, kind)) throw new Error(`${field}.kind ${kind} is unsupported by api ${api}`);
	}
	if (typeof model.maxContextWindow === "number" && typeof model.contextWindow === "number" && model.maxContextWindow < model.contextWindow) {
		throw new Error(`${field}.maxContextWindow must be no smaller than contextWindow`);
	}
}

function validateProviderEdit(doc: Document, id: string): void {
	const provider = providerNode(doc, id).toJSON();
	const models: Array<Record<string, unknown>> = provider.models ?? [];
	if (!Array.isArray(models)) throw new Error(`${id}.models must be a sequence`);
	if (models.length) {
		if (!provider.baseUrl) throw new Error(`${id}.baseUrl is required when defining custom models`);
		if (!provider.apiKey && provider.auth !== "none" && provider.auth !== "oauth") {
			throw new Error(`${id}.apiKey is required when defining custom models unless auth is none or oauth`);
		}
	}
	const discovery = provider.discovery;
	if (discovery) {
		if (!provider.api && discovery.type !== "proxy") throw new Error(`${id}.api is required when discovery is enabled`);
		if (discovery.injectV1 !== undefined && discovery.type !== "openai-models-list") {
			throw new Error(`${id}.discovery.injectV1 is only valid for openai-models-list discovery`);
		}
		if (discovery.advertisedReasoning !== undefined && !["openai-models-list", "lm-studio", "proxy"].includes(discovery.type)) {
			throw new Error(`${id}.discovery.advertisedReasoning requires discovery that reads /v1/models rows`);
		}
	}
	for (const model of models) {
		const api = model.api ?? provider.api;
		if (!api) throw new Error(`${id}/${model.id}: api is required at either model or provider level`);
		validateModelFields(model, api, `${id}/${model.id}`);
	}
	for (const [modelId, override] of Object.entries<Record<string, unknown>>(provider.modelOverrides ?? {})) {
		const model = models.find(entry => entry.id === modelId);
		const api = override.api ?? (model ? (model.api ?? provider.api) : undefined);
		validateModelFields(override, api, `${id}.modelOverrides.${modelId}`);
	}
}

async function yamlWriteTarget(file: string): Promise<string> {
	let current = path.resolve(file);
	for (let hops = 0; hops < 40; hops++) {
		try {
			return await realpath(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		// A missing target may still have one or more symlinks leading to it.
		const parent = await realpath(path.dirname(current));
		const candidate = path.join(parent, path.basename(current));
		try {
			const link = await readlink(candidate);
			current = path.isAbsolute(link) ? link : `${parent}${path.sep}${link}`;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return candidate;
			if ((error as NodeJS.ErrnoException).code === "EINVAL") return realpath(candidate);
			throw error;
		}
	}
	throw new Error(`Too many symbolic links resolving ${file}`);
}

export async function withYamlEditLock<T>(file: string, edit: (target: string) => Promise<T>): Promise<T> {
	const target = await yamlWriteTarget(file);
	return withFileLock(target, async () => {
		if (await yamlWriteTarget(file) !== target) throw new Error(`Write target changed while waiting for the lock on ${file}`);
		return edit(target);
	});
}

export async function writeAtomicYaml(file: string, text: string, backup?: string): Promise<void> {
	parseOrThrow(text);
	if (backup !== undefined) {
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		await writeFile(`${file}.bak-${stamp}-${randomUUID().slice(0, 6)}`, backup, { flag: "wx", mode: 0o600 });
	}
	const temporary = `${file}.tmp-${randomUUID()}`;
	const mode = (statSync(file, { throwIfNoEntry: false })?.mode ?? 0o600) & 0o777;
	try {
		await writeFile(temporary, text, { flag: "wx", mode });
		await rename(temporary, file);
	} finally {
		await rm(temporary, { force: true });
	}
}

async function saveModelsFile(file: string, original: string, doc: Document, provider: string): Promise<boolean> {
	const text = doc.toString();
	if (text === original) return false;
	validateProviderEdit(doc, provider);
	await writeAtomicYaml(file, text, statSync(file, { throwIfNoEntry: false }) ? original : undefined);
	invalidateModelsConfig();
	invalidateCatalog();
	return true;
}

async function upsertModelOverrideImpl(
	provider: string,
	modelId: string,
	patch: ModelOverridePatch,
	file: string,
): Promise<EditResult> {
	const original = readModelsFile(file);
	const doc = parseOrThrow(original);
	providerNode(doc, provider);
	const base = ["providers", provider, "modelOverrides", modelId];
	const current = doc.getIn(base, true);
	if (current != null && !isMap(current)) throw new Error(`Override for ${modelId} is not a mapping`);
	let changed = false;
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) continue;
		const location = [...base, key];
		if (value === null || value === "") {
			if (doc.deleteIn(location)) changed = true;
			continue;
		}
		let selected = value;
		if (key === "api") selected = enumValue(value, MODEL_APIS, "model override api");
		if (key === "contextWindow" || key === "maxTokens" || key === "maxContextWindow") selected = numeric(value, key)!;
		if (doc.getIn(location) === selected) continue;
		doc.setIn(location, selected);
		changed = true;
	}
	if (!changed) return { ok: true, message: "No model override fields changed", changed: false };
	const updated = doc.getIn(base, true);
	if (isMap(updated) && updated.items.length === 0) doc.deleteIn(base);
	await saveModelsFile(file, original, doc, provider);
	return { ok: true, message: `Updated modelOverrides.${modelId} on ${provider}`, changed: true };
}

async function addProviderModelImpl(provider: string, model: NewModelInput, file: string): Promise<EditResult> {
	const original = readModelsFile(file);
	const doc = parseOrThrow(original);
	const node = providerNode(doc, provider);
	const id = model.id.trim();
	if (!id) throw new Error("model id is required");
	const api = model.api === undefined ? undefined : enumValue(model.api, MODEL_APIS, "model api");
	const entry: Record<string, unknown> = { id };
	if (model.name) entry.name = model.name;
	if (api) entry.api = api;
	const contextWindow = numeric(model.contextWindow, "contextWindow");
	const maxTokens = numeric(model.maxTokens, "maxTokens");
	if (contextWindow) entry.contextWindow = contextWindow;
	if (maxTokens) entry.maxTokens = maxTokens;
	if (typeof model.reasoning === "boolean") entry.reasoning = model.reasoning;
	const models = node.get("models");
	if (models !== undefined && models !== null && !Array.isArray(models) && !isSeqNode(models)) throw new Error(`Provider ${provider}.models is not a sequence`);
	const list = seqItems(models);
	if (list) {
		const exists = list.some(item => nodeId(item) === id);
		if (exists) {
			for (const [key, value] of Object.entries(entry)) if (key !== "id") doc.setIn(["providers", provider, "modelOverrides", id, key], value);
			const changed = await saveModelsFile(file, original, doc, provider);
			return { ok: true, message: changed ? `Updated modelOverrides.${id} on ${provider}` : `No model override fields changed for ${id}`, changed };
		}
		doc.setIn(["providers", provider, "models", list.length], entry);
	} else doc.setIn(["providers", provider, "models"], [entry]);
	await saveModelsFile(file, original, doc, provider);
	return { ok: true, message: `Added ${id} to ${provider}.models`, changed: true };
}

async function upsertProviderImpl(input: ProviderInput, file: string): Promise<EditResult> {
	const original = readModelsFile(file);
	const doc = parseOrThrow(original);
	const id = input.id.trim();
	if (!id) throw new Error("provider id is required");
	const existing = doc.getIn(["providers", id]);
	if (existing !== undefined && !isMap(existing)) throw new Error(`Provider ${id} is not a mapping`);
	const base = ["providers", id];
	if (input.baseUrl !== undefined) {
		const baseUrl = input.baseUrl.trim();
		if (!baseUrl) throw new Error("baseUrl is required when supplied");
		doc.setIn([...base, "baseUrl"], baseUrl);
	}
	if (input.api !== undefined) doc.setIn([...base, "api"], enumValue(input.api, PROVIDER_APIS, "provider api"));
	if (input.auth !== undefined) doc.setIn([...base, "auth"], enumValue(input.auth, AUTH_MODES, "provider auth"));
	if (input.discovery !== undefined) {
		const type = enumValue(input.discovery, DISCOVERY_TYPES, "provider discovery");
		const current = doc.getIn([...base, "discovery"]);
		if (isMap(current)) doc.setIn([...base, "discovery", "type"], type);
		else doc.setIn([...base, "discovery"], { type });
	}
	if (input.apiKey !== undefined) {
		const apiKey = input.apiKey.trim();
		if (!apiKey) throw new Error("apiKey is required when supplied");
		doc.setIn([...base, "apiKey"], apiKey);
	}
	if (!existing && !doc.getIn([...base, "baseUrl"])) throw new Error("baseUrl is required for a new provider");
	const changed = await saveModelsFile(file, original, doc, id);
	return { ok: true, message: existing ? `Updated provider ${id}` : `Created provider ${id}`, changed };
}

async function editModelsFile(file: string, edit: (target: string) => Promise<EditResult>): Promise<EditResult> {
	try {
		return await withYamlEditLock(file, edit);
	} catch (error) {
		return { ok: false, message: `Cannot update ${file}: ${error instanceof Error ? error.message : String(error)}` };
	}
}

export function upsertModelOverride(provider: string, modelId: string, patch: ModelOverridePatch, paths = resolvePaths()): Promise<EditResult> {
	return editModelsFile(paths.modelsFile, file => upsertModelOverrideImpl(provider, modelId, patch, file));
}

export function addProviderModel(provider: string, model: NewModelInput, paths = resolvePaths()): Promise<EditResult> {
	return editModelsFile(paths.modelsFile, file => addProviderModelImpl(provider, model, file));
}

export function upsertProvider(input: ProviderInput, paths = resolvePaths()): Promise<EditResult> {
	return editModelsFile(paths.modelsFile, file => upsertProviderImpl(input, file));
}
