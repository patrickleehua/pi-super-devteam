/**
 * 并行派发的回归检查。
 *
 * 重点是 validateParallelDispatch：并行写入一旦放行了本不该并行的步骤，
 * 冲突会推迟到合并期才爆发，那时既难定位也难归因。这些拒绝条件比功能本身更重要。
 *
 * 其次是降级：pi-subagents 是可选依赖，它不在时 RPC 必须超时返回而不是挂起。
 */

import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadSeatAgent } from "../src/critic.ts";
import { buildParallelScript, fleetRequest } from "../src/fleet.ts";
import { buildPlan, validateParallelDispatch } from "../src/plan.ts";
import { ALL_SEATS, type Plan } from "../src/types.ts";
import { Harness } from "./harness.ts";

/** 事件总线替身。传 reply 就立即回复，不传则永不回复，用于覆盖超时路径。 */
function fakePi(reply?: unknown): ExtensionAPI {
	return {
		events: {
			on: (_channel: string, handler: (data: unknown) => void) => {
				if (reply !== undefined) setTimeout(() => handler(reply), 0);
			},
			emit: () => {},
		},
	} as unknown as ExtensionAPI;
}

function dispatchPlan(): Plan {
	return buildPlan("t", "并行测试", [
		{ id: "contract", title: "定合同", owner: "architect", acceptance: "build-test" },
		{ id: "be", title: "后端", owner: "backend-engineer", dependsOn: ["contract"], acceptance: "build-test", outputs: ["src/api/*"] },
		{ id: "fe", title: "前端", owner: "frontend-engineer", dependsOn: ["contract"], acceptance: "build-test", outputs: ["src/ui/*"] },
		{ id: "audit", title: "评审", owner: "security-engineer", kind: "review", dependsOn: ["be"], acceptance: "review-clean" },
	]);
}

export async function runFleetChecks(): Promise<{ passed: number; failed: number }> {
	const h = new Harness("并行派发");

	// ---------- 派发前置校验 ----------
	const plan = dispatchPlan();

	// 依赖未完成时不得放行：contract 还没 done，be/fe 就不该开工。
	const beforeContract = validateParallelDispatch(plan, ["be", "fe"]);
	h.check("依赖未完成时拒绝派发", beforeContract.ok, false);

	plan.steps[0].status = "done";
	const afterContract = validateParallelDispatch(plan, ["be", "fe"]);
	h.check("依赖完成后允许派发", afterContract.ok, true);
	if (afterContract.ok) h.check("返回的步骤数正确", afterContract.steps.length, 2);

	h.check("单个步骤不走并行", validateParallelDispatch(plan, ["be"]).ok, false);
	h.check("未知步骤被拒绝", validateParallelDispatch(plan, ["be", "ghost"]).ok, false);
	h.check("review 步骤不走并行派发", validateParallelDispatch(plan, ["be", "audit"]).ok, false);

	// 批次内部互相依赖：audit 依赖 be，两者并行没有意义也不安全。
	const chained = dispatchPlan();
	chained.steps[0].status = "done";
	chained.steps[1].status = "done";
	const internalDep = buildPlan("t", "g", [
		{ id: "a", title: "A", owner: "architect", acceptance: "build-test" },
		{ id: "b", title: "B", owner: "backend-engineer", dependsOn: ["a"], acceptance: "build-test" },
	]);
	h.check("批次内互相依赖时拒绝", validateParallelDispatch(internalDep, ["a", "b"]).ok, false);

	// 产出重叠：即使各自隔离在 worktree，合并回主干仍会冲突。
	const overlapping = buildPlan("t", "g", [
		{ id: "x", title: "X", owner: "backend-engineer", acceptance: "build-test", outputs: ["src/shared.ts"] },
		{ id: "y", title: "Y", owner: "frontend-engineer", acceptance: "build-test", outputs: ["src/shared.ts"] },
	]);
	const overlapResult = validateParallelDispatch(overlapping, ["x", "y"]);
	h.check("产出重叠时拒绝", overlapResult.ok, false);
	if (!overlapResult.ok) h.check("拒绝理由点名重叠产出", overlapResult.reason.includes("src/shared.ts"), true);

	// 已在执行中的步骤不能重复派发。
	const active = dispatchPlan();
	active.steps[0].status = "done";
	active.steps[1].status = "active";
	h.check("非 pending 步骤被拒绝", validateParallelDispatch(active, ["be", "fe"]).ok, false);

	// ---------- workflowScript 生成 ----------
	const script = buildParallelScript([
		{ key: "be", agent: "backend-engineer", task: '含"双引号"和`反引号`\n还有换行', worktree: true },
		{ key: "fe", agent: "frontend-engineer", task: "普通任务", worktree: false },
	]);

	h.check("脚本调用 runs.all", script.includes("runs.all(["), true);
	h.check("worktree 标志按项传递", script.includes("worktree: true") && script.includes("worktree: false"), true);
	// 任务文本来自用户目标，直接拼进代码会因引号或反引号破坏脚本甚至改变语义。
	h.check("任务文本被安全转义", script.includes('\\"双引号\\"'), true);
	h.check("换行被转义而非裸换行", script.includes("\\n还有换行"), true);
	// pi-subagents 明确拒绝嵌套 async helper：它会让子进程启动在 Bun 下无法被观测。
	h.check("脚本不含嵌套 async 函数", /async\s+function|async\s*\(/.test(script), false);

	// ---------- RPC 降级 ----------
	const began = Date.now();
	const timedOut = await fleetRequest(fakePi(), "ping", {}, 60);
	const elapsed = Date.now() - began;
	h.check("无回复时不挂起而是超时返回", timedOut.success, false);
	h.check("超时在合理时间内返回", elapsed < 2000, true);
	h.check("超时原因可读", timedOut.error?.code, "timeout");

	const ok = await fleetRequest(fakePi({ version: 1, success: true, data: { runId: "r-1" } }), "spawn", {}, 500);
	h.check("正常回复被解析", ok.success, true);
	h.check("回复数据被透传", ok.data?.runId, "r-1");

	const malformed = await fleetRequest(fakePi("不是对象"), "ping", {}, 500);
	h.check("畸形回复不被当作成功", malformed.success, false);

	// ---------- 打包形态：席位定义必须能从包内找到 ----------
	//
	// `pi install` 之后用户项目里没有 .pi/agents/，只查项目级路径会让八席全部
	// 判为「定义缺失」而缺席。那种失败是静默的：流程照走，评审覆盖面却归零。
	const noProjectAgents = path.join(os.tmpdir(), "pi-dev-checks-no-agents");
	for (const seat of ALL_SEATS) {
		const agent = await loadSeatAgent(noProjectAgents, seat);
		h.check(`包内可加载席位 ${seat}`, agent !== null && agent.systemPrompt.trim().length > 0, true);
	}

	// 席位声明的只读工具必须能被解析出来，否则子进程会退回默认工具集。
	const qa = await loadSeatAgent(noProjectAgents, "qa-engineer");
	h.check("席位 tools 被解析", (qa?.tools?.length ?? 0) > 0, true);
	h.check("席位未固定模型（继承主会话）", qa?.model, undefined);

	return h.report();
}
