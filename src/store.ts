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
import type { DevSessionCheckpoint, DevState, DevWriteLock, LedgerEntry, Lesson, Plan, RoutePlan, SessionStoreScope, ReviewReport, VerifyReport } from "./types.ts";

const STATE_DEFAULTS: DevState = { enabled: true, qcFixRounds: 0 };
const CHECKPOINT_TYPE = "pi-super-devteam-state-v1";
const CHECKPOINT_VERSION = 1 as const;

export type StoreTarget = string | SessionStoreScope;

function isScope(target: StoreTarget): target is SessionStoreScope {
	return typeof target !== "string";
}

export function sessionScope(cwd: string, sessionId: string, sessionFile?: string): SessionStoreScope {
	return { cwd, sessionId, sessionFile };
}

function safeSessionId(sessionId: string): string {
	const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 160);
	return safe || "ephemeral";
}

export function devDir(cwd: string): string {
	return path.join(cwd, CONFIG_DIR_NAME, "dev");
}

export function sessionDevDir(scope: SessionStoreScope): string {
	return path.join(devDir(scope.cwd), "sessions", safeSessionId(scope.sessionId));
}

export function evidenceDir(cwd: string): string {
	return path.join(devDir(cwd), "evidence");
}

function file(cwd: string, name: string): string {
	return path.join(devDir(cwd), name);
}

function targetFile(target: StoreTarget, name: string): string {
	return path.join(isScope(target) ? sessionDevDir(target) : devDir(target), name);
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

export async function readState(target: StoreTarget): Promise<DevState> {
	const sessionState = await readJson<Partial<DevState>>(targetFile(target, "state.json"));
	const cwd = isScope(target) ? target.cwd : target;
	const shared = await readJson<Partial<DevState>>(file(cwd, "preferences.json"));
	const lock = await readJson<DevWriteLock>(file(cwd, "write-lock.json"));
	const { enabled: _legacyEnabled, ...sessionRuntime } = sessionState ?? {};
	delete sessionRuntime.writeLockStepId;
	delete sessionRuntime.writeLockSessionId;
	return {
		...STATE_DEFAULTS,
		...(shared ?? {}),
		...sessionRuntime,
		writeLockStepId: lock?.stepId,
		writeLockSessionId: lock?.sessionId,
	};
}

export async function writeState(target: StoreTarget, state: DevState): Promise<void> {
	const cwd = isScope(target) ? target.cwd : target;
	const sessionTarget = isScope(target) ? targetFile(target, "state.json") : file(cwd, "state.json");
	const sessionState: Partial<DevState> = { qcFixRounds: state.qcFixRounds };
	await writeAtomic(sessionTarget, JSON.stringify(sessionState, null, 2));
	if (state.enabled !== undefined) await writeAtomic(file(cwd, "preferences.json"), JSON.stringify({ enabled: state.enabled }, null, 2));
}

export async function patchState(target: StoreTarget, patch: Partial<DevState>): Promise<DevState> {
	const next = { ...(await readState(target)), ...patch };
	const cwd = isScope(target) ? target.cwd : target;
	if (patch.writeLockStepId !== undefined && isScope(target)) {
		await writeAtomic(file(cwd, "write-lock.json"), JSON.stringify({ sessionId: target.sessionId, stepId: patch.writeLockStepId, acquiredAt: new Date().toISOString() } satisfies DevWriteLock, null, 2));
	} else if (Object.prototype.hasOwnProperty.call(patch, "writeLockStepId") && patch.writeLockStepId === undefined) {
		await fs.rm(file(cwd, "write-lock.json"), { force: true });
	}
	await writeState(target, next);
	return next;
}

export async function readWriteLock(cwd: string): Promise<DevWriteLock | null> {
	return readJson<DevWriteLock>(file(cwd, "write-lock.json"));
}

export async function clearWriteLock(cwd: string, sessionId?: string, stepId?: string): Promise<boolean> {
	const lock = await readWriteLock(cwd);
	if (!lock || (sessionId && lock.sessionId !== sessionId) || (stepId && lock.stepId !== stepId)) return false;
	await fs.rm(file(cwd, "write-lock.json"), { force: true });
	return true;
}

// ---------------------------------------------------------------- route

export async function readRoute(target: StoreTarget): Promise<RoutePlan | null> {
	return readJson<RoutePlan>(targetFile(target, "route.json"));
}

export async function writeRoute(target: StoreTarget, route: RoutePlan): Promise<void> {
	await writeAtomic(targetFile(target, "route.json"), JSON.stringify(route, null, 2));
}

// ---------------------------------------------------------------- plan

export async function readPlan(target: StoreTarget): Promise<Plan | null> {
	return readJson<Plan>(targetFile(target, "plan.json"));
}

export async function writePlan(target: StoreTarget, plan: Plan): Promise<void> {
	plan.updatedAt = new Date().toISOString();
	await writeAtomic(targetFile(target, "plan.json"), JSON.stringify(plan, null, 2));
}

// ---------------------------------------------------------------- blackboard

export async function readBlackboard(target: StoreTarget): Promise<string> {
	try {
		return await fs.readFile(targetFile(target, "blackboard.md"), "utf-8");
	} catch {
		return "";
	}
}

export async function writeBlackboard(target: StoreTarget, content: string): Promise<void> {
	await writeAtomic(targetFile(target, "blackboard.md"), content);
}

// ---------------------------------------------------------------- ledger

/**
 * append-only 审计账本。只追加不改写：finding 修复后写一条新的 resolved 记录，
 * 而不是回头删掉旧记录，否则复盘时无法还原「当时到底看到了什么」。
 */
export async function appendLedger(target: StoreTarget, entry: Omit<LedgerEntry, "at">): Promise<void> {
	const full: LedgerEntry = { at: new Date().toISOString(), ...entry };
	const ledger = targetFile(target, "ledger.jsonl");
	await ensureDir(path.dirname(ledger));
	await fs.appendFile(ledger, `${JSON.stringify(full)}\n`, "utf-8");
}

export async function readLedger(target: StoreTarget, limit = 50): Promise<LedgerEntry[]> {
	try {
		const raw = await fs.readFile(targetFile(target, "ledger.jsonl"), "utf-8");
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
export async function saveEvidence(target: StoreTarget, name: string, content: string): Promise<string> {
	const safe = name.replace(/[^\w.-]+/g, "_");
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const cwd = isScope(target) ? target.cwd : target;
	const evidence = path.join(isScope(target) ? path.join(sessionDevDir(target), "evidence") : evidenceDir(cwd), `${stamp}-${safe}`);
	await writeAtomic(evidence, content);
	return path.relative(cwd, evidence).split(path.sep).join("/");
}

/** 交付产物（PRD、架构、交付说明）落在 output/，与运行期状态分开。 */
export async function writeOutput(cwd: string, name: string, content: string): Promise<string> {
	const target = path.join(cwd, "output", name);
	await writeAtomic(target, content);
	return path.relative(cwd, target).split(path.sep).join("/");
}

// ---------------------------------------------------------------- session checkpoints

export { CHECKPOINT_TYPE };

type CheckpointEntry = { customType?: string; data?: unknown };

function validCheckpoint(data: unknown): data is DevSessionCheckpoint {
	if (!data || typeof data !== "object") return false;
	const value = data as Partial<DevSessionCheckpoint>;
	return value.schemaVersion === CHECKPOINT_VERSION && typeof value.revision === "number" && typeof value.sessionId === "string" && typeof value.qcFixRounds === "number" && Array.isArray(value.verifyReports) && Array.isArray(value.reviewReports);
}

export function latestCheckpoint(entries: readonly unknown[]): DevSessionCheckpoint | null {
	let latest: DevSessionCheckpoint | null = null;
	for (const raw of entries) {
		const entry = raw as CheckpointEntry;
		if (entry.customType !== CHECKPOINT_TYPE || !validCheckpoint(entry.data)) continue;
		// revision 目前由 cache 快照生成；相同 revision 仍按 active branch 的顺序取最后一条。
		if (!latest || entry.data.revision >= latest.revision) latest = entry.data;
	}
	return latest;
}

export async function restoreCheckpoint(target: SessionStoreScope, checkpoint: DevSessionCheckpoint): Promise<void> {
	if (!validCheckpoint(checkpoint)) return;
	if (checkpoint.route) await writeRoute(target, checkpoint.route);
	if (checkpoint.plan) await writePlan(target, structuredClone(checkpoint.plan));
	await writeBlackboard(target, checkpoint.blackboard);
	await patchState(target, { qcFixRounds: checkpoint.qcFixRounds });
}

export async function readCheckpointState(target: SessionStoreScope): Promise<DevSessionCheckpoint | null> {
	const [route, plan, state, blackboard] = await Promise.all([readRoute(target), readPlan(target), readState(target), readBlackboard(target)]);
	if (!route && !plan) return null;
	return {
		schemaVersion: CHECKPOINT_VERSION,
		revision: 0,
		sessionId: target.sessionId,
		route,
		plan,
		qcFixRounds: state.qcFixRounds,
		blackboard,
		verifyReports: (plan?.steps ?? []).map((step) => step.lastVerify).filter((report): report is VerifyReport => Boolean(report)),
		reviewReports: (plan?.steps ?? []).map((step) => step.lastReview).filter((report): report is ReviewReport => Boolean(report)),
	};
}

export async function appendCheckpoint(
	target: SessionStoreScope,
	append: (customType: string, data: DevSessionCheckpoint) => void,
	reports: { verifyReports: VerifyReport[]; reviewReports: ReviewReport[] },
): Promise<DevSessionCheckpoint | null> {
	const snapshot = await readCheckpointState(target);
	if (!snapshot) return null;
	const next: DevSessionCheckpoint = {
		...snapshot,
		revision: snapshot.revision + 1,
		sessionId: target.sessionId,
		verifyReports: reports.verifyReports.slice(-20),
		reviewReports: reports.reviewReports.slice(-20),
	};
	append(CHECKPOINT_TYPE, next);
	return next;
}

// ---------------------------------------------------------------- legacy compatibility

interface LegacyClaim {
	sessionId: string;
	claimedAt: string;
}

async function exists(target: string): Promise<boolean> {
	try {
		await fs.access(target);
		return true;
	} catch {
		return false;
	}
}

function legacyFile(cwd: string, name: string): string {
	return path.join(devDir(cwd), name);
}

async function copyIfExists(source: string, destination: string): Promise<void> {
	if (!(await exists(source))) return;
	await ensureDir(path.dirname(destination));
	await fs.copyFile(source, destination);
}

function hasDevActivity(entries: readonly unknown[]): boolean {
	return entries.some((raw) => {
		const entry = raw as CheckpointEntry;
		try {
			return /dev_(route|plan|verify|review|deliver|note|dispatch|steer)/.test(JSON.stringify(entry));
		} catch {
			return false;
		}
	});
}

/** 自动迁移只接受非 new 且 active branch 有 super-devteam 证据的 session。 */
export async function migrateLegacyState(scope: SessionStoreScope, entries: readonly unknown[], allowAuto: boolean): Promise<boolean> {
	if (!allowAuto || !hasDevActivity(entries)) return false;
	const legacyRoute = legacyFile(scope.cwd, "route.json");
	const legacyPlan = legacyFile(scope.cwd, "plan.json");
	if (!(await exists(legacyRoute)) && !(await exists(legacyPlan))) return false;

	const claimPath = legacyFile(scope.cwd, "legacy-claim.json");
	const claim = await readJson<LegacyClaim>(claimPath);
	if (claim && claim.sessionId !== scope.sessionId) return false;

	await copyIfExists(legacyRoute, targetFile(scope, "route.json"));
	await copyIfExists(legacyPlan, targetFile(scope, "plan.json"));
	await copyIfExists(legacyFile(scope.cwd, "blackboard.md"), targetFile(scope, "blackboard.md"));
	await copyIfExists(legacyFile(scope.cwd, "ledger.jsonl"), targetFile(scope, "ledger.jsonl"));
	const legacyState = await readJson<Partial<DevState>>(legacyFile(scope.cwd, "state.json"));
	if (legacyState?.qcFixRounds !== undefined) await patchState(scope, { qcFixRounds: legacyState.qcFixRounds });
	if (legacyState?.enabled !== undefined) await patchState(scope, { enabled: legacyState.enabled });
	const legacyEvidence = evidenceDir(scope.cwd);
	if (await exists(legacyEvidence)) await fs.cp(legacyEvidence, path.join(sessionDevDir(scope), "evidence"), { recursive: true, force: false });
	await writeAtomic(claimPath, JSON.stringify({ sessionId: scope.sessionId, claimedAt: new Date().toISOString() } satisfies LegacyClaim, null, 2));
	return true;
}

/** 用户显式采用 legacy 状态时不要求 transcript 证据，但仍不覆盖已有 session 状态。 */
export async function adoptLegacyState(scope: SessionStoreScope): Promise<boolean> {
	return migrateLegacyState(scope, [], true) || (await migrateLegacyState(scope, [{ customType: "dev_route" }], true));
}
