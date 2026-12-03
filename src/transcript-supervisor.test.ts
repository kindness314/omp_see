import { expect, test } from "bun:test";
import { superviseTranscript } from "./transcript-supervisor";

const paths = { home: "", ompRoot: "", agentDir: "", statsDb: "", modelsFile: "", configFile: "" };

test("replaces a silent worker and clears the error after the replacement publishes", async () => {
	async function waitFor(condition: () => boolean) {
		const until = Date.now() + 3000;
		while (!condition()) {
			if (Date.now() > until) throw new Error("Collector did not reach the expected state");
			await Bun.sleep(10);
		}
	}
	let starts = 0;
	const collection = superviseTranscript(paths, () => {
		starts++;
		const source = starts === 1 ? "self.onmessage=()=>{};" : "self.onmessage=()=>self.postMessage({latest:null,collectedAt:Date.now()});";
		return new Worker(`data:text/javascript,${encodeURIComponent(source)}`);
	}, 250);
	try {
		await waitFor(() => collection.status().recovering);
		expect(collection.snapshot()).toBeNull();
		expect(collection.status().error).toContain("超过时限");
		await waitFor(() => Boolean(collection.snapshot()?.collectedAt));
		expect(collection.status().error).toBeNull();
		expect(starts).toBe(2);
	} finally { collection.stop(); }
});
