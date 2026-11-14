import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";

test("live size updates do not reset a drag and a real resize is applied after release", async () => {
	const app = Object.assign(new EventEmitter(), {
		getPath: () => "/tmp", setPath: () => {}, setName: () => {},
		commandLine: { appendSwitch: () => {} }, requestSingleInstanceLock: () => true,
		whenReady: () => Promise.resolve(),
	});
	const ipc = Object.assign(new EventEmitter(), { handle: () => {} });
	const display = { id: 1, scaleFactor: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
	const screen = Object.assign(new EventEmitter(), {
		getPrimaryDisplay: () => display, getDisplayMatching: () => display,
	});
	let window: FakeWindow;
	class FakeWindow extends EventEmitter {
		bounds = { x: 500, y: 100, width: 412, height: 280 };
		changes: Array<typeof this.bounds> = [];
		webContents = Object.assign(new EventEmitter(), {
			setZoomFactor: () => {}, setZoomLevel: () => {}, setVisualZoomLevelLimits: () => Promise.resolve(),
		});
		constructor() { super(); window = this; }
		getBounds() { return { ...this.bounds }; }
		setBounds(value: typeof this.bounds) { this.bounds = { ...value }; this.changes.push(this.bounds); }
		setContentProtection() {} setAlwaysOnTop() {} setMenuBarVisibility() {} loadURL() {}
		isVisible() { return true; }
	}
	const electron = { app, BrowserWindow: FakeWindow, ipcMain: ipc, screen, shell: {}, desktopCapturer: {} };
	const fakeFs = { mkdirSync: () => {}, writeFileSync: () => {} };
	const source = readFileSync(path.join(import.meta.dir, "main.cjs"), "utf8");
	runInNewContext(source, {
		require: (id: string) => id === "electron" ? electron : id === "node:fs" ? fakeFs : id === "node:path" ? path : { isSupported: () => false },
		process: { platform: "win32", env: {}, pid: 1, on: () => {} },
		__dirname: import.meta.dir, URL, console,
	});
	await Promise.resolve();
	const hud = window!;
	ipc.emit("hud:resize", {}, { width: 412, height: 280 });
	expect(hud.changes).toEqual([]);
	hud.emit("will-move");
	hud.bounds.x = 250;
	hud.bounds.y = 180;
	ipc.emit("hud:resize", {}, { width: 432, height: 400 });
	expect(hud.changes).toEqual([]);
	hud.emit("moved");
	expect(hud.bounds).toEqual({ x: 250, y: 180, width: 432, height: 400 });
	hud.emit("will-move");
	hud.bounds = { x: 1600, y: 900, width: 300, height: 118 };
	hud.emit("moved");
	ipc.emit("hud:resize", {}, { width: 432, height: 300 });
	expect(hud.bounds).toEqual({ x: 1468, y: 718, width: 432, height: 300 });
	ipc.emit("hud:resize", {}, { width: 300, height: 118 });
	expect(hud.bounds).toEqual({ x: 1600, y: 900, width: 300, height: 118 });
	ipc.emit("hud:resize", {}, { width: 432, height: 1200 });
	expect(hud.bounds).toEqual({ x: 1468, y: 8, width: 432, height: 1064 });
	ipc.emit("hud:resize", {}, { width: 300, height: 118 });
	expect(hud.bounds).toEqual({ x: 1600, y: 900, width: 300, height: 118 });
	hud.bounds.x = 100;
	hud.bounds.y = 100;
	ipc.emit("hud:resize", {}, { width: 432, height: 300 });
	expect(hud.bounds).toEqual({ x: 100, y: 100, width: 432, height: 300 });
});
