/**
 * 核心业务不变量。这些是插件的存在理由，破一条插件就失去价值。
 *
 * 重点在交付判定那一组：一个会在缺证据时说 Clean 的系统，比没有这套流程更危险——
 * 它给了一个虚假的质量信号。
 */

import { mergeVerdicts } from "../src/critic.ts";
import { judgeDelivery } from "../src/deliver.ts";
import { fingerprintFailure } from "../src/lessons.ts";
import { blockStep, buildPlan, nextStep, readySteps } from "../src/plan.ts";
import { resolveCritics, resolveTeam } from "../src/route.ts";
import type { Plan, PlanStep, ReviewReport, VerifyReport } from "../src/types.ts";
import { Harness } from "./harness.ts";

function step(over: Partial<PlanStep> & { id: string }): PlanStep {
	return {
		title: over.id,
		owner: "backend-engineer",
		kind: "build",
		dependsOn: [],
		inputs: [],
		outputs: [],
		acceptance: "build-test",
		risks: [],
		status: "pending",
		fixAttempts: 0,
		...over,
	} as PlanStep;
}

function plan(steps: PlanStep[]): Plan {
	return { slug: "t", goal: "g", steps, createdAt: "", updatedAt: "" };
}

function verify(passed: boolean, over: Partial<VerifyReport> = {}): VerifyReport {
	return {
		stepId: "s1",
		acceptance: "build-test",
		passed,
		checks: [{ name: "test", command: "npm test", status: passed ? "pass" : "fail", exitCode: passed ? 0 : 1, output: "" }],
		at: "",
		...over,
	};
}

export function runInvariantChecks(): { passed: number; failed: number } {
	const h = new Harness("业务不变量");

	// --- 计划校验：拒绝那些「看起来像计划、实际无法验收」的结构 ---
	h.expectThrow("拒绝循环依赖", () =>
		buildPlan("t", "g", [
			{ id: "a", title: "A", owner: "architect", dependsOn: ["b"] },
			{ id: "b", title: "B", owner: "architect", dependsOn: ["a"] },
		]),
	);
	h.expectThrow("拒绝无效 owner", () => buildPlan("t", "g", [{ id: "a", title: "A", owner: "不存在的席位" }]));
	h.expectThrow("拒绝重复 id", () =>
		buildPlan("t", "g", [
			{ id: "a", title: "A", owner: "architect" },
			{ id: "a", title: "A2", owner: "architect" },
		]),
	);
	h.expectThrow("拒绝依赖不存在的步骤", () =>
		buildPlan("t", "g", [{ id: "a", title: "A", owner: "architect", dependsOn: ["ghost"] }]),
	);
	h.expectThrow("拒绝 source-present 但无 outputs", () =>
		buildPlan("t", "g", [{ id: "a", title: "A", owner: "architect", acceptance: "source-present" }]),
	);
	h.expectThrow("拒绝空计划", () => buildPlan("t", "g", []));

	// --- 依赖推进：合同先行，前后端才并行 ---
	const p = buildPlan("t", "g", [
		{ id: "contract", title: "定合同", owner: "architect", acceptance: "build-test" },
		{ id: "be", title: "后端", owner: "backend-engineer", dependsOn: ["contract"], acceptance: "build-test" },
		{ id: "fe", title: "前端", owner: "frontend-engineer", dependsOn: ["contract"], acceptance: "build-test" },
	]);
	h.check("初始只有一个就绪步骤", readySteps(p).length, 1);
	h.check("就绪的是合同步骤", readySteps(p)[0]?.id, "contract");
	p.steps[0].status = "done";
	h.check("合同完成后放出两个并行步骤", readySteps(p).length, 2);

	// --- 阻塞沿依赖边级联，独立分支不受牵连 ---
	const p2 = buildPlan("t", "g", [
		{ id: "a", title: "A", owner: "architect", acceptance: "build-test" },
		{ id: "b", title: "B", owner: "backend-engineer", dependsOn: ["a"], acceptance: "build-test" },
		{ id: "c", title: "C", owner: "frontend-engineer", dependsOn: ["b"], acceptance: "build-test" },
		{ id: "indep", title: "独立", owner: "devops-engineer", acceptance: "build-test" },
	]);
	h.check("阻塞沿依赖链级联三步", blockStep(p2, "a", "验收失败").length, 3);
	h.check("独立分支不受影响", p2.steps.find((s) => s.id === "indep")?.status, "pending");

	// --- 单写者：已有 active 步骤时不放出新步骤 ---
	const p3 = buildPlan("t", "g", [
		{ id: "a", title: "A", owner: "architect", acceptance: "build-test" },
		{ id: "b", title: "B", owner: "backend-engineer", acceptance: "build-test" },
	]);
	p3.steps[0].status = "active";
	h.check("有 active 步骤时 nextStep 返回它", nextStep(p3)?.id, "a");

	// --- 交付判定：诚实性底线 ---
	h.check("无任何证据不得判 Clean", judgeDelivery({ route: null, plan: null, verifyReports: [], reviewReports: [] }).status, "Partial");
	h.check(
		"有 blocked 步骤判 Blocked",
		judgeDelivery({ route: null, plan: plan([step({ id: "a", status: "blocked" })]), verifyReports: [], reviewReports: [] }).status,
		"Blocked",
	);
	h.check(
		"验收失败判 Blocked",
		judgeDelivery({ route: null, plan: plan([step({ id: "a", status: "done" })]), verifyReports: [verify(false)], reviewReports: [] }).status,
		"Blocked",
	);
	h.check(
		"有未结算步骤判 Partial",
		judgeDelivery({
			route: null,
			plan: plan([step({ id: "a", status: "done" }), step({ id: "b", status: "pending" })]),
			verifyReports: [verify(true)],
			reviewReports: [],
		}).status,
		"Partial",
	);
	h.check(
		"评审残留 finding 判 Partial",
		judgeDelivery({
			route: null,
			plan: plan([
				step({ id: "a", status: "done", kind: "review", reviewSettled: true, reviewClean: false, residualFindings: ["X 没测试"] }),
			]),
			verifyReports: [verify(true)],
			reviewReports: [],
		}).status,
		"Partial",
	);

	const absentReview: ReviewReport = {
		stepId: "a",
		round: 1,
		verdicts: [{ role: "qa-engineer", accepts: false, blocking: [], advisory: [], evidence: [], absent: true, absentReason: "超时" }],
		mergedBlocking: [],
		clean: false,
		at: "",
	};
	h.check(
		"有缺席评审席判 Partial",
		judgeDelivery({
			route: null,
			plan: plan([step({ id: "a", status: "done" })]),
			verifyReports: [verify(true)],
			reviewReports: [absentReview],
		}).status,
		"Partial",
	);
	h.check(
		"unavailable 检查判 Partial",
		judgeDelivery({
			route: null,
			plan: plan([step({ id: "a", status: "done" })]),
			verifyReports: [verify(true, { checks: [{ name: "contract", status: "unavailable", output: "未配置" }] })],
			reviewReports: [],
		}).status,
		"Partial",
	);
	h.check(
		"全部通过才判 Clean",
		judgeDelivery({ route: null, plan: plan([step({ id: "a", status: "done" })]), verifyReports: [verify(true)], reviewReports: [] }).status,
		"Clean",
	);

	// 真实流程里发现的回归：一个步骤失败后修复重验通过，是有界返工的正常轨迹。
	// 若旧的失败报告继续计入，任何修复过一次的交付都会被永久判成 Blocked。
	h.check(
		"同一步骤重验通过后不再判 Blocked",
		judgeDelivery({
			route: null,
			plan: plan([step({ id: "s1", status: "done" })]),
			verifyReports: [verify(false), verify(true)],
			reviewReports: [],
		}).status,
		"Clean",
	);
	// 但去重只能按步骤收敛，不能把别的步骤的失败一起吞掉。
	h.check(
		"其他步骤的失败验收仍判 Blocked",
		judgeDelivery({
			route: null,
			plan: plan([step({ id: "s1", status: "done" }), step({ id: "s2", status: "done" })]),
			verifyReports: [verify(true), verify(false, { stepId: "s2" })],
			reviewReports: [],
		}).status,
		"Blocked",
	);

	// --- 评审合并：缺席不等于通过 ---
	const merged = mergeVerdicts([
		{ role: "qa-engineer", accepts: true, blocking: [], advisory: [], evidence: [] },
		{ role: "security-engineer", accepts: false, blocking: [], advisory: [], evidence: [], absent: true, absentReason: "定义缺失" },
	]);
	h.check("有缺席席位时 clean 为 false", merged.clean, false);
	h.check("缺席席位被记录", merged.absentSeats.length, 1);

	const merged2 = mergeVerdicts([
		{ role: "qa-engineer", accepts: true, blocking: ["登录失败路径没有测试。"], advisory: [], evidence: [] },
		{ role: "backend-engineer", accepts: true, blocking: ["登录失败路径，没有测试"], advisory: [], evidence: [] },
	]);
	h.check("语义相同的 blocking 被去重", merged2.blocking.length, 1);
	h.check("有 blocking 时 clean 为 false", merged2.clean, false);

	// --- 团队伸缩：小任务不被流程压垮 ---
	h.check("fast 档不召集常驻团队", resolveTeam("greenfield", "fast").length, 0);
	h.check("fast 档不召集评审席", resolveCritics("quality", ["qa-engineer"], "fast").length, 0);
	h.check("standard 档评审席受上限约束", resolveCritics("quality", resolveTeam("greenfield", "standard"), "standard").length <= 3, true);
	h.check("bugfix 无常驻团队", resolveTeam("bugfix", "standard").length, 0);

	// --- 失败指纹：路径、行号、时间戳、pid 都是噪声，不能进指纹 ---
	const f1 = fingerprintFailure("build-test", "E:\\proj\\src\\auth.ts:42:11 - error TS2345: bad arg at 2026-08-20T10:11:12.345Z (pid 4821)");
	const f2 = fingerprintFailure("build-test", "/home/ci/b-7f3a91c/src/auth.ts:57:3 - error TS2345: bad arg at 2026-08-21T02:00:00.001Z (pid 913)");
	h.check("同类失败指纹稳定", f1, f2);
	h.check("不同错误码指纹不同", f1 !== fingerprintFailure("build-test", "E:\\proj\\src\\auth.ts:42:11 - error TS2322: bad arg"), true);

	return h.report();
}
