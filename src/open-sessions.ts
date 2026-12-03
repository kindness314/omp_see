import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { sessionKey, type Paths } from "./collector";
import { runOmp } from "./proc";

type TurnStatus = "completed" | "pending" | "running" | "problem" | "unknown";
export interface OpenSessionsSummary {
  open: number | null;
  completed: number | null;
  pending: number | null;
  running: number | null;
  problem: number | null;
  unknown: number | null;
  leaseUnknown?: number;
  pendingFiles: string[];
  problemFiles: string[];
  pendingKeys?: string[];
  problemKeys?: string[];
  reason?: string;
}

/** Classify only the latest main conversation turn visible in the transcript. */
export async function sessionTurnStatus(file: string): Promise<TurnStatus> {
  try {
    const handle = await open(file, "r");
    try {
      let { size } = await handle.stat();
      const suffix: Buffer[] = [];
      while (size > 0) {
        const offset = Math.max(0, size - 64 * 1024);
        const buffer = Buffer.allocUnsafe(size - offset);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
        let end = bytesRead;
        for (let index = end - 1; index >= 0; index--) {
          if (buffer[index] !== 10 && (index !== 0 || offset !== 0)) continue;
          const start = buffer[index] === 10 ? index + 1 : index;
          suffix.push(buffer.subarray(start, end));
          const line = suffix.length === 1 ? suffix[0] : Buffer.concat(suffix.reverse());
          suffix.length = 0;
          end = index;
          if (!line.length) continue;
          let entry;
          try { entry = JSON.parse(line.toString("utf8")); }
          catch { continue; }
          if (entry?.type !== "message") continue;
          const message = entry.message;
          if (message?.role === "user") return "pending";
          if (message?.role !== "assistant") continue;
          if (message.stopReason === "stop") return "completed";
          if (message.stopReason === "toolUse") return "running";
          if (["error", "aborted", "length"].includes(message.stopReason) || message.errorMessage) return "problem";
          return "unknown";
        }
        if (offset && end) suffix.push(buffer.subarray(0, end));
        size = offset;
      }
    } finally { await handle.close(); }
  } catch { /* unreadable session */ }
  return "unknown";
}

let cached: { key: string; at: number; value: OpenSessionsSummary } | null = null;
const inflight = new Map<string, Promise<OpenSessionsSummary>>();
const statuses = new Map<string, { size: number; mtimeMs: number; value: TurnStatus }>();

async function parallelFor(count: number, concurrency: number, action: (index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = await Promise.allSettled(Array.from({ length: Math.min(count, concurrency) }, async () => {
    while (next < count) await action(next++);
  }));
  const failure = workers.find(result => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}

export async function openSessionsSummary(paths: Paths): Promise<OpenSessionsSummary> {
  const key = paths.agentDir;
  if (cached?.key === key && Date.now() - cached.at < 1500) return cached.value;
  const pending = inflight.get(key);
  if (pending) return pending;
  const result = collect(paths).then(value => { cached = { key, at: Date.now(), value }; return value; }).finally(() => { inflight.delete(key); });
  inflight.set(key, result);
  return result;
}

async function collect(paths: Paths): Promise<OpenSessionsSummary> {
  const unavailable: OpenSessionsSummary = { open: null, completed: null, pending: null, running: null, problem: null, unknown: null, pendingFiles: [], problemFiles: [], reason: "无法确认打开的会话" };
  try {
    const root = path.join(paths.agentDir, "sessions");
    const files = new Map<string, string>();
    for (const dir of await readdir(root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      let entries;
      try { entries = await readdir(path.join(root, dir.name), { withFileTypes: true }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const match = entry.name.match(/_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
        if (match) files.set(match[1], path.join(root, dir.name, entry.name));
      }
    }
    const ids = [...files.keys()];
    const held: string[] = [];
    let uncertain = 0;
    await parallelFor(Math.ceil(ids.length / 200), 4, async batch => {
      const result = await runOmp(["session", "lease", "--json", "--", ...ids.slice(batch * 200, (batch + 1) * 200)], 10_000);
      if (result.code !== 0) throw new Error("lease query failed");
      const data = JSON.parse(result.stdout);
      if (!Array.isArray(data.held) || !Array.isArray(data.unknown)) throw new Error("invalid lease response");
      held.push(...data.held);
      uncertain += data.unknown.length;
    });
    const counts: OpenSessionsSummary = { open: held.length, completed: 0, pending: 0, running: 0, problem: 0, unknown: 0, pendingFiles: [], problemFiles: [] };
    await parallelFor(held.length, 16, async index => {
      const file = files.get(held[index]);
      if (!file) { counts.unknown!++; return; }
      let fileStat;
      try { fileStat = await stat(file); }
      catch { counts.unknown!++; return; }
      let entry = statuses.get(file);
      if (!entry || entry.size !== fileStat.size || entry.mtimeMs !== fileStat.mtimeMs) {
        entry = { size: fileStat.size, mtimeMs: fileStat.mtimeMs, value: await sessionTurnStatus(file) };
        statuses.set(file, entry);
      }
      counts[entry.value]!++;
      if (entry.value === "pending") counts.pendingFiles.push(file);
      if (entry.value === "problem") counts.problemFiles.push(file);
    });
    counts.pendingFiles.sort();
    counts.problemFiles.sort();
    if (counts.pendingFiles.length) counts.pendingKeys = counts.pendingFiles.map(sessionKey);
    if (counts.problemFiles.length) counts.problemKeys = counts.problemFiles.map(sessionKey);
    if (uncertain) {
      counts.leaseUnknown = uncertain;
      counts.reason = `${uncertain} 个会话的占用状态无法确认`;
    }
    return counts;
  } catch { return unavailable; }
}
