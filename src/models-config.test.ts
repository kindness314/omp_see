import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import { catalogSnapshot, invalidateCatalog, refreshCatalog, resolvePaths } from "./collector";
import { addProviderModel, upsertModelOverride, upsertProvider } from "./models-config";
import * as proc from "./proc";

test("adding an existing model preserves unspecified override fields", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "omp-models-"));
	const file = path.join(dir, "models.yml");
	const paths = { home: dir, ompRoot: dir, agentDir: dir, statsDb: "", modelsFile: file, configFile: "" };
	try {
		await writeFile(file, "providers:\n  test:\n    baseUrl: https://test.invalid/v1\n    auth: none\n    models:\n      - id: example\n        api: openai-completions\n    modelOverrides:\n      example:\n        contextWindow: 10000\n        reasoning: true\n");
		expect((await addProviderModel("test", { id: "example", maxTokens: 1000 }, paths)).ok).toBe(true);
		const config = parseDocument(await readFile(file, "utf8"));
		expect(config.getIn(["providers", "test", "modelOverrides", "example"], true)?.toJSON()).toEqual({ contextWindow: 10000, reasoning: true, maxTokens: 1000 });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("overlapping provider and override edits both persist", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "omp-model-edits-"));
	const file = path.join(root, "models.yml");
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: "", modelsFile: file, configFile: "" };
	try {
		await writeFile(file, "providers:\n  test:\n    baseUrl: http://localhost/v1\n    modelOverrides:\n      example:\n        name: Custom\n");
		const results = await Promise.all([
			upsertProvider({ id: "test", baseUrl: "http://127.0.0.1/v1" }, paths),
			upsertModelOverride("test", "example", { name: null }, paths),
		]);
		expect(results.map(result => result.ok)).toEqual([true, true]);
		const config = parseDocument(await readFile(file, "utf8"));
		expect(config.getIn(["providers", "test", "baseUrl"])).toBe("http://127.0.0.1/v1");
		expect(config.hasIn(["providers", "test", "modelOverrides", "example"])).toBe(false);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("rejects invalid model and provider enum fields before saving", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "omp-model-enums-"));
	const file = path.join(root, "models.yml");
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: "", modelsFile: file, configFile: "" };
	const original = "providers:\n  test:\n    baseUrl: https://test.invalid/v1\n    api: openai-completions\n    auth: none\n    models: [{ id: example }]\n";
	try {
		await writeFile(file, original);
		const results = await Promise.all([
			upsertProvider({ id: "test", auth: "oath" }, paths),
			upsertProvider({ id: "test", api: "openai-typo" }, paths),
			upsertProvider({ id: "test", discovery: "unknown" }, paths),
			addProviderModel("test", { id: "another", api: "unknown" }, paths),
			upsertModelOverride("test", "example", { api: "unknown" }, paths),
			upsertProvider({ id: "test", auth: "apiKey" }, paths),
		]);
		expect(results.map(result => result.ok)).toEqual([false, false, false, false, false, false]);
		expect(results.map(result => result.message)).toEqual([
			expect.stringContaining("auth"), expect.stringContaining("api"), expect.stringContaining("discovery"),
			expect.stringContaining("api"), expect.stringContaining("api"), expect.stringContaining("apiKey"),
		]);
		expect(await readFile(file, "utf8")).toBe(original);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("file-backed catalog rows include model overrides and their declared kinds", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "omp-model-catalog-"));
	const file = path.join(root, "models.yml");
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: "", modelsFile: file, configFile: "" };
	try {
		await writeFile(file, "providers:\n  test:\n    baseUrl: https://test.invalid/v1\n    auth: none\n    models:\n      - { id: vector, api: openai-embeddings }\n      - { id: chat, api: openai-responses, name: Default, contextWindow: 10000, reasoning: true }\n    modelOverrides:\n      chat: { name: Custom, contextWindow: 20000, reasoning: false }\n");
		const rows = (await refreshCatalog(paths)).models;
		expect(rows).toMatchObject([
			{ id: "vector", kind: "embedding" },
			{ id: "chat", kind: "chat", name: "Custom", contextWindow: 20000, reasoning: false },
		]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("automatic catalog errors preserve last-good rows, surface CLI validation, and retry early", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "omp-catalog-refresh-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	const previousModelsFile = process.env.OMP_DASHBOARD_MODELS_FILE;
	delete process.env.OMP_DASHBOARD_MODELS_FILE;
	const fixturePaths = resolvePaths();
	const model = { id: "vector-v1", provider: "fixture", kind: "embedding", selector: "fixture/vector-v1", name: "Vector" };
	const success = { code: 0, timedOut: false, stderr: "", stdout: JSON.stringify({ models: [model] }) };
	const message = "Warning: models.yml validation failed — custom providers disabled\nproviders.fixture.auth must be apiKey, none, or oauth\n";
	const calls = spyOn(proc, "runOmp")
		.mockResolvedValueOnce(success)
		.mockResolvedValueOnce({ ...success, stderr: message, stdout: '{"models":[]}' })
		.mockResolvedValueOnce(success)
		.mockResolvedValueOnce({ ...success, stderr: "Warning: fixture model discovery failed (fetch): endpoint unavailable\n", stdout: '{"models":[]}' })
		.mockResolvedValue(success);
	let now = Date.now();
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	invalidateCatalog();
	try {
		expect((await refreshCatalog(fixturePaths)).models).toEqual([model]);
		now += 301_000;
		catalogSnapshot(fixturePaths);
		const failed = await refreshCatalog(fixturePaths);
		expect(failed.error).toContain("providers.fixture.auth");
		expect(catalogSnapshot(fixturePaths)).toMatchObject({ models: [model], error: failed.error });
		expect(calls).toHaveBeenCalledTimes(2);
		now += 20_000;
		catalogSnapshot(fixturePaths);
		expect(calls).toHaveBeenCalledTimes(3);
		expect((await refreshCatalog(fixturePaths)).error).toBeUndefined();
		const discovery = await refreshCatalog(fixturePaths, "refresh");
		expect(discovery.error).toContain("endpoint unavailable");
		expect(discovery.models).toEqual([model]);
		expect(calls.mock.calls.map(([args]) => args)).toEqual([
			["models", "--json", "--no-extensions", "--kind", "all"],
			["models", "--json", "--no-extensions", "--kind", "all"],
			["models", "--json", "--no-extensions", "--kind", "all"],
			["models", "refresh", "--json", "--no-extensions", "--kind", "all"],
		]);
	} finally {
		calls.mockRestore();
		clock.mockRestore();
		invalidateCatalog();
		if (previousModelsFile !== undefined) process.env.OMP_DASHBOARD_MODELS_FILE = previousModelsFile;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		await rm(root, { recursive: true, force: true });
	}
});
