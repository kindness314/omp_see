// Transparent always-on-top HUD window for the omp dashboard backend.
const { app, BrowserWindow, ipcMain, shell, screen, desktopCapturer } = require("electron");
const fs = require("node:fs");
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
const hudPidFile = path.join(app.getPath("userData"), "hud.pid");
app.setName("omp-hud");
app.commandLine.appendSwitch("enable-transparent-visuals");

let win = null;
let pinned = true;
let expanded = false;
let glassDisplayId = null;
let glassSource = null;
let nativeGlass = null;
let glassPanel = null;
let glassScale = 0;
let dragging = false;
let pendingResize = null;
let resizeAnchor = null;
let dockWindow = null;
let dockedBounds = null;
let dockDisplayId = null;
let dockSide = "right";
let dockOffset = 0;

const DOCK_SIZE = { width: 32, height: 76 };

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
	dockWindow = new BrowserWindow({
		...DOCK_SIZE, frame: false, transparent: true, backgroundColor: "#00000000",
		hasShadow: false, resizable: false, movable: false, skipTaskbar: true,
		show: false, alwaysOnTop: pinned,
		webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true },
	});
	positionDock();
	dockWindow.setAlwaysOnTop(pinned, "floating");
	dockWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0;background:transparent}button{width:32px;height:76px;border:1px solid rgba(255,255,255,.65);border-radius:10px;background:rgba(31,64,54,.9);color:#fff;font:600 12px system-ui;cursor:pointer;writing-mode:vertical-rl;letter-spacing:2px}button:hover{background:#315e4e}button:focus-visible{outline:2px solid white;outline-offset:-3px}</style><button type="button" title="恢复浮窗" aria-label="恢复浮窗" onclick="window.ompHud.restore()">OMP</button></html>`));
	dockWindow.once("ready-to-show", () => {
		if (dockWindow && dockedBounds) dockWindow.showInactive();
	});
	win.hide();
}

function syncGlassBounds() {
	if (!win || !glassPanel || dragging) return;
	const bounds = win.getContentBounds();
	const display = screen.getDisplayMatching(bounds);
	if (display.scaleFactor !== glassScale) {
		const previous = glassPanel;
		if (createGlassPanel()) {
			previous.destroy();
			if (win.isVisible()) glassPanel.show(0);
		} else {
			glassPanel = previous;
		}
	}
	glassPanel.setBounds(screen.dipToScreenRect(win, bounds));
}

function createGlassPanel() {
	if (process.platform !== "win32") return false;
	try {
		nativeGlass = require("@hicccc77/electron-liquid-glass");
		if (!nativeGlass.isSupported()) return false;
		const capturePolicy = nativeGlass.setWindowCapturePolicy(win, "dda-only") ? "dda-only" : "all";
		const bounds = win.getContentBounds();
		const display = screen.getDisplayMatching(bounds);
		glassPanel = nativeGlass.createPanel({
			...screen.dipToScreenRect(win, bounds), dpr: display.scaleFactor,
			cornerRadius: 20 * display.scaleFactor, blurSigma: 5, displacementScale: 50,
			aberrationIntensity: 1, saturation: 1.15, capturePolicy, anchorWindow: win,
		});
		if (glassPanel) glassScale = display.scaleFactor;
		return Boolean(glassPanel);
	} catch (error) {
		console.error("[hud] native glass unavailable:", error);
		return false;
	}
}

const COMPACT = { width: 412, height: 280 };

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
		if (!dragging) {
			dragging = true;
			glassPanel?.hide(0);
		}
	});
	win.on("moved", () => {
		if (!dragging) return;
		dragging = false;
		resizeAnchor = null;
		if (pendingResize) {
			const resize = pendingResize;
			pendingResize = null;
			resizeHud(resize);
		}
		syncGlassBounds();
		if (win?.isVisible()) glassPanel?.show(0);
	});
	if (hasNativeGlass) {
		win.on("move", syncGlassBounds);
		win.on("resize", syncGlassBounds);
		win.on("show", () => { if (!dragging) glassPanel?.show(0); });
		win.on("hide", () => glassPanel?.hide(0));
	}
	win.setAlwaysOnTop(true, "floating");
	win.setMenuBarVisibility(false);
	win.loadURL(new URL("hud.html", baseUrl).toString());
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
	win.webContents.on("render-process-gone", (_e, details) => console.log("[hud] renderer gone", details));
	win.webContents.on("did-fail-load", (_e, code, desc) => console.log("[hud] load failed", code, desc));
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

function resizeHud(payload) {
	if (!win) return;
	const width = Number(payload && payload.width);
	const height = Number(payload && payload.height);
	if (!Number.isFinite(width) || !Number.isFinite(height)) return;
	if (dragging) {
		pendingResize = { width, height };
		return;
	}
	expanded = height > 450;
	const bounds = win.getBounds();
	const display = screen.getDisplayMatching(bounds);
	const work = display.workArea;
	const fittedWidth = Math.round(width);
	const fittedHeight = Math.min(Math.round(height), work.height - 16);
	if (bounds.width === fittedWidth && bounds.height === fittedHeight) return;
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


ipcMain.handle("hud:glass-source", async event => {
	if (!win || event.sender !== win.webContents || process.platform !== "win32") return null;
	const bounds = win.getContentBounds();
	const display = screen.getDisplayMatching(bounds);
	if (glassDisplayId !== display.id || !glassSource) {
		const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
		glassSource = sources.find(item => item.display_id === String(display.id))?.id ?? null;
		glassDisplayId = display.id;
	}
	return glassSource ? { id: glassSource, display: display.bounds, bounds } : null;
});
ipcMain.handle("hud:state", () => ({ pinned, expanded, port, nativeGlass: Boolean(glassPanel), docked: Boolean(dockedBounds) }));

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on("second-instance", () => {
		if (dockedBounds) restoreDock();
		else if (win) {
			win.show();
			win.focus();
		}
	});
	app.whenReady().then(() => {
		fs.mkdirSync(path.dirname(hudPidFile), { recursive: true });
		fs.writeFileSync(hudPidFile, String(process.pid));
		const onDisplayChange = () => {
			glassDisplayId = null;
			glassSource = null;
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
	app.on("will-quit", () => {
		nativeGlass?.shutdown();
		try {
			if (fs.readFileSync(hudPidFile, "utf8").trim() === String(process.pid)) fs.unlinkSync(hudPidFile);
		} catch {
			/* already gone */
		}
	});
}
app.on("before-quit", () => console.log("[hud] before-quit"));
process.on("uncaughtException", error => console.log("[hud] uncaught", error));
