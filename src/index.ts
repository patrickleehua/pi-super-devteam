/**
 * pi-super-devteam：把 UmaDev 的「项目总监固件」装到 pi 上。
 *
 * pi 提供大脑（模型）和身体（文件、Shell、搜索）。本扩展提供的是身份、意图路由、
 * 可见计划、单写者纪律、只读评审、确定性验收、有界返工和诚实交付语言。
 *
 * 分工原则：
 * - 软约束（模型该怎么工作）走 system prompt 固件，可被模型忽略；
 * - 硬约束（不可逆动作、单写者、受保护路径）走 tool_call 拦截，模型绕不过去。
 *
 * 这个分工是刻意的：把安全地板交给提示词自律，等于没有地板。
 */

import type { AgentToolResult, ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme, keyHint } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Box, Container, Markdown, Text, type Component } from "@earendil-works/pi-tui";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Type } from "typebox";

import { mergeVerdicts, renderReview, runCritics } from "./critic.ts";
import { judgeDelivery, renderDelivery } from "./deliver.ts";
import { dispatchParallel, fleetSnapshot, patchRun, probeFleet, publishRun, steerRun, type DispatchItem } from "./fleet.ts";
import { acquireWriteLock, classifyCommand, currentWriteLock, isProtectedPath, isWriteTool, releaseWriteLock, renderActionConfirmation } from "./guard.ts";
import { fingerprintFailure, renderLessonsDigest, selectRelevantLessons } from "./lessons.ts";
import { blockStep, buildPlan, findStep, nextStep, PlanValidationError, planProgress, renderPlanMarkdown, residualFindings, validateParallelDispatch } from "./plan.ts";
import { blackboardTemplate, directorFirmware, depthProtocol, fixDirective, handoffTemplate } from "./prompts.ts";
import { BUDGET, depthProfile, needsPlan, resolveCritics, resolveTeam, type ReviewFace } from "./route.ts";
import { adoptLegacyState, appendCheckpoint, appendLedger, latestCheckpoint, migrateLegacyState, readBlackboard, readLessons, readPlan, readRoute, readState, patchState, restoreCheckpoint, saveEvidence, sessionScope, upsertLesson, writeBlackboard, writeOutput, writePlan, writeRoute, type StoreTarget } from "./store.ts";
import type { Depth, ReviewReport, RouteClass, RoutePlan, Seat, SessionStoreScope, TaskKind, VerifyReport } from "./types.ts";
import { renderCriticProgress, renderStatus, renderStatusReport, renderWidget, widgetToPlainLines, type UiSnapshot, type WidgetTone } from "./ui.ts";
import { renderVerifyReport, verifyStep, type VerifyConfig } from "./verify.ts";

const STATUS_KEY = "pi-super-devteam";
const WIDGET_KEY = "pi-super-devteam-plan";

/** 工具结果折叠态最多显示的行数。 */
const COLLAPSED_RESULT_LINES = 6;

/** `/dev-status` 写入 transcript 的数据。折叠态给摘要，展开态给完整报告。 */
interface DevStatusData {
	compact: string[];
	full: string;
}

/** widget 语义色调到主题色的映射。ui.ts 只给语义，配色决策留在这一层。 */
const TONE_COLOR: Record<WidgetTone, "accent" | "success" | "error" | "warning" | "muted" | "dim"> = {
	brand: "accent",
	done: "success",
	active: "accent",
	blocked: "error",
	pending: "dim",
	warn: "warning",
	dim: "dim",
};

/**
 * Markdown 渲染，带纯文本降级。
 *
 * `getMarkdownTheme()` 返回的样式函数依赖已初始化的主题，而主题只在交互模式下
 * 初始化（实测在非 TUI 上下文调用 render 会抛 "Theme not initialized"）。
 * renderResult 正常只在 TUI 里被调用，但一个工具结果的渲染异常不该把整个界面
 * 带崩，所以这里在 render 时兜住，失败就退回纯文本。
 */
export function safeMarkdown(body: string, theme: Theme): Component {
	const fallback = new Text(theme.fg("toolOutput", body), 0, 0);

	let markdown: Markdown;
	try {
		markdown = new Markdown(body, 0, 0, getMarkdownTheme());
	} catch {
		return fallback;
	}

	return {
		render(width: number): string[] {
			try {
				return markdown.render(width);
			} catch {
				return fallback.render(width);
			}
		},
		invalidate(): void {
			markdown.invalidate();
			fallback.invalidate();
		},
	};
}

/**
 * dev_* 工具结果的统一渲染。
 *
 * 这些工具返回的全是 Markdown —— 工作协议、计划表格、验收报告、评审裁决、
 * 交付说明。默认的纯文本渲染会把 `##`、表格管道符和列表标记原样摆出来，
 * 既难读也看不出层次。
 *
 * 折叠态同样走 Markdown（只是先按行截断），否则收起来的那几行仍然带着原始标记。
 */
export function renderToolResult(
	result: AgentToolResult<unknown>,
	{ expanded, isPartial }: { expanded: boolean; isPartial: boolean },
	theme: Theme,
): Component {
	const body = result.content?.map((part) => (part.type === "text" ? part.text : "")).join("") ?? "";

	// 流式进度（dev_review 的席位状态）是对齐过的纯文本，交给 Markdown 反而会被重排。
	if (isPartial) return new Text(theme.fg("toolOutput", body || "执行中…"), 0, 0);
	if (!body.trim()) return new Text(theme.fg("dim", "（无输出）"), 0, 0);

	const lines = body.trim().split("\n");

	if (expanded || lines.length <= COLLAPSED_RESULT_LINES) {
		return safeMarkdown(body.trim(), theme);
	}

	const container = new Container();
	container.addChild(safeMarkdown(lines.slice(0, COLLAPSED_RESULT_LINES).join("\n"), theme));
	container.addChild(
		new Text(theme.fg("dim", `… 还有 ${lines.length - COLLAPSED_RESULT_LINES} 行（${expandHint()}）`), 0, 0),
	);
	return container;
}

/**
 * 展开快捷键提示。
 *
 * `keyHint` 要读取已初始化的按键配置，在非交互上下文会抛错。提示文案是锦上添花，
 * 不值得为它牺牲整块结果的渲染，所以拿不到就退回不带按键的说法。
 */
function expandHint(): string {
	try {
		return keyHint("app.tools.expand", "展开");
	} catch {
		return "展开";
	}
}

export default function (pi: ExtensionAPI) {
	// 会话内缓存。验收和评审报告本身也写进了 ledger，这里保留一份是为了让
	// dev_deliver 能在不重放整个账本的情况下做判定。
	const verifyReports: VerifyReport[] = [];
	const reviewReports: ReviewReport[] = [];

	/** `/dev` 显式触发时置位：下一轮必须按 build 路由，不允许降级成闲聊回答。 */
	let forceBuildOnce = false;

	function scopeFor(ctx: Pick<ExtensionContext, "cwd" | "sessionManager">): SessionStoreScope {
		const manager = ctx.sessionManager as ExtensionContext["sessionManager"] | undefined;
		return sessionScope(ctx.cwd, manager?.getSessionId?.() ?? "ephemeral", manager?.getSessionFile?.());
	}

	// ------------------------------------------------------------ 辅助

	async function loadSnapshot(ctx: ExtensionContext): Promise<UiSnapshot> {
		const scope = scopeFor(ctx);
		const [route, plan, state] = await Promise.all([readRoute(scope), readPlan(scope), readState(scope)]);
		return {
			route,
			plan,
			enabled: state.enabled,
			writeLockStepId: state.writeLockStepId,
			lastReview: reviewReports[reviewReports.length - 1],
			lastVerify: verifyReports[verifyReports.length - 1],
		};
	}

	/** 上一次实际推给 TUI 的内容，用于跳过无变化的重绘。 */
	let lastStatus: string | undefined;
	let lastWidgetKey = "";

	async function refreshUi(ctx: ExtensionContext, checkpoint = true): Promise<void> {
		const scope = scopeFor(ctx);
		const snapshot = await loadSnapshot(ctx);
		if (checkpoint && ctx.sessionManager && typeof pi.appendEntry === "function") {
			await appendCheckpoint(scope, (customType, data) => pi.appendEntry(customType, data), { verifyReports, reviewReports });
		}
		if (!ctx.hasUI) return;

		const status = renderStatus(snapshot);
		const lines = renderWidget(snapshot);
		const widgetKey = lines ? JSON.stringify(lines) : "";

		// 状态刷新挂在每轮结束上，多数时候内容并没有变。相同就不推给 TUI，
		// 省掉一次无意义的重绘。
		if (status === lastStatus && widgetKey === lastWidgetKey) return;
		lastStatus = status;
		lastWidgetKey = widgetKey;

		ctx.ui.setStatus(STATUS_KEY, status);

		if (!lines) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			return;
		}

		// 走 component 工厂而不是纯字符串数组，才能拿到主题色：done/blocked/active
		// 靠颜色区分比靠符号区分快得多，也让这块 UI 在视觉上明确属于扩展而不是对话内容。
		ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => {
			const box = new Box(1, 0);
			for (const line of lines) box.addChild(new Text(theme.fg(TONE_COLOR[line.tone], line.text), 0, 0));
			return box;
		});
	}

	/**
	 * 拼装交给评审席的共享事实。
	 *
	 * 评审席跑在只读子进程里，拿不到 bash，自己无法运行 build/test/lint。如果不把
	 * 确定性检查的真实输出喂进去，QA / DevOps / 安全三席只能反复回答「无法判断」，
	 * 整个评审就退化成了对着源码的主观印象。
	 */
	async function composeCriticFacts(target: StoreTarget): Promise<string> {
		const parts = [await readBlackboard(target)];

		const recent = verifyReports.slice(-3);
		if (recent.length > 0) {
			parts.push(
				"\n## 确定性检查实际结果（评审席无法自行运行命令，以下是真实执行结果）\n",
				...recent.map((report) => renderVerifyReport(report)),
			);
		}

		return parts.filter((p) => p.trim()).join("\n");
	}

	/** 项目可以在 .pi/dev/config.json 覆盖验收命令；没有就靠 verify 自己探测。 */
	async function loadVerifyConfig(cwd: string): Promise<VerifyConfig> {
		try {
			const raw = await fsp.readFile(path.join(cwd, ".pi", "dev", "config.json"), "utf-8");
			return JSON.parse(raw) as VerifyConfig;
		} catch {
			return {};
		}
	}

	function text(content: string, details: Record<string, unknown> = {}) {
		return { content: [{ type: "text" as const, text: content }], details };
	}

	// ------------------------------------------------------------ 工具

	pi.registerTool({
		name: "dev_route",
		label: "Dev Route",
		renderResult: renderToolResult,
		description:
			"对当前请求做意图路由，决定投入多少团队和流程。任何会修改工作区的请求都必须先调用它。" +
			"返回该档位下必须遵守的工作协议。",
		promptSnippet: "为当前目标确定类别、任务种类、深度和团队",
		promptGuidelines: [
			"任何会写工作区的请求，先调用 dev_route，再动手；闲聊和纯解释不需要调用。",
		],
		parameters: Type.Object({
			requirement: Type.String({ description: "用户原始目标，逐字保留，不要改写" }),
			class: StringEnum(["chat", "explain", "quick_edit", "debug", "build"] as const, {
				description: "意图类别。chat/explain 不写工作区；quick_edit 是范围明确的小改；build 是新功能或非平凡改动",
			}),
			kind: StringEnum(
				["greenfield", "frontend_only", "backend_only", "bugfix", "refactor", "docs_only", "light"] as const,
				{ description: "任务种类，决定默认团队" },
			),
			depth: StringEnum(["fast", "standard", "deep"] as const, {
				description: "交付深度。fast 不做重型调度；standard 需要计划和评审；deep 是完整产品级交付",
			}),
			rationale: Type.String({ description: "为什么选这个档位。触及鉴权、支付、迁移、生产基础设施时应说明上调理由" }),
			extraSeats: Type.Optional(
				Type.Array(Type.String(), { description: "在默认团队之外额外召集的席位 id，例如 bugfix 触及鉴权时加 security-engineer" }),
			),
			clarifications: Type.Optional(
				Type.Array(Type.String(), {
					description: "必须由用户回答才能继续的问题。只在两种合理解释会导致完全不同产品、或涉及不可逆副作用时才填",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const scope = scopeFor(ctx);
			const depth = params.depth as Depth;
			const kind = params.kind as TaskKind;
			const team = resolveTeam(kind, depth, (params.extraSeats ?? []) as Seat[]);

			const route: RoutePlan = {
				requirement: params.requirement,
				class: params.class as RouteClass,
				kind,
				depth,
				team,
				rationale: params.rationale,
				clarifications: params.clarifications ?? [],
				createdAt: new Date().toISOString(),
			};

			await writeRoute(scope, route);

			// 黑板只在首次建立时初始化，避免一次重新路由把已有的决策记录冲掉。
			if (!(await readBlackboard(scope)).trim()) {
				await writeBlackboard(scope, blackboardTemplate(params.requirement, route));
			}

			await appendLedger(scope, {
				kind: "route",
				summary: `${route.class}/${route.kind}/${route.depth} team=${team.join(",") || "无常驻团队"}`,
				data: route,
			});
			await refreshUi(ctx);

			const lines = [
				`路由已记录：${route.class} / ${route.kind} / ${route.depth}`,
				`团队：${team.length > 0 ? team.join(", ") : "无常驻团队（由主会话定向执行）"}`,
				"",
				depthProtocol(depth),
			];

			if (needsPlan(route.class, depth)) {
				const [min, max] = depthProfile(depth).planSteps;
				lines.push("", `下一步：调用 dev_plan 建立 ${min}-${max} 步的计划 DAG，合同类步骤必须先于前后端实现。`);
			}

			if (route.clarifications.length > 0) {
				lines.push("", "以下问题必须先由用户回答，不要自行假设：", ...route.clarifications.map((q) => `- ${q}`));
			}

			return text(lines.join("\n"), { route });
		},
	});

	pi.registerTool({
		name: "dev_plan",
		label: "Dev Plan",
		renderResult: renderToolResult,
		description:
			"管理可见的计划 DAG。create 建立计划；start 认领一个步骤并获取工作区写锁；" +
			"block 标记步骤受阻并级联下游；get 查看当前计划和下一个就绪步骤。步骤的完成由 dev_verify 判定，不在这里声明。",
		promptSnippet: "建立和推进计划 DAG，认领步骤，查询下一步",
		promptGuidelines: [
			"standard 和 deep 深度必须用 dev_plan 建立计划后再动手写代码。",
			"开始执行某个步骤前调用 dev_plan 的 start，它会获取写锁并保证同一时刻只有一个写者。",
		],
		parameters: Type.Object({
			action: StringEnum(["create", "start", "block", "get"] as const),
			slug: Type.Optional(Type.String({ description: "项目短名，决定 output/ 文件名。create 时必填" })),
			goal: Type.Optional(Type.String({ description: "本计划的总目标。create 时必填" })),
			steps: Type.Optional(
				Type.Array(
					Type.Object({
						id: Type.String({ description: "稳定短 id，例如 contract、be-auth" }),
						title: Type.String({ description: "可验证的动作标题" }),
						owner: Type.String({
							description:
								"负责席位，必须是：product-manager | architect | uiux-designer | frontend-engineer | backend-engineer | qa-engineer | security-engineer | devops-engineer",
						}),
						kind: Type.Optional(StringEnum(["build", "review"] as const)),
						dependsOn: Type.Optional(Type.Array(Type.String())),
						inputs: Type.Optional(Type.Array(Type.String({ description: "输入契约引用，例如 output/app-architecture.md#API" }))),
						outputs: Type.Optional(
							Type.Array(Type.String({ description: "承诺产出的路径。source-present 验收直接检查它们，支持末尾 * 通配" })),
						),
						acceptance: Type.Optional(
							StringEnum(["source-present", "build-test", "contract", "review-clean", "turn-settled"] as const, {
								description: "使用适用范围内最强的一种。turn-settled 是最弱地板，只在确实无法机械验证时用",
							}),
						),
						risks: Type.Optional(Type.Array(Type.String())),
					}),
					{ description: "计划步骤。create 时必填" },
				),
			),
			stepId: Type.Optional(Type.String({ description: "start / block 的目标步骤" })),
			reason: Type.Optional(Type.String({ description: "block 的原因" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const cwd = ctx.cwd;
			const scope = scopeFor(ctx);

			if (params.action === "create") {
				if (!params.slug || !params.goal || !params.steps?.length) {
					throw new Error("create 需要同时提供 slug、goal 和 steps");
				}
				try {
					const plan = buildPlan(params.slug, params.goal, params.steps);
					await writePlan(scope, plan);
					await appendLedger(scope, { kind: "plan", summary: `建立计划 ${plan.slug}，共 ${plan.steps.length} 步`, data: plan });
					await refreshUi(ctx);

					const first = nextStep(plan);
					return text(
						[
							renderPlanMarkdown(plan),
							"",
							first ? `下一个就绪步骤：${first.id}（${first.owner}，验收 ${first.acceptance}）。用 dev_plan start 认领它。` : "没有就绪步骤，请检查依赖。",
						].join("\n"),
						{ plan },
					);
				} catch (error) {
					// 校验失败必须让模型看到具体原因才能修正，这里刻意保留原始信息。
					if (error instanceof PlanValidationError) throw new Error(`计划校验失败：${error.message}`);
					throw error;
				}
			}

			const plan = await readPlan(scope);
			if (!plan) throw new Error("尚未建立计划。先用 dev_plan 的 create 建立计划。");

			if (params.action === "get") {
				const ready = nextStep(plan);
				const residual = residualFindings(plan);
				return text(
					[
						renderPlanMarkdown(plan),
						"",
						ready ? `下一个步骤：${ready.id}（${ready.owner}，验收 ${ready.acceptance}）` : "没有就绪步骤。",
						residual.length > 0 ? `\n评审残留 finding（必须在交付前处理或如实披露）：\n${residual.map((f) => `- ${f}`).join("\n")}` : "",
					].join("\n"),
					{ plan },
				);
			}

			if (!params.stepId) throw new Error(`${params.action} 需要提供 stepId`);
			const step = findStep(plan, params.stepId);

			if (params.action === "start") {
				const lock = await acquireWriteLock(scope, step.id);
				if (!lock.ok) {
					throw new Error(
						`工作区写锁被步骤 ${lock.heldBy}${lock.heldBySession ? `（session ${lock.heldBySession}）` : ""} 持有。单写者约束要求先结算它（dev_verify 通过或 dev_plan block），再认领新步骤。`,
					);
				}
				step.status = "active";
				await writePlan(scope, plan);
				await appendLedger(scope, { kind: "plan", summary: `认领步骤 ${step.id}（${step.owner}）` });
				await refreshUi(ctx);

				return text(
					[
						`已认领 ${step.id}：${step.title}`,
						`负责席位：${step.owner}　验收标准：${step.acceptance}`,
						step.inputs.length > 0 ? `输入：${step.inputs.join(", ")}` : "",
						step.outputs.length > 0 ? `承诺产出：${step.outputs.join(", ")}` : "",
						step.risks.length > 0 ? `风险：${step.risks.join("; ")}` : "",
						"",
						"完成后调用 dev_verify 做机械验收。验收未通过前不要声称完成。",
						"",
						handoffTemplate(),
					]
						.filter(Boolean)
						.join("\n"),
					{ step },
				);
			}

			// block
			const affected = blockStep(plan, step.id, params.reason ?? "未说明原因");
			await writePlan(scope, plan);
			await releaseWriteLock(scope, step.id);
			await appendLedger(scope, {
				kind: "plan",
				summary: `阻塞步骤 ${step.id}：${params.reason ?? "未说明原因"}（级联 ${affected.length} 步）`,
			});
			await refreshUi(ctx);

			return text(
				[
					`已标记 ${step.id} 为 blocked：${params.reason ?? "未说明原因"}`,
					affected.length > 1 ? `级联阻塞下游步骤：${affected.slice(1).map((s) => s.id).join(", ")}` : "无下游受影响",
					"独立分支仍可继续。交付时必须如实报告 blocked，不能写成完成。",
				].join("\n"),
				{ affected: affected.map((s) => s.id) },
			);
		},
	});

	pi.registerTool({
		name: "dev_verify",
		label: "Dev Verify",
		renderResult: renderToolResult,
		description:
			"对一个步骤执行确定性验收：检查承诺文件是否真实存在，并运行项目自己的 build/test/lint。" +
			"通过才把步骤标记为 done 并释放写锁；失败会返回定点修复单。声称完成之前必须调用。",
		promptSnippet: "跑机械验收决定步骤能否标记完成",
		promptGuidelines: [
			"声称任何步骤完成之前必须先用 dev_verify 验收通过，不要凭自述标记完成。",
		],
		parameters: Type.Object({
			stepId: Type.String({ description: "要验收的步骤 id" }),
			failedApproaches: Type.Optional(
				Type.Array(Type.String(), { description: "本步骤已经尝试过但失败的做法，用于避免重复同一修法" }),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const cwd = ctx.cwd;
			const scope = scopeFor(ctx);
			const plan = await readPlan(scope);
			if (!plan) throw new Error("尚未建立计划，无法验收。");

			const step = findStep(plan, params.stepId);
			const config = await loadVerifyConfig(cwd);
			const report = await verifyStep(cwd, step, pi.exec.bind(pi), config, signal);

			verifyReports.push(report);
			step.lastVerify = report;

			const rendered = renderVerifyReport(report);
			const evidencePath = await saveEvidence(scope, `verify-${step.id}.txt`, rendered);
			await appendLedger(scope, {
				kind: "verify",
				summary: `${step.id} 验收${report.passed ? "通过" : "未通过"}（${report.acceptance}）`,
				data: { evidencePath, checks: report.checks },
			});

			if (report.passed) {
				step.status = "done";
				await writePlan(scope, plan);
				await releaseWriteLock(scope, step.id);
				await refreshUi(ctx);

				const following = nextStep(plan);
				const progress = planProgress(plan);
				return text(
					[
						rendered,
						"",
						`步骤 ${step.id} 已标记完成。进度 ${progress.done}/${progress.total}。`,
						following ? `下一个步骤：${following.id}（${following.owner}）` : "所有步骤已结算，可以调用 dev_deliver 生成交付说明。",
						`证据：${evidencePath}`,
					].join("\n"),
					{ report, evidencePath },
				);
			}

			// 失败：消耗一次修复预算，超出即 blocked。
			step.fixAttempts += 1;
			const exhausted = step.fixAttempts > BUDGET.buildFixAttempts;

			if (exhausted) {
				blockStep(plan, step.id, `验收连续失败 ${step.fixAttempts} 次，已超出修复预算`);
				await writePlan(scope, plan);
				await releaseWriteLock(scope, step.id);
				await refreshUi(ctx);

				return text(
					[
						rendered,
						"",
						`已超出修复预算（${BUDGET.buildFixAttempts} 次），步骤 ${step.id} 标记为 blocked，下游已级联。`,
						"不要继续在语言层面重写同一修法。向用户报告 blocked 和真实失败证据。",
						`证据：${evidencePath}`,
					].join("\n"),
					{ report, evidencePath, blocked: true },
				);
			}

			await writePlan(scope, plan);
			await refreshUi(ctx);

			const failed = report.checks.filter((c) => c.status === "fail" || c.status === "unavailable");
			const directive = fixDirective({
				source: report.acceptance === "build-test" ? "build-test" : report.acceptance === "contract" ? "contract" : "source-present",
				evidence: [evidencePath, ...failed.map((c) => c.command ?? c.name)],
				actual: failed.map((c) => `${c.name}: ${c.status}${c.exitCode !== undefined ? ` (exit=${c.exitCode})` : ""}`).join("; "),
				expected: `${step.acceptance} 全部通过`,
				mustChange: step.outputs.length > 0 ? step.outputs : [step.title],
				protectedScope: plan.steps.filter((s) => s.id !== step.id && s.status === "done").flatMap((s) => s.outputs),
				failedApproaches: params.failedApproaches ?? [],
				reverify: failed.map((c) => c.command ?? `重新检查 ${c.name}`),
			});

			return text(
				[
					rendered,
					"",
					`第 ${step.fixAttempts} 次修复（预算 ${BUDGET.buildFixAttempts} 次）。`,
					"",
					directive,
					"",
					`证据：${evidencePath}`,
				].join("\n"),
				{ report, evidencePath },
			);
		},
	});

	pi.registerTool({
		name: "dev_review",
		label: "Dev Review",
		renderResult: renderToolResult,
		description:
			"召集只读评审席并行评审。每席在隔离的只读子进程中运行，只返回结构化裁决，不会修改任何文件。" +
			"评审意见是 advisory：它形成修复清单，但不单独决定交付能否通过。",
		promptSnippet: "召集只读评审席对当前产物做并行交叉评审",
		promptGuidelines: [
			"dev_review 的评审席只读，它们提出的 blocking 需要你在主会话中修复。",
		],
		parameters: Type.Object({
			face: StringEnum(["docs", "preview", "quality"] as const, {
				description: "评审面。docs 评审规划文档；preview 评审视觉与交互；quality 评审测试、安全和发布准备",
			}),
			scope: Type.String({ description: "评审范围：改动了哪些文件、涉及哪些合同，越具体评审质量越高" }),
			stepId: Type.Optional(Type.String({ description: "关联的 review 步骤 id。提供后按有界评审协议结算该步骤" })),
			deterministicFindings: Type.Optional(
				Type.Array(Type.String(), { description: "确定性检查已发现的问题。传入后评审席不会重复报告它们" }),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const cwd = ctx.cwd;
			const scope = scopeFor(ctx);
			const route = await readRoute(scope);
			if (!route) throw new Error("尚未路由。先调用 dev_route 确定深度和团队。");

			const seats = resolveCritics(params.face as ReviewFace, route.team, route.depth);
			if (seats.length === 0) {
				return text(
					`当前深度 ${route.depth} 不召集评审席（fast 档不做重型调度）。如需评审，请先把深度上调到 standard 或 deep。`,
					{ skipped: true },
				);
			}

			const plan = await readPlan(scope);
			const step = params.stepId && plan ? findStep(plan, params.stepId) : null;
			const priorRounds = reviewReports.filter((r) => r.stepId === (params.stepId ?? "__global__")).length;
			const round = priorRounds + 1;

			// 把这次评审登记进 FleetView。执行仍由 pi-super-devteam 掌控（结构化裁决是质量门的
			// 落点），登记只解决「跑了几分钟却看不见在干什么」的问题。
			const sessionId = ctx.sessionManager.getSessionId();
			const fleetRunId = `dev-review-${params.stepId ?? params.face}-r${round}`;
			const startedAt = Date.now();
			const published = await publishRun({
				id: fleetRunId,
				sessionId,
				label: `只读评审 ${params.face}（${seats.length} 席）`,
				state: "running",
				startedAt,
				currentAction: `召集 ${seats.join(", ")}`,
			});

			const verdicts = await runCritics({
				seats,
				// 让评审席继承主会话当前模型。不传的话子进程会退回 pi 的默认 provider，
				// 那通常不是用户实际配置的那一个，评审要么用错模型要么直接起不来。
				// 席位定义里显式写了 model 的仍以席位为准（见 critic.ts）。
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				context: {
					cwd,
					goal: route.requirement,
					stepTitle: step?.title,
					scope: params.scope,
					blackboard: await composeCriticFacts(scope),
					deterministicFindings: params.deterministicFindings,
				},
				signal,
				onProgress: (state) => {
					onUpdate?.({ content: [{ type: "text", text: renderCriticProgress(state) }], details: {} });
					if (published) {
						// 展示更新是 fire-and-forget：它失败不该拖慢或中断评审本身。
						void patchRun(sessionId, fleetRunId, {
							currentAction: `${state.done}/${state.total} 席完成，当前 ${state.seat}`,
						});
					}
				},
			});

			const merged = mergeVerdicts(verdicts);
			const rendered = renderReview(verdicts, merged);
			const evidencePath = await saveEvidence(scope, `review-${params.stepId ?? params.face}-r${round}.md`, rendered);

			if (published) {
				await patchRun(sessionId, fleetRunId, {
					state: "completed",
					endedAt: Date.now(),
					preview: merged.clean
						? "首评无 blocking"
						: `${merged.blocking.length} 项 blocking` + (merged.absentSeats.length > 0 ? `，${merged.absentSeats.length} 席缺席` : ""),
					reportPath: evidencePath,
				});
			}

			const report: ReviewReport = {
				stepId: params.stepId ?? "__global__",
				round,
				verdicts,
				mergedBlocking: merged.blocking,
				clean: merged.clean,
				at: new Date().toISOString(),
			};
			reviewReports.push(report);

			await appendLedger(scope, {
				kind: "review",
				summary: `${params.face} 第 ${round} 轮：${merged.blocking.length} 项 blocking，${merged.absentSeats.length} 席缺席`,
				data: { evidencePath, seats, clean: merged.clean },
			});

			// 有界评审结算：首评 clean 直接 done；有 blocking 给一次修复机会；
			// 复评后无论是否清零都结算，残留项显式传递给最终 QC —— 这正是
			// UmaDev 里最容易被误读成「所有 reviewer 已接受」的地方。
			let settlement = "";
			if (step && plan) {
				step.lastReview = report;
				if (merged.clean) {
					step.status = "done";
					step.reviewClean = true;
					step.reviewSettled = true;
					step.residualFindings = [];
					settlement = `步骤 ${step.id} 首评无 blocking，标记为 done（review_clean=true）。`;
				} else if (round <= BUDGET.reviewFixRounds) {
					settlement = `步骤 ${step.id} 首评有 ${merged.blocking.length} 项 blocking。按有界协议：修复一次后再调用 dev_review 复评一次即结算。`;
				} else {
					step.status = "done";
					step.reviewClean = false;
					step.reviewSettled = true;
					step.residualFindings = merged.blocking;
					settlement =
						`步骤 ${step.id} 评审已结算（review_settled=true，review_clean=false）。` +
						`仍有 ${merged.blocking.length} 项残留 finding，已传递给最终 QC。` +
						"注意：这里的 done 只表示评审流程结算，不表示评审席已接受。";
				}
				await writePlan(scope, plan);
			}

			await refreshUi(ctx);

			const lines = [rendered, "", `证据：${evidencePath}`];
			if (settlement) lines.push("", settlement);

			if (merged.blocking.length > 0) {
				lines.push(
					"",
					fixDirective({
						source: "critic",
						evidence: [evidencePath, ...merged.evidence.slice(0, 8)],
						actual: `${merged.blocking.length} 项 blocking 未解决`,
						expected: "评审 blocking 清零，或由用户显式接受为风险",
						mustChange: merged.blocking,
						protectedScope: [],
						failedApproaches: [],
						reverify: [`dev_review face=${params.face} 复评`],
					}),
				);
			}

			if (merged.absentSeats.length > 0) {
				lines.push(
					"",
					`以下席位缺席，其覆盖面未被验证，交付时必须如实披露：${merged.absentSeats.join(", ")}。缺席不等于通过。`,
				);
			}

			return text(lines.join("\n"), { report, evidencePath, merged });
		},
	});

	pi.registerTool({
		name: "dev_dispatch",
		label: "Dev Dispatch",
		renderResult: renderToolResult,
		description:
			"把计划中多个互不依赖的就绪 build 步骤并行派发到各自隔离的 git worktree 执行。" +
			"每个子代理在独立工作区写入，完成后回传 patch 与交接清单，由主会话串行合并并逐个验收。" +
			"需要 pi-subagents 可用；不可用时改为按计划串行执行。",
		promptSnippet: "并行派发互不依赖的实现步骤到隔离工作区",
		promptGuidelines: [
			"计划里出现多个互不依赖的就绪 build 步骤时用 dev_dispatch 并行执行；它们各自在隔离 worktree 中写入，不违反单写者约束。",
		],
		parameters: Type.Object({
			stepIds: Type.Array(Type.String(), {
				description: "要并行执行的步骤 id，至少两个，必须互不依赖且产出不重叠",
			}),
			notes: Type.Optional(Type.String({ description: "所有子代理都需要知道的共同约束或上下文" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const cwd = ctx.cwd;
			const scope = scopeFor(ctx);
			const fleet = await probeFleet(pi);
			if (!fleet.available) {
				throw new Error(
					`并行派发不可用：${fleet.reason}。请按计划由主会话串行执行这些步骤（安装 pi-subagents 可启用并行与 worktree 隔离）。`,
				);
			}

			const plan = await readPlan(scope);
			if (!plan) throw new Error("尚未建立计划，无法派发。");

			const validation = validateParallelDispatch(plan, params.stepIds);
			if (!validation.ok) throw new Error(validation.reason);
			const steps = validation.steps;

			const items: DispatchItem[] = steps.map((step) => ({
				key: step.id,
				agent: step.owner,
				worktree: true,
				task: [
					`步骤 ${step.id}：${step.title}`,
					`验收标准：${step.acceptance}`,
					step.inputs.length > 0 ? `输入契约：${step.inputs.join(", ")}` : "",
					step.outputs.length > 0 ? `必须产出：${step.outputs.join(", ")}` : "",
					step.risks.length > 0 ? `风险：${step.risks.join("; ")}` : "",
					params.notes ? `共同约束：${params.notes}` : "",
					"",
					"你在一个隔离的 git worktree 中工作，只改与本步骤相关的文件，不要动其他步骤的产出。",
					"完成后如实报告改了哪些文件、跑了什么命令、结果如何；跑不了的检查写明原因，不要说成通过。",
				]
					.filter(Boolean)
					.join("\n"),
			}));

			const dispatched = await dispatchParallel(pi, items);
			if (!dispatched.ok) throw new Error(`派发失败：${dispatched.reason}`);

			for (const step of steps) step.status = "active";
			await writePlan(scope, plan);
			await appendLedger(scope, {
				kind: "plan",
				summary: `并行派发 ${steps.length} 个步骤到隔离 worktree：${steps.map((s) => s.id).join(", ")}`,
				data: { runId: dispatched.runId, stepIds: steps.map((s) => s.id) },
			});
			await refreshUi(ctx);

			return text(
				[
					`已并行派发 ${steps.length} 个步骤，每个在独立的 git worktree 中执行。`,
					"",
					...steps.map((s) => `- ${s.id}（${s.owner}）：${s.title}`),
					"",
					`运行 id：\`${dispatched.runId}\`，可用 dev_steer 向其中的子代理补充信息。`,
					"",
					"完成后必须逐个 dev_verify 验收，再串行合并回主干 —— 隔离只解除了并行写的冲突，",
					"没有解除「合并前必须过验收地板」这条要求。",
				].join("\n"),
				{ runId: dispatched.runId, stepIds: steps.map((s) => s.id) },
			);
		},
	});

	pi.registerTool({
		name: "dev_steer",
		label: "Dev Steer",
		renderResult: renderToolResult,
		description:
			"向正在运行的子代理补充信息或纠偏，不打断它已经完成的工作。用于发现遗漏的约束、" +
			"或某个并行分支跑偏时的定向纠正。",
		promptSnippet: "向运行中的并行子代理投递消息",
		parameters: Type.Object({
			runId: Type.String({ description: "dev_dispatch 返回的运行 id" }),
			message: Type.String({ description: "要投递的信息。给具体约束和证据，不要发「再优化一下」这类无证据指令" }),
			mode: Type.Optional(
				StringEnum(["steer", "follow_up", "auto"] as const, {
					description: "steer 立即插入当前轮次；follow_up 等它做完当前工作再投递；auto 由运行时决定",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const scope = scopeFor(ctx);
			const result = await steerRun(pi, params.runId, params.message, params.mode ?? "auto");
			if (!result.ok) throw new Error(`投递失败：${result.detail}`);

			await appendLedger(scope, {
				kind: "note",
				summary: `向 ${params.runId} 投递消息：${params.message.slice(0, 60)}`,
			});
			return text(`消息已${result.detail}。`, { runId: params.runId });
		},
	});

	pi.registerTool({
		name: "dev_deliver",
		label: "Dev Deliver",
		renderResult: renderToolResult,
		description:
			"根据真实证据判定交付状态（Clean / Partial / Blocked）并生成交付说明。" +
			"判定只看计划状态、验收报告和评审结果，不看自述。缺少证据时绝不会判 Clean。",
		promptSnippet: "按证据判定交付状态并生成交付说明",
		promptGuidelines: [
			"向用户宣布完成之前调用 dev_deliver，并以它判定的状态为准，不要自行升级为「已完成」。",
		],
		parameters: Type.Object({
			changedFiles: Type.Optional(Type.Array(Type.String(), { description: "本次实际改动的文件路径" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const cwd = ctx.cwd;
			const scope = scopeFor(ctx);
			const [route, plan, state] = await Promise.all([readRoute(scope), readPlan(scope), readState(scope)]);

			// 证据以磁盘为准、内存为新：跨 /reload 或重启恢复回来的会话，内存数组是空的，
			// 但计划里持久化的 lastVerify / lastReview 仍在。两者按 stepId 收敛时内存的更新，
			// 所以磁盘的放前面。少了这一步，恢复后的交付会因「查无证据」被误判成 Partial。
			const persistedVerifies = (plan?.steps ?? []).map((s) => s.lastVerify).filter((r) => r !== undefined);
			const persistedReviews = (plan?.steps ?? []).map((s) => s.lastReview).filter((r) => r !== undefined);

			const input = {
				route,
				plan,
				verifyReports: [...persistedVerifies, ...verifyReports],
				reviewReports: [...persistedReviews, ...reviewReports],
				changedFiles: params.changedFiles,
				qcBudgetExhausted: state.qcFixRounds > BUDGET.qcFixRounds,
			};

			const judgement = judgeDelivery(input);
			const markdown = renderDelivery(input, judgement);
			const slug = plan?.slug ?? "delivery";
			const outputPath = await writeOutput(cwd, `${slug}-delivery.md`, markdown);

			await appendLedger(scope, {
				kind: "deliver",
				summary: `交付判定 ${judgement.status}：${judgement.reasons.join("；")}`,
				data: { outputPath, judgement },
			});
			await refreshUi(ctx);

			return text(
				[
					markdown,
					"",
					`交付说明已写入 ${outputPath}`,
					"",
					`向用户报告时必须使用判定状态 ${judgement.status}，不得自行升级。未验证项必须如实披露。`,
				].join("\n"),
				{ judgement, outputPath },
			);
		},
	});

	pi.registerTool({
		name: "dev_note",
		label: "Dev Note",
		renderResult: renderToolResult,
		description: "向共享黑板追加一条事实、决策或待确认项。黑板是团队唯一的共享事实来源，评审席也会读到它。",
		promptSnippet: "把决策、假设和待确认项记到共享黑板",
		parameters: Type.Object({
			section: StringEnum(
				["decision", "assumption", "workspace", "finding", "pending-confirmation", "next-action"] as const,
				{ description: "记录到黑板的哪一节" },
			),
			content: Type.String({ description: "内容。不要写入 secret、完整凭据或不必要的个人数据" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const cwd = ctx.cwd;
			const scope = scopeFor(ctx);
			const existing = (await readBlackboard(scope)) || blackboardTemplate("(未记录目标)", await readRoute(scope));
			const stamped = `- [${new Date().toISOString()}] (${params.section}) ${params.content}`;
			await writeBlackboard(scope, `${existing.trimEnd()}\n${stamped}\n`);
			await appendLedger(scope, { kind: "note", summary: `${params.section}: ${params.content.slice(0, 80)}` });
			await refreshUi(ctx);
			return text(`已记入黑板：${params.section}`);
		},
	});

	pi.registerTool({
		name: "dev_lesson",
		label: "Dev Lesson",
		renderResult: renderToolResult,
		description:
			"沉淀一条有真实证据的教训。同一失败指纹会累加复发次数——复发本身就是旧修法失效的信号。" +
			"没有命令或质量证据的想法不要记录。",
		promptSnippet: "把有证据的失败沉淀为可复用教训",
		parameters: Type.Object({
			source: Type.String({ description: "失败来源，例如 build-test、contract、critic、governance" }),
			detail: Type.String({ description: "原始失败信息，用于生成稳定指纹" }),
			rootCause: Type.String({ description: "根因，不是现象" }),
			prevention: Type.String({ description: "预防措施，必须包含可验证的动作" }),
			evidence: Type.Array(Type.String(), { description: "证据路径、命令或裁决引用。为空则不应记录这条教训" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const scope = scopeFor(ctx);
			if (params.evidence.length === 0) {
				throw new Error("没有证据的经验不能晋升为教训。请提供命令输出、文件路径或评审裁决作为证据。");
			}

			const lesson = await upsertLesson(ctx.cwd, {
				fingerprint: fingerprintFailure(params.source, params.detail),
				rootCause: params.rootCause,
				prevention: params.prevention,
				evidence: params.evidence,
			});

			await appendLedger(scope, { kind: "lesson", summary: `${lesson.fingerprint} 第 ${lesson.recurrences} 次`, data: lesson });

			return text(
				lesson.recurrences > 1
					? `教训已更新，指纹 ${lesson.fingerprint} 第 ${lesson.recurrences} 次复发。旧修法已被证明失效，应当在更高层面反思方案而不是重复同一修补。`
					: `教训已记录，指纹 ${lesson.fingerprint}。`,
				{ lesson },
			);
		},
	});

	// ------------------------------------------------------------ 命令

	pi.registerCommand("dev", {
		description: "以项目总监路径执行一个目标（强制按 build 路由）",
		handler: async (args, ctx) => {
			const scope = scopeFor(ctx);
			const goal = args.trim();
			if (!goal) {
				ctx.ui.notify("用法：/dev <目标>", "warning");
				return;
			}
			// 显式 /dev 永远提升为 build，但深度仍由目标大小决定 ——
			// 用户说「跑一下」不代表这是需要完整证据包的商业级构建。
			forceBuildOnce = true;
			await patchState(scope, { enabled: true });
			pi.sendUserMessage(goal);
		},
	});

	// 渲染器是同步的，而快照要读磁盘，所以文本必须在命令处理时就算好存进 entry。
	pi.registerEntryRenderer<DevStatusData>("dev-status", (entry, { expanded }, theme) => {
		const data = entry.data ?? { compact: ["pi-super-devteam：无状态"], full: "" };
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(`${theme.fg("accent", "[pi-super-devteam]")} 状态`, 0, 0));
		box.addChild(new Text(expanded ? data.full : data.compact.join("\n"), 0, 0));
		if (!expanded) box.addChild(new Text(theme.fg("dim", "Ctrl+O 展开完整状态报告"), 0, 0));
		return box;
	});

	pi.registerCommand("dev-status", {
		description: "显示当前路由、计划、验收和评审状态",
		handler: async (_args, ctx) => {
			const snapshot = await loadSnapshot(ctx);
			const fallback = renderStatus(snapshot) ?? "pi-super-devteam：尚未路由，也没有计划";

			// 这里用 appendEntry 而不是 sendMessage，两个理由都是实测踩出来的：
			//
			// 1. sendMessage 投递的 custom message 会进入 LLM 上下文。一份纯给人看的
			//    状态报告白白占用 token，还会让模型把它当成新输入去回应。模型真要
			//    知道计划时应当调 dev_plan get，那是有结构的。
			// 2. 之前配的 deliverAs:"nextTurn" 语义是「排队到下一次用户输入才投递」，
			//    这正是状态要等下一轮对话才显示出来的原因。
			//
			// 自定义 entry 不参与上下文，且立即写进 transcript，正对应这个场景。
			const compact = widgetToPlainLines(renderWidget(snapshot));
			pi.appendEntry<DevStatusData>("dev-status", {
				compact: compact.length > 0 ? compact : [fallback],
				full: renderStatusReport(snapshot),
			});

			// 非 TUI 模式没有 entry 渲染，退回单行通知，至少不要静默。
			if (ctx.mode !== "tui" && ctx.hasUI) ctx.ui.notify(fallback, "info");

			await refreshUi(ctx, false);
		},
	});

	pi.registerCommand("dev-fleet", {
		description: "显示并行子代理能力与当前舰队状态",
		handler: async (_args, ctx) => {
			const fleet = await probeFleet(pi);
			const lines = ["# 并行子代理", ""];

			if (!fleet.available) {
				lines.push(
					`状态：**不可用** —— ${fleet.reason}`,
					"",
					"pi-super-devteam 仍可正常工作：评审席会退回自建子进程串行调度，实现步骤按计划由主会话串行执行。",
					"安装 `pi install npm:pi-subagents` 可启用并行扇出、worktree 隔离、FleetView 可视化和消息投递。",
				);
			} else {
				const snapshot = await fleetSnapshot(pi);
				const active = typeof snapshot?.totalActive === "number" ? snapshot.totalActive : 0;
				lines.push(
					"状态：**可用**",
					`- 消息投递（dev_steer）：${fleet.steer ? "支持" : "不支持"}`,
					`- 舰队状态查询：${fleet.fleetStatus ? "支持" : "不支持"}`,
					`- 当前活动作业：${active}`,
					"",
					"并行写入的步骤各自在隔离 worktree 中执行，合并回主干前仍须逐个通过验收地板。",
				);
			}

			pi.appendEntry<DevStatusData>("dev-status", { compact: [lines[2] ?? "并行子代理"], full: lines.join("\n") });
			if (ctx.mode !== "tui" && ctx.hasUI) {
				ctx.ui.notify(fleet.available ? "并行子代理可用" : `并行子代理不可用：${fleet.reason}`, fleet.available ? "info" : "warning");
			}
		},
	});

	pi.registerCommand("dev-off", {
		description: "关闭总监固件的自动注入（不可逆动作确认仍然保留）",
		handler: async (_args, ctx) => {
			await patchState(scopeFor(ctx), { enabled: false });
			await refreshUi(ctx);
			ctx.ui.notify("pi-super-devteam 固件已关闭。不可逆动作确认门仍然生效。", "info");
		},
	});

	pi.registerCommand("dev-on", {
		description: "重新开启总监固件",
		handler: async (_args, ctx) => {
			await patchState(scopeFor(ctx), { enabled: true });
			await refreshUi(ctx);
			ctx.ui.notify("pi-super-devteam 固件已开启。", "info");
		},
	});

	pi.registerCommand("dev-unlock", {
		description: "强制释放工作区写锁（用于崩溃或中断后的恢复）",
		handler: async (_args, ctx) => {
			const scope = scopeFor(ctx);
			const held = await currentWriteLock(scope);
			if (!held) {
				ctx.ui.notify("当前没有写锁。", "info");
				return;
			}
			const ok = await ctx.ui.confirm("释放写锁", `写锁当前由步骤 ${held} 持有。确认强制释放？`);
			if (!ok) return;

			await patchState(scope, { writeLockStepId: undefined });
			await appendLedger(scope, { kind: "gate", summary: `用户强制释放写锁（原持有者 ${held}）` });
			await refreshUi(ctx);
			ctx.ui.notify(`写锁已释放（原持有者 ${held}）。`, "info");
		},
	});

	pi.registerCommand("dev-adopt-legacy", {
		description: "显式把旧版工作区级 super-devteam 状态迁移到当前 session",
		handler: async (_args, ctx) => {
			const adopted = await adoptLegacyState(scopeFor(ctx));
			if (!adopted) {
				ctx.ui.notify("没有可采用的 legacy 状态，或 legacy 状态已被其他 session 认领。原文件未改动。", "warning");
				return;
			}
			await refreshUi(ctx, false);
			ctx.ui.notify("旧版 super-devteam 状态已复制到当前 session。原文件仍保留。", "info");
		},
	});

	// ------------------------------------------------------------ 事件

	pi.on("session_start", async (event, ctx) => {
		// 每个 session 都有独立的 workflow 目录；new 只清空本 session，resume/fork
		// 从当前 active branch 的隐藏 checkpoint 恢复，绝不读取另一个 session 的目录。
		// 空 session 的状态本身是 undefined/""，不能作为首次渲染缓存值；使用
		// sentinel 强制 setStatus/setWidget 清理上一个 session 留下的 UI。
		lastStatus = "__session_switch__";
		lastWidgetKey = "__session_switch__";
		verifyReports.length = 0;
		reviewReports.length = 0;
		const scope = scopeFor(ctx);
		if (event.reason !== "new") {
			const branch = ctx.sessionManager.getBranch();
			let checkpoint = latestCheckpoint(branch);
			const [existingRoute, existingPlan] = await Promise.all([readRoute(scope), readPlan(scope)]);
			if (!checkpoint && !existingRoute && !existingPlan) {
				await migrateLegacyState(scope, branch, true);
				checkpoint = latestCheckpoint(branch);
			}
			if (checkpoint && (event.reason === "fork" || (!existingRoute && !existingPlan))) await restoreCheckpoint(scope, checkpoint);
			if (checkpoint) {
				verifyReports.push(...checkpoint.verifyReports);
				reviewReports.push(...checkpoint.reviewReports);
			}
			if (event.reason === "fork" && checkpoint) {
				await appendCheckpoint(scope, (customType, data) => pi.appendEntry(customType, data), { verifyReports, reviewReports });
			}
			const plan = await readPlan(scope);
			for (const step of plan?.steps ?? []) {
				if (step.lastVerify && !verifyReports.some((report) => report.at === step.lastVerify?.at)) verifyReports.push(step.lastVerify);
				if (step.lastReview && !reviewReports.some((report) => report.at === step.lastReview?.at)) reviewReports.push(step.lastReview);
			}
		}
		await refreshUi(ctx, false);
	});

	// 每轮结束都对齐一次状态。工具调用后虽然会主动刷新，但用户直接编辑计划文件、
	// 或子代理在后台推进时，界面不该等到下一次工具调用才更新。
	pi.on("agent_settled", async (_event, ctx) => {
		await refreshUi(ctx, false);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const scope = scopeFor(ctx);
		const state = await readState(scope);
		if (!state.enabled && !forceBuildOnce) return;

		const [route, plan] = await Promise.all([readRoute(scope), readPlan(scope)]);
		const lessons = await readLessons(ctx.cwd);
		const goal = route?.requirement ?? event.prompt;

		const firmware = directorFirmware({
			route,
			plan,
			nextStep: plan ? nextStep(plan) : null,
			lessonsDigest: renderLessonsDigest(selectRelevantLessons(lessons, goal)),
			writeLockStepId: state.writeLockStepId,
			residualFindings: plan ? residualFindings(plan) : [],
		});

		const forced = forceBuildOnce
			? "\n\n本次由 /dev 显式触发：类别固定为 build，必须先调用 dev_route 确定种类和深度，不要当作闲聊回答。"
			: "";
		forceBuildOnce = false;

		return { systemPrompt: `${event.systemPrompt}\n\n${firmware}${forced}` };
	});

	pi.on("tool_call", async (event, ctx) => {
		const scope = scopeFor(ctx);
		const state = await readState(scope);

		// 不可逆动作门是安全地板，不随固件开关变化：/dev-off 关闭的是流程，不是安全。
		// tool_call 的 input 是所有工具入参的联合类型，这里按运行时形状读取具体字段。
		const input = event.input as Record<string, unknown>;

		if (event.toolName === "bash") {
			const command = typeof input.command === "string" ? input.command : "";
			const action = classifyCommand(command);
			if (action) {
				if (!ctx.hasUI) {
					// 无人可确认时不能默认放行。非交互环境里静默执行不可逆动作，
					// 是这类系统最容易造成真实损失的失败模式。
					await appendLedger(scope, { kind: "gate", summary: `无 UI 环境拦截不可逆动作：${action.category}`, data: action });
					return { block: true, reason: `不可逆动作（${action.label}）需要交互确认，当前环境无法确认` };
				}

				const ok = await ctx.ui.confirm("确认不可逆动作", renderActionConfirmation(action));
				await appendLedger(scope, {
					kind: "gate",
					summary: `${ok ? "用户批准" : "用户拒绝"}不可逆动作：${action.category} ${action.target}`,
					data: action,
				});
				if (!ok) return { block: true, reason: `用户拒绝执行${action.label}` };
			}
			return;
		}

		if (!isWriteTool(event.toolName)) return;

		const target = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : "";

		if (target && isProtectedPath(target)) {
			const ok = ctx.hasUI ? await ctx.ui.confirm("写入受保护路径", `目标：${target}\n\n这是受保护路径（密钥、依赖目录或锁文件）。确认写入？`) : false;
			await appendLedger(scope, { kind: "gate", summary: `${ok ? "批准" : "拦截"}受保护路径写入：${target}` });
			if (!ok) return { block: true, reason: `${target} 是受保护路径` };
		}

		// 单写者：有计划时，写操作必须发生在已认领的步骤内。
		// 这防的是流程失序（跳过认领直接开写），不是 OS 级并发。
		if (!state.enabled) return;
		const plan = await readPlan(scope);
		if (!plan) return;

		const hasUnsettled = plan.steps.some((s) => s.status === "pending" || s.status === "active");
		if (hasUnsettled && !state.writeLockStepId) {
			return {
				block: true,
				reason: "计划中还有未结算的步骤，但没有任何步骤持有写锁。请先用 dev_plan start 认领步骤再写入（单写者约束）。",
			};
		}
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(STATUS_KEY, undefined);
		ctx.ui.setWidget(WIDGET_KEY, undefined);
	});
}
