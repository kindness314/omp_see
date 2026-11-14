import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";

export interface SessionTasks {
	file: string;
	tasks: Array<{ content: string; status: string; phase: string }> | null;
	source: "transcript" | null;
	reason: string | null;
	updatedAt: string | null;
}
function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

interface CachedTasks { size: number; mtimeMs: number; offset: number; result: SessionTasks; }
const taskCache = new Map<string, CachedTasks>();

function parseTodo(file: string, line: string): SessionTasks | null {
	let item: Record<string, unknown> | null;
	try { item = record(JSON.parse(line)); } catch { return null; }
	const message = item?.type === "message" ? record(item.message) : null;
	if (message?.role !== "toolResult" || message.toolName !== "todo" || message.isError === true) return null;
	const phases = record(message.details)?.phases;
	if (!Array.isArray(phases)) return null;
	const tasks: NonNullable<SessionTasks["tasks"]> = [];
	for (const phaseValue of phases) {
		const phase = record(phaseValue);
		if (typeof phase?.name !== "string" || !Array.isArray(phase.tasks)) return null;
		for (const taskValue of phase.tasks) {
			const task = record(taskValue);
			if (typeof task?.content !== "string" || typeof task.status !== "string") return null;
			tasks.push({ content: task.content, status: task.status, phase: phase.name });
		}
	}
	return { file, tasks, source: "transcript", reason: "显示该会话记录中最后一次成功的 todo 结果；切换分支或记录尚未写入时可能不是当前状态。", updatedAt: typeof item?.timestamp === "string" ? item.timestamp : null };
}

/** Read structured todo results only from the explicitly selected session. */
export async function sessionTasks(file: string): Promise<SessionTasks> {
	const noTasks: SessionTasks = { file, tasks: null, source: null, reason: "所选会话没有可识别的 todo 结果，无法确定任务状态。", updatedAt: null };
	try {
		const fileStat = await stat(file);
		const cached = taskCache.get(file);
		if (cached && cached.size === fileStat.size && cached.mtimeMs === fileStat.mtimeMs) return cached.result;
		const appendOnly = cached && fileStat.size > cached.size;
		let offset = appendOnly ? cached.offset : 0;
		let result = appendOnly ? cached.result : noTasks;
		if (offset < fileStat.size) {
			let pending = Buffer.alloc(0);
			for await (const chunk of createReadStream(file, { start: offset, end: fileStat.size - 1 })) {
				pending = Buffer.concat([pending, chunk as Buffer]);
				let newline: number;
				while ((newline = pending.indexOf(10)) >= 0) {
					result = parseTodo(file, pending.subarray(0, newline).toString("utf8")) ?? result;
					offset += newline + 1;
					pending = pending.subarray(newline + 1);
				}
			}
			// An incomplete final record is re-read on the next append.
			if (pending.length) result = parseTodo(file, pending.toString("utf8")) ?? result;
		}
		if (taskCache.size >= 64 && !taskCache.has(file)) taskCache.delete(taskCache.keys().next().value!);
		taskCache.set(file, { size: fileStat.size, mtimeMs: fileStat.mtimeMs, offset, result });
		return result;
	} catch {
		return { file, tasks: null, source: null, reason: "无法读取所选会话记录。", updatedAt: null };
	}
}
