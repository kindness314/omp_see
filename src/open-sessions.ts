import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { Paths } from "./collector";
import { runOmp } from "./proc";

type TurnStatus = "completed" | "pending" | "running" | "problem" | "unknown";
export interface OpenSessionsSummary {
  open: number | null;
  completed: number | null;
  pending: number | null;
  running: number | null;
  problem: number | null;
  unknown: number | null;
  reason?: string;
}

/** Classify only the latest main conversation turn visible in the transcript. */
export async function sessionTurnStatus(file: string): Promise<TurnStatus> {
  try {
    const handle = await open(file, "r");
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, 2 * 1024 * 1024);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, size - length);
      const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
      for (let index = lines.length - 1; index >= 0; index--) {
        try {
          const entry = JSON.parse(lines[index]);
          if (entry.type !== "message") continue;
          const message = entry.message;
          if (message?.role === "user") return "pending";
          if (message?.role !== "assistant") continue;
          if (message.stopReason === "stop") return "completed";
          if (message.stopReason === "toolUse") return "running";
          if (["error", "aborted", "length"].includes(message.stopReason) || message.errorMessage) return "problem";
          return "unknown";
        } catch { /* incomplete or truncated record */ }
      }
    } finally { await handle.close(); }
  } catch { /* unreadable session */ }
  return "unknown";
}

let cached: { at: number; value: OpenSessionsSummary } | null = null;
let inflight: Promise<OpenSessionsSummary> | null = null;
const statuses = new Map<string, { size: number; mtimeMs: number; value: TurnStatus }>();

export async function openSessionsSummary(paths: Paths): Promise<OpenSessionsSummary> {
  if (cached && Date.now() - cached.at < 5000) return cached.value;
  if (inflight) return inflight;
  inflight = collect(paths).then(value => { cached = { at: Date.now(), value }; return value; }).finally(() => { inflight = null; });
  return inflight;
}

async function collect(paths: Paths): Promise<OpenSessionsSummary> {
  const unavailable: OpenSessionsSummary = { open: null, completed: null, pending: null, running: null, problem: null, unknown: null, reason: "无法确认打开的会话" };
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
    for (let i = 0; i < ids.length; i += 200) {
      const result = await runOmp(["session", "lease", "--json", "--", ...ids.slice(i, i + 200)], 10_000);
      if (result.code !== 0) return unavailable;
      const data = JSON.parse(result.stdout);
      if (!Array.isArray(data.held) || !Array.isArray(data.unknown)) return unavailable;
      held.push(...data.held);
      uncertain += data.unknown.length;
    }
    const counts: OpenSessionsSummary = { open: held.length, completed: 0, pending: 0, running: 0, problem: 0, unknown: uncertain };
    for (const id of held) {
      const file = files.get(id);
      if (!file) { counts.unknown!++; continue; }
      let fileStat;
      try { fileStat = await stat(file); }
      catch { counts.unknown!++; continue; }
      let entry = statuses.get(file);
      if (!entry || entry.size !== fileStat.size || entry.mtimeMs !== fileStat.mtimeMs) {
        entry = { size: fileStat.size, mtimeMs: fileStat.mtimeMs, value: await sessionTurnStatus(file) };
        statuses.set(file, entry);
      }
      counts[entry.value]!++;
    }
    if (uncertain) counts.reason = `${uncertain} 个会话的占用状态无法确认`;
    return counts;
  } catch { return unavailable; }
}
