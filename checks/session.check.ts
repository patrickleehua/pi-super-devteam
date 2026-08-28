/** Session scope、checkpoint 和 legacy 迁移的纯存储回归检查。 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { buildPlan } from "../src/plan.ts";
import { acquireWriteLock, currentWriteLock, releaseWriteLock } from "../src/guard.ts";
import { appendCheckpoint, latestCheckpoint, migrateLegacyState, patchState, readPlan, readRoute, readState, restoreCheckpoint, sessionScope, writePlan, writeRoute } from "../src/store.ts";
import type { DevSessionCheckpoint, RoutePlan } from "../src/types.ts";
import { Harness } from "./harness.ts";

function route(requirement: string): RoutePlan {
	return {
		requirement,
		class: "build",
		kind: "bugfix",
		depth: "standard",
		team: [],
		rationale: "test",
		clarifications: [],
		createdAt: new Date().toISOString(),
	};
}

function checkpoint(sessionId: string, requirement: string, revision: number): DevSessionCheckpoint {
	return {
		schemaVersion: 1,
		revision,
		sessionId,
		route: route(requirement),
		plan: null,
		qcFixRounds: revision,
		blackboard: `# ${requirement}`,
		verifyReports: [],
		reviewReports: [],
	};
}

export async function runSessionChecks(): Promise<{ passed: number; failed: number }> {
	const h = new Harness("会话状态");
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-super-devteam-session-check-"));
	try {
		const a = sessionScope(cwd, "session-a");
		const b = sessionScope(cwd, "session-b");
		await writeRoute(a, route("来自 A"));
		await writeRoute(b, route("来自 B"));
		await patchState(a, { qcFixRounds: 3 });
		await patchState(b, { qcFixRounds: 7 });
		h.check("同一 cwd 的 session route 隔离", (await readRoute(a))?.requirement, "来自 A");
		h.check("B 不读取 A 的 route", (await readRoute(b))?.requirement, "来自 B");
		h.check("同一 cwd 的 session counter 隔离", (await readState(a)).qcFixRounds, 3);
		h.check("B 不读取 A 的 counter", (await readState(b)).qcFixRounds, 7);
		const firstLock = await acquireWriteLock(a, "step-a");
		const secondLock = await acquireWriteLock(b, "step-b");
		h.check("写锁跨 session 互斥", firstLock.ok, true);
		h.check("第二 session 看到锁所有者", secondLock.ok, false);
		if (!secondLock.ok) h.check("锁冲突包含所有者 session", secondLock.heldBySession, "session-a");
		await releaseWriteLock(a, "step-a");
		h.check("释放后 owner 不残留旧锁", await currentWriteLock(a), undefined);

		const active = [
			{ customType: "pi-super-devteam-state-v1", data: checkpoint("parent", "旧分支", 1) },
			{ customType: "pi-super-devteam-state-v1", data: checkpoint("parent", "当前分支", 1) },
		];
		const selected = latestCheckpoint(active);
		h.check("相同 revision 取 active branch 最后一条", selected?.route?.requirement, "当前分支");
		h.check("坏 checkpoint 被忽略", latestCheckpoint([{ customType: "pi-super-devteam-state-v1", data: { schemaVersion: 99 } }]), null);

		const fork = sessionScope(cwd, "fork");
		const forkState = checkpoint("parent", "分叉点目标", 4);
		await restoreCheckpoint(fork, forkState);
		h.check("fork 可从 checkpoint 恢复 route", (await readRoute(fork))?.requirement, "分叉点目标");
		h.check("fork 恢复 checkpoint counter", (await readState(fork)).qcFixRounds, 4);
		await writeRoute(fork, route("fork 自己的目标"));
		h.check("fork 修改不影响 parent scope", (await readRoute(a))?.requirement, "来自 A");

		const noCache = sessionScope(cwd, "imported");
		let appended: unknown;
		await appendCheckpoint(noCache, (_type, data) => {
			appended = data;
		}, { verifyReports: [], reviewReports: [] });
		h.check("没有 workflow 时不产生空 checkpoint", appended, undefined);

		const legacyCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pi-super-devteam-legacy-check-"));
		try {
			const legacyDev = path.join(legacyCwd, ".pi", "dev");
			await fs.mkdir(legacyDev, { recursive: true });
			await fs.writeFile(path.join(legacyDev, "route.json"), JSON.stringify(route("legacy 目标")));
			const eligible = sessionScope(legacyCwd, "eligible");
			const migrated = await migrateLegacyState(eligible, [{ customType: "dev_route" }], true);
			h.check("有证据的旧 session 可迁移", migrated, true);
			h.check("legacy route 被复制而非移动", (await readRoute(eligible))?.requirement, "legacy 目标");
			h.check("新 session 无证据不自动迁移", await migrateLegacyState(sessionScope(legacyCwd, "blank"), [], true), false);
			h.check("legacy 原文件仍保留", await fs.stat(path.join(legacyDev, "route.json")).then(() => true, () => false), true);
		} finally {
			await fs.rm(legacyCwd, { recursive: true, force: true });
		}
	} catch (error) {
		h.fail(`会话检查抛出异常：${error instanceof Error ? error.message : String(error)}`);
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
	return h.report();
}
