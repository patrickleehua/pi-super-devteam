/**
 * 交付判定与交付说明。
 *
 * 这是整个插件的诚实性底线所在：`Clean / Partial / Blocked` 是交付质量判断，不是
 * 进程退出状态。循环正常结束、review 步骤标了 done、三份文档和 proof-pack 都已生成，
 * 没有任何一项能单独证明 Clean —— 它们只证明「交付阶段被执行过」。
 *
 * 因此 judgeDelivery 只读证据（步骤状态、验收报告、评审裁决），不读模型的自述，
 * 也不接受任何「我觉得已经完成了」的输入通道。没有证据时它给 Partial 而不是 Clean：
 * 缺少证据是未知，不是通过。
 */

import { planProgress, residualFindings } from "./plan.ts";
import type { DeliveryStatus, Plan, PlanStep, ReviewReport, RoutePlan, VerifyReport } from "./types.ts";

export interface DeliveryInput {
	route: RoutePlan | null;
	plan: Plan | null;
	/** 本次目标涉及的所有验收报告 */
	verifyReports: VerifyReport[];
	/** 本次目标涉及的所有评审报告 */
	reviewReports: ReviewReport[];
	/** 主会话声明的改动文件 */
	changedFiles?: string[];
	/** 全局 QC 是否已耗尽修复预算 */
	qcBudgetExhausted?: boolean;
}

export interface DeliveryJudgement {
	status: DeliveryStatus;
	/** 判定理由，每条都要指向具体证据 */
	reasons: string[];
	/** 明确未被验证的项，必须在交付说明里如实披露 */
	unverified: string[];
}

/**
 * 判定交付状态。这是纯确定性函数：不看模型的自述，只看证据。
 */
export function judgeDelivery(input: DeliveryInput): DeliveryJudgement {
	const blocking: string[] = [];
	const partial: string[] = [];
	const unverified: string[] = [];

	const steps = input.plan?.steps ?? [];
	// 同一步骤只认最后一次验收：修复后重验通过的步骤不该被旧的失败报告继续拖住。
	const verifies = latestVerifyPerStep(input.verifyReports);

	// —— Blocked 面：有步骤被阻塞，或有验收真的失败了。
	for (const step of steps.filter((s) => s.status === "blocked")) {
		blocking.push(`步骤 ${step.id}（${step.title}）为 blocked：${step.blockedReason ?? "未记录原因"}`);
	}

	for (const report of verifies.filter((r) => !r.passed)) {
		const failed = report.checks
			.filter((c) => c.status === "fail")
			.map((c) => (c.command ? `\`${c.command}\` exit=${c.exitCode ?? "?"}` : c.name));
		blocking.push(
			`步骤 ${report.stepId} 的 ${report.acceptance} 验收未通过：${failed.length > 0 ? failed.join("；") : "没有任何检查通过"}`,
		);
	}

	// —— Partial 面：还没结算的工作、已知但未清零的问题、以及没被验证到的面。
	const open = steps.filter((s) => s.status === "pending" || s.status === "active");
	if (open.length > 0) {
		partial.push(`仍有 ${open.length} 个步骤未结算：${open.map((s) => `${s.id}(${s.status})`).join("、")}`);
	}

	const residual = input.plan ? residualFindings(input.plan) : [];
	for (const finding of residual) {
		// 残留 finding 是评审「结算」而非「通过」的直接后果，必须原样传到用户面前。
		partial.push(`评审结算后仍有残留 finding：${finding}`);
	}

	const latestReviews = latestRoundPerStep(input.reviewReports);
	for (const report of latestReviews) {
		for (const verdict of report.verdicts.filter((v) => v.absent)) {
			// 缺席 ≠ 通过。JSON 无法解析的 critic 不阻塞团队，但它的评审面确实没被覆盖。
			partial.push(`步骤 ${report.stepId} 第 ${report.round} 轮评审缺席席位：${verdict.role}`);
			unverified.push(
				`${verdict.role} 的评审视角（步骤 ${report.stepId}，${verdict.absentReason ?? "未返回可解析裁决"}）`,
			);
		}
		for (const item of report.mergedBlocking) {
			partial.push(`步骤 ${report.stepId} 最新一轮评审仍有 blocking：${item}`);
		}
	}

	for (const report of verifies) {
		for (const check of report.checks) {
			if (check.status === "unavailable") {
				partial.push(`步骤 ${report.stepId} 的 ${check.name} 检查无法执行：${check.detail ?? check.output}`);
				unverified.push(`${report.stepId} / ${check.name}：unavailable —— ${check.detail ?? check.output}`);
			} else if (check.status === "skipped") {
				// skipped 通常是「本项目没有这个命令」这类不适用情形，不足以把交付降级；
				// 但它同样没有被验证过，必须披露，否则 N/A 会被读成通过。
				unverified.push(`${report.stepId} / ${check.name}：skipped —— ${check.output || "不适用"}`);
			}
		}
	}

	for (const step of steps.filter((s) => s.acceptance === "turn-settled" && s.status === "done")) {
		unverified.push(`步骤 ${step.id}：验收为 turn-settled，仅表示本回合已结算，没有机械证据`);
	}

	const hasFindings = residual.length > 0 || latestReviews.some((r) => r.mergedBlocking.length > 0);
	if (input.qcBudgetExhausted && hasFindings) {
		partial.push("全局 QC 修复预算已耗尽但 finding 未清零：循环结束不等于问题已解决");
	}

	// —— 证据地板：没有计划、没有验收报告，或所有验收都只是 turn-settled/skipped 时，
	// 我们对这次交付一无所知。一无所知的默认值是 Partial，不是 Clean。
	if (steps.length === 0 && verifies.length === 0) {
		partial.push("缺少可验证证据：既没有计划步骤，也没有任何验收报告");
	} else if (steps.length === 0) {
		partial.push("缺少可验证证据：没有计划步骤，无法核对承诺范围是否全部落地");
	} else if (verifies.length === 0) {
		partial.push("缺少可验证证据：没有任何验收报告，done 只有模型自述支撑");
	} else if (!hasMechanicalEvidence(verifies)) {
		partial.push("缺少机械证据：所有验收检查都是 turn-settled / skipped，没有一条落到真实文件或真实退出码上");
	}

	const status: DeliveryStatus = blocking.length > 0 ? "Blocked" : partial.length > 0 ? "Partial" : "Clean";
	const reasons =
		status === "Clean" ? cleanReasons(steps, verifies, latestReviews) : dedupe([...blocking, ...partial]);

	return { status, reasons, unverified: dedupe(unverified) };
}

/** Clean 也要给出证据，而不是一句「一切正常」—— 用户应当能逐条复核为什么它是 Clean。 */
function cleanReasons(steps: PlanStep[], verifyReports: VerifyReport[], latestReviews: ReviewReport[]): string[] {
	const reasons = [
		`${steps.length} 个计划步骤全部 done，无 blocked、无未结算步骤`,
		`${verifyReports.length} 份验收报告全部 passed，且含真实的机械检查`,
		"无残留 finding",
	];
	if (latestReviews.length > 0) {
		const seats = latestReviews.reduce((n, r) => n + r.verdicts.length, 0);
		reasons.push(`${latestReviews.length} 个评审步骤共 ${seats} 席全部返回可解析裁决，无缺席`);
	}
	return reasons;
}

/** 至少有一条落在真实文件或真实退出码上的通过检查。turn-settled 是自述，不算。 */
function hasMechanicalEvidence(reports: VerifyReport[]): boolean {
	return reports.some((r) => r.checks.some((c) => c.status === "pass" && c.name !== "turn-settled"));
}

/**
 * 每个步骤只取轮次最高的评审报告。
 *
 * 首评的 blocking 若已在复评中消失，就不该继续把交付拉成 Partial；反过来，复评仍在的
 * blocking 必须原样计入。用最新轮次代表该步骤的结算状态，是唯一不会两头失真的取法。
 */
function latestRoundPerStep(reports: ReviewReport[]): ReviewReport[] {
	const byStep = new Map<string, ReviewReport>();
	for (const report of reports) {
		const prior = byStep.get(report.stepId);
		if (!prior || report.round > prior.round) byStep.set(report.stepId, report);
	}
	return [...byStep.values()];
}

/**
 * 同一步骤只保留最后一次验收结果，理由与 latestRoundPerStep 相同。
 *
 * 一个步骤失败后经修复重验通过，是有界返工的正常轨迹，不是交付缺陷。若把
 * 已被推翻的那份失败报告继续计入，任何修复过一次的交付都会被永久判成
 * Blocked —— 那等于惩罚「修好了」这件事，也会让 Blocked 这个信号失去意义。
 *
 * 依赖数组顺序而非时间戳：调用方按验收发生顺序追加，而 VerifyReport.at 在
 * 同秒内可能并列，排序反而不稳。
 */
function latestVerifyPerStep(reports: VerifyReport[]): VerifyReport[] {
	const byStep = new Map<string, VerifyReport>();
	for (const report of reports) byStep.set(report.stepId, report);
	return [...byStep.values()];
}

function dedupe(items: string[]): string[] {
	return [...new Set(items.filter((i) => i.trim()))];
}

/** 渲染最终交付说明（Markdown），格式见 UmaDev 运行手册 15.4 节 */
export function renderDelivery(input: DeliveryInput, judgement: DeliveryJudgement): string {
	return [
		"# Delivery",
		"",
		`状态：${judgement.status}`,
		...judgement.reasons.map((r) => `- ${r}`),
		"",
		"## 交付范围",
		...scopeLines(input),
		"",
		"## 关键文件",
		...fileLines(input),
		"",
		"## 验证",
		...verificationLines(input),
		"",
		"## 未完成或风险",
		...riskLines(input, judgement),
		"",
		"## 证据",
		...evidenceLines(input),
		"",
		"## 恢复/继续",
		...resumeLines(input),
	].join("\n");
}

function scopeLines(input: DeliveryInput): string[] {
	const lines: string[] = [];
	const goal = input.plan?.goal?.trim() || input.route?.requirement?.trim();
	lines.push(goal ? `- 目标：${goal}` : "- 目标：未记录（没有路由，也没有计划）");

	if (input.route) {
		lines.push(`- 路由：class=${input.route.class} · kind=${input.route.kind} · depth=${input.route.depth}`);
	}

	if (input.plan) {
		const progress = planProgress(input.plan);
		lines.push(
			`- 计划 ${input.plan.slug}：${progress.done}/${progress.total} done · ${progress.blocked} blocked · ${progress.active + progress.pending} 未结算`,
		);
		for (const step of input.plan.steps.filter((s) => s.status === "done")) {
			lines.push(`  - [done] ${step.id} ${step.title}（${step.owner}，验收 ${step.acceptance}）`);
		}
	} else {
		lines.push("- 无计划：本次没有可恢复的步骤记录");
	}

	return lines;
}

function fileLines(input: DeliveryInput): string[] {
	const changed = input.changedFiles?.filter((f) => f.trim()) ?? [];
	if (changed.length > 0) {
		return changed.map((f) => `- ${f}（主会话声明的改动）`);
	}

	// 退回到计划承诺的产出，但必须标注它只是承诺 —— 这里没有做 diff 核实。
	const promised = (input.plan?.steps ?? []).filter((s) => s.status === "done").flatMap((s) => s.outputs);
	if (promised.length > 0) {
		return [...new Set(promised)].map((f) => `- ${f}（计划承诺产出，已过 source-present，未做 diff 核实）`);
	}

	return ["- 未声明改动文件 —— 实际落地范围 not verified"];
}

function verificationLines(input: DeliveryInput): string[] {
	const lines: string[] = [];

	// 与判定口径保持一致：只列每个步骤最后一次验收，否则报告会把已被复验推翻的
	// 失败继续摆出来，读者无法分辨哪一条才是当前事实。
	for (const report of latestVerifyPerStep(input.verifyReports)) {
		for (const check of report.checks) {
			const command = check.command ? `\`${check.command}\`` : check.name;
			const code = check.exitCode !== undefined ? ` exit=${check.exitCode}` : "";
			lines.push(`- [${report.stepId}] ${command} → ${check.status}${code}`);
		}
	}
	if (lines.length === 0) lines.push("- 没有执行过任何验收检查 —— not verified");

	lines.push(`- 合同：${contractLine(input)}`);
	lines.push(`- 治理/安全：${governanceLine(input)}`);
	lines.push(`- 运行：${runtimeLine(input)}`);
	lines.push(`- 部署：${deployLine(input)}`);
	return lines;
}

function contractLine(input: DeliveryInput): string {
	const checks = allChecks(input).filter((c) => c.check.name === "contract");
	if (checks.length > 0) {
		return checks.map((c) => `${c.check.status}（${c.stepId}${c.check.command ? `：\`${c.check.command}\`` : ""}）`).join("；");
	}

	// 只有在本次表面根本不含前后端接口时才敢写 N/A，否则必须写 not verified。
	const hasSurface =
		input.route !== null && ["greenfield", "frontend_only", "backend_only"].includes(input.route.kind);
	const declared = (input.plan?.steps ?? []).some((s) => s.acceptance === "contract");
	return hasSurface || declared
		? "not verified —— 本次涉及接口表面但未执行前后端合同一致性检查"
		: "N/A —— 本次改动不涉及前后端接口合同";
}

function governanceLine(input: DeliveryInput): string {
	const security = latestRoundPerStep(input.reviewReports).flatMap((r) =>
		r.verdicts.filter((v) => v.role === "security-engineer").map((v) => ({ stepId: r.stepId, verdict: v })),
	);
	if (security.length === 0) return "not verified —— 未执行治理 / 安全扫描，也没有安全席评审";

	return security
		.map(({ stepId, verdict }) => {
			if (verdict.absent) return `${stepId}：安全席缺席，not verified`;
			if (verdict.blocking.length > 0) return `${stepId}：安全席 ${verdict.blocking.length} 项 blocking 未清零`;
			return `${stepId}：安全席无 blocking（仅评审意见，未替代自动化扫描）`;
		})
		.join("；");
}

function runtimeLine(input: DeliveryInput): string {
	const runtime = allChecks(input).filter((c) => /runtime|e2e|smoke|serve|start/i.test(c.check.name));
	if (runtime.length === 0) return "not verified —— 未启动服务做真实运行探测";
	return runtime.map((c) => `${c.check.name}=${c.check.status}（${c.stepId}）`).join("；");
}

function deployLine(input: DeliveryInput): string {
	const deploy = allChecks(input).filter((c) => /deploy|publish|release/i.test(c.check.name));
	if (deploy.length === 0) return "not deployed —— 未获部署授权，也未执行任何部署动作";
	return deploy.map((c) => `${c.check.name}=${c.check.status}（${c.stepId}）`).join("；");
}

function allChecks(input: DeliveryInput): Array<{ stepId: string; check: VerifyReport["checks"][number] }> {
	return latestVerifyPerStep(input.verifyReports).flatMap((r) => r.checks.map((check) => ({ stepId: r.stepId, check })));
}

function riskLines(input: DeliveryInput, judgement: DeliveryJudgement): string[] {
	const lines: string[] = [];

	if (judgement.status === "Clean") {
		lines.push("- 无已知阻塞项与残留 finding");
	} else {
		lines.push(...judgement.reasons.map((r) => `- ${r}`));
	}

	if (input.qcBudgetExhausted) {
		lines.push("- 全局 QC 修复预算已耗尽：后续问题需要新的目标或用户决策，不会在本轮继续自动修复");
	}

	for (const item of judgement.unverified) {
		lines.push(`- 未验证：${item}`);
	}

	return lines;
}

function evidenceLines(input: DeliveryInput): string[] {
	const lines: string[] = [];
	if (input.plan) lines.push("- `.pi/dev/plan.json`：计划 DAG 与每步状态（可恢复）");
	if (input.route) lines.push("- `.pi/dev/route.json`：本次路由定级与理由");
	lines.push("- `.pi/dev/ledger.jsonl`：append-only 审计账本（路由 / 验收 / 评审 / 确认门 / 交付）");
	const last = input.verifyReports.at(-1);
	if (last) {
		lines.push(`- 验收报告 ${input.verifyReports.length} 份，最近一次 ${last.stepId} @ ${last.at}`);
		lines.push("- `.pi/dev/evidence/`：命令完整输出（报告中的 output 已截断）");
	}
	if (input.reviewReports.length > 0) {
		lines.push(`- 评审报告 ${input.reviewReports.length} 份，含各席位 accepts / blocking / advisory / evidence 原文`);
	}
	lines.push("- `.pi/dev/blackboard.md`：当前黑板（合同、实际状态、finding、待确认项）");
	return lines;
}

function resumeLines(input: DeliveryInput): string[] {
	const steps = input.plan?.steps ?? [];
	const blocked = steps.filter((s) => s.status === "blocked");
	const open = steps.filter((s) => s.status === "active" || s.status === "pending");
	const lines: string[] = [];

	for (const step of blocked) {
		lines.push(`- 先解除 ${step.id}（${step.blockedReason ?? "原因未记录"}），解除后重跑 dev_verify ${step.id}`);
	}
	const next = open[0];
	if (next) {
		lines.push(`- 下一步：${next.id} ${next.title}（席位 ${next.owner}，验收 ${next.acceptance}）`);
	}
	const residual = input.plan ? residualFindings(input.plan) : [];
	if (residual.length > 0) {
		lines.push(`- 残留 finding ${residual.length} 项需要新目标处理，处理后重跑 dev_verify / dev_review`);
	}
	if (lines.length === 0) {
		lines.push(
			steps.length > 0
				? "- 计划已全部结算；继续新目标请先调用 dev_route 重新定级，不要沿用本次路由"
				: "- 本次没有计划状态可恢复；若要继续，先调用 dev_route 定级再 dev_plan 建计划",
		);
	}
	return lines;
}
