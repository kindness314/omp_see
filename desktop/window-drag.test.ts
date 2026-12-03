import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const primary = { id: 1, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
const secondary = { id: 2, scaleFactor: 1.5, bounds: { x: 1920, y: 0, width: 1280, height: 720 }, workArea: { x: 1920, y: 0, width: 1280, height: 720 } };

async function fixture() {
	const app = Object.assign(new EventEmitter(), {
		getPath: () => "/tmp", setPath: () => {}, setName: () => {},
		commandLine: { appendSwitch: () => {} }, requestSingleInstanceLock: () => true,
		whenReady: () => Promise.resolve(),
	});
	const handlers = new Map<string, () => unknown>();
	const ipc = Object.assign(new EventEmitter(), { handle: (channel: string, handler: () => unknown) => handlers.set(channel, handler) });
	const displays = [primary];
	let hwndDisplay = primary;
	const glassCalls: unknown[] = [];
	const nativeGlass = {
		isSupported: () => true,
		setWindowCapturePolicy: (_window: unknown, policy: string) => { glassCalls.push(policy); return policy === "all"; },
		createPanel: (config: unknown) => {
			glassCalls.push(config);
			return { setBounds: (bounds: unknown) => glassCalls.push(bounds), show: () => glassCalls.push("show"), hide: () => glassCalls.push("hide"), destroy() {} };
		},
	};
	const screen = Object.assign(new EventEmitter(), {
		getPrimaryDisplay: () => primary, getDisplayMatching: () => primary, getAllDisplays: () => displays,
		dipToScreenRect: (window: unknown, bounds: typeof primary.bounds) => {
			const { scaleFactor: scale, bounds: display } = window ? hwndDisplay : displays.find(item => item.bounds.x === bounds.x)!;
			return { x: display.x + Math.round((bounds.x - display.x) * scale), y: Math.round(bounds.y * scale), width: Math.round(bounds.width * scale), height: Math.round(bounds.height * scale) };
		},
	});
	let sources = [{ id: "screen:old:0", display_id: "" }];
	const desktopCapturer = { getSources: async () => sources };
	let window: FakeWindow;
	class FakeWindow extends EventEmitter {
		bounds = { x: 500, y: 100, width: 412, height: 280 };
		changes: Array<typeof this.bounds> = [];
		loads: string[] = [];
		frameRounding = 0;
		visible = false;
		webContents = Object.assign(new EventEmitter(), {
			setZoomFactor: () => {}, setZoomLevel: () => {}, setVisualZoomLevelLimits: () => Promise.resolve(),
			send: (channel: string, visible: boolean) => this.emit(channel, visible),
		});
		constructor() { super(); window = this; }
		getBounds() { return { ...this.bounds }; }
		getContentBounds() { return { ...this.bounds, width: this.bounds.width - this.frameRounding, height: this.bounds.height - this.frameRounding }; }
		setBounds(value: typeof this.bounds) {
			this.changes.push({ ...value });
			this.bounds = { ...value, width: value.width + this.frameRounding, height: value.height + this.frameRounding };
		}
		setContentProtection() {} setAlwaysOnTop() {} setMenuBarVisibility() {}
		loadURL(url: string) { this.loads.push(url); return Promise.resolve(); }
		isVisible() { return this.visible; }
		isMinimized() { return false; }
		show() { this.visible = true; this.emit("show"); }
		hide() { this.visible = false; this.emit("hide"); }
		focus() {}
		destroy() { this.emit("closed"); }
	}
	const electron = { app, BrowserWindow: FakeWindow, ipcMain: ipc, screen, shell: {}, desktopCapturer };
	const source = readFileSync(path.join(import.meta.dir, "main.cjs"), "utf8");
	runInNewContext(source, {
		require: (id: string) => id === "electron" ? electron : id === "node:path" ? path : nativeGlass,
		process: { platform: "win32", env: {}, pid: 1, on: () => {} },
		__dirname: import.meta.dir, URL, console, setImmediate, clearImmediate,
	});
	await Promise.resolve();
	const hud = window!;
	return {
		hud, app, ipc, glassCalls, handlers, screen, displays,
		useHwndDisplay: (display: typeof primary) => { hwndDisplay = display; },
		setSources: (next: typeof sources) => { sources = next; },
		resize: (width: number, height: number) => ipc.emit("hud:resize", { sender: hud.webContents }, { width, height, dragHandle: { x: 0, y: 0, rightInset: 100, height: 38 } }),
		capture: (refresh = false) => (handlers.get("hud:glass-source") as (...args: unknown[]) => Promise<unknown>)({ sender: hud.webContents }, refresh),
	};
}

test("HUD keeps its usual resize anchor and restores the same window after docking", async () => {
	const { hud, app, ipc, handlers, resize, glassCalls } = await fixture();
	expect(glassCalls.slice(0, 2)).toEqual(["dda-only", "all"]);
	resize(412, 280);
	expect(hud.changes).toEqual([]);
	hud.emit("will-move");
	hud.bounds = { x: 1600, y: 900, width: 300, height: 118 };
	hud.emit("moved");
	await nextTurn();
	resize(432, 300);
	expect(hud.bounds).toEqual({ x: 1468, y: 718, width: 432, height: 300 });
	resize(300, 118);
	expect(hud.bounds).toEqual({ x: 1600, y: 900, width: 300, height: 118 });
	resize(432, 1200);
	expect(hud.bounds).toEqual({ x: 1468, y: 8, width: 432, height: 1064 });
	resize(300, 118);
	expect(hud.bounds).toEqual({ x: 1600, y: 900, width: 300, height: 118 });
	hud.bounds.x = 100;
	hud.bounds.y = 100;
	resize(432, 300);
	expect(hud.bounds).toEqual({ x: 100, y: 100, width: 432, height: 300 });
	hud.show();
	const visibility: boolean[] = [];
	hud.on("hud:visibility", visible => visibility.push(visible));
	ipc.emit("hud:dock", { sender: hud.webContents });
	expect(handlers.get("hud:state")!()).toMatchObject({ docked: true, visible: false });
	app.emit("second-instance");
	expect(handlers.get("hud:state")!()).toMatchObject({ docked: false, visible: true });
	expect(hud.bounds).toEqual({ x: 100, y: 100, width: 432, height: 300 });
	expect(visibility).toEqual([false, true]);
});

test("HUD applies the latest content size after the native drop callback and keeps a reachable drop origin", async () => {
	const { hud, resize, glassCalls } = await fixture();
	hud.show();
	hud.emit("will-move");
	hud.bounds = { x: 1900, y: 900, width: 300, height: 118 };
	resize(432, 240);
	hud.emit("moved");
	expect(hud.changes).toEqual([]);
	expect(glassCalls.at(-1)).toBe("hide");
	resize(432, 300);
	await nextTurn();
	expect(hud.changes).toEqual([{ x: 1900, y: 900, width: 432, height: 300 }]);
	expect(glassCalls.slice(-2)).toEqual([{ x: 1900, y: 900, width: 432, height: 300 }, "show"]);
});

test("fractional DPI frame rounding does not turn resize feedback into a second move", async () => {
	const { hud, resize } = await fixture();
	const expected = { x: 1600, y: 900, width: 432, height: 300 };
	hud.frameRounding = 1;
	hud.emit("will-move");
	hud.bounds = { x: 1600, y: 900, width: 301, height: 119 };
	resize(432, 300);
	hud.emit("moved");
	await nextTurn();
	resize(432, 300);
	expect(hud.changes).toEqual([expected]);
	expect(hud.getContentBounds()).toEqual(expected);
});

test("HUD moves an unreachable drag handle just far enough into a work area after drop", async () => {
	const { hud, resize } = await fixture();
	hud.emit("will-move");
	hud.bounds = { x: 1960, y: 1090, width: 300, height: 118 };
	resize(432, 300);
	hud.emit("moved");
	await nextTurn();
	expect(hud.bounds).toEqual({ x: 1904, y: 1064, width: 432, height: 300 });
});

test("native glass and desktop capture use physical geometry and scale from the same monitor", async () => {
	const { hud, screen, displays, useHwndDisplay, glassCalls, setSources, capture } = await fixture();
	displays.push(secondary);
	useHwndDisplay(secondary);
	screen.emit("display-added");
	hud.bounds = { x: 1960, y: 110, width: 300, height: 118 };
	hud.show();
	hud.emit("move");
	const bounds = { x: 1980, y: 165, width: 450, height: 177 };
	expect(glassCalls).toContainEqual(expect.objectContaining({ ...bounds, dpr: 1.5, cornerRadius: 30 }));
	setSources([{ id: "screen:0:0", display_id: "1" }, { id: "screen:1:0", display_id: "2" }]);
	expect(await capture()).toEqual({ id: "screen:1:0", displayId: 2, version: expect.any(Number), display: { x: 1920, y: 0, width: 1920, height: 1080 }, bounds, scale: 1.5 });
});

test("desktop capture refreshes stale IDs and uses an unmapped source only for a single display", async () => {
	const { hud, screen, displays, setSources, capture } = await fixture();
	hud.show();
	expect(await capture()).toMatchObject({ id: "screen:old:0" });
	setSources([{ id: "screen:new:0", display_id: "" }]);
	expect(await capture(true)).toMatchObject({ id: "screen:new:0" });
	displays.push(secondary);
	screen.emit("display-added");
	setSources([{ id: "screen:0:0", display_id: "" }, { id: "screen:1:0", display_id: "" }]);
	expect(await capture()).toBeNull();
});

test("singleton reopens a failed HUD page and recovers a crashed renderer", async () => {
	const { app, hud } = await fixture();
	const url = "http://127.0.0.1:7317/hud.html";
	hud.webContents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", url, false);
	app.emit("second-instance");
	expect(hud.loads).toEqual([url]);
	hud.webContents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", url, true);
	// Chromium finishes loading its own error document after a failed navigation.
	hud.webContents.emit("did-finish-load");
	app.emit("second-instance");
	app.emit("second-instance");
	expect(hud.loads).toEqual([url, url]);
	hud.webContents.emit("did-finish-load");
	hud.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
	app.emit("second-instance");
	expect(hud.loads).toEqual([url, url, url]);
	app.emit("second-instance");
	expect(hud.loads).toEqual([url, url, url]);
});
