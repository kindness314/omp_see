/* Floating HUD client: compact live view + expandable config/connection panels. */

const $ = id => document.getElementById(id);
const bridge = window.ompHud || null;
const state = {
	full: null,
	live: null,
	expanded: false,
	tab: "sessions",
	pinned: true,
	sse: "connecting",
	selectedSession: null,
	simple: false,
	simpleSummary: null,
};

const compact = value => {
	const n = Number(value);
	if (!Number.isFinite(n)) return "—";
	if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(2) + "B";
	if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(2) + "M";
	if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + "k";
	return String(Math.round(n));
};
const integer = value => Number(value || 0).toLocaleString("en-US");
const money = value => {
	const n = Number(value || 0);
	if (n === 0) return "$0.00";
	if (n < 0.01) return "$" + n.toFixed(4);
	return "$" + n.toFixed(2);
};
const speed = value => (value != null && Number.isFinite(Number(value)) ? Number(value).toFixed(1) : "—");
const costText = (cost, unpriced) => {
	const amount = Number(cost || 0);
	const unknown = Number(unpriced || 0);
	if (unknown > 0 && amount === 0) return "—";
	return money(amount) + (unknown > 0 ? "*" : "");
};
const modelLabel = model => (model ? model.provider + "/" + model.id : "—");

function duration(ms) {
	if (!ms || ms < 0) return "0s";
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return seconds + "s";
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return minutes + "m";
	const hours = Math.floor(minutes / 60);
	return hours + "h " + (minutes % 60) + "m";
}

function ago(timestamp) {
	if (!timestamp) return "—";
	const delta = Date.now() - timestamp;
	if (delta < 60_000) return "刚刚";
	if (delta < 3_600_000) return Math.floor(delta / 60_000) + " 分钟前";
	if (delta < 86_400_000) return Math.floor(delta / 3_600_000) + " 小时前";
	return Math.floor(delta / 86_400_000) + " 天前";
}

function el(tag, props = {}, ...children) {
	const node = document.createElement(tag);
	for (const [key, value] of Object.entries(props || {})) {
		if (value == null) continue;
		if (key === "class") node.className = value;
		else if (key === "text") node.textContent = String(value);
		else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
		else if (key === "checked") node.checked = Boolean(value);
		else if (key === "selected") node.selected = Boolean(value);
		else if (key === "value") node.value = value;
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

function toast(message, kind = "") {
	const item = el("div", { class: "hud-toast " + kind }, message);
	$("hud-toasts").append(item);
	setTimeout(() => item.remove(), 4200);
}

async function api(path, body) {
	const response = await fetch(path, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body || {}),
	});
	const payload = await response.json().catch(() => ({ ok: false, message: response.statusText }));
	if (!payload.ok) throw new Error(payload.message || "request failed");
	return payload;
}

function busy(button, task) {
	const original = button.textContent;
	button.disabled = true;
	button.textContent = "";
	button.append(el("span", { class: "spin" }));
	Promise.resolve()
		.then(task)
		.catch(error => toast(error.message || String(error), "error"))
		.finally(() => {
			button.disabled = false;
			button.textContent = original;
		});
}

async function copyText(text) {
	try {
		await navigator.clipboard.writeText(text);
		toast("已复制");
	} catch {
		const area = el("textarea", { style: "position:fixed;left:-9999px;top:0" });
		area.value = text;
		document.body.append(area);
		area.select();
		try {
			document.execCommand("copy");
			toast("已复制");
		} catch {
			toast("复制失败", "error");
		}
		area.remove();
	}
}

function resizeToContent() {
	if (!bridge) return;
	const rect = $("hud").getBoundingClientRect();
	bridge.resize(state.simple ? 300 : state.expanded ? 432 : 412, Math.ceil(rect.height));
}

let resizeFrame = 0;
function scheduleResize() {
	if (resizeFrame) return;
	resizeFrame = requestAnimationFrame(() => {
		resizeFrame = 0;
		resizeToContent();
	});
}

if (bridge && typeof ResizeObserver === "function") {
	new ResizeObserver(() => scheduleResize()).observe($("hud"));
}

// ───────────────────────── compact view ─────────────────────────

function setSse(status) {
	state.sse = status;
	const live = status === "live";
	const pill = $("hud-conn");
	pill.classList.toggle("live", live);
	pill.classList.toggle("down", status === "down");
	setText("conn-label", live ? "实时" : status === "down" ? "断开" : "重连中");
	if (state.expanded) renderLinkPanel();
}

let lastModelKey = "";


function renderCompact() {
	const live = state.live;
	if (!live) return;
	const session = live.session || {};
	const today = live.today || {};
	const agents = (live.agents || []).filter(agent => agent.status === "running" || agent.status === "idle");
	const model = session.model || (state.full && state.full.models && state.full.models.current);

	const rows = (state.full && state.full.sessions && state.full.sessions.rows) || [];
	const currentFile = (live.sessionsSummary && live.sessionsSummary.currentFile) || session.file;
	const liveRow = rows.find(row => row.file === currentFile) || rows.find(row => row.live);
	const allTime = (state.full && state.full.sessions && state.full.sessions.allTime) || {};

	const liveCount = live.sessionsSummary?.live ?? rows.filter(row => row.live).length;
	const activeCount = (live.sessionsSummary && live.sessionsSummary.active) || 0;
	setText(
		"hud-session",
		liveCount > 1
			? `全部 ${integer(allTime.sessions ?? rows.length)} 会话 · ${live.mode === "standalone" ? "聚合" : live.mode}`
			: `${titleOf(liveRow ? liveRow.title : session.name || session.id || "session")} · ${live.mode}`,
	);
	setText("m-tokens", compact(today.total));
	const sync = live.statsSync;
	const syncNote = sync?.error ? "同步失败" : sync && !sync.lastSuccess ? "统计同步中" : "";
	setText("m-tokens-sub", syncNote || `${today.sessions ?? 0} 会话 · ${today.requests ?? 0} 请求`);
	const unpriced = today.unpriced ?? 0;
	setText("m-cost", costText(today.cost, unpriced));
	setText("m-cost-sub", unpriced > 0 ? `未知 ${compact(unpriced)}` : "价格估算");
	$("m-cost-sub").title = unpriced > 0 ? `${integer(unpriced)} 次请求有 tokens 但记录费用为零，可能免费或未报价。` : "模型价格估算，并非供应商账单。";
	const currentSpeed = live.speed ?? today.avgTps;
	$("speed-card").hidden = currentSpeed == null;
	setText("m-speed", speed(currentSpeed));
	setText("m-tasks", String(today.taskCalls ?? 0));
	setText("m-tasks-sub", `工具 ${today.toolCalls ?? 0}`);
	setText("m-agents", live.mode === "standalone" ? "—" : String(agents.length));
	$("agent-chip").hidden = live.mode === "standalone";
	$("m-agents").title = live.mode === "standalone" ? "汇总模式暂不提供跨进程子智能体实时状态" : "";
	setText(
		"m-agents-sub",
		`上限 ${(state.full && state.full.settings && state.full.settings.values["task.maxConcurrency"]) ?? 32}`,
	);

	setText("current-session-title", liveCount ? `近 30 分钟 ${liveCount} · 近 5 分钟 ${activeCount}` : "近 30 分钟无更新");
	setText("session-count", "查看会话");


	renderModelSelect(model);
	const modelSelect = $("hud-model-select");
	if (!modelSelect.options.length) {
		modelSelect.append(el("option", { value: "" }, "（模型未上报）"));
		modelSelect.disabled = true;
	}
	if (state.expanded) renderAgentsList();
	renderSimple();
	scheduleResize();
}

function plainTitle(value) {
	return String(value || "")
		.replace(/[\uE000-\uF8FF]/g, "")
		.replace(/[\u{F0000}-\u{FFFFD}]/gu, "")
		.replace(/[\u{100000}-\u{10FFFD}]/gu, "")
		.trim();
}

function titleOf(value, fallback = "未命名会话") {
	return plainTitle(value) || fallback;
}

function shortModel(value) {
	const text = String(value || "").trim();
	return text.split("/").pop() || text;
}

function renderModelSelect(current) {
	const available = state.full && state.full.models ? state.full.models.available : [];
	const currentSelector = current ? current.provider + "/" + current.id : "";
	const controls = !state.full || state.full.controls !== false;
	const key = currentSelector + "|" + available.length + "|" + controls;
	const select = $("hud-model-select");
	if (key === lastModelKey) {
		if (!select.options.length) select.append(el("option", { value: "" }, "（模型未上报）"));
		return;
	}
	lastModelKey = key;
	clear(select);
	select.disabled = !controls;
	select.title = controls ? "切换当前会话模型" : "汇总模式：请在对应 omp 会话内切换模型";
	if (!currentSelector) {
		select.append(el("option", { value: "" }, "当前模型未上报"));
	} else if (!available.some(model => model.provider + "/" + model.id === currentSelector)) {
		select.append(el("option", { value: currentSelector }, shortModel(currentSelector) + " · 当前"));
	}
	if (!available.length) select.disabled = true;
	for (const model of available) {
		const selector = model.provider + "/" + model.id;
		select.append(el("option", { value: selector }, shortModel(model.name || model.id) + " · " + model.provider));
	}
	select.value = currentSelector;
}

function renderSimple() {
	const summary = state.simpleSummary;
	for (const key of ["open", "completed", "pending", "running", "problem"]) {
		setText(`simple-${key}`, summary?.[key] == null ? "—" : integer(summary[key]));
	}
	setText("simple-total", compact(state.live?.today?.total));
	const sync = state.live?.statsSync;
	setText("simple-note", sync?.error ? "统计同步失败" : sync && !sync.lastSuccess ? "统计同步中" : summary?.reason || (summary?.unknown ? `${integer(summary.unknown)} 个状态未知` : ""));
	$("simple-note").title = "状态根据打开会话的最近记录推测，进行中不代表实时进程状态；今日 tokens 包含全部会话。";
}

let simpleSummaryRequest = null;
async function loadSimpleSummary() {
	if (simpleSummaryRequest) return simpleSummaryRequest;
	simpleSummaryRequest = (async () => {
		try {
			const response = await fetch("/api/open-sessions", { cache: "no-store" });
			if (!response.ok) throw new Error("状态读取失败");
			state.simpleSummary = await response.json();
		} catch {
			state.simpleSummary = { reason: "会话状态不可用" };
		}
		renderSimple();
		scheduleResize();
	})().finally(() => { simpleSummaryRequest = null; });
	return simpleSummaryRequest;
}

function setSimpleMode(simple) {
	state.simple = simple;
	document.body.classList.toggle("simple", simple);
	$("hud-simple").classList.toggle("active", simple);
	$("hud-simple").setAttribute("aria-pressed", String(simple));
	$("hud-simple").title = simple ? "切换标准模式" : "切换简洁模式";
	$("hud-simple").setAttribute("aria-label", $("hud-simple").title);
	if (simple && state.expanded) setExpanded(false);
	void loadSimpleSummary();
	renderSimple();
	scheduleResize();
}

// ───────────────────────── details ─────────────────────────

function switchTab(tab) {
	state.tab = tab;
	for (const button of document.querySelectorAll("#hud-tabs button")) {
		button.classList.toggle("active", button.dataset.hudTab === tab);
	}
	for (const panel of document.querySelectorAll(".hud-panel")) {
		panel.hidden = panel.id !== "hud-panel-" + tab;
	}
	renderDetails();
	scheduleResize();
}

function renderDetails() {
	if (!state.full) return;
	renderSessionsPanel();
	renderAgentsPanel();
	renderModelsPanel();
	renderProvidersPanel();
	renderLinkPanel();
}

function renderSessionsPanel() {
	const full = state.full;
	if (!full || !full.sessions) return;
	const sessions = full.sessions;
	const rows = sessions.rows || [];
	if (!state.selectedSession || !rows.some(row => row.file === state.selectedSession)) {
		state.selectedSession =
			sessions.currentFile || rows.find(row => row.live)?.file || rows[0]?.file || null;
	}

	setText(
		"session-list-head",
		`近期会话 ${rows.length}${rows.length > 2 ? " · 滚动查看更多" : ""}`,
	);
	const list = $("session-list");
	clear(list);
	if (!rows.length) {
		list.append(el("div", { class: "hud-hint", style: "padding:10px" }, "stats.db 中还没有会话记录"));
	}
	for (const row of rows) {
		const selected = row.file === state.selectedSession;
		list.append(
			el(
				"button",
				{
					class: "session-item" + (selected ? " selected" : ""),
					"aria-pressed": String(selected),
					onclick: () => {
						const scrollTop = list.scrollTop;
						state.selectedSession = row.file;
						renderSessionsPanel();
						list.scrollTop = scrollTop;
						$("session-detail").scrollTop = 0;
					},
				},
				el(
					"span",
					{ class: "st-title" },
					el(
						"b",
						{},
						el("span", { class: "session-name", title: titleOf(row.title || row.folder) }, titleOf(row.title || row.folder)),
						row.active ? el("span", { class: "live-badge", title: "最近 5 分钟有更新" }, "近期更新") : null,
					),
					el("i", {}, `累计 ${compact(row.total)} tokens · ${integer(row.requests)} 次请求`),
				),
				el(
					"span",
					{ class: "st-num" },
					el("div", {}, costText(row.cost, row.unpriced)),
					el("div", { class: "dim" }, `累计费用 · ${ago(row.lastAt)}`),
				),
			),
		);
	}

	const detail = $("session-detail");
	const modelOpen = Boolean(detail.querySelector('[data-section="models"]')?.open);
	const toolsOpen = Boolean(detail.querySelector('[data-section="tools"]')?.open);
	clear(detail);
	const row = rows.find(item => item.file === state.selectedSession);
	if (!row) {
		detail.append(el("div", { class: "hud-hint" }, "选择一个会话查看明细"));
		return;
	}
	detail.append(
		el(
			"div",
			{ class: "detail-head" },
			el(
				"div",
				{},
				el("b", { title: titleOf(row.title || row.folder) }, titleOf(row.title || row.folder)),
			),
			el(
				"span",
				{ class: "toolbar" },
				el("button", { class: "hud-btn plain small", onclick: () => copyText(row.file) }, "复制路径"),
			),
		),
	);
	const metrics = (heading, entries) =>
		el("section", { class: "metrics-group" },
			el("h4", {}, heading),
			el("div", { class: "detail-grid" }, ...entries.map(([label, value]) =>
				el("div", {}, el("span", {}, label), el("b", {}, value)),
			)),
		);
	detail.append(
		metrics("今日", [
			["用量", compact(row.todayTokens) + " tokens"],
			["请求", integer(row.todayRequests) + " 次"],
			["费用", costText(row.todayCost, row.todayUnpriced)],
		]),
		metrics("累计", [
			["用量", compact(row.total) + " tokens"],
			["请求", integer(row.requests) + " 次"],
			["费用", costText(row.cost, row.unpriced)],
		]),
		el("div", { class: "detail-inline" }, `工具 ${integer(row.toolCalls)} 次 · 任务 ${integer(row.taskCalls)} 个 · 错误 ${integer(row.toolErrors)} 次`),
	);

	if (row.unpriced > 0) {
		detail.append(el("div", { class: "hud-hint" }, "部分请求有 tokens 但记录费用为零，可能免费或未报价；— 无法估算，* 为不完整估算。"));
	}
	const models = row.models || [];
	const modelDetails = el("details", { class: "detail-disclosure", "data-section": "models", open: modelOpen ? "" : null },
		el("summary", {}, `模型用量${models.length ? ` · ${models.length} 个` : ""}`),
	);
	if (models.length) {
		for (const model of models) {
			modelDetails.append(el("div", { class: "detail-row" },
				el("b", { title: model.model }, `${model.model} · ${model.provider}`),
				el("span", {}, `${integer(model.requests)} 次 · ${compact(model.tokens)} tokens`),
			));
		}
	} else {
		modelDetails.append(el("div", { class: "hud-hint" }, row.live ? "实时会话尚未入库模型明细" : "暂无模型明细"));
	}
	detail.append(modelDetails);

	const tools = row.tools || [];
	const toolDetails = el("details", { class: "detail-disclosure", "data-section": "tools", open: toolsOpen ? "" : null },
		el("summary", {}, `工具调用${tools.length ? ` · ${tools.length} 种` : ""}`),
	);
	if (tools.length) {
		for (const tool of tools) {
			toolDetails.append(el("div", { class: "detail-row" },
				el("b", {}, tool.name),
				el("span", {}, `${integer(tool.calls)} 次${tool.errors ? ` · ${integer(tool.errors)} 次错误` : ""}`),
			));
		}
	} else {
		toolDetails.append(el("div", { class: "hud-hint" }, row.live ? "实时工具明细待入库" : "暂无工具调用"));
	}
	detail.append(toolDetails);
}

function renderAgentsList() {
	const live = state.live || {};
	const agents = live.agents || [];
	const list = $("hud-agents");
	clear(list);
	if (!agents.length) {
		list.append(
			el(
				"div",
				{ class: "hud-hint" },
				live.mode === "standalone"
					? "汇总模式暂不提供跨进程子智能体实时状态"
					: `暂无运行中的子智能体 · 近 10 分钟 ${live.recentAgents ? live.recentAgents.sessions : 0} 个会话 / ${live.recentAgents ? live.recentAgents.toolCalls : 0} 次工具调用`,
			),
		);
		return;
	}
	for (const agent of agents) {
		list.append(
			el(
				"div",
				{ class: "hud-agent" },
				el("b", { title: agent.id }, agent.name || agent.id),
				el("span", { class: "st-" + agent.status }, agent.status),
				el("span", {}, agent.currentTool || modelLabel(agent.model)),
			),
		);
	}
}

function renderAgentsPanel() {
	renderAgentsList();
	const values = state.full.settings.values || {};
	const concurrency = $("hud-conc");
	const depth = $("hud-depth");
	if (document.activeElement !== concurrency) concurrency.value = values["task.maxConcurrency"] ?? 32;
	if (document.activeElement !== depth) depth.value = values["task.maxRecursionDepth"] ?? 2;
	const structured = $("hud-structured");
	const prewalk = $("hud-prewalk");
	if (document.activeElement !== structured) structured.checked = Boolean(values["task.structured"]);
	if (document.activeElement !== prewalk) prewalk.checked = Boolean(values["task.prewalk"]);
}

function renderModelsPanel() {
	const roles = (state.full.models && state.full.models.roles) || {};
	const container = $("hud-roles");
	clear(container);
	const entries = Object.entries(roles);
	if (!entries.length) {
		container.append(el("div", { class: "hud-hint" }, "未配置 modelRoles"));
		return;
	}
	for (const [role, selector] of entries.sort((a, b) => a[0].localeCompare(b[0]))) {
		const input = el("input", { value: typeof selector === "string" ? selector : "" });
		container.append(
			el(
				"div",
				{ class: "hud-role" },
				el("span", { title: role }, role),
				input,
				el(
					"button",
					{
						class: "hud-icon",
						title: "保存角色",
						onclick: event =>
							busy(event.currentTarget, async () => {
								await api("/api/role", { role, selector: input.value.trim() || null });
								toast("已保存 " + role);
								await loadFull();
							}),
					},
					"✓",
				),
			),
		);
	}
}

function renderProvidersPanel() {
	const providers = state.full.providers || [];
	const list = $("hud-providers");
	clear(list);
	for (const provider of providers) {
		list.append(
			el(
				"div",
				{ class: "hud-provider" },
				el("b", { title: provider.id }, provider.id),
				el("span", {}, `${provider.catalogCount || 0} catalog`),
				el("span", {}, `${provider.modelCount || 0} custom`),
				el("em", { title: provider.baseUrl || "" }, provider.baseUrl || "—"),
			),
		);
	}
	const select = $("hud-ov-provider");
	const previous = select.value;
	clear(select);
	for (const provider of providers.filter(item => item.configured)) {
		select.append(el("option", { value: provider.id, selected: provider.id === previous }, provider.id));
	}
	if (!select.options.length) select.append(el("option", { value: "" }, "（无已配置供应商）"));
}

function renderLinkPanel() {
	const live = state.live || {};
	const full = state.full || {};
	const session = live.session || {};
	const paths = full.paths || {};
	const base = location.origin + "/";
	const rows = (state.full.sessions && state.full.sessions.rows) || [];
	const currentFile = (live.sessionsSummary && live.sessionsSummary.currentFile) || session.file;
	const liveRow = rows.find(row => row.live) || rows.find(row => row.file === currentFile);
	setText("link-url", base);
	setText("link-full", base);
	setText(
		"link-session",
		liveRow ? titleOf(liveRow.title) : `${titleOf(session.name || session.id || "—")} (${session.id || "—"})`,
	);
	setText("link-session-file", currentFile || "—");
	setText("link-mode", `${live.mode || "—"} · pid ${live.pid ?? "—"}`);
	setText(
		"link-sse",
		state.sse === "live" ? "已连接 · /api/events" : state.sse === "down" ? "已断开" : "重连中 · /api/events",
	);
	setText("link-uptime", duration(live.uptimeMs || 0));
	setText("link-models", paths.modelsFile || "—");
	setText("link-config", paths.configFile || "—");
	setText("link-stats", paths.statsDb || "—");
}

// ───────────────────────── loading ─────────────────────────

let fullLoad = null;
async function loadFull() {
	if (fullLoad) return fullLoad;
	fullLoad = (async () => {
		try {
			const response = await fetch("/api/state", { cache: "no-store" });
			if (!response.ok) throw new Error("state " + response.status);
			const full = await response.json();
			state.full = full;
			if (!state.live || (full.live?.now ?? 0) >= (state.live.now ?? 0)) state.live = full.live;
			renderCompact();
			if (state.expanded && state.tab === "sessions") {
				const list = $("session-list");
				const detail = $("session-detail");
				const listTop = list.scrollTop;
				const detailTop = detail.scrollTop;
				renderSessionsPanel();
				list.scrollTop = listTop;
				detail.scrollTop = detailTop;
			}
		} catch (error) {
			console.error("Dashboard state refresh failed:", error);
		}
	})().finally(() => { fullLoad = null; });
	return fullLoad;
}

let lastLiveAt = 0;
let eventStream = null;

function connect() {
	const events = new EventSource("/api/events");
	eventStream = events;
	events.onopen = () => {
		setSse("connecting");
		void loadFull();
	};
	events.onerror = () => setSse("reconnecting");
	events.onmessage = event => {
		try {
			const message = JSON.parse(event.data);
			if (message.type === "live") {
				state.live = message.data;
				renderCompact();
				lastLiveAt = Date.now();
				setSse("live");
				$("hud-conn").title = `数据更新：${new Date(message.data.now).toLocaleTimeString()}`;
			} else if (message.type === "invalidate") {
				void loadFull();
			} else if (message.type === "error") {
				setSse("down");
				$("hud-conn").title = message.message || "数据更新失败";
			}
		} catch (error) {
			console.error("Dashboard event failed:", error);
			setSse("down");
		}
	};
}

setInterval(() => {
	if (state.sse === "live" && lastLiveAt && Date.now() - lastLiveAt > 15_000) {
		setSse("reconnecting");
		eventStream?.close();
		connect();
	}
}, 5_000);

// ───────────────────────── window chrome ─────────────────────────

function openFull() {
	if (bridge) bridge.openFull(location.origin + "/");
	else window.open(location.origin + "/", "_blank");
}

function setExpanded(expanded) {
	state.expanded = expanded;
	document.body.classList.toggle("expanded", expanded);
	$("hud-details").hidden = !expanded;
	$("hud-expand").title = "收起详情";
	$("hud-expand").setAttribute("aria-expanded", String(expanded));
	$("open-sessions").setAttribute("aria-expanded", String(expanded));
	if (expanded) renderDetails();
	scheduleResize();
}

$("hud-expand").addEventListener("click", () => setExpanded(!state.expanded));
$("hud-close").addEventListener("click", () => bridge && bridge.close());
$("hud-pin").addEventListener("click", async () => {
	if (!bridge) return;
	state.pinned = await bridge.togglePin();
	$("hud-pin").classList.toggle("active", state.pinned);
	$("hud-pin").title = state.pinned ? "取消置顶" : "置顶浮窗";
	$("hud-pin").setAttribute("aria-label", $("hud-pin").title);
	$("hud-pin").setAttribute("aria-pressed", String(state.pinned));
});
$("hud-full").addEventListener("click", openFull);
$("hud-simple").addEventListener("click", () => setSimpleMode(!state.simple));
$("hud-dock").addEventListener("click", () => bridge?.dock());
$("link-open").addEventListener("click", openFull);
$("open-sessions").addEventListener("click", () => {
	setExpanded(true);
	switchTab("sessions");
});
$("open-sessions").title = "查看会话列表与用量明细";
$("hud-tabs").addEventListener("click", event => {
	const button = event.target.closest("button[data-hud-tab]");
	if (button) switchTab(button.dataset.hudTab);
});
$("hud-panel-link").addEventListener("click", event => {
	const button = event.target.closest("button[data-copy]");
	if (!button) return;
	const target = $(button.dataset.copy);
	if (target) copyText(target.textContent || "");
});

$("hud-model-select").addEventListener("change", async event => {
	const selector = event.target.value;
	if (!selector) return;
	event.target.disabled = true;
	try {
		const result = await api("/api/model", { selector });
		toast(result.message);
		await loadFull();
	} catch (error) {
		toast(error.message, "error");
	} finally {
		event.target.disabled = false;
	}
});

async function refreshCatalog(button) {
	busy(button, async () => {
		const result = await api("/api/refresh-models");
		toast(result.message, result.extra?.failed ? "warn" : "");
		lastModelKey = "";
		await loadFull();
	});
}

$("hud-refresh").addEventListener("click", event => refreshCatalog(event.currentTarget));
$("hud-refresh2").addEventListener("click", event => refreshCatalog(event.currentTarget));

$("hud-save-task").addEventListener("click", event => {
	const concurrency = Number($("hud-conc").value);
	const depth = Number($("hud-depth").value);
	busy(event.currentTarget, async () => {
		await api("/api/setting", { key: "task.maxConcurrency", value: concurrency });
		await api("/api/setting", { key: "task.maxRecursionDepth", value: depth });
		await api("/api/setting", { key: "task.structured", value: $("hud-structured").checked });
		await api("/api/setting", { key: "task.prewalk", value: $("hud-prewalk").checked });
		toast("task 设置已保存");
		await loadFull();
	});
});

$("hud-ov-save").addEventListener("click", event => {
	const provider = $("hud-ov-provider").value;
	const id = $("hud-ov-id").value.trim();
	const patch = {};
	const context = $("hud-ov-context").value.trim();
	const max = $("hud-ov-max").value.trim();
	if (context) patch.contextWindow = Number(context);
	if (max) patch.maxTokens = Number(max);
	if (!provider || !id) return toast("provider 与 model id 必填", "warn");
	if (!Object.keys(patch).length) return toast("至少填写一个字段", "warn");
	busy(event.currentTarget, async () => {
		const result = await api("/api/models/override", { provider, id, patch });
		toast(result.message);
		await loadFull();
	});
});

document.addEventListener("keydown", event => {
	if (event.key === "Escape" && state.expanded) setExpanded(false);
});

(async () => {
	setSimpleMode(true);
	if (bridge) {
		try {
			const info = await bridge.state();
			state.pinned = Boolean(info.pinned);
			$("hud-pin").classList.toggle("active", state.pinned);
			$("hud-pin").title = state.pinned ? "取消置顶" : "置顶";
			$("hud-pin").setAttribute("aria-label", $("hud-pin").title);
			$("hud-pin").setAttribute("aria-pressed", String(state.pinned));
		} catch {
			/* bridge unavailable in a normal browser tab */
		}
	}
	connect();
	let bootAttempts = 0;
	async function bootPoll() {
		await loadFull();
		bootAttempts += 1;
		const cold = !state.full || state.full.models.available.length === 0 || state.full.settings.source === "defaults";
		if (cold && bootAttempts < 10) setTimeout(bootPoll, 2_500);
		else setSse(state.sse === "connecting" ? "reconnecting" : state.sse);
	}
	bootPoll();
	void loadSimpleSummary();
	setInterval(loadFull, 10_000);
	setInterval(loadSimpleSummary, 5_000);
})();
