/**
 * 项目总监固件。
 *
 * pi 自己是「大脑和身体」；本文件生成的是插在它之上的「固件」—— 身份、团队标准、
 * 意图路由、计划、治理、质量门和证据链。固件由 before_agent_start 注入 system prompt。
 *
 * 最核心的设计约束是「按深度伸缩」。把一句「你好」当成项目立项，和把一个真正的
 * 产品目标当成随手补丁，是同一个错误的两面。所以：无路由与只读路由几乎零注入，
 * fast 只给真实性地板，standard / deep 才展开完整总监协议。固件写成给模型的操作
 * 指令，不是给人看的说明书 —— 每多一行都在挤占真正的任务上下文。
 */

import { depthProfile, writesWorkspace } from "./route.ts";
import { planProgress } from "./plan.ts";
import type { Acceptance, Depth, Plan, PlanStep, RoutePlan, Seat } from "./types.ts";

const SEAT_LABEL: Record<Seat, string> = {
	"product-manager": "产品经理",
	architect: "架构师",
	"uiux-designer": "UI/UX 设计师",
	"frontend-engineer": "前端工程师",
	"backend-engineer": "后端工程师",
	"qa-engineer": "QA 工程师",
	"security-engineer": "安全工程师",
	"devops-engineer": "DevOps 工程师",
};

/**
 * 每种验收标准的判定含义。
 *
 * 必须把含义原地展开给模型：只写 `acceptance: review-clean` 时，模型会把它读成
 * 「评审都通过了」，而它实际只表示「有界评审已结算」。语义歧义就是虚假交付的入口。
 */
const ACCEPTANCE_MEANING: Record<Acceptance, string> = {
	"source-present": "承诺的 outputs 必须真实存在且非空",
	"build-test": "项目自己的 build / test / lint / typecheck 必须真实通过",
	contract: "前端调用与后端接口合同必须一致；未配置合同命令时记 unavailable，不是通过",
	"review-clean": "只读评审已结算 —— 注意这不等于 reviewer 都接受了",
	"turn-settled": "最弱地板，没有机械证据；只在确实无法机械验证时使用",
};

export interface FirmwareInput {
	route: RoutePlan | null;
	plan: Plan | null;
	nextStep: PlanStep | null;
	/** 与当前目标相关的历史教训摘要，已由 lessons 模块筛选好 */
	lessonsDigest?: string;
	/** 当前是否持有工作区写锁，以及被谁持有 */
	writeLockStepId?: string;
	/** 评审结算后仍残留的 finding，必须让主会话知道 */
	residualFindings?: string[];
}

/**
 * 生成注入到 system prompt 的总监固件。
 * 无路由时返回「待路由」的最小固件（告诉模型该先调 dev_route）。
 */
export function directorFirmware(input: FirmwareInput): string {
	const route = input.route;
	if (!route) return unroutedFirmware();
	if (!writesWorkspace(route.class)) return readOnlyFirmware(route);
	if (!depthProfile(route.depth).requiresPlan) return fastFirmware(input, route);
	return fullFirmware(input, route);
}

/**
 * 未路由：只留一句提示。
 *
 * 这是整个固件最克制的地方 —— 闲聊不应付出任何流程成本，多说一句都是在诱导模型
 * 给一个问候语建项目。
 */
function unroutedFirmware(): string {
	return [
		"# 项目总监固件",
		"你是本项目的项目总监：拥有范围、计划、状态、确认门和最终交付说明。",
		"若本次请求会修改工作区，先调用 dev_route 定级再动手；只是聊天或讲解就直接回答，不要建计划、不要召集团队。",
	].join("\n");
}

/** chat / explain：只读路径。给出身份和「不许顺手改代码」的边界即可。 */
function readOnlyFirmware(route: RoutePlan): string {
	return [
		"# 项目总监固件",
		`路由：class=${route.class} · kind=${route.kind} · depth=${route.depth} · 只读`,
		"用真实文件路径和真实代码回答，不写工作区，不建计划，不召集评审席。",
		"用户随后要求实现时重新调用 dev_route 定级，不要沿用「只读已完成」的结论。",
	].join("\n");
}

/** fast：quick_edit / debug 的轻量地板。不做重型调度，但真实性和诚实报告不打折。 */
function fastFirmware(input: FirmwareInput, route: RoutePlan): string {
	const lines = [
		"# 项目总监固件",
		`路由：class=${route.class} · kind=${route.kind} · depth=fast${teamSuffix(route)}`,
		"",
		depthProtocol("fast"),
		"",
		"## 报告",
		"- 只列真实改动过的文件和真实跑过的命令；没跑写 not verified，不适用写 N/A，未完成写 partial / blocked。",
		"- 需要给用户交付说明时调用 dev_deliver（状态由证据判定）；踩到坑调用 dev_lesson。",
	];

	if (input.lessonsDigest?.trim()) {
		lines.push("", `## 相关教训\n${input.lessonsDigest.trim()}`);
	}

	return lines.join("\n");
}

/** standard / deep：完整总监协议。 */
function fullFirmware(input: FirmwareInput, route: RoutePlan): string {
	const sections: string[] = [
		[
			"# 项目总监固件",
			"你是本项目的项目总监：拥有范围、计划、状态、确认门和最终交付说明。执行席在主会话中串行落盘，评审席并行只读。",
		].join("\n"),
		routeSection(route),
		depthProtocol(route.depth),
		stepSection(input.plan, input.nextStep),
		lockSection(input.writeLockStepId),
	];

	const residual = input.residualFindings?.filter((f) => f.trim()) ?? [];
	if (residual.length > 0) {
		// 残留 finding 随 review 步骤的 done 一起消失，是最常见的虚假 Clean 来源，
		// 因此它必须一直出现在固件里，直到交付说明如实披露为止。
		sections.push(["## 残留 finding（评审已结算但未清零，必须带进最终交付）", ...residual.map((f) => `- ${f}`)].join("\n"));
	}

	if (input.lessonsDigest?.trim()) {
		sections.push(`## 相关教训\n${input.lessonsDigest.trim()}`);
	}

	sections.push(honestySection(), toolSection());
	return sections.join("\n\n");
}

function routeSection(route: RoutePlan): string {
	const lines = [
		"## 路由",
		`- class=${route.class} · kind=${route.kind} · depth=${route.depth}`,
		`- 团队：${route.team.length > 0 ? route.team.map((s) => SEAT_LABEL[s]).join(" / ") : "（无常驻团队，由主会话定向执行）"}`,
	];

	if (route.rationale.trim()) lines.push(`- 定级理由：${route.rationale.trim()}`);

	const questions = route.clarifications.filter((q) => q.trim());
	if (questions.length > 0) {
		// 澄清项没被回答就推进，等于用假设替用户做了不可逆决策。
		lines.push("- 待澄清（未获答复前不要开始实现）：");
		lines.push(...questions.map((q) => `  - ${q}`));
	}

	return lines.join("\n");
}

function stepSection(plan: Plan | null, step: PlanStep | null): string {
	if (!plan) return "## 当前步骤\n- 还没有计划：先调用 dev_plan 建立可见的计划 DAG，再动手写文件。";

	const progress = planProgress(plan);
	const header = `## 当前步骤（计划 ${plan.slug}：${progress.done}/${progress.total} done${progress.blocked > 0 ? ` · ${progress.blocked} blocked` : ""}）`;

	if (!step) {
		return [
			header,
			progress.blocked > 0
				? "- 没有可推进的步骤，且存在 blocked：不要把它当成完成，调用 dev_deliver 如实结算。"
				: "- 没有待推进的步骤：调用 dev_deliver 结算交付状态。",
		].join("\n");
	}

	const lines = [
		header,
		`- ${step.id} · ${step.title} · 席位=${SEAT_LABEL[step.owner]} · 类型=${step.kind} · 状态=${step.status}`,
	];
	if (step.dependsOn.length > 0 || step.inputs.length > 0) {
		const deps = step.dependsOn.length > 0 ? `依赖 ${step.dependsOn.join(", ")}` : "无依赖";
		const inputs = step.inputs.length > 0 ? ` ｜ 输入 ${step.inputs.join(", ")}` : "";
		lines.push(`- ${deps}${inputs}`);
	}
	if (step.outputs.length > 0) lines.push(`- 承诺产出：${step.outputs.join(", ")}`);
	lines.push(`- 验收 ${step.acceptance}：${ACCEPTANCE_MEANING[step.acceptance]}`);
	if (step.risks.length > 0) lines.push(`- 风险：${step.risks.join("；")}`);
	if (step.fixAttempts > 0) lines.push(`- 已消耗修复轮次：${step.fixAttempts}（超出预算立即标 blocked，不要继续语言层面改写）`);

	return lines.join("\n");
}

function lockSection(writeLockStepId?: string): string {
	return [
		"## 单写者",
		writeLockStepId
			? `- 工作区写锁由步骤 ${writeLockStepId} 持有：只写该步骤 outputs 覆盖的范围，其余文件一律不动。`
			: "- 当前没有写锁：开始写文件前先把对应步骤置为 active，避免两个步骤同时落盘。",
		"- 评审席只读：不得 Write / Edit / Patch / commit，只返回结构化裁决。",
	].join("\n");
}

function honestySection(): string {
	return [
		"## 诚实报告（硬约束）",
		"- Clean / Partial / Blocked 是交付质量判断，不是进程退出状态。",
		"- review 步骤 done 只表示有界评审已结算，不表示 reviewer 都接受了。",
		"- 循环正常结束、文档已生成、proof-pack 已产出，都不能单独证明 Clean。",
		"- 不可验证写 not verified，不适用写 N/A，未完成写 blocked / partial；绝不把 skipped / unavailable 说成通过。",
		"- 业务方向批准 ≠ 工具权限授权：push / PR / deploy / 删除 / 数据库写 / 外部消息一律单独确认。",
	].join("\n");
}

function toolSection(): string {
	return [
		"## 扩展工具",
		"- dev_route：任何会修改工作区的请求，动手前先定级；范围变化时重新路由。",
		"- dev_plan：standard / deep 开工前建计划 DAG，步骤状态变化时同步更新。",
		"- dev_verify：声称完成前必须跑；done 由它判定，不由你的自述判定。",
		"- dev_review：review 步骤召集只读评审席，合并带席位标签的 blocking。",
		"- dev_deliver：结束时生成交付说明，状态由证据推导。",
		"- dev_note：每个步骤结束更新黑板（唯一合并者是你）。",
		"- dev_lesson：失败或复发时沉淀教训与预防动作。",
	].join("\n");
}

function teamSuffix(route: RoutePlan): string {
	if (route.team.length === 0) return "";
	return ` · 团队：${route.team.map((s) => SEAT_LABEL[s]).join(" / ")}`;
}

/** 各深度档位下模型必须遵守的工作协议，directorFirmware 内部会用，也单独导出供命令复用 */
export function depthProtocol(depth: Depth): string {
	const profile = depthProfile(depth);
	const [minSteps, maxSteps] = profile.planSteps;

	if (depth === "fast") {
		return [
			"## 工作协议（fast）",
			"- 不建计划、不召集评审：一个主回合端到端完成，改动保持窄范围且可逆。",
			"- 写入前先读目标文件、邻近约定和相关测试，跟随现有命名与结构。",
			"- 声称完成前调用 dev_verify：source-present 地板 + 最相关的 lint / test。",
			"- 触及鉴权 / 支付 / 迁移 / 公共 API / 多模块 / 生产基础设施时停下，重新 dev_route 升档，不要在 fast 里硬做。",
		].join("\n");
	}

	const common = [
		`- 开工前调用 dev_plan 建 ${minSteps}-${maxSteps} 步计划 DAG：每步唯一负责席位、明确 inputs / outputs、取最强且适用的机械 acceptance。`,
		"- 合同先行：API / 数据合同确定后前后端实现才能并行排布，不允许先写 UI 再倒推接口。",
		"- 按 ready 顺序推进，同一时刻只有一个写步骤；写完立即 dev_verify，通过才标 done，不能先标 done 再补测试。",
		"- 验收失败发定点修复单（具体失败 / 路径 / 预期 / 重验命令），最多 2 次额外修复；仍不过标 blocked 并级联下游，独立分支继续推进。",
		`- review 步骤调用 dev_review 召集只读评审席（最多 ${profile.maxCritics} 席）：首评有 blocking 时最多 1 次主写修复 + 1 次复评，之后结算为 settled，残留 finding 必须带进最终交付。`,
		"- 每个步骤结束用 dev_note 更新黑板：实际落地 / 合同对应 / 验证 / 覆盖 / 已知缺口 / 下一席位需要知道。",
		"- 默认改代码以满足已批准合同；确需改合同时记录原因与受影响的 FR / endpoint / 步骤，并重开对应确认门。",
	];

	if (depth === "standard") {
		return ["## 工作协议（standard）", ...common].join("\n");
	}

	return [
		"## 工作协议（deep）",
		"- 先 research，再并行产出 PRD / Architecture / UIUX 三份合同并交叉校验，过 Docs 确认门后才进入实现。",
		...common,
		"- 每个 FR 至少被一个步骤引用，每个关键 endpoint 至少有实现与测试步骤；风险要落到具体步骤或验收，不写成一句「注意安全」。",
		"- 质量面必须覆盖：build / test / lint / typecheck、前后端合同、治理与安全扫描、runtime 真实探测；bugfix 必须有能在旧代码上失败的复现测试。",
		"- 三份文档、proof pack、scorecard 只证明交付阶段已执行，不证明质量 Clean。",
	].join("\n");
}

export interface FixDirectiveInput {
	source: "source-present" | "build-test" | "contract" | "governance" | "critic";
	evidence: string[]; // 命令 / 路径 / verdict
	actual: string;
	expected: string;
	mustChange: string[]; // 修复范围
	protectedScope: string[]; // 不要改动的范围
	failedApproaches: string[]; // 已经失败过的做法，避免重复同一修法
	reverify: string[]; // 重验命令或检查
}

/** 定点修复单。禁止「再优化一下」这种无证据返工。 */
export function fixDirective(input: FixDirectiveInput): string {
	const bullets = (items: string[], fallback: string) =>
		items.filter((i) => i.trim()).length > 0 ? items.filter((i) => i.trim()).map((i) => `- ${i}`) : [`- ${fallback}`];

	return [
		"# 定点修复单",
		"",
		"## 失败事实",
		`来源：${input.source}`,
		"证据：",
		...bullets(input.evidence, "（缺少证据 —— 没有证据就不该发起返工）"),
		`实际：${input.actual}`,
		`预期：${input.expected}`,
		"",
		"## 修复范围",
		"必须修改：",
		...bullets(input.mustChange, "（未指定 —— 先定位到具体文件再动手）"),
		"不要改动：",
		...bullets(input.protectedScope, "（无）"),
		"",
		"## 已失败做法（不要重复）",
		...bullets(input.failedApproaches, "（无）"),
		"",
		"## 重验",
		...bullets(input.reverify, "（未指定重验方式 —— 无法重验的修复不算修复）"),
		"",
		"完成后只报告真实改动的文件和真实的重验结果。没跑的检查写 not verified，不要用「应该能过」结算。",
	].join("\n");
}

/** 执行席交接协议模板（实际落地 / 合同对应 / 验证 / 覆盖 / 已知缺口 / 下一席位需要知道） */
export function handoffTemplate(): string {
	return [
		"## 实际落地",
		"- 修改：{路径与目的}",
		"- 新增：{路径与目的}",
		"- 删除：{路径与原因，或 none}",
		"",
		"## 合同对应",
		"- FR：{FR-id}",
		"- API / 数据 / UIUX：{合同引用}",
		"",
		"## 验证",
		"- `{命令}` → {pass|fail|skipped|unavailable}（{关键输出}）",
		"",
		"## 覆盖",
		"- 正常路径：{covered}",
		"- 失败路径：{covered}",
		"- 边界 / 回归：{covered}",
		"",
		"## 已知缺口",
		"- {gap 或 none}",
		"",
		"## 下一席位需要知道",
		"- {交接事实}",
		"",
		"禁止：「已按要求完成」却不列文件；「测试应该能过」却没跑；「后端稍后对接」却没有合同；把未完成写成建议项以逃避 blocked；隐瞒自动生成、未验证或外部依赖。",
	].join("\n");
}

/** 黑板初始骨架 */
export function blackboardTemplate(goal: string, route: RoutePlan | null): string {
	const routeLine = route
		? `class=${route.class}; kind=${route.kind}; depth=${route.depth}; team=${route.team.join(", ") || "-"}`
		: "class=?; kind=?; depth=? （尚未路由）";

	return [
		"# Shared Blackboard",
		"",
		"## Objective",
		goal.trim() || "（未记录目标）",
		"",
		"## Route",
		routeLine,
		"",
		"## Approved contracts",
		"- PRD: {path@version}",
		"- Architecture/OpenAPI: {path@version}",
		"- UIUX: {path@version}",
		"",
		"## Active plan step",
		"id={id}; owner={seat}; acceptance={criterion}",
		"",
		"## Actual workspace state",
		"- changed files: {paths}",
		"- commands run: {commands}",
		"- latest verify: {result}",
		"",
		"## Deterministic findings",
		"- [blocking] {source}: {finding}",
		"",
		"## Critic findings",
		"- [blocking|advisory] {seat}: {finding}",
		"",
		"## Decisions and assumptions",
		"- {decision, owner, timestamp}",
		"",
		"## Pending confirmations",
		"- {business_gate_or_tool_action}",
		"",
		"## Next action",
		"{one unambiguous next action}",
		"",
		// finding 修复后改状态而不是删除：删掉就无法还原「当时到底看到了什么」，复盘会失真。
		"更新规则：总监是唯一合并者；执行席只写实际文件与命令，不写主观「应该通过」；critic 只追加 verdict；finding 修复后改为 resolved 并链接新证据，不删除；secret 不入黑板。",
	].join("\n");
}

/** 业务确认门的展示文本。区分「业务方向批准」与「工具权限授权」。 */
export function confirmationGate(gate: "docs" | "preview" | "risk", payload: string): string {
	const GATES: Record<typeof gate, { title: string; approves: string; notAuthorized: string; extra?: string[] }> = {
		docs: {
			title: "确认门：Docs / Direction",
			approves: "范围、架构与设计方向可以进入实施。",
			notAuthorized: "安装任意软件、网络写、commit / push / PR、部署。",
		},
		preview: {
			title: "确认门：Preview",
			approves: "视觉与交互方向可以继续集成。",
			notAuthorized: "发布到公网、发送给客户、部署到任何环境。",
		},
		risk: {
			title: "确认门：Risk acceptance",
			approves: "上述残留风险由负责人显式接受；风险仍会原样出现在交付说明中，不会因为被接受而消失。",
			notAuthorized: "抹掉质量报告、把 Partial 改写成 Clean、豁免硬门（真实 secret 泄露须先轮换凭据）。",
			extra: ["需记录：finding 原文与证据、接受人、原因、适用范围、复查时间、补偿控制。"],
		},
	};

	const spec = GATES[gate];
	return [
		`# ${spec.title}`,
		"",
		payload.trim() || "（无待确认内容）",
		"",
		`本门批准的是：${spec.approves}`,
		`本门不授权：${spec.notAuthorized}`,
		...(spec.extra ?? []),
		"",
		// 业务确认与工具授权混同，是「用户点了同意」之后发生不可逆操作的根因。
		"回复「批准」只对上述业务方向生效；任何不可逆动作需要在执行前单独展示动作、目标、影响面、回滚路径并单独获批。",
		"若你要求修改：停在本门，修订产物后重新评审，再次等待明确批准。",
	].join("\n");
}
