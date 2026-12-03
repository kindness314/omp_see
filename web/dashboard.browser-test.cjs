// Run with bun web/dashboard.browser-test.cjs. Uses the installed Electron browser.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

if (!process.versions.electron) {
	const profile = mkdtempSync(path.join(tmpdir(), "omp-dashboard-browser-test-"));
	try {
		const result = spawnSync(require("electron"), [__filename, `--user-data-dir=${profile}`], { stdio: "inherit", timeout: 25000 });
		if (result.error) throw result.error;
		process.exitCode = result.status ?? 1;
	} finally {
		rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
	}
} else {
	const { app, BrowserWindow } = require("electron");
	app.whenReady().then(() => run(BrowserWindow)).then(code => app.exit(code), error => {
		console.error(error);
		app.exit(1);
	});
}

const provider = id => ({ id, configured: true, apiKeyKind: "none", modelCount: 0, overrideIds: [] });
const agent = (name, description, extra = {}) => ({ name, source: "project", description, ...extra });
const sessions = [{ file: "a.jsonl", cwd: "project-a", title: "Project A" }, { file: "b.jsonl", cwd: "project-b", title: "Project B" }];
const fixtureTimers = `<script>
	const realSetInterval = window.setInterval;
	window.setInterval = (callback, ms, ...args) => {
		if (ms === 20000) window.addEventListener("fixture:poll", () => callback(...args));
		else return realSetInterval(callback, ms, ...args);
	};
</script>`;

async function run(BrowserWindow) {
	const clients = new Set();
	const requests = [];
	const writes = [];
	let providers;
	let definitions;
	let holdDefinitions;
	let collection;
	const live = () => ({ now: Date.now(), mode: "standalone", pid: 1, today: {}, agents: [] });
	const fixture = createServer(async (req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		const json = (body, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
		if (url.pathname === "/api/events") {
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			res.write(": ready\n\n");
			clients.add(res);
			res.once("close", () => clients.delete(res));
		} else if (url.pathname === "/api/state") {
			if (collection) return json({ ok: false, collection }, 503);
			json({
				live: live(),
				models: { available: [] }, providers, sessions: { rows: sessions },
				catalog: { source: "fixture", count: 1, models: [{ provider: "catalog-only", id: "listed", kind: "chat" }] },
				settings: { source: "fixture", values: {} }, paths: {}, agentDefs: [],
			});
		} else if (url.pathname === "/api/agent-defs") {
			const file = url.searchParams.get("file");
			const data = { file, agentDefs: definitions[file] };
			requests.push({ file, send: () => json(data) });
			if (!holdDefinitions) json(data);
		} else if (url.pathname === "/api/open-sessions") {
			json({ open: 0, completed: 0, pending: 0, running: 0, problem: 0 });
		} else if (req.method === "POST") {
			let body = "";
			for await (const chunk of req) body += chunk;
			writes.push([url.pathname, JSON.parse(body)]);
			json({ ok: true, message: "fixture saved", warning: "catalog reload failed" });
		} else {
			const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
			const type = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[path.extname(file)];
			if (!type || !["index.html", "hud.html", "app.js", "hud.js", "glass.js", "hud.css", "styles.css"].includes(file)) return res.writeHead(404).end();
			const content = readFileSync(path.join(__dirname, file), "utf8");
			res.writeHead(200, { "content-type": type });
			res.end(file === "index.html" ? content.replace("</head>", fixtureTimers + "</head>") : content);
		}
	});
	await new Promise(resolve => fixture.listen(0, "127.0.0.1", resolve));
	const origin = `http://127.0.0.1:${fixture.address().port}`;
	const window = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
	const page = code => window.webContents.executeJavaScript(code);
	const click = selector => page(`document.querySelector(${JSON.stringify(selector)}).click()`);
	const dispatchClick = selector => page(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent("click", { bubbles: true }))`);
	const value = selector => page(`document.querySelector(${JSON.stringify(selector)}).value`);
	const disabled = selector => page(`document.querySelector(${JSON.stringify(selector)}).disabled`);
	const edit = (selector, value, event = "input") => page(`(() => {
		const control = document.querySelector(${JSON.stringify(selector)});
		control.focus();
		control.value = ${JSON.stringify(value)};
		control.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }));
	})()`);
	const select = (selector, value) => edit(selector, value, "change");
	const emit = message => {
		assert.equal(clients.size, 1);
		for (const res of clients) res.write(`data: ${JSON.stringify(message)}\n\n`);
	};
	const invalidate = () => emit({ type: "invalidate" });
	const poll = () => page('window.dispatchEvent(new Event("fixture:poll"))');
	const afterPaint = () => page('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
	async function until(predicate, description) {
		const deadline = Date.now() + 2000;
		while (Date.now() < deadline) {
			if (await predicate()) return;
			await delay(10);
		}
		assert.fail(`Timed out waiting for ${description}`);
	}
	async function load(route, pending = null) {
		collection = pending;
		providers = [provider("alpha"), provider("beta")];
		definitions = { "a.jsonl": [agent("review", "A initial")], "b.jsonl": [agent("review", "B initial")] };
		requests.length = 0;
		writes.length = 0;
		holdDefinitions = false;
		await window.loadURL(origin + route);
		await until(() => clients.size === 1, "fixture events connection");
	}
	let failures = 0;
	async function test(name, task) {
		try {
			await task();
			console.log(`PASS ${name}`);
		} catch (error) {
			failures++;
			console.error(`FAIL ${name}\n${error.stack}`);
		}
	}
	try {
		await test("dashboard preserves unavailable model draft targets and blocks writes", async () => {
			await load("/");
			await click('[data-tab="models"]');
			await until(async () => await value("#ov-provider") === "alpha", "configured providers");
			await edit("#ov-id", "same-id");
			await edit("#ov-name", "Override draft");
			await edit("#add-id", "new-id");
			await edit("#add-name", "Addition draft");
			providers = [provider("beta")];
			invalidate();
			await until(() => page('document.querySelector("#ov-provider option[value=alpha]")?.disabled ?? true'), "provider disappearance");
			assert.equal(await value("#ov-provider"), "alpha");
			assert.equal(await value("#add-provider"), "alpha");
			for (const id of ["ov-save", "ov-delete", "add-model-btn"]) {
				assert.equal(await disabled(`#${id}`), true);
				await click(`#${id}`);
				await dispatchClick(`#${id}`);
			}
			assert.deepEqual(writes, []);
			await select("#add-provider", "beta");
			await click("#add-model-btn");
			await until(() => writes.length === 1, "explicit model addition");
			assert.deepEqual(writes[0], ["/api/models/add", { provider: "beta", model: { id: "new-id", name: "Addition draft" } }]);
			await until(() => page('[...document.querySelectorAll(".toast.warn")].some(item => item.textContent.includes("catalog reload failed"))'), "dashboard catalog warning");
			await until(async () => !await disabled("#add-model-btn"), "addition write completion");
			providers = [provider("beta"), provider("alpha")];
			invalidate();
			await until(async () => !await disabled("#ov-save"), "original provider restoration");
			await click("#ov-save");
			await until(() => writes.length === 2, "override to restored provider");
			assert.deepEqual(writes[1], ["/api/models/override", { provider: "alpha", id: "same-id", patch: { name: "Override draft" } }]);
			await click('[data-override-provider="catalog-only"]');
			assert.equal(await value("#ov-provider"), "catalog-only");
			assert.equal(await disabled("#ov-delete"), true);
			await select("#ov-provider", "beta");
			await click("#ov-delete");
			await until(() => writes.length === 3, "explicitly retargeted override deletion");
			assert.deepEqual(writes[2], ["/api/models/override", {
				provider: "beta", id: "listed",
				patch: { name: null, contextWindow: null, maxTokens: null, maxContextWindow: null, reasoning: null, api: null },
			}]);
		});
		await test("scoped agent updates preserve focus and ignore out-of-order responses", async () => {
			await load("/");
			await click('[data-tab="agents"]');
			await until(() => page('!!document.querySelector("#agent-scope option[value=\\"a.jsonl\\"]")'), "scope options");
			await select("#agent-scope", "a.jsonl");
			const model = '[data-agent="review"]';
			const body = '#agent-defs-body';
			const shows = text => page(`document.querySelector(${JSON.stringify(body)}).textContent.includes(${JSON.stringify(text)})`);
			await until(() => shows("A initial"), "initial project definitions");
			await edit(model, "draft/model");
			await page(`document.querySelector(${JSON.stringify(model)}).setSelectionRange(2, 5)`);
			definitions["a.jsonl"] = [agent("review", "A polled", { invalid: true }), agent("later", "New agent", { modelOverride: ["alpha/review-large", "beta/review-small"] })];
			await poll();
			await until(() => shows("A polled"), "poll reloading the selected project");
			assert.equal(await page("document.activeElement.dataset.agent"), "review");
			assert.deepEqual(await page("[document.activeElement.selectionStart, document.activeElement.selectionEnd]"), [2, 5]);
			assert.equal(await value(model), "draft/model");
			assert.equal(await page('document.querySelector("[data-agent-disabled=review]").checked'), true);
			holdDefinitions = true;
			definitions["a.jsonl"] = [agent("review", "A older")];
			invalidate();
			await until(() => requests.length === 3, "first invalidation request");
			assert.equal(await shows("A polled"), true);
			definitions["a.jsonl"] = [agent("review", "A newer")];
			invalidate();
			await until(() => requests.length === 4, "second invalidation request");
			requests[3].send();
			await until(() => shows("A newer"), "latest invalidation result");
			const deliveredFromA = count => page(`performance.getEntriesByType("resource").filter(({ name }) => name.endsWith("/api/agent-defs?file=a.jsonl")).length >= ${count}`);
			requests[2].send();
			await until(() => deliveredFromA(4), "older response delivered to the original scope");
			await afterPaint();
			assert.equal(await shows("A newer"), true);
			assert.equal(await shows("A older"), false);
			invalidate();
			await until(() => requests.length === 5, "refresh before changing scope");
			await select("#agent-scope", "b.jsonl");
			await until(() => requests.length === 6, "new scope request");
			assert.equal(requests[5].file, "b.jsonl");
			requests[5].send();
			await until(() => shows("B initial"), "new scope result");
			requests[4].send();
			await until(() => deliveredFromA(5), "earlier scope response delivered");
			await afterPaint();
			assert.equal(await shows("B initial"), true);
			assert.equal(await shows("A newer"), false);
			assert.equal(await value(model), "draft/model");
		});
		await test("agent array overrides stay explicit when saving a disabled change", async () => {
			await load("/");
			definitions["a.jsonl"] = [agent("review", "Candidate models", { modelOverride: ["alpha/review-large", "beta/review-small"] })];
			await click('[data-tab="agents"]');
			await until(() => page('!!document.querySelector("#agent-scope option[value=\\"a.jsonl\\"]")'), "scope options");
			await select("#agent-scope", "a.jsonl");
			await until(() => page('!!document.querySelector("[data-agent=review]")'), "agent model field");
			assert.equal(await value("[data-agent=review]"), "");
			assert.equal(await page('document.querySelector("#agent-defs-body").textContent.includes("alpha/review-large, beta/review-small")'), true);
			await click("[data-agent-disabled=review]");
			await click("[data-agent-apply=review]");
			await until(() => writes.length === 1, "disabled settings write");
			assert.deepEqual(writes[0], ["/api/agent-settings", { agent: "review", disabled: true }]);
			await until(async () => !await disabled("[data-agent-apply=review]"), "disabled write completion");
			await click("[data-agent-clear-override]");
			await click("[data-agent-apply=review]");
			await until(() => writes.length === 2, "explicit override removal");
			assert.deepEqual(writes[1], ["/api/agent-settings", { agent: "review", selector: null }]);
		});
		await test("dashboard distinguishes pending from collection failure and clears it on recovery", async () => {
			await load("/", {});
			const notice = text => page(`document.querySelector("#overview-notice").textContent.includes(${JSON.stringify(text)})`);
			await until(() => notice("正在等待首份用量快照"), "pending snapshot notice");
			collection = { error: "fixture failed" };
			await poll();
			await until(() => notice("用量采集失败"), "failed snapshot notice");
			collection = null;
			emit({ type: "live", data: live() });
			await until(async () => !await notice("用量采集失败"), "snapshot recovery");
			emit({ type: "collection-pending", failed: true });
			emit({ type: "collection-pending", failed: true });
			await until(() => notice("用量采集失败"), "collection failure event notice");
			assert.equal(await page('document.querySelectorAll("#toasts .toast").length'), 0);
			emit({ type: "live", data: live() });
			await until(async () => !await notice("用量采集失败"), "live notice recovery");
		});
		await test("HUD blocks override submission when its selected provider disappears", async () => {
			await load("/hud.html");
			await click("#hud-simple");
			await click("#hud-expand");
			await click('[data-hud-tab="providers"]');
			await until(async () => await value("#hud-ov-provider") === "alpha", "HUD configured providers");
			await edit("#hud-ov-id", "hud-id");
			await edit("#hud-ov-context", "8192");
			providers = [provider("beta")];
			invalidate();
			await until(() => disabled("#hud-ov-save"), "HUD submission disabling on provider removal");
			assert.equal(await value("#hud-ov-provider"), "alpha");
			await click("#hud-ov-save");
			await dispatchClick("#hud-ov-save");
			assert.deepEqual(writes, []);
			await select("#hud-ov-provider", "beta");
			await click("#hud-ov-save");
			await until(() => writes.length === 1, "HUD explicit override retargeting");
			assert.deepEqual(writes[0], ["/api/models/override", { provider: "beta", id: "hud-id", patch: { contextWindow: 8192 } }]);
			await until(() => page('[...document.querySelectorAll(".hud-toast.warn")].some(item => item.textContent.includes("catalog reload failed"))'), "HUD catalog warning");
		});
	} finally {
		window.destroy();
		fixture.closeAllConnections();
		await new Promise(resolve => fixture.close(resolve));
	}
	return failures ? 1 : 0;
}
