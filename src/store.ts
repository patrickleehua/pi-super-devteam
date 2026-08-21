/**
 * 运行期状态的磁盘层。
 *
 * 一切状态落在 `<cwd>/<CONFIG_DIR>/dev/`，而不是内存，这样 pi 重启、`/reload`
 * 或换会话之后目标仍可恢复 —— 这是 UmaDev「计划是可见数据，不是模型脑内承诺」
 * 的直接要求。
 *
 * 写入统一走 tmp + rename 的原子替换：中途崩溃只会留下临时文件，不会留下
 * 半截 JSON 把下一次启动一起带崩。
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import type { DevState, LedgerEntry, Lesson, Plan, RoutePlan } from "./types.ts";

const STATE_DEFAULTS: DevState = { enabled: true, qcFixRounds: 0 };

export function devDir(cwd: string): string {
	return path.join(cwd, CONFIG_DIR_NAME, "dev");
}

export function evidenceDir(cwd: string): string {
	return path.join(devDir(cwd), "evidence");
}

function file(cwd: string, name: string): string {
	return path.join(devDir(cwd), name);
}

async function ensureDir(dir: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
}

/**
 * 原子写：先写同目录下的临时文件，再 rename 覆盖目标。
 * 同目录是必要的 —— 跨卷 rename 会退化成非原子的复制。
 */
async function writeAtomic(target: string, content: string): Promise<void> {
	await ensureDir(path.dirname(target));
	const tmp = `${target}.${process.pid}.tmp`;
	await fs.writeFile(tmp, content, "utf-8");
	await fs.rename(tmp, target);
}

async function readJson<T>(target: string): Promise<T | null> {
	try {
		const raw = await fs.readFile(target, "utf-8");
		return JSON.parse(raw) as T;
	} catch {
		// 文件缺失和内容损坏都退化成「没有状态」。状态损坏不该让插件本身无法启动；
		// 调用方负责在此基础上重建。
		return null;
	}
}

// ---------------------------------------------------------------- state

export async function readState(cwd: string): Promise<DevState> {
	const state = await readJson<Partial<DevState>>(file(cwd, "state.json"));
	return { ...STATE_DEFAULTS, ...(state ?? {}) };
}

export async function writeState(cwd: string, state: DevState): Promise<void> {
	await writeAtomic(file(cwd, "state.json"), JSON.stringify(state, null, 2));
}

export async function patchState(cwd: string, patch: Partial<DevState>): Promise<DevState> {
	const next = { ...(await readState(cwd)), ...patch };
	await writeState(cwd, next);
	return next;
}

// ---------------------------------------------------------------- route

export async function readRoute(cwd: string): Promise<RoutePlan | null> {
	return readJson<RoutePlan>(file(cwd, "route.json"));
}

export async function writeRoute(cwd: string, route: RoutePlan): Promise<void> {
	await writeAtomic(file(cwd, "route.json"), JSON.stringify(route, null, 2));
}

// ---------------------------------------------------------------- plan

export async function readPlan(cwd: string): Promise<Plan | null> {
	return readJson<Plan>(file(cwd, "plan.json"));
}

export async function writePlan(cwd: string, plan: Plan): Promise<void> {
	plan.updatedAt = new Date().toISOString();
	await writeAtomic(file(cwd, "plan.json"), JSON.stringify(plan, null, 2));
}

// ---------------------------------------------------------------- blackboard

export async function readBlackboard(cwd: string): Promise<string> {
	try {
		return await fs.readFile(file(cwd, "blackboard.md"), "utf-8");
	} catch {
		return "";
	}
}

export async function writeBlackboard(cwd: string, content: string): Promise<void> {
	await writeAtomic(file(cwd, "blackboard.md"), content);
}

// ---------------------------------------------------------------- ledger

/**
 * append-only 审计账本。只追加不改写：finding 修复后写一条新的 resolved 记录，
 * 而不是回头删掉旧记录，否则复盘时无法还原「当时到底看到了什么」。
 */
export async function appendLedger(cwd: string, entry: Omit<LedgerEntry, "at">): Promise<void> {
	const full: LedgerEntry = { at: new Date().toISOString(), ...entry };
	const target = file(cwd, "ledger.jsonl");
	await ensureDir(path.dirname(target));
	await fs.appendFile(target, `${JSON.stringify(full)}\n`, "utf-8");
}

export async function readLedger(cwd: string, limit = 50): Promise<LedgerEntry[]> {
	try {
		const raw = await fs.readFile(file(cwd, "ledger.jsonl"), "utf-8");
		const lines = raw.split("\n").filter((l) => l.trim());
		const entries: LedgerEntry[] = [];
		for (const line of lines.slice(-limit)) {
			try {
				entries.push(JSON.parse(line) as LedgerEntry);
			} catch {
				// 单行损坏不该让整个账本不可读
			}
		}
		return entries;
	} catch {
		return [];
	}
}

// ---------------------------------------------------------------- lessons

export async function readLessons(cwd: string): Promise<Lesson[]> {
	try {
		const raw = await fs.readFile(file(cwd, "lessons.jsonl"), "utf-8");
		const lessons: Lesson[] = [];
		for (const line of raw.split("\n").filter((l) => l.trim())) {
			try {
				lessons.push(JSON.parse(line) as Lesson);
			} catch {
				// 忽略损坏行
			}
		}
		return lessons;
	} catch {
		return [];
	}
}

/**
 * 记录一条教训。同指纹的既有教训不会被复制，而是累加 recurrences —— 复发次数
 * 本身就是「旧修法失效」的信号，需要晋升为更高层的反思而不是再记一遍。
 */
export async function upsertLesson(cwd: string, lesson: Omit<Lesson, "at" | "recurrences">): Promise<Lesson> {
	const existing = await readLessons(cwd);
	const prior = existing.find((l) => l.fingerprint === lesson.fingerprint);
	const merged: Lesson = {
		...lesson,
		at: new Date().toISOString(),
		recurrences: (prior?.recurrences ?? 0) + 1,
	};

	const next = existing.filter((l) => l.fingerprint !== lesson.fingerprint);
	next.push(merged);
	await writeAtomic(file(cwd, "lessons.jsonl"), `${next.map((l) => JSON.stringify(l)).join("\n")}\n`);
	return merged;
}

// ---------------------------------------------------------------- evidence

/** 保存一份完整证据（命令输出、评审原文），返回可在报告中引用的相对路径。 */
export async function saveEvidence(cwd: string, name: string, content: string): Promise<string> {
	const safe = name.replace(/[^\w.-]+/g, "_");
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const target = path.join(evidenceDir(cwd), `${stamp}-${safe}`);
	await writeAtomic(target, content);
	return path.relative(cwd, target).split(path.sep).join("/");
}

/** 交付产物（PRD、架构、交付说明）落在 output/，与运行期状态分开。 */
export async function writeOutput(cwd: string, name: string, content: string): Promise<string> {
	const target = path.join(cwd, "output", name);
	await writeAtomic(target, content);
	return path.relative(cwd, target).split(path.sep).join("/");
}
