import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import { addProviderModel } from "./models-config";

test("adding an existing model preserves unspecified override fields", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "omp-models-"));
	const file = path.join(dir, "models.yml");
	const previous = process.env.OMP_DASHBOARD_MODELS_FILE;
	process.env.OMP_DASHBOARD_MODELS_FILE = file;
	try {
		await writeFile(file, "providers:\n  test:\n    api: openai-completions\n    models:\n      - id: example\n    modelOverrides:\n      example:\n        contextWindow: 10000\n        reasoning: true\n");
		await addProviderModel("test", { id: "example", maxTokens: 1000 });
		const config = parseDocument(await readFile(file, "utf8"));
		expect(config.getIn(["providers", "test", "modelOverrides", "example"], true)?.toJSON()).toEqual({ contextWindow: 10000, reasoning: true, maxTokens: 1000 });
	} finally {
		if (previous === undefined) delete process.env.OMP_DASHBOARD_MODELS_FILE;
		else process.env.OMP_DASHBOARD_MODELS_FILE = previous;
		await rm(dir, { recursive: true, force: true });
	}
});
