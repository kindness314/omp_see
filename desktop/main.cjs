// Transparent always-on-top HUD window for the omp dashboard backend.
const { app, BrowserWindow, ipcMain, shell, screen, desktopCapturer } = require("electron");
const path = require("node:path");

const baseUrl = process.env.OMP_DASHBOARD_URL || "http://127.0.0.1:7317/";
if (process.env.OMP_HUD_DEBUG_PORT) {
	try {
		const debugPort = Number(process.env.OMP_HUD_DEBUG_PORT);
		if (Number.isInteger(debugPort) && debugPort > 0) app.commandLine.appendSwitch("remote-debugging-port", String(debugPort));
	} catch {
		/* ignore malformed debug ports */
	}
}
let port = "7317";
try {
	port = new URL(baseUrl).port || port;
} catch {
	/* fall back to the default port */
}
app.setPath("userData", path.join(app.getPath("appData"), "omp-hud", String(port)));
app.setName("omp-hud");
app.commandLine.appendSwitch("enable-transparent-visuals");

let win = null;
let pinned = true;
let expanded = false;
let glassSource = null;
let glassSourceVersion = 0;
let glassDisplays = null;
let nativeGlass = null;
let glassPanel = null;
let glassScale = 0;
let dragging = false;
let finishMove = null;
let pendingResize = null;
let resizeAnchor = null;
let pageFailed = false;
let dockWindow = null;
let dockedBounds = null;
let dockDisplayId = null;
let dockSide = "right";
let dockOffset = 0;

const DOCK_SIZE = { width: 32, height: 76 };

function hudVisible() {
	return Boolean(win && !dockedBounds && win.isVisible() && !win.isMinimized());
}

function dockDisplay() {
	return screen.getAllDisplays().find(display => display.id === dockDisplayId)
		|| screen.getDisplayMatching(dockedBounds);
}

function positionDock() {
	if (!dockWindow || !dockedBounds) return;
	const display = dockDisplay();
	dockDisplayId = display.id;
	const work = display.workArea;
	dockWindow.setBounds({
		x: dockSide === "left" ? work.x : work.x + work.width - DOCK_SIZE.width,
		y: Math.round(work.y + Math.max(0, work.height - DOCK_SIZE.height) * dockOffset),
		...DOCK_SIZE,
	});
}

function restoreDock() {
	if (!win || !dockedBounds) return;
	const work = dockDisplay().workArea;
	const bounds = dockedBounds;
	dockedBounds = null;
	dockWindow?.destroy();
	dockWindow = null;
	win.setBounds({
		...bounds,
		x: Math.max(work.x, Math.min(bounds.x, work.x + work.width - bounds.width)),
		y: Math.max(work.y, Math.min(bounds.y, work.y + work.height - bounds.height)),
	}, false);
	syncGlassBounds();
	win.show();
	win.focus();
}

function dock() {
	if (!win || dockedBounds) return;
	dockedBounds = win.getBounds();
	const display = screen.getDisplayMatching(dockedBounds);
	const work = display.workArea;
	dockDisplayId = display.id;
	dockSide = dockedBounds.x + dockedBounds.width / 2 < work.x + work.width / 2 ? "left" : "right";
	dockOffset = Math.max(0, Math.min(1, (dockedBounds.y + dockedBounds.height / 2 - work.y - DOCK_SIZE.height / 2) / Math.max(1, work.height - DOCK_SIZE.height)));
	const tab = dockWindow = new BrowserWindow({
		...DOCK_SIZE, frame: false, transparent: true, backgroundColor: "#00000000",
		hasShadow: false, resizable: false, movable: false, skipTaskbar: true,
		show: false, alwaysOnTop: pinned,
		webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true },
	});
	positionDock();
	dockWindow.setAlwaysOnTop(pinned, "floating");
	dockWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0;background:transparent}button{width:32px;height:76px;border:1px solid rgba(255,255,255,.65);border-radius:10px;background:rgba(31,64,54,.9);color:#fff;font:600 12px system-ui;cursor:pointer;writing-mode:vertical-rl;letter-spacing:2px}button:hover{background:#315e4e}button:focus-visible{outline:2px solid white;outline-offset:-3px}</style><button type="button" title="恢复浮窗" aria-label="恢复浮窗" onclick="window.ompHud.restore()">OMP</button></html>`));
	tab.once("ready-to-show", () => {
		if (dockWindow === tab) tab.showInactive();
	});
	win.hide();
}

function glassGeometry() {
	const bounds = screen.dipToScreenRect(win, win.getContentBounds());
	glassDisplays ??= screen.getAllDisplays().map(display => ({
		id: display.id,
		scale: display.scaleFactor,
		bounds: screen.dipToScreenRect(null, display.bounds),
	}));
	// A DIP rectangle can select a different monitor from the HWND at mixed DPI.
	// Match the physical window rectangle against the physical monitor rectangles.
	let display;
	let bestScore = -Infinity;
	for (const candidate of glassDisplays) {
		const rect = candidate.bounds;
		const overlapX = Math.min(bounds.x + bounds.width, rect.x + rect.width) - Math.max(bounds.x, rect.x);
		const overlapY = Math.min(bounds.y + bounds.height, rect.y + rect.height) - Math.max(bounds.y, rect.y);
		const score = overlapX > 0 && overlapY > 0
			? overlapX * overlapY
			: -(Math.min(0, overlapX) ** 2 + Math.min(0, overlapY) ** 2);
		if (score > bestScore) {
			bestScore = score;
			display = candidate;
		}
	}
	return { bounds, display };
}

function syncGlassBounds(show = false) {
	if (!win || !glassPanel || dragging) return;
	const geometry = glassGeometry();
	if (geometry.display.scale !== glassScale) {
		const previous = glassPanel;
		if (createGlassPanel(geometry)) {
			previous.destroy();
			show = true;
		} else {
			glassPanel = previous;
			glassPanel.setBounds(geometry.bounds);
		}
	} else {
		glassPanel.setBounds(geometry.bounds);
	}
	if (show && hudVisible()) glassPanel.show(0);
}

function createGlassPanel(geometry) {
	if (process.platform !== "win32") return false;
	try {
		nativeGlass = require("@hicccc77/electron-liquid-glass");
		if (!nativeGlass.isSupported()) return false;
		let capturePolicy = "dda-only";
		if (!nativeGlass.setWindowCapturePolicy(win, capturePolicy)) {
			capturePolicy = "all";
			if (!nativeGlass.setWindowCapturePolicy(win, capturePolicy)) return false;
		}
		const { bounds, display: { scale } } = geometry ?? glassGeometry();
		glassPanel = nativeGlass.createPanel({
			...bounds, dpr: scale,
			cornerRadius: 20 * scale, blurSigma: 4 * scale,
			displacementScale: 46 * scale, aberrationIntensity: 0.55,
			saturation: 1.1, capturePolicy, anchorWindow: win,
		});
		if (glassPanel) glassScale = scale;
		return Boolean(glassPanel);
	} catch (error) {
		console.error("[hud] native glass unavailable:", error);
		return false;
	}
}

const COMPACT = { width: 412, height: 280 };

function loadHudPage() {
	pageFailed = false;
	// A failed navigation can also emit did-finish-load for Chromium's error page.
	void win.loadURL(new URL("hud.html", baseUrl).toString()).catch(() => {});
}

function createWindow() {
	const work = screen.getPrimaryDisplay().workArea;
	const bounds = {
		x: work.x + work.width - COMPACT.width - 28,
		y: work.y + 44,
		...COMPACT,
	};
	win = new BrowserWindow({
		...bounds,
		frame: false,
		useContentSize: true,
		transparent: true,
		backgroundColor: "#00000000",
		hasShadow: false,
		resizable: false,
		movable: true,
		alwaysOnTop: true,
		skipTaskbar: true,
		show: false,
		focusable: true,
		webPreferences: {
			preload: path.join(__dirname, "preload.cjs"),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			backgroundThrottling: false,
			zoomFactor: 1,
		},
	});
	const hasNativeGlass = createGlassPanel();
	if (!hasNativeGlass && process.platform === "win32") win.setContentProtection(true);
	win.on("will-move", () => {
		clearImmediate(finishMove);
		finishMove = null;
		if (!dragging) {
			dragging = true;
			glassPanel?.hide(0);
		}
	});
	win.on("moved", () => {
		if (!dragging || finishMove) return;
		// Electron clears its native move state after the moved callback returns.
		finishMove = setImmediate(() => {
			finishMove = null;
			resizeAnchor = null;
			if (pendingResize) {
				const resize = pendingResize;
				pendingResize = null;
				resizeHud(resize, true);
			}
			dragging = false;
			syncGlassBounds(true);
		});
	});
	if (hasNativeGlass) {
		win.on("move", () => syncGlassBounds());
		win.on("resize", () => syncGlassBounds());
	}
	let visible = false;
	const publishVisibility = () => {
		const next = hudVisible();
		if (next === visible) return;
		visible = next;
		if (visible && !dragging) glassPanel?.show(0);
		else glassPanel?.hide(0);
		win.webContents.send("hud:visibility", visible);
	};
	for (const event of ["show", "hide", "minimize", "restore"]) {
		win.on(event, publishVisibility);
	}
	win.setAlwaysOnTop(true, "floating");
	win.setMenuBarVisibility(false);
	win.webContents.on("did-finish-load", () => {
		win.webContents.setZoomFactor(1);
		win.webContents.setZoomLevel(0);
	});
	win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
	win.webContents.on("before-input-event", (event, input) => {
		if (input.control && ["+", "-", "=", "0"].includes(input.key)) event.preventDefault();
	});
	win.once("ready-to-show", () => win.showInactive());
	win.on("closed", () => {
		clearImmediate(finishMove);
		finishMove = null;
		dragging = false;
		pendingResize = null;
		dockedBounds = null;
		if (dockWindow && !dockWindow.isDestroyed()) dockWindow.destroy();
		dockWindow = null;
		glassPanel?.destroy();
		glassPanel = null;
		console.log("[hud] window closed");
		win = null;
	});
	win.on("unresponsive", () => console.log("[hud] window unresponsive"));
	win.webContents.on("render-process-gone", (_e, details) => {
		pageFailed = true;
		console.log("[hud] renderer gone", details);
	});
	win.webContents.on("did-fail-load", (_e, code, desc, _url, isMainFrame) => {
		if (!isMainFrame || code === -3) return;
		pageFailed = true;
		console.log("[hud] load failed", code, desc);
	});
	loadHudPage();
}

ipcMain.on("hud:close", () => {
	console.log("[hud] close requested");
	app.quit();
});

ipcMain.on("hud:dock", event => {
	if (win && event.sender === win.webContents) dock();
});

ipcMain.on("hud:restore", event => {
	if (dockWindow && event.sender === dockWindow.webContents) restoreDock();
});

function keepDragHandleReachable(bounds, handle) {
	if (!handle) return;
	const { x, y, rightInset, height } = handle;
	const width = bounds.width - x - rightInset;
	if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return;
	let nearestX = bounds.x;
	let nearestY = bounds.y;
	let nearestDistance = Infinity;
	for (const { workArea: work } of screen.getAllDisplays()) {
		// Leave a 16 DIP grab area visible, even when most of the HUD is off-screen.
		const visibleWidth = Math.min(16, width, work.width);
		const visibleHeight = Math.min(16, height, work.height);
		const minX = Math.ceil(work.x + visibleWidth - x - width);
		const maxX = Math.floor(work.x + work.width - visibleWidth - x);
		const minY = Math.ceil(work.y + visibleHeight - y - height);
		const maxY = Math.floor(work.y + work.height - visibleHeight - y);
		const clampedX = Math.max(minX, Math.min(bounds.x, maxX));
		const clampedY = Math.max(minY, Math.min(bounds.y, maxY));
		const distance = (clampedX - bounds.x) ** 2 + (clampedY - bounds.y) ** 2;
		if (distance === 0) return;
		if (distance < nearestDistance) {
			nearestX = clampedX;
			nearestY = clampedY;
			nearestDistance = distance;
		}
	}
	bounds.x = nearestX;
	bounds.y = nearestY;
}

function resizeHud(payload, preserveOrigin = false) {
	if (!win) return;
	const width = Number(payload && payload.width);
	const height = Number(payload && payload.height);
	if (!Number.isFinite(width) || !Number.isFinite(height)) return;
	if (dragging && !preserveOrigin) {
		pendingResize = { width, height, dragHandle: payload.dragHandle };
		return;
	}
	expanded = height > 450;
	const bounds = win.getBounds();
	const display = screen.getDisplayMatching(bounds);
	const work = display.workArea;
	const fittedWidth = Math.round(width);
	const fittedHeight = Math.min(Math.round(height), work.height - 16);
	const content = win.getContentBounds();
	const sameSize = content.width === fittedWidth && content.height === fittedHeight;
	if (preserveOrigin) {
		const next = { x: bounds.x, y: bounds.y, width: fittedWidth, height: fittedHeight };
		keepDragHandleReachable(next, payload.dragHandle);
		if (!sameSize || next.x !== bounds.x || next.y !== bounds.y) {
			win.setBounds(next, false);
			if (dockedBounds) dockedBounds = win.getBounds();
		}
		return;
	}
	if (sameSize) return;
	if (!resizeAnchor || resizeAnchor.displayId !== display.id || bounds.x !== resizeAnchor.appliedX || bounds.y !== resizeAnchor.appliedY) {
		resizeAnchor = {
			displayId: display.id,
			right: bounds.x + bounds.width / 2 > work.x + work.width / 2,
			bottom: bounds.y + bounds.height / 2 > work.y + work.height / 2,
		};
		resizeAnchor.x = resizeAnchor.right ? bounds.x + bounds.width : bounds.x;
		resizeAnchor.y = resizeAnchor.bottom ? bounds.y + bounds.height : bounds.y;
	}
	const x = resizeAnchor.right ? resizeAnchor.x - fittedWidth : resizeAnchor.x;
	const y = resizeAnchor.bottom ? resizeAnchor.y - fittedHeight : resizeAnchor.y;
	const next = {
		x: Math.max(work.x + 8, Math.min(x, work.x + work.width - fittedWidth - 12)),
		y: Math.max(work.y + 8, Math.min(y, work.y + work.height - fittedHeight - 12)),
		width: fittedWidth,
		height: fittedHeight,
	};
	resizeAnchor.appliedX = next.x;
	resizeAnchor.appliedY = next.y;
	win.setBounds(next, false);
	if (dockedBounds) dockedBounds = win.getBounds();
}

ipcMain.on("hud:resize", (_event, payload) => resizeHud(payload));

ipcMain.handle("hud:toggle-pin", () => {
	pinned = !pinned;
	if (win) {
		win.setAlwaysOnTop(pinned, "floating");
		glassPanel?.anchor(win);
	}
	if (dockWindow) dockWindow.setAlwaysOnTop(pinned, "floating");
	return pinned;
});

ipcMain.on("hud:open-full", (_event, url) => {
	try {
		const target = new URL(String(url || baseUrl));
		if (target.hostname !== "127.0.0.1" && target.hostname !== "localhost") return;
		void shell.openExternal(target.toString());
	} catch {
		/* ignore malformed URLs */
	}
});


ipcMain.handle("hud:glass-source", async (event, refresh) => {
	if (process.platform !== "win32" || !hudVisible() || event.sender !== win.webContents) return null;
	if (refresh === true) {
		glassSource = null;
		glassSourceVersion++;
	}
	let { bounds, display } = glassGeometry();
	if (glassSource?.displayId !== display.id) {
		const version = glassSourceVersion;
		const requestedDisplayId = display.id;
		const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
		if (version !== glassSourceVersion || !hudVisible() || event.sender !== win.webContents) return null;
		({ bounds, display } = glassGeometry());
		if (display.id !== requestedDisplayId) return null;
		const match = sources.find(item => item.display_id === String(display.id));
		const onlySource = glassDisplays.length === 1 && sources.length === 1 && !sources[0].display_id ? sources[0] : null;
		const id = (match ?? onlySource)?.id;
		if (!id) return null;
		glassSource = { displayId: display.id, id };
	}
	return { id: glassSource.id, displayId: display.id, version: glassSourceVersion, display: display.bounds, bounds, scale: display.scale };
});
ipcMain.handle("hud:state", () => ({ pinned, expanded, port, nativeGlass: Boolean(glassPanel), docked: Boolean(dockedBounds), visible: hudVisible() }));

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on("second-instance", () => {
		if (dockedBounds) restoreDock();
		else if (win) {
			if (win.isMinimized()) win.restore();
			win.show();
			win.focus();
		}
		if (win && pageFailed) loadHudPage();
	});
	app.whenReady().then(() => {
		const onDisplayChange = () => {
			glassDisplays = null;
			glassSource = null;
			glassSourceVersion++;
			resizeAnchor = null;
			if (dockedBounds) positionDock();
			else syncGlassBounds();
		};
		screen.on("display-metrics-changed", onDisplayChange);
		screen.on("display-removed", onDisplayChange);
		screen.on("display-added", onDisplayChange);
		createWindow();
		app.on("activate", () => {
			if (BrowserWindow.getAllWindows().length === 0) createWindow();
		});
	});
	app.on("window-all-closed", () => {
		console.log("[hud] all windows closed");
		app.quit();
	});
	app.on("will-quit", () => nativeGlass?.shutdown());
}
app.on("before-quit", () => console.log("[hud] before-quit"));
process.on("uncaughtException", error => console.log("[hud] uncaught", error));
