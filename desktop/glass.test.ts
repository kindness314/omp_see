import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const script = readFileSync(path.join(import.meta.dir, "../web/glass.js"), "utf8");

async function openGlass({ rejectFirst = false } = {}) {
	const requestedRefreshes: boolean[] = [];
	const acquired: string[] = [];
	const stopped: string[] = [];
	const crop: number[][] = [];
	const desktop = { x: 1920, y: 0, width: 1920, height: 1080 };
	const bounds = { x: 1980, y: 150, width: 450, height: 180 };
	let current = { id: "screen:0:0", displayId: 2, version: 0, display: desktop, bounds, scale: 1.5 };
	let poll!: () => Promise<void>;
	let videoFrame!: () => void;
	const gl = new Proxy({
		getShaderParameter: () => true,
		getProgramParameter: () => true,
		uniform4f: (_uniform: unknown, ...values: number[]) => crop.push(values),
	}, { get: (target, key) => Reflect.get(target, key) ?? (() => {}) });
	const classList = { add() {}, remove() {} };
	const canvas = { getContext: () => gl, classList, getBoundingClientRect: () => ({ x: 2, y: 4, width: 296, height: 110 }) };
	const video = { play: async () => {}, requestVideoFrameCallback: (fn: () => void) => { videoFrame = fn; }, readyState: 2, currentTime: 1 };
	const bridge = {
		state: async () => ({ nativeGlass: false, visible: true }),
		onVisibility() {},
		glassSource: async (refresh: boolean) => {
			requestedRefreshes.push(refresh);
			if (refresh) current = { ...current, id: "screen:1:0", version: 1 };
			return current;
		},
	};
	const navigator = { mediaDevices: {
		getUserMedia: async ({ video }: { video: { mandatory: { chromeMediaSourceId: string } } }) => {
			const id = video.mandatory.chromeMediaSourceId;
			acquired.push(id);
			if (rejectFirst && acquired.length === 1) throw new Error("stale desktop source ID");
			return { active: true, getTracks: () => [{ stop: () => stopped.push(id) }] };
		},
	} };
	runInNewContext(script, {
		window: { ompHud: bridge, addEventListener() {}, devicePixelRatio: 1.5 },
		document: { getElementById: () => canvas, createElement: () => video },
		ResizeObserver: class { observe() {} }, navigator,
		requestAnimationFrame() {}, cancelAnimationFrame() {},
		setInterval(fn: typeof poll) { poll = fn; }, console: { error() {} },
	});
	await setImmediate();
	return {
		requestedRefreshes, acquired, stopped, crop,
		poll: () => poll(), draw: () => videoFrame(),
		moveToDisplay(displayId: number) { current = { ...current, displayId }; },
		changeTopology() { current = { ...current, version: current.version + 1 }; },
	};
}

test("glass reacquires a rejected desktop stream using a freshly enumerated source", async () => {
	const glass = await openGlass({ rejectFirst: true });
	await glass.poll();
	await glass.poll();
	expect(glass.requestedRefreshes).toEqual([false, true, false]);
	expect(glass.acquired).toEqual(["screen:0:0", "screen:1:0"]);
	glass.draw();
	expect(glass.crop).toEqual([[63 / 1920, 156 / 1080, 444 / 1920, 165 / 1080]]);
});

test("glass replaces a live stream if another monitor reuses the same desktop source ID", async () => {
	const glass = await openGlass();
	glass.moveToDisplay(3);
	await glass.poll();
	glass.changeTopology();
	await glass.poll();
	expect(glass.acquired).toEqual(["screen:0:0", "screen:0:0", "screen:0:0"]);
	expect(glass.stopped).toEqual(["screen:0:0", "screen:0:0"]);
});
