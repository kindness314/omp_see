/* omp dashboard client: SSE live updates + on-demand full snapshots. */

const $ = id => document.getElementById(id);
const state = { full: null, live: null, tab: "overview", filter: "", kind: "chat" };

function h(tag, props = {}, ...children) {
	const node = document.createElement(tag);
	for (const [key, value] of Object.entries(props || {})) {
		if (value == null) continue;
		if (key === "class") node.className = value;
		else if (key === "text") node.textContent = String(value);
		else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
		else if (key === "value") node.value = value;
		else if (key === "checked") node.checked = Boolean(value);
		else if (key === "selected") node.selected = Boolean(value);
		else if (key === "disabled") node.disabled = Boolean(value);
		else node.setAttribute(key, String(value));
	}
	for (const child of children.flat(Infinity)) {
		if (child == null) continue;
		node.append(child instanceof Node ? child : document.createTextNode(String(child)));
	}
	return node;
}

function clear(node) {
	while (node.firstChild) node.removeChild(node.firstChild);
}

function setText(id, text) {
	const node = $(id);
	if (node) node.textContent = text;
}

function compact(value) {
	if (value == null || !Number.isFinite(Number(value))) return "—";
	const n = Number(value);
	if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(2) + "B";
	if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(2) + "M";
	if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + "k";
	return String(Math.round(n));
}

function integer(value) {
	return Number(value || 0).toLocaleString("en-US");
}

function money(value) {
	if (value == null || !Number.isFinite(Number(value))) return "—";
	const n = Number(value);
	if (n === 0) return "$0.00";
	if (n < 0.01) return "$" + n.toFixed(4);
	return "$" + n.toFixed(2);
}

function speed(value) {
	if (value == null || !Number.isFinite(Number(value))) return "—";
	return Number(value).toFixed(1);
}

function duration(ms) {
	if (!ms || ms < 0) return "0s";
	const sec = Math.floor(ms / 1000);
	if (sec < 60) return sec + "s";
	const min = Math.floor(sec / 60);
	if (min < 60) return min + "m " + (sec % 60) + "s";
	const hours = Math.floor(min / 60);
	return hours + "h " + (min % 60) + "m";
}

function clock(ts) {
	if (!ts) return "—";
	return new Date(ts).toLocaleTimeString("zh-CN", { hour12: false });
}

function modelLabel(model) {
	return model ? model.provider + "/" + model.id : "—";
}

function selectorOf(model) {
	return model ? model.provider + "/" + model.id : "";
}

function toast(message, kind = "ok") {
	const item = h("div", { class: "toast " + kind }, message);
	$("toasts").append(item);
	setTimeout(() => item.remove(), 4600);
}

function setConnection(ok, label) {
	const pill = $("conn-pill");
	pill.classList.toggle("live", ok);
	pill.classList.toggle("down", !ok);
	setText("conn-text", label);
}

async function api(path, body) {
	const response = await fetch(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body || {}),
	});
	let payload;
	try {
		payload = await response.json();
	} catch {
		payload = { ok: false, message: response.status + " " + response.statusText };
	}
	if (!payload.ok) throw new Error(payload.message || "request failed");
	return payload;
}

function busy(button, task, canSubmit = () => true) {
	const original = button.textContent;
	button.dataset.saving = "true";
	button.disabled = true;
	clear(button);
	button.append(h("span", { class: "spin" }), document.createTextNode(original));
	Promise.resolve()
		.then(task)
		.catch(error => toast(error.message || String(error), "error"))
		.finally(() => {
			delete button.dataset.saving;
			button.disabled = !canSubmit();
			button.textContent = original;
		});
}

function toastWrite(result) {
	toast(result.warning ? `${result.message} · ${result.warning}` : result.message, result.warning ? "warn" : "ok");
}

function editingInside(container) {
	const active = document.activeElement;
	return Boolean(active && container && container.contains(active) && (active.tagName === "INPUT" || active.tagName === "SELECT"));
}

const drafts = new Map();
function rememberEdit(event) {
	const node = event.target;
	const key = node.dataset.draftKey || node.id;
	if (node.dataset.draftKey || key.startsWith("cfg-")) {
		drafts.set(key, { value: node.type === "checkbox" ? node.checked : node.value });
	}
}
document.addEventListener("input", rememberEdit);
document.addEventListener("change", rememberEdit);

function acknowledgeOnSuccess(keys) {
	const submitted = keys.map(key => [key, drafts.get(key)]);
	return () => {
		for (const [key, draft] of submitted) {
			if (drafts.get(key) === draft) drafts.delete(key);
		}
	};
}

// ───────────────────────────── tabs ─────────────────────────────

document.querySelectorAll(".tab").forEach(button => {
	button.addEventListener("click", () => switchTab(button.dataset.tab));
});

function switchTab(name) {
	state.tab = name;
	for (const button of document.querySelectorAll(".tab")) {
		button.setAttribute("aria-selected", String(button.dataset.tab === name));
	}
	for (const panel of document.querySelectorAll(".tab-panel")) {
		panel.hidden = panel.id !== "tab-" + name;
	}
	renderTab(name);
}

function renderTab(name) {
	if (name === "overview") renderOverview();
	if (name === "models") renderModels();
	if (name === "agents") renderAgents();
	if (name === "providers") renderProviders();
}

// ─────────────────────────── header ───────────────────────────

function renderHeader() {
	const live = state.live;
	const full = state.full;
	if (!live) return;
	const session = live.session || {};
	const model = session.model || (full && full.models && full.models.current);
	const chip = $("model-chip");
	clear(chip);
	chip.append(h("span", {}, "model"), h("strong", {}, modelLabel(model)));
	const name = session.name || session.id || "session";
	setText("session-line", `${name} · ${session.cwd || "—"} · ${live.mode} · pid ${live.pid}`);
	setText("foot-version", `omp ${live.mode} · pid ${live.pid} · ${clock(live.now)}`);
}

// ────────────────────────── overview ──────────────────────────

let chartSignature = "";

function renderOverview() {
	renderOverviewNotice();
	const live = state.live;
	if (!live) return;
	const full = state.full;
	const today = live.today || {};
	const config = (full && full.settings && full.settings.values) || {};
	const maxConcurrency = config["task.maxConcurrency"] ?? 32;
	const activeAgents = (live.agents || []).filter(agent => agent.status === "running" || agent.status === "idle").length;
	const standalone = live.mode === "standalone";

	const cards = [
		{
			label: "今日 tokens · 含缓存",
			value: compact(today.total),
			meta: [
				["in", compact(today.input)],
				["out", compact(today.output)],
				["cache", compact((today.cacheRead || 0) + (today.cacheWrite || 0))],
			],
		},
		{
			label: "今日费用估算",
			value: today.unpriced > 0 && !today.cost ? "—" : money(today.cost) + (today.unpriced > 0 ? "*" : ""),
			meta: [
				["零费用或未报价", integer(today.unpriced)],
				["requests", integer(today.requests)],
				["failed", integer(today.failed)],
				["active", integer(live.activeSessions || 0) + " sessions"],
			],
		},
		{
			label: "今日请求",
			value: integer(today.requests),
			meta: [
				["avg", speed(today.avgTps) + " tok/s"],
				["live", speed(live.speed) + " tok/s"],
			],
		},
		{
			label: "平均速度 · 入库",
			value: speed(today.avgTps),
			meta: [["unit", "output tok/s"], ["live", speed(live.speed)]],
		},
		{
			label: "今日任务",
			value: integer(today.taskCalls),
			meta: [
				["tools", integer(today.toolCalls)],
				["errors", integer(today.toolErrors)],
			],
		},
		{
			label: "活跃子智能体",
			value: standalone ? "—" : integer(activeAgents),
			meta: [
				["近10m", integer(live.recentAgents ? live.recentAgents.sessions : 0) + " sessions"],
				["上限", integer(maxConcurrency)],
			],
		},
	];
	const grid = $("stats-grid");
	clear(grid);
	for (const card of cards) {
		grid.append(
			h(
				"div",
				{ class: "card stat" },
				h("div", { class: "label" }, card.label),
				h("div", { class: "value" }, card.value),
				h(
					"div",
					{ class: "meta" },
					card.meta.map(([key, value]) => h("span", {}, key + " ", h("b", {}, value))),
				),
			),
		);
	}

	renderSeries(live.series || []);
	const rates = live.rates || {};
	setText("rate-tokens", standalone ? "—" : compact(rates.tokensPerMin));
	setText("rate-cost", standalone ? "—" : money(rates.costPerHour) + "/h");
	setText("rate-speed", speed(live.speed));

	const session = live.session || {};
	const usage = session.usage || {};
	const kv = $("session-kv");
	clear(kv);
	const sessionRows = [
		["model", modelLabel(session.model)],
		["requests", integer(session.requests)],
		["tokens", compact(usage.total)],
		["cost", money(usage.cost)],
		["tools", integer(session.toolCalls)],
		["tasks", integer(session.taskCalls)],
		["errors", integer(session.errors)],
		["uptime", duration(live.uptimeMs)],
	];
	for (const [key, value] of sessionRows) {
		kv.append(h("div", {}, h("span", {}, key), h("b", {}, standalone && key !== "model" && key !== "uptime" ? "—" : value)));
	}
	const statusTag = $("session-status");
	statusTag.textContent = standalone ? "—" : session.status || "—";
	statusTag.className = "tag " + (!standalone && session.status === "running" ? "green" : !standalone && session.status === "idle" ? "amber" : "");
	setText("session-sub", standalone ? "汇总服务未接入各会话的实时事件" : (session.name || "session") + " · 自仪表盘接入");

	const context = session.context;
	if (context && (context.tokens || context.limit)) {
		const percent = context.limit ? Math.min(100, (context.tokens / context.limit) * 100) : 0;
		$("context-bar").style.width = percent.toFixed(1) + "%";
		setText(
			"context-text",
			`${compact(context.tokens)} / ${compact(context.limit)} tokens · ${percent.toFixed(0)}%`,
		);
	} else {
		$("context-bar").style.width = "0%";
		setText("context-text", "等待上下文数据");
	}

	renderModelsTable();
	renderActivity(live.activity || [], standalone);
}

function renderOverviewNotice() {
	const live = state.live;

	const notice = $("overview-notice");
	clear(notice);
	if (state.collectionFailed) {
		notice.append(h("div", { class: "notice error" }, "用量采集失败，正在恢复"));
	} else if (!live) {
		notice.append(h("div", { class: "notice" }, "正在等待首份用量快照"));
	} else if (live.aggregateAt && Date.now() - live.aggregateAt > 12000) {
		notice.append(h("div", { class: "notice" }, "用量更新延迟，当前显示上次汇总结果。"));
	} else if (live.aggregateError) {
		notice.append(h("div", { class: "notice" }, "部分用量来源读取失败。"));
	}
	if (state.queryFailed) notice.append(h("div", { class: "notice" }, "面板明细更新失败。"));
}

function renderSeries(series) {
	const nowMinute = Math.floor(Date.now() / 60000) * 60000;
	const buckets = new Map(series.map(item => [item.t, item]));
	const points = [];
	for (let i = 59; i >= 0; i -= 1) {
		const t = nowMinute - i * 60000;
		const found = buckets.get(t);
		points.push({ t, tokens: found ? found.tokens : 0, cost: found ? found.cost : 0, requests: found ? found.requests : 0 });
	}
	const signature = points.map(point => `${point.t}:${point.tokens}:${point.requests}:${point.cost}`).join(",");
	if (signature !== chartSignature) {
		chartSignature = signature;
		const max = Math.max(1, ...points.map(point => point.tokens));
		const chart = $("series-chart");
		clear(chart);
		for (const point of points) {
			const height = point.tokens > 0 ? Math.max(2, (point.tokens / max) * 100) : 2;
			chart.append(
				h("div", {
					class: "bar" + (point.tokens > 0 ? "" : " zero"),
					style: `height:${height}%`,
					title: `${clock(point.t)} · ${integer(point.tokens)} tokens · ${integer(point.requests)} req · ${money(point.cost)}`,
				}),
			);
		}
	}
	let tokens = 0;
	let cost = 0;
	for (const point of points) {
		tokens += point.tokens;
		cost += point.cost;
	}
	setText("series-total", `${compact(tokens)} tokens · ${money(cost)} · 60m`);
}

function renderModelsTable() {
	const body = $("by-model-body");
	if (!body) return;
	const rows = state.live?.byModel || state.full?.byModel || [];
	clear(body);
	if (!rows.length) {
			body.append(h("tr", {}, h("td", { colspan: 5, class: "empty" }, "今日暂无请求")));
		return;
	}
	for (const row of rows) {
		body.append(
			h(
				"tr",
				{},
				h(
					"td",
					{},
					h("div", {}, row.model),
					h("div", { class: "muted tiny mono" }, row.provider),
				),
				h("td", { class: "num" }, integer(row.requests)),
				h("td", { class: "num" }, compact(row.tokens)),
				h("td", { class: "num" }, speed(row.tps)),
				h("td", { class: "num" }, row.unpriced && !row.cost ? "—" : money(row.cost) + (row.unpriced ? "*" : "")),
			),
		);
	}
}

function renderActivity(activity, standalone) {
	const feed = $("activity-feed");
	clear(feed);
	if (!activity.length) {
		feed.append(h("li", { class: "empty" }, standalone ? "汇总模式暂不提供实时活动" : "暂无活动（仪表盘接入后开始记录）"));
		return;
	}
	for (const item of activity.slice(0, 14)) {
		feed.append(
			h(
				"li",
				{ class: item.kind === "error" ? "error" : "" },
				h("time", {}, clock(item.at)),
				h("span", { class: "who", title: item.agent }, item.agent),
				h("span", { class: "what", title: item.text }, item.text),
			),
		);
	}
}

// ─────────────────────────── models ───────────────────────────

function datalistSelectors() {
	return state.full && state.full.models ? state.full.models.available.map(selectorOf) : [];
}

function modelOptions(current) {
	const models = state.full && state.full.models ? state.full.models.available : [];
	const groups = new Map();
	for (const model of models) {
		if (!groups.has(model.provider)) groups.set(model.provider, []);
		groups.get(model.provider).push(model);
	}
	const options = [];
	if (!models.length) options.push(h("option", { value: "" }, "（无可用模型）"));
	for (const [provider, list] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		const group = h("optgroup", { label: provider });
		for (const model of list) {
			group.append(
				h(
					"option",
					{ value: selectorOf(model) },
					(model.name ? model.name + " · " : "") + model.id,
				),
			);
		}
		options.push(group);
	}
	return options;
}

const modelProviderActions = {
	"ov-provider": ["ov-save", "ov-delete"],
	"add-provider": ["add-model-btn"],
};

function configuredProvider(id) {
	return Boolean(id && state.full?.providers?.some(provider => provider.configured && provider.id === id));
}

function syncProviderActions(select) {
	const available = configuredProvider(select.value);
	for (const id of modelProviderActions[select.id]) {
		const button = $(id);
		button.disabled = !available || button.dataset.saving === "true";
	}
}

function renderModelProvider(select, target = select.value) {
	const providers = (state.full?.providers || []).filter(provider => provider.configured);
	const options = providers.map(provider => h("option", { value: provider.id }, provider.id));
	if (target && !configuredProvider(target)) {
		options.unshift(h("option", { value: target, disabled: true }, `${target}（已不可用）`));
	} else if (!options.length) {
		options.push(h("option", { value: "" }, "（无已配置供应商）"));
	}
	select.replaceChildren(...options);
	if (target) select.value = target;
	syncProviderActions(select);
}

for (const id of Object.keys(modelProviderActions)) {
	$(id).addEventListener("change", event => syncProviderActions(event.currentTarget));
}

function renderModels() {
	const full = state.full;
	if (!full) return;
	datalist.replaceChildren();
	for (const selector of datalistSelectors()) datalist.append(h("option", { value: selector }));
	const current = full.models.current || (state.live && state.live.session && state.live.session.model);
	const select = $("current-model-select");
	clear(select);
	for (const option of modelOptions(current)) select.append(option);
	const selected = drafts.get(select.id)?.value ?? selectorOf(current);
	if (selected) select.value = selected;
	select.disabled = full.controls === false || select.dataset.saving === "true";

	const available = full.models.available.length;
	setText(
		"current-model-hint",
		`${available} 个可选模型 · 目录来源 ${full.catalog.source} · ${full.catalog.count} 行${
			full.controls === false ? " · 汇总模式模型只读" : ""
		}`,
	);

	const rolesBody = $("roles-body");
	if (!editingInside(rolesBody)) {
		clear(rolesBody);
		const roles = full.models.roles || {};
		const entries = Object.entries(roles);
		if (!entries.length) {
			rolesBody.append(h("tr", {}, h("td", { colspan: 3, class: "empty" }, "未配置 modelRoles")));
		}
		for (const [role, selector] of entries.sort((a, b) => a[0].localeCompare(b[0]))) {
			const key = "role:" + role;
			const input = h("input", { class: "input mono", "data-draft-key": key, value: drafts.get(key)?.value ?? (typeof selector === "string" ? selector : JSON.stringify(selector)), list: "model-selectors" });
			rolesBody.append(
				h(
					"tr",
					{},
					h("td", { class: "mono" }, role),
					h("td", {}, input),
					h(
						"td",
						{ class: "num" },
						h("button", { class: "btn small", "data-role": role }, "保存"),
						h(
							"button",
							{
								class: "btn small danger",
								style: "margin-left:6px",
								"data-role-delete": role,
							},
							"删除",
						),
					),
				),
			);
		}
	}

	renderCatalog(full.catalog || {});

	for (const id of Object.keys(modelProviderActions)) renderModelProvider($(id));

	const notice = $("catalog-notice");
	clear(notice);
	if (full.catalog.error) notice.append(h("div", { class: "notice error" }, "目录读取失败：" + full.catalog.error));
	if (full.settings.error) notice.append(h("div", { class: "notice" }, "设置读取：" + full.settings.error));
	if (full.providersError) notice.append(h("div", { class: "notice" }, "models.yml：" + full.providersError));

	setText("path-models", full.paths.modelsFile);
	setText("path-config", full.paths.configFile);
}

function renderCatalog(catalog) {
	const body = $("catalog-body");
	if (!body) return;
	const models = catalog.models || [];
	const query = state.filter.trim().toLowerCase();
	const filtered = models.filter(model => {
		if (state.kind !== "all" && model.kind !== state.kind) return false;
		if (!query) return true;
		return (model.provider + "/" + model.id + " " + (model.name || "")).toLowerCase().includes(query);
	});
	clear(body);
	for (const model of filtered) {
		body.append(
			h(
				"tr",
				{},
				h("td", { class: "mono tiny" }, model.provider),
				h(
					"td",
					{},
					h("div", {}, model.name || model.id),
					h("div", { class: "muted tiny mono" }, model.id),
				),
				h("td", {}, h("span", { class: "tag" }, model.kind)),
				h("td", { class: "num" }, compact(model.contextWindow)),
				h("td", { class: "num" }, compact(model.maxTokens)),
				h(
					"td",
					{},
					h(
						"span",
						{ class: "toolbar" },
						model.reasoning ? h("span", { class: "tag violet" }, "reasoning") : null,
						model.pricingStatus === "fixed" ? null : h("span", { class: "tag amber" }, model.pricingStatus || "pricing?"),
					),
				),
				h(
					"td",
					{ class: "num tiny mono" },
					model.cost ? `${money(model.cost.input)} / ${money(model.cost.output)}` : "—",
				),
				h(
					"td",
					{ class: "num" },
					h(
						"button",
						{
							class: "btn small",
							"data-override-provider": model.provider,
							"data-override-id": model.id,
						},
						"覆盖",
					),
				),
			),
		);
	}
	if (!filtered.length) {
		body.append(h("tr", {}, h("td", { colspan: 8, class: "empty" }, "没有匹配的模型")));
	}
	setText("catalog-count", `${filtered.length} / ${models.length} 行 · ${catalog.source} · ${clock(catalog.at)}`);
}

// ─────────────────────────── agents ───────────────────────────

function statusTag(status) {
	const cls = status === "running" ? "green" : status === "idle" ? "amber" : status === "ended" ? "" : "blue";
	return h("span", { class: "tag " + cls }, status || "—");
}

let scopedAgents = null;
let scopedAgentsRequest = 0;

async function loadScopedAgents(reportError = false) {
	const file = $("agent-scope").value;
	const request = ++scopedAgentsRequest;
	if (!file) return;
	try {
		const response = await fetch("/api/agent-defs?" + new URLSearchParams({ file }), { cache: "no-store" });
		if (!response.ok) throw new Error("无法读取所选会话的 Agent 定义");
		const data = await response.json();
		if (request === scopedAgentsRequest && $("agent-scope").value === file) {
			scopedAgents = data;
			if (state.tab === "agents") renderAgentDefinitions();
		}
	} catch (error) {
		if (reportError && request === scopedAgentsRequest) toast(error.message, "error");
	}
}

$("agent-scope").addEventListener("change", () => {
	scopedAgents = null;
	renderAgentDefinitions();
	void loadScopedAgents(true);
});

function renderAgents() {
	const full = state.full;
	if (!full) return;
	renderLiveAgents((state.live && state.live.agents) || []);
	const values = full.settings.values || {};
	const setInput = (id, value) => {
		const node = $(id);
		if (node && !drafts.has(id) && node !== document.activeElement && String(node.value) !== String(value ?? "")) node.value = value ?? "";
	};
	setInput("cfg-concurrency", values["task.maxConcurrency"]);
	setInput("cfg-workers", values["task.workerThreads"]);
	setInput("cfg-depth", values["task.maxRecursionDepth"]);
	setInput("cfg-budget", values["task.softRequestBudget"]);
	setInput("cfg-runtime", values["task.maxRuntimeMs"]);
	setInput("cfg-percall", values["task.perCallModel"] ?? "off");
	setInput("cfg-maxeffort", values["task.maxEffort"] ?? "max");
	const setCheck = (id, value) => {
		const node = $(id);
		if (node && !drafts.has(id)) node.checked = Boolean(value);
	};
	setCheck("cfg-structured", values["task.structured"]);
	setCheck("cfg-prewalk", values["task.prewalk"]);
	setCheck("cfg-effort", values["task.enableEffort"]);
	setCheck("cfg-badge", values["task.showResolvedModelBadge"]);
	setCheck("cfg-batch", values["task.batch"]);
	setText("task-cfg-source", full.settings.source);
	const notice = $("task-cfg-notice");
	clear(notice);
	if (full.settings.error) notice.append(h("div", { class: "notice" }, "设置来源回退：" + full.settings.error));

	const scope = $("agent-scope");
	const previousScope = scope.value;
	const options = (full.sessions?.rows || []).filter(row => row.cwd).map(row => ({ value: row.file, label: row.title || row.cwd }));
	options.unshift({ value: "", label: "当前会话项目" });
	if (previousScope && !options.some(option => option.value === previousScope)) {
		const previousLabel = scope.selectedOptions[0]?.label || previousScope;
		const label = scope.selectedOptions[0]?.disabled ? previousLabel : `${previousLabel}（已不可用）`;
		options.push({ value: previousScope, label, disabled: true });
	}
	if (scope.length !== options.length || options.some(({ value, label, disabled }, i) => {
		const option = scope.options[i];
		return option.value !== value || option.label !== label || option.disabled !== Boolean(disabled);
	})) {
		scope.replaceChildren(...options.map(({ label, ...props }) => h("option", props, label)));
		scope.value = previousScope;
	}
	renderAgentDefinitions();
}

function agentDefinitionRow(name) {
	return h("tr", { "data-agent-name": name },
		h("td", {}, h("span", { class: "mono" }, name)),
		h("td", {}, h("span", { class: "tag" })),
		h("td", { class: "muted tiny" }),
		h("td", {}, h("input", { class: "input mono", "data-draft-key": "agent-model:" + name, "data-agent": name, list: "model-selectors" })),
		h("td", {}, h("input", { type: "checkbox", "data-draft-key": "agent-disabled:" + name, "data-agent-disabled": name })),
		h("td", { class: "num" }, h("button", { class: "btn small", "data-agent-apply": name }, "应用")),
	);
}

function renderAgentDefinitions() {
	const body = $("agent-defs-body");
	const scope = $("agent-scope");
	const agents = scope.value
		? (scopedAgents?.file === scope.value && !scope.selectedOptions[0]?.disabled ? scopedAgents.agentDefs : [])
		: state.full?.agentDefs || [];
	const focused = document.activeElement?.closest("tr");
	const existing = new Map();
	for (const row of body.rows) {
		if (row.dataset.agentName) existing.set(row.dataset.agentName, row);
	}
	if (agents.length) body.querySelector(".empty")?.parentElement.remove();
	let previous = null;
	for (const agent of agents) {
		const row = existing.get(agent.name) || agentDefinitionRow(agent.name);
		existing.delete(agent.name);
		const [name, source, description, model, status, action] = row.cells;
		const input = model.firstElementChild;
		const disabled = status.firstElementChild;
		const button = action.firstElementChild;
		const arrayOverride = Array.isArray(agent.modelOverride);
		const draft = drafts.get(input.dataset.draftKey);
		const selector = draft?.value ?? (arrayOverride ? "" : agent.modelOverride ?? "");
		let overrideHint = input.nextElementSibling;
		if (arrayOverride) {
			if (!overrideHint) {
				overrideHint = h("div", { class: "muted tiny" }, h("span"),
					h("button", { class: "btn small", "data-agent-clear-override": "", style: "margin-left:6px" }, "恢复继承"));
				model.append(overrideHint);
			}
			overrideHint.firstElementChild.textContent = `当前覆盖：${agent.modelOverride.join(", ")}`;
		} else {
			overrideHint?.remove();
		}
		const badge = name.lastElementChild;
		if (agent.invalid && badge === name.firstElementChild) {
			name.append(h("span", { class: "tag red", style: "margin-left:6px" }, "disabled"));
		} else if (!agent.invalid && badge !== name.firstElementChild) {
			badge.remove();
		}
		source.firstElementChild.className = "tag " + (agent.source === "user" ? "blue" : agent.source === "project" ? "violet" : "");
		source.firstElementChild.textContent = agent.source;
		description.textContent = agent.description || "—";
		if (arrayOverride) {
			input.placeholder = draft?.value === "" ? "已选恢复继承，应用后生效" : "输入模型以替换当前覆盖";
		} else {
			input.placeholder = agent.inheritedModel ? `继承 ${agent.inheritedModel}` : "留空时继承";
		}
		if (input !== document.activeElement && input.value !== selector) input.value = selector;
		disabled.checked = drafts.get(disabled.dataset.draftKey)?.value ?? Boolean(agent.invalid);
		delete row.dataset.unavailable;
		button.disabled = button.dataset.saving === "true";
		const next = previous ? previous.nextElementSibling : body.firstElementChild;
		if (row !== focused && row !== next) body.insertBefore(row, next);
		previous = row;
	}
	for (const row of existing.values()) {
		if (row === focused) {
			row.dataset.unavailable = "true";
			row.querySelector("button").disabled = true;
		} else {
			row.remove();
		}
	}
	if (!body.rows.length) body.append(h("tr", {}, h("td", { colspan: 6, class: "empty" }, "暂无 Agent 定义")));
}

$("agent-defs-body").addEventListener("focusout", event => {
	if (!event.target.closest("tr")?.contains(event.relatedTarget)) queueMicrotask(renderAgentDefinitions);
});

function renderLiveAgents(agents) {
	const body = $("live-agents-body");
	if (!body) return;
	const list = [...agents].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
	const standalone = state.live?.mode === "standalone";
	setText("agents-live-count", standalone ? "—" : String(list.length));
	clear(body);
	if (!list.length) {
		body.append(h("tr", {}, h("td", { colspan: 8, class: "empty" }, standalone ? "汇总模式暂不提供子智能体实时状态" : "暂无子智能体")));
		return;
	}
	for (const agent of list) {
		body.append(
			h(
				"tr",
				{},
				h(
					"td",
					{},
					h("div", { class: "mono" }, agent.name || agent.id),
					h("div", { class: "muted tiny mono" }, agent.id + (agent.depth ? " · d" + agent.depth : "")),
				),
				h("td", {}, statusTag(agent.status)),
				h("td", { class: "mono tiny" }, modelLabel(agent.model)),
				h("td", { class: "mono tiny" }, agent.currentTool || "—"),
				h("td", { class: "num" }, integer(agent.requests)),
				h("td", { class: "num" }, compact(agent.usage ? agent.usage.total : 0)),
				h("td", { class: "num" }, money(agent.usage ? agent.usage.cost : 0)),
				h("td", { class: "num" }, duration(agent.elapsedMs || 0)),
			),
		);
	}
}

// ───────────────────────── providers ─────────────────────────

function renderProviders() {
	const full = state.full;
	if (!full) return;
	const body = $("providers-body");
	clear(body);
	const providers = full.providers || [];
	if (!providers.length) body.append(h("tr", {}, h("td", { colspan: 8, class: "empty" }, "未发现供应商")));
	for (const provider of providers) {
		const key =
			provider.apiKeyKind === "none"
				? h("span", { class: "tag" }, "none")
				: h("span", { class: "tag amber" }, provider.apiKeyKind + (provider.apiKeyName ? " " + provider.apiKeyName : ""));
		body.append(
			h(
				"tr",
				{},
				h(
					"td",
					{},
					h("span", { class: "mono" }, provider.id),
					provider.configured ? null : h("span", { class: "tag", style: "margin-left:6px" }, "catalog only"),
				),
				h("td", { class: "mono tiny" }, provider.baseUrl || "—"),
				h("td", { class: "mono tiny" }, provider.api || "—"),
				h("td", { class: "mono tiny" }, provider.discovery || "—"),
				h("td", {}, key),
				h("td", { class: "num" }, integer(provider.catalogCount)),
				h("td", { class: "num" }, integer(provider.modelCount)),
				h("td", { class: "num" }, integer(provider.overrideIds ? provider.overrideIds.length : 0)),
			),
		);
	}
	setText(
		"providers-hint",
		`${providers.length} 个供应商 · models.yml 读取于 ${clock(full.catalog.at)}`,
	);
	const notice = $("providers-notice");
	clear(notice);
	if (full.providersError) notice.append(h("div", { class: "notice error" }, full.providersError));
}

// ─────────────────────────── live loop ───────────────────────────

function renderLive() {
	if (!state.live) return;
	renderHeader();
	if (state.tab === "overview") renderOverview();
	if (state.tab === "agents") renderLiveAgents(state.live.agents || []);
}

let fullRequest = null;
let collectionEvent = 0;
function loadFull() {
	void loadScopedAgents();
	if (fullRequest) return fullRequest;
	const collectionAtRequest = collectionEvent;
	fullRequest = (async () => {
		try {
			const response = await fetch("/api/state", { cache: "no-store" });
			if (response.status === 503) {
				const pending = await response.json();
				if (collectionAtRequest === collectionEvent) state.collectionFailed = Boolean(pending.collection?.error);
				state.queryFailed = false;
				if (state.tab === "overview") renderOverview();
				return;
			}
			if (!response.ok) throw new Error("state " + response.status);
			const full = await response.json();
			state.full = full;
			if (!state.live || full.live.now >= state.live.now) state.live = full.live;
			if (collectionAtRequest === collectionEvent) state.collectionFailed = false;
			state.queryFailed = false;
			renderHeader();
			renderTab(state.tab);
		} catch {
			state.queryFailed = true;
			if (state.tab === "overview") renderOverview();
		}
	})().finally(() => { fullRequest = null; });
	return fullRequest;
}

function connectEvents() {
	const events = new EventSource("/api/events");
	events.onopen = () => setConnection(true, "live");
	events.onerror = () => {
		setConnection(false, "reconnecting");
		if (events.readyState === EventSource.CLOSED) setTimeout(connectEvents, 2000);
	};
	events.onmessage = event => {
		try {
			const message = JSON.parse(event.data);
			if (message.type === "live") {
				if (state.live && message.data.now < state.live.now) return;
				state.live = message.data;
				collectionEvent++;
				state.collectionFailed = false;
				if (!state.full) void loadFull();
				renderLive();
			} else if (message.type === "invalidate") {
				loadFull();
			} else if (message.type === "collection-pending" && message.failed) {
				collectionEvent++;
				state.collectionFailed = true;
				if (state.tab === "overview") renderOverviewNotice();
			} else if (message.type === "error") {
				toast(message.message, "error");
			}
		} catch {
			/* ignore malformed frame */
		}
	};
}

// ─────────────────────────── events ───────────────────────────

$("refresh-btn").addEventListener("click", event => {
	busy(event.currentTarget, async () => {
		const result = await api("/api/refresh-models");
		toast(result.message, result.extra?.failed ? "warn" : "ok");
		await loadFull();
	});
});
$("refresh-models-btn2").addEventListener("click", event => {
	busy(event.currentTarget, async () => {
		const result = await api("/api/refresh-models");
		toast(result.message, result.extra?.failed ? "warn" : "ok");
		await loadFull();
	});
});

$("current-model-select").addEventListener("change", async event => {
	const select = event.target;
	const selector = select.value;
	if (!selector) return;
	drafts.set(select.id, { value: selector });
	const saved = acknowledgeOnSuccess([select.id]);
	select.dataset.saving = "true";
	select.disabled = true;
	try {
		const result = await api("/api/model", { selector });
		saved();
		toast(result.message);
		await loadFull();
	} catch (error) {
		toast(error.message, "error");
	} finally {
		delete select.dataset.saving;
		select.disabled = state.full?.controls === false;
	}
});

$("roles-body").addEventListener("click", event => {
	const button = event.target.closest("button");
	if (!button) return;
	const row = button.closest("tr");
	const role = button.dataset.role || button.dataset.roleDelete;
	if (!role) return;
	const input = row.querySelector("input");
	const deleting = Boolean(button.dataset.roleDelete);
	const saved = acknowledgeOnSuccess([input.dataset.draftKey]);
	const selector = deleting ? null : input.value.trim();
	busy(button, async () => {
		await api("/api/role", { role, selector });
		saved();
		toast((deleting ? "已删除 " : "已保存 ") + role);
		await loadFull();
	});
});

$("add-role-btn").addEventListener("click", event => {
	const role = $("role-name").value.trim();
	const selector = $("role-selector").value.trim();
	if (!role || !selector) return toast("role 与 selector 都需要填写", "warn");
	const nameValue = $("role-name").value;
	const selectorValue = $("role-selector").value;
	busy(event.currentTarget, async () => {
		await api("/api/role", { role, selector });
		if ($("role-name").value === nameValue && $("role-selector").value === selectorValue) {
			$("role-name").value = "";
			$("role-selector").value = "";
		}
		toast("已保存角色 " + role);
		await loadFull();
	});
});

$("catalog-search").addEventListener("input", event => {
	state.filter = event.target.value;
	renderCatalog((state.full && state.full.catalog) || {});
});
$("catalog-kind").addEventListener("change", event => {
	state.kind = event.target.value;
	renderCatalog((state.full && state.full.catalog) || {});
});

$("catalog-body").addEventListener("click", event => {
	const button = event.target.closest("button[data-override-provider]");
	if (!button) return;
	renderModelProvider($("ov-provider"), button.dataset.overrideProvider);
	$("ov-id").value = button.dataset.overrideId;
	switchTab("models");
	$("ov-name").focus();
});

$("ov-save").addEventListener("click", event => {
	const select = $("ov-provider");
	const provider = select.value;
	const id = $("ov-id").value.trim();
	if (!configuredProvider(provider)) return toast("请选择已配置的供应商", "warn");
	if (!id) return toast("model id 必填", "warn");
	const patch = {};
	if ($("ov-name").value.trim()) patch.name = $("ov-name").value.trim();
	if ($("ov-context").value.trim()) patch.contextWindow = Number($("ov-context").value);
	if ($("ov-max").value.trim()) patch.maxTokens = Number($("ov-max").value);
	if ($("ov-api").value.trim()) patch.api = $("ov-api").value.trim();
	if ($("ov-reasoning").checked) patch.reasoning = true;
	busy(event.currentTarget, async () => {
		const result = await api("/api/models/override", { provider, id, patch });
		toastWrite(result);
		await loadFull();
	}, () => configuredProvider(select.value));
});

$("ov-delete").addEventListener("click", event => {
	const select = $("ov-provider");
	const provider = select.value;
	const id = $("ov-id").value.trim();
	if (!configuredProvider(provider)) return toast("请选择已配置的供应商", "warn");
	if (!id) return toast("model id 必填", "warn");
	busy(event.currentTarget, async () => {
		const result = await api("/api/models/override", {
			provider,
			id,
			patch: { name: null, contextWindow: null, maxTokens: null, maxContextWindow: null, reasoning: null, api: null },
		});
		toastWrite(result);
		await loadFull();
	}, () => configuredProvider(select.value));
});

$("add-model-btn").addEventListener("click", event => {
	const select = $("add-provider");
	const provider = select.value;
	const id = $("add-id").value.trim();
	if (!configuredProvider(provider)) return toast("请选择已配置的供应商", "warn");
	if (!id) return toast("model id 必填", "warn");
	const model = { id };
	if ($("add-name").value.trim()) model.name = $("add-name").value.trim();
	if ($("add-api").value.trim()) model.api = $("add-api").value.trim();
	if ($("add-context").value.trim()) model.contextWindow = Number($("add-context").value);
	if ($("add-max").value.trim()) model.maxTokens = Number($("add-max").value);
	if ($("add-reasoning").checked) model.reasoning = true;
	busy(event.currentTarget, async () => {
		const result = await api("/api/models/add", { provider, model });
		toastWrite(result);
		await loadFull();
	}, () => configuredProvider(select.value));
});

$("save-task-cfg").addEventListener("click", event => {
	const fields = {
		"cfg-concurrency": "maxConcurrency",
		"cfg-workers": "workerThreads",
		"cfg-depth": "maxRecursionDepth",
		"cfg-budget": "softRequestBudget",
		"cfg-runtime": "maxRuntimeMs",
		"cfg-structured": "structured",
		"cfg-prewalk": "prewalk",
		"cfg-effort": "enableEffort",
		"cfg-badge": "showResolvedModelBadge",
		"cfg-batch": "batch",
		"cfg-percall": "perCallModel",
		"cfg-maxeffort": "maxEffort",
	};
	const keys = Object.keys(fields).filter(key => drafts.has(key));
	if (!keys.length) return;
	const values = {};
	for (const id of keys) {
		const node = $(id);
		const value = node.type === "number" ? node.valueAsNumber : drafts.get(id).value;
		if (node.type === "number" && (!Number.isInteger(value) || !node.validity.valid)) {
			node.reportValidity();
			return toast("请输入有效整数", "warn");
		}
		values["task." + fields[id]] = value;
	}
	const saved = acknowledgeOnSuccess(keys);
	busy(event.currentTarget, async () => {
		await api("/api/settings", { values });
		saved();
		toast("task 设置已写入 config.yml");
		await loadFull();
	});
});

$("agent-defs-body").addEventListener("click", event => {
	const button = event.target.closest("button[data-agent-apply], button[data-agent-clear-override]");
	if (!button) return;
	const agent = button.dataset.agentApply;
	const row = button.closest("tr");
	if (row.dataset.unavailable === "true") return;
	const modelInput = row.querySelector("input[data-agent]");
	const disabledInput = row.querySelector("input[data-agent-disabled]");
	const patch = { agent };
	const modelKey = modelInput.dataset.draftKey;
	const disabledKey = disabledInput.dataset.draftKey;
	if (button.hasAttribute("data-agent-clear-override")) {
		modelInput.value = "";
		drafts.set(modelKey, { value: "" });
		modelInput.placeholder = "已选恢复继承，应用后生效";
		modelInput.focus();
		return;
	}
	if (drafts.has(modelKey)) patch.selector = modelInput.value.trim() || null;
	if (drafts.has(disabledKey)) patch.disabled = disabledInput.checked;
	if (Object.keys(patch).length === 1) return;
	const saved = acknowledgeOnSuccess([modelKey, disabledKey]);
	busy(button, async () => {
		await api("/api/agent-settings", patch);
		saved();
		toast("已应用 " + agent);
		await loadFull();
	}, () => row.dataset.unavailable !== "true");
});

$("save-provider").addEventListener("click", event => {
	const provider = {
		id: $("pv-id").value.trim(),
		baseUrl: $("pv-base").value.trim() || undefined,
		api: $("pv-api").value.trim() || undefined,
		apiKey: $("pv-key").value.trim() || undefined,
		auth: $("pv-auth").value.trim() || undefined,
		discovery: $("pv-discovery").value.trim() || undefined,
	};
	if (!provider.id) return toast("provider id 必填", "warn");
	busy(event.currentTarget, async () => {
		const result = await api("/api/providers/upsert", { provider });
		toastWrite(result);
		await loadFull();
	});
});

// ─────────────────────────── boot ───────────────────────────

const datalist = h("datalist", { id: "model-selectors" });
document.body.append(datalist);

connectEvents();
let bootAttempts = 0;
async function bootPoll() {
	await loadFull();
	bootAttempts += 1;
	const full = state.full;
	const cold =
		!full ||
		((full.catalog.count === 0 && !full.catalog.error) || full.settings.source === "defaults");
	if (cold && bootAttempts < 8) setTimeout(bootPoll, 2_500);
}
bootPoll();
setInterval(loadFull, 20_000);
