import { expect, test } from "bun:test";
import { SessionRefreshBroker } from "./session-refresh-broker";

test("refresh reaches connected sessions and reports individual success and failure", async () => {
	const broker = new SessionRefreshBroker("profile");
	const first = { id: crypto.randomUUID(), secret: crypto.randomUUID() };
	const second = { id: crypto.randomUUID(), secret: crypto.randomUUID() };
	const one = broker.connect(first.id, first.secret, "profile", "one", new AbortController().signal);
	const two = broker.connect(second.id, second.secret, "profile", "two", new AbortController().signal);
	const wrongProfile = broker.connect(crypto.randomUUID(), crypto.randomUUID(), "other", "other", new AbortController().signal);
	expect(wrongProfile.status).toBe(403);
	const a = one.body!.getReader();
	const b = two.body!.getReader();
	await Promise.all([a.read(), b.read()]);
	const result = broker.refresh();
	const [eventA, eventB] = await Promise.all([a.read(), b.read()]);
	const parse = (bytes: Uint8Array | undefined) => JSON.parse(new TextDecoder().decode(bytes).slice(6));
	const id = parse(eventA.value).requestId;
	expect(parse(eventB.value).requestId).toBe(id);
	expect(broker.acknowledge({ ...first, secret: crypto.randomUUID(), requestId: id, ok: true })).toBe(false);
	expect(broker.acknowledge({ ...first, requestId: id, ok: true })).toBe(true);
	expect(broker.acknowledge({ ...second, requestId: id, ok: false, error: "provider unavailable" })).toBe(true);
	expect(await result).toEqual([{ label: "one", ok: true }, { label: "two", ok: false, error: "provider unavailable" }]);
	broker.stop();
	await Promise.all([a.cancel(), b.cancel()]);
});

test("disconnecting a session reports failure without waiting for timeout", async () => {
	const broker = new SessionRefreshBroker("profile");
	const controller = new AbortController();
	broker.connect(crypto.randomUUID(), crypto.randomUUID(), "profile", "one", controller.signal);
	const result = broker.refresh();
	controller.abort();
	expect(await result).toEqual([{ label: "one", ok: false, error: "会话连接已断开" }]);
	broker.stop();
});
