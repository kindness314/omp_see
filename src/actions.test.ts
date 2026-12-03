import { expect, spyOn, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { scheduler } from "node:timers/promises";
import { applyAgentSettings, applyRole, applyTaskSettings } from "./actions";
import { agentsSnapshot, resolvePaths, settingsSnapshot } from "./collector";

test("validates a whole task batch before saving and preserves unrelated edits", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "omp-settings-"));
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: "", modelsFile: "", configFile: path.join(root, "config.yml") };
	const original = "# keep this comment\ntask:\n  maxConcurrency: 8\n  maxRecursionDepth: 3\n  disabledAgents: [other]\n  agentModelOverrides:\n    other: [provider/model, secondary/model]\nmodelRoles:\n  default: provider/default\n";
	try {
		await writeFile(paths.configFile, original);
		const invalid = await applyTaskSettings({ "task.maxConcurrency": 10, "task.maxRecursionDepth": null }, paths);
		expect(invalid.ok).toBe(false);
		expect(await readFile(paths.configFile, "utf8")).toBe(original);
		const saved = await Promise.all([
			applyTaskSettings({ "task.maxConcurrency": 10 }, paths),
			applyAgentSettings("fixture", { selector: "provider/example", disabled: true }, paths),
			applyRole("smol", "provider/small", paths),
		]);
		expect(saved.map(result => result.ok)).toEqual([true, true, true]);
		expect(settingsSnapshot(paths).values).toMatchObject({
			"task.maxConcurrency": 10,
			"task.maxRecursionDepth": 3,
			"task.disabledAgents": ["other", "fixture"],
			"task.agentModelOverrides": { other: ["provider/model", "secondary/model"], fixture: "provider/example" },
			modelRoles: { default: "provider/default", smol: "provider/small" },
		});
		expect(await readFile(paths.configFile, "utf8")).toContain("# keep this comment");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("reads and edits config.yaml until a higher-priority config.yml exists", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "omp-settings-precedence-"));
	const yml = path.join(root, "config.yml");
	const yaml = path.join(root, "config.yaml");
	const original = "unrelated: keep\ntask: { maxConcurrency: 7 }\n";
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousConfigFile = process.env.OMP_DASHBOARD_CONFIG_FILE;
	process.env.PI_CODING_AGENT_DIR = root;
	delete process.env.OMP_DASHBOARD_CONFIG_FILE;
	try {
		const paths = resolvePaths();
		await writeFile(yaml, original);
		expect(settingsSnapshot(paths).values["task.maxConcurrency"]).toBe(7);
		expect((await applyTaskSettings({ "task.maxConcurrency": 8 }, paths)).ok).toBe(true);
		expect(Bun.YAML.parse(await readFile(yaml, "utf8"))).toEqual({ unrelated: "keep", task: { maxConcurrency: 8 } });
		expect(await Bun.file(yml).exists()).toBe(false);
		await writeFile(yml, "task: { maxConcurrency: 9 }\n");
		expect(settingsSnapshot(paths).values["task.maxConcurrency"]).toBe(9);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousConfigFile === undefined) delete process.env.OMP_DASHBOARD_CONFIG_FILE;
		else process.env.OMP_DASHBOARD_CONFIG_FILE = previousConfigFile;
		await rm(root, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")("settings edits preserve a relative symlink, including a missing target", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "omp-settings-link-"));
	const configFile = path.join(root, "config.yml");
	const target = path.join(root, "target.yml");
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: "", modelsFile: "", configFile };
	try {
		await symlink("target.yml", configFile, "file");
		expect((await applyTaskSettings({ "task.maxConcurrency": 8 }, paths)).ok).toBe(true);
		expect((await lstat(configFile)).isSymbolicLink()).toBe(true);
		expect(Bun.YAML.parse(await readFile(target, "utf8"))).toEqual({ task: { maxConcurrency: 8 } });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("agent rows expose explicit selector lists and use inheritance when cleared", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "omp-agent-model-"));
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: "", modelsFile: "", configFile: path.join(root, "config.yml") };
	try {
		await Bun.write(path.join(root, "agents", "fixture.md"), "---\nname: fixture\nmodel: inherited/model\n---\n");
		await writeFile(paths.configFile, "task:\n  agentModelOverrides:\n    fixture: [explicit/model, secondary/model]\n");
		const row = () => agentsSnapshot(paths, undefined, settingsSnapshot(paths)).find(agent => agent.name === "fixture");
		expect(row()).toMatchObject({ inheritedModel: "inherited/model", modelOverride: ["explicit/model", "secondary/model"] });
		expect((await applyAgentSettings("fixture", { selector: null }, paths)).ok).toBe(true);
		expect(row()).toMatchObject({ model: "inherited/model", modelOverride: undefined });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("settings edits wait for omp's native lock on a linked config target", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "omp-settings-lock-"));
	const targetDir = path.join(root, "target");
	const alias = path.join(root, "alias");
	const configFile = path.join(alias, "config.yml");
	const paths = { home: root, ompRoot: root, agentDir: root, statsDb: "", modelsFile: "", configFile };
	try {
		await mkdir(targetDir);
		await symlink(targetDir, alias, process.platform === "win32" ? "junction" : "dir");
		await writeFile(configFile, "task: { maxConcurrency: 8 }\n");
		const target = await realpath(configFile);
		const holder = Bun.spawn([process.execPath, "--eval", `
			import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
			const file = process.argv.at(-1);
			await withFileLock(file, async () => {
				console.log("locked");
				await Bun.stdin.text();
				await Bun.write(file, "task: {maxConcurrency: 8, maxRuntimeMs: 1234}\\n");
			});
		`, target], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
		const contended = Promise.withResolvers<void>();
		const retry = spyOn(scheduler, "wait").mockImplementation(async () => {
			contended.resolve();
			await holder.exited;
		});
		try {
			const reader = holder.stdout.getReader();
			const { value } = await reader.read();
			reader.releaseLock();
			expect(new TextDecoder().decode(value).trim()).toBe("locked");
			const saving = applyTaskSettings({ "task.maxConcurrency": 12 }, paths);
			const waiting = await Promise.race([saving.then(() => false), contended.promise.then(() => true)]);
			holder.stdin.end();
			expect(await holder.exited).toBe(0);
			expect(waiting).toBe(true);
			expect((await saving).ok).toBe(true);
			expect(Bun.YAML.parse(await readFile(target, "utf8"))).toEqual({ task: { maxConcurrency: 12, maxRuntimeMs: 1234 } });
			expect((await lstat(alias)).isSymbolicLink()).toBe(true);
		} finally {
			retry.mockRestore();
			if (holder.exitCode === null) holder.kill();
			await holder.exited;
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
