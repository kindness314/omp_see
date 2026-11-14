/** Small subprocess helper for the omp CLI. */

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

export async function runOmp(args: string[], timeoutMs = 30_000): Promise<RunResult> {
	const bin = Bun.which("omp") ?? Bun.which("omp.exe");
	if (!bin) {
		return { code: -1, stdout: "", stderr: "omp executable not found in PATH", timedOut: false };
	}
	const spawned = (() => {
		try {
			return Bun.spawn([bin, ...args], {
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
				env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
			});
		} catch (error) {
			return { error };
		}
	})();
	if ("error" in spawned) {
		return { code: -1, stdout: "", stderr: String(spawned.error), timedOut: false };
	}
	const proc = spawned;
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill();
		} catch {
			/* already gone */
		}
	}, timeoutMs);
	timer.unref?.();
	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { code, stdout, stderr, timedOut };
	} finally {
		clearTimeout(timer);
	}
}

/** Start a process that outlives this omp session (and its job object on Windows). */
export function spawnDetached(
	command: string[],
	options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): void {
	const env = Object.fromEntries(
		Object.entries({ ...process.env, ...options.env }).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
	);
	const proc = Bun.spawn(command, {
		cwd: options.cwd ?? process.cwd(),
		env,
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
		windowsHide: true,
		detached: true,
	});
	(proc as unknown as { unref?: () => void }).unref?.();
}
