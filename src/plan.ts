/**
 * 计划 DAG 的构造、校验与状态推进。
 *
 * 计划是依赖合同，不是待办装饰：每一步都必须有唯一负责席位、明确产出和机械
 * 验收，否则失败时无法定位到具体节点。本文件的校验会在计划落盘前拒绝那些
 * 「看起来像计划、实际上无法验收」的结构。
 */

import type { Acceptance, Plan, PlanStep, Seat, StepStatus } from "./types.ts";
import { ACCEPTANCE_VALUES, ALL_SEATS } from "./types.ts";

export interface DraftStep {
	id: string;
	title: string;
	owner: string;
	kind?: string;
	dependsOn?: string[];
	inputs?: string[];
	outputs?: string[];
	acceptance?: string;
	risks?: string[];
}

export class PlanValidationError extends Error {}

/**
 * 把模型给出的草稿转成受校验的计划。
 *
 * 这里宁可抛错也不做静默修正：一个 owner 拼错的步骤如果被默默改成别的席位，
 * 后面的评审会召集错误的人，而失败原因将无从追溯。
 */
export function buildPlan(slug: string, goal: string, drafts: DraftStep[]): Plan {
	if (drafts.length === 0) {
		throw new PlanValidationError("计划至少需要一个步骤");
	}

	const ids = new Set<string>();
	const steps: PlanStep[] = drafts.map((draft) => {
		const id = draft.id?.trim();
		if (!id) throw new PlanValidationError("每个步骤都需要一个稳定 id");
		if (ids.has(id)) throw new PlanValidationError(`步骤 id 重复：${id}`);
		ids.add(id);

		if (!draft.title?.trim()) {
			throw new PlanValidationError(`步骤 ${id} 缺少可验证的标题`);
		}

		const owner = draft.owner as Seat;
		if (!ALL_SEATS.includes(owner)) {
			throw new PlanValidationError(`步骤 ${id} 的 owner 无效：${draft.owner}（可选：${ALL_SEATS.join(", ")}）`);
		}

		const kind = draft.kind === "review" ? "review" : "build";
		const acceptance = normalizeAcceptance(draft.acceptance, kind, id);
		const outputs = draft.outputs?.filter((o) => o.trim()) ?? [];

		// source-present 地板要靠 outputs 才能检查。没有承诺产出的 build 步骤
		// 无法机械验收，等于把「完成」重新交还给模型自述。
		if (kind === "build" && acceptance === "source-present" && outputs.length === 0) {
			throw new PlanValidationError(`步骤 ${id} 使用 source-present 验收，但没有声明 outputs`);
		}

		return {
			id,
			title: draft.title.trim(),
			owner,
			kind,
			dependsOn: draft.dependsOn?.filter((d) => d.trim()) ?? [],
			inputs: draft.inputs?.filter((i) => i.trim()) ?? [],
			outputs,
			acceptance,
			risks: draft.risks?.filter((r) => r.trim()) ?? [],
			status: "pending" as StepStatus,
			fixAttempts: 0,
		};
	});

	assertDependenciesResolvable(steps);

	const now = new Date().toISOString();
	return { slug, goal, steps, createdAt: now, updatedAt: now };
}

function normalizeAcceptance(value: string | undefined, kind: string, stepId: string): Acceptance {
	if (!value) return kind === "review" ? "review-clean" : "source-present";
	if (!ACCEPTANCE_VALUES.includes(value as Acceptance)) {
		throw new PlanValidationError(`步骤 ${stepId} 的 acceptance 无效：${value}（可选：${ACCEPTANCE_VALUES.join(", ")}）`);
	}
	return value as Acceptance;
}

/** 依赖必须指向已知步骤，且整体无环 —— 有环的计划永远没有 ready 节点。 */
function assertDependenciesResolvable(steps: PlanStep[]): void {
	const byId = new Map(steps.map((s) => [s.id, s]));

	for (const step of steps) {
		for (const dep of step.dependsOn) {
			if (!byId.has(dep)) {
				throw new PlanValidationError(`步骤 ${step.id} 依赖了不存在的步骤：${dep}`);
			}
			if (dep === step.id) {
				throw new PlanValidationError(`步骤 ${step.id} 依赖了自身`);
			}
		}
	}

	// 迭代剥离入度为 0 的节点；剥不完说明剩下的构成环。
	const remaining = new Map(steps.map((s) => [s.id, new Set(s.dependsOn)]));
	let progressed = true;
	while (remaining.size > 0 && progressed) {
		progressed = false;
		for (const [id, deps] of remaining) {
			if (deps.size === 0) {
				remaining.delete(id);
				for (const other of remaining.values()) other.delete(id);
				progressed = true;
			}
		}
	}

	if (remaining.size > 0) {
		throw new PlanValidationError(`计划存在循环依赖：${[...remaining.keys()].join(" -> ")}`);
	}
}

export function findStep(plan: Plan, stepId: string): PlanStep {
	const step = plan.steps.find((s) => s.id === stepId);
	if (!step) throw new PlanValidationError(`未知步骤：${stepId}`);
	return step;
}

/**
 * 所有依赖已 done 的待办步骤。
 *
 * 返回列表而不是单个步骤：调用方需要知道有多少并行可能，才能判断
 * 「哪些能并行评审」和「写节点仍要串行」。
 */
export function readySteps(plan: Plan): PlanStep[] {
	const statusById = new Map(plan.steps.map((s) => [s.id, s.status]));
	return plan.steps.filter(
		(step) => step.status === "pending" && step.dependsOn.every((dep) => statusById.get(dep) === "done"),
	);
}

/**
 * 下一个应当执行的步骤。
 *
 * 已有 active 步骤时直接返回它 —— 单写者宪法要求同一时刻只有一个写者，
 * 不能在上一步还没结算时就把下一步交出去。
 */
export function nextStep(plan: Plan): PlanStep | null {
	const active = plan.steps.find((s) => s.status === "active");
	if (active) return active;
	return readySteps(plan)[0] ?? null;
}

/**
 * 把一个步骤标记为 blocked，并级联到所有下游依赖。
 *
 * 级联是必要的：依赖一个失败节点的步骤无法真实完成，但独立分支应当继续，
 * 所以只沿依赖边传播，不整盘作废。
 */
export function blockStep(plan: Plan, stepId: string, reason: string): PlanStep[] {
	const affected: PlanStep[] = [];
	const queue = [stepId];
	const seen = new Set<string>();

	while (queue.length > 0) {
		const current = queue.shift() as string;
		if (seen.has(current)) continue;
		seen.add(current);

		const step = plan.steps.find((s) => s.id === current);
		if (!step || step.status === "done") continue;

		step.status = "blocked";
		step.blockedReason = current === stepId ? reason : `上游步骤 ${stepId} 被阻塞`;
		affected.push(step);

		for (const downstream of plan.steps) {
			if (downstream.dependsOn.includes(current)) queue.push(downstream.id);
		}
	}

	return affected;
}

export interface PlanProgress {
	total: number;
	done: number;
	blocked: number;
	active: number;
	pending: number;
	/** 存在 blocked 步骤时为 false —— 交付语言不能把部分完成说成完成。 */
	allDone: boolean;
}

export function planProgress(plan: Plan): PlanProgress {
	const count = (status: StepStatus) => plan.steps.filter((s) => s.status === status).length;
	const done = count("done");
	const blocked = count("blocked");
	return {
		total: plan.steps.length,
		done,
		blocked,
		active: count("active"),
		pending: count("pending"),
		allDone: done === plan.steps.length,
	};
}

/** 所有 review 步骤结算后残留的 finding。这些必须传递到最终 QC，不能随 done 消失。 */
export function residualFindings(plan: Plan): string[] {
	return plan.steps.flatMap((s) => s.residualFindings ?? []);
}

/**
 * 校验一批步骤能否并行派发。
 *
 * 并行的前提是它们真的互不依赖。这三条缺一不可，否则「隔离」只是把冲突从执行期
 * 推迟到合并期爆发，而那时更难定位是谁基于什么假设改的：
 *
 * 1. 都是就绪的 build 步骤（评审有自己的有界协议，不走这条路）；
 * 2. 批次内部没有互相依赖，且各自的外部依赖都已 done；
 * 3. 产出不重叠 —— 两个子代理即使在各自 worktree 里写同一个文件，合并时仍会冲突。
 */
export function validateParallelDispatch(plan: Plan, stepIds: string[]): { ok: true; steps: PlanStep[] } | { ok: false; reason: string } {
	if (stepIds.length < 2) {
		return { ok: false, reason: "并行派发至少需要两个步骤；单个步骤用 dev_plan start 串行执行即可" };
	}

	let steps: PlanStep[];
	try {
		steps = stepIds.map((id) => findStep(plan, id));
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}

	const doneIds = new Set(plan.steps.filter((s) => s.status === "done").map((s) => s.id));
	const selected = new Set(steps.map((s) => s.id));

	for (const step of steps) {
		if (step.kind !== "build") return { ok: false, reason: `步骤 ${step.id} 不是 build 步骤，评审请用 dev_review` };
		if (step.status !== "pending") {
			return { ok: false, reason: `步骤 ${step.id} 当前状态为 ${step.status}，只有 pending 步骤可以派发` };
		}

		const unmet = step.dependsOn.filter((dep) => !doneIds.has(dep));
		if (unmet.length > 0) return { ok: false, reason: `步骤 ${step.id} 的依赖尚未完成：${unmet.join(", ")}` };

		const internal = step.dependsOn.filter((dep) => selected.has(dep));
		if (internal.length > 0) {
			return { ok: false, reason: `步骤 ${step.id} 依赖同批次的 ${internal.join(", ")}，存在依赖关系的步骤不能并行` };
		}
	}

	const owner = new Map<string, string>();
	for (const step of steps) {
		for (const output of step.outputs) {
			const prior = owner.get(output);
			if (prior) return { ok: false, reason: `步骤 ${step.id} 与 ${prior} 都声明产出 ${output}，产出重叠的步骤不能并行` };
			owner.set(output, step.id);
		}
	}

	return { ok: true, steps };
}

/** 渲染成给模型看的 Markdown 摘要。 */
export function renderPlanMarkdown(plan: Plan): string {
	const rows = plan.steps.map((s) => {
		const deps = s.dependsOn.length > 0 ? s.dependsOn.join(",") : "-";
		const note = s.blockedReason ? ` — ${s.blockedReason}` : "";
		return `| ${s.id} | ${s.title} | ${s.owner} | ${s.kind} | ${deps} | ${s.acceptance} | ${s.status}${note} |`;
	});

	return [
		`# 计划：${plan.goal}`,
		"",
		"| id | 步骤 | 负责席位 | 类型 | 依赖 | 验收 | 状态 |",
		"|---|---|---|---|---|---|---|",
		...rows,
	].join("\n");
}
