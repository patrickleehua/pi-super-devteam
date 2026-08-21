/**
 * 状态渲染。
 *
 * UmaDev 的要求是「计划是可见数据」：用户应当能直接看到当前路由、当前步骤、
 * 写锁归属和评审结论，而不是从聊天流里推断进度。
 *
 * 本文件只做纯渲染 —— 不 import pi API、不读磁盘、不产生副作用，返回字符串或
 * 字符串数组交给 index.ts 转发给 `ctx.ui.setStatus` / `ctx.ui.setWidget`。
 * 这样渲染逻辑可以脱离 pi 运行时单独测试，而 UI 措辞的正确性恰恰是最需要
 * 被测试的部分。
 *
 * 两个渲染函数在「无事可报」时返回 undefined，而不是空串或占位文案：pi 的
 * `setStatus(key, undefined)` / `setWidget(key, undefined)` 正是用 undefined 表示
 * 清除，调用方可以直接透传。闲聊时不该在编辑器上方留一条空壳 widget。
 */

// 只取类型：critic.ts 不反向依赖本文件，渲染职责仍集中在这里。
import type { CriticProgressSeat } from "./critic.ts";
import { planProgress, renderPlanMarkdown, residualFindings } from "./plan.ts";
import type { Plan, PlanStep, ReviewReport, RoutePlan, VerifyReport } from "./types.ts";

export interface UiSnapshot {
	route: RoutePlan | null;
	plan: Plan | null;
	/** 自动路由是否开启，关闭时要在 UI 上明示 */
	enabled: boolean;
	writeLockStepId?: string;
	lastReview?: ReviewReport;
	lastVerify?: VerifyReport;
}

/** 底部状态栏宽度上限。footer 与 git 分支、token 统计共享一行，超出会把别的信息挤掉。 */
const STATUS_MAX_WIDTH = 72;

/** widget 里计划最多展开的步数，其余折叠为一行计数。 */
const WIDGET_PLAN_LINES = 8;

/** 步骤行各列的宽度上限，按 80 列终端留出余量。 */
const ID_COL_MAX = 16;
const TITLE_COL_MAX = 32;

// 同样只用单宽符号：▶（U+25B6）带 emoji 变体，部分终端按两列渲染会打乱整列对齐。
const STATUS_ICON: Record<PlanStep["status"], string> = {
	pending: "·",
	active: "▸",
	done: "✓",
	blocked: "✗",
};

/** widget 每行的语义色调。ui.ts 不碰 pi API，具体配色由 index.ts 映射到主题色。 */
export type WidgetTone = "brand" | "done" | "active" | "blocked" | "pending" | "warn" | "dim";

export interface WidgetLine {
	tone: WidgetTone;
	text: string;
}

const TONE_BY_STATUS: Record<PlanStep["status"], WidgetTone> = {
	pending: "pending",
	active: "active",
	done: "done",
	blocked: "blocked",
};

/**
 * 终端里的显示宽度：CJK 与 emoji 占两列。
 *
 * 按 `String.length` 对齐会让中文步骤标题整列错开 —— 而这套东西的界面基本都是中文。
 */
function displayWidth(text: string): number {
	let width = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		width += isWide(code) ? 2 : 1;
	}
	return width;
}

function isWide(code: number): boolean {
	return (
		(code >= 0x1100 && code <= 0x115f) || // 韩文字母
		(code >= 0x2e80 && code <= 0xa4cf) || // CJK 部首、假名、汉字
		(code >= 0xac00 && code <= 0xd7a3) || // 韩文音节
		(code >= 0xf900 && code <= 0xfaff) || // CJK 兼容汉字
		(code >= 0xfe30 && code <= 0xfe6f) || // CJK 兼容形式
		(code >= 0xff00 && code <= 0xff60) || // 全角字符
		(code >= 0xffe0 && code <= 0xffe6) ||
		(code >= 0x1f300 && code <= 0x1f9ff) || // emoji
		(code >= 0x20000 && code <= 0x3fffd) // CJK 扩展
	);
}

/** 按显示宽度截断，同样是为了中文不把行撑爆。 */
function truncate(text: string, max: number): string {
	const single = text.replace(/\s+/g, " ").trim();
	if (displayWidth(single) <= max) return single;

	let width = 0;
	let out = "";
	for (const ch of single) {
		const next = width + (isWide(ch.codePointAt(0) ?? 0) ? 2 : 1);
		if (next > max - 1) break;
		out += ch;
		width = next;
	}
	return `${out}…`;
}

function padEndWide(text: string, width: number): string {
	const pad = width - displayWidth(text);
	return pad > 0 ? text + " ".repeat(pad) : text;
}

/**
 * 当前最值得展示的步骤：优先 active（单写者宪法下同时只会有一个），
 * 其次第一个 blocked（出问题比排队更该被看见），最后才是下一个 pending。
 */
function focusStep(plan: Plan): PlanStep | undefined {
	return (
		plan.steps.find((s) => s.status === "active") ??
		plan.steps.find((s) => s.status === "blocked") ??
		plan.steps.find((s) => s.status === "pending")
	);
}

// ---------------------------------------------------------------- 评审措辞

/**
 * 评审结论的诚实描述。
 *
 * 这里刻意区分三种状态，因为它们在质量上完全不同，混为一谈会制造虚假的安全感：
 *
 * - `review-clean`：首评即无 blocking，这是唯一可以说「干净」的情况。
 * - 「已结算但有残留 finding」：有界评审耗尽轮次后收敛，findings 没有全部关闭，
 *   必须传递到最终 QC。写成 done 等于把未解决的问题从人的视野里抹掉。
 * - 有席位缺席（`Verdict.absent === true`）：该席没有返回可解析的裁决。缺席不阻塞
 *   团队，但**证据缺失不等于通过** —— 它只说明这个角度根本没被看过，所以缺席
 *   必须显示出来，让人自己判断要不要补评。
 */
function describeReview(review: ReviewReport, residual: string[]): string {
	const absent = review.verdicts.filter((v) => v.absent).map((v) => v.role);
	const parts: string[] = [`评审 R${review.round}`];

	if (review.clean) {
		parts.push("首评无 blocking（review-clean）");
	} else if (review.mergedBlocking.length > 0) {
		parts.push(`${review.mergedBlocking.length} 项 blocking 未关闭`);
	} else if (residual.length > 0) {
		parts.push(`已结算，但残留 ${residual.length} 项 finding（非无问题通过）`);
	} else {
		parts.push("已结算");
	}

	if (absent.length > 0) {
		parts.push(`${absent.length} 席缺席：${absent.join(", ")}（证据缺失，不计为通过）`);
	}

	return parts.join(" · ");
}

function describeVerify(verify: VerifyReport): string {
	const failed = verify.checks.filter((c) => c.status === "fail").map((c) => c.name);
	const unavailable = verify.checks.filter((c) => c.status === "unavailable").map((c) => c.name);

	const parts: string[] = [`验收 ${verify.stepId} (${verify.acceptance})：${verify.passed ? "通过" : "未通过"}`];
	if (failed.length > 0) parts.push(`失败 ${failed.join(", ")}`);
	// unavailable 单独点名：它既不是通过也不是失败，而是「这一项压根没被验证过」。
	if (unavailable.length > 0) parts.push(`无法验证 ${unavailable.join(", ")}`);
	return parts.join(" · ");
}

// ---------------------------------------------------------------- status

/**
 * 底部状态栏单行文本。
 *
 * 形如 `dev standard·greenfield 3/7 ▶ contract [architect]`。
 * 无路由也无计划时返回 undefined，调用方据此清除状态。
 */
export function renderStatus(snapshot: UiSnapshot): string | undefined {
	const { route, plan, enabled } = snapshot;

	// 关闭态本身就是必须让人看见的信息：否则用户会以为流程在跑，实际上没有任何
	// 路由、计划或验收在生效。
	if (!enabled) {
		const suffix = plan ? ` ${planProgress(plan).done}/${plan.steps.length}` : "";
		return truncate(`dev off（自动路由已关闭）${suffix}`, STATUS_MAX_WIDTH);
	}

	if (!route && !plan) return undefined;

	const parts: string[] = ["dev"];

	if (route) {
		parts.push(`${route.depth}·${route.kind}`);
		if (route.clarifications.length > 0) parts.push(`⁇${route.clarifications.length}`);
	}

	if (plan) {
		const progress = planProgress(plan);
		parts.push(`${progress.done}/${progress.total}`);
		if (progress.blocked > 0) parts.push(`✗${progress.blocked}`);

		const step = focusStep(plan);
		if (step) parts.push(`${STATUS_ICON[step.status]} ${step.id} [${step.owner}]`);
	}

	return truncate(parts.join(" "), STATUS_MAX_WIDTH);
}

// ---------------------------------------------------------------- widget

/**
 * 编辑器上方的 widget。
 *
 * 显示门槛刻意定得比「有路由」高：只路由过一次（fast 档最常见的情形）时，
 * 能显示的只有档位和用户刚说过的目标，等于把用户自己的话复述回去，纯占地方。
 * 值得占用编辑器上方空间的是**进行中的工作**——计划、写锁、待澄清、评审结论、
 * 残留 finding。都没有就返回 undefined，让界面保持干净。
 *
 * 这与「小任务不被流程压垮」是同一条原则在界面上的延伸。
 */
export function renderWidget(snapshot: UiSnapshot): WidgetLine[] | undefined {
	const { route, plan, enabled, writeLockStepId, lastReview } = snapshot;

	const residual = plan ? residualFindings(plan) : [];
	const clarifications = route?.clarifications ?? [];
	const progress = plan ? planProgress(plan) : null;

	// 计划全部结算且没有遗留问题时收起 widget。
	//
	// 计划是持久化的，恢复会话后它还在，但一份已经交付完的计划继续占着编辑器上方
	// 四五行，只会把下一个任务的界面挤掉 —— 它属于历史，不属于「正在进行的工作」。
	// 残留 finding 是例外：那是未关闭的问题，必须一直可见。
	const settled = progress !== null && progress.allDone && residual.length === 0;

	const hasWork =
		(Boolean(plan) && !settled) || Boolean(writeLockStepId) || clarifications.length > 0 || residual.length > 0;

	if (!hasWork) return undefined;

	const lines: WidgetLine[] = [];

	// —— 首行只放状态栏没有的信息。
	//
	// 档位和进度已经常驻在底部状态栏里，widget 再写一遍就是同一句话占两个地方。
	// 这里改成当前焦点步骤的标题：状态栏给「几分之几、哪个 id」，widget 给「在做什么」。
	const focus = plan ? focusStep(plan) : undefined;
	// 首行 = 品牌标识 + " · " + 标题。标识本身占 16 列，标题留 48 列，
	// 合起来控制在 66 列内，窄终端也不会折行。
	const headline = focus ? truncate(focus.title, 48) : (route ? truncate(route.requirement, 48) : "");
	lines.push({
		tone: "brand",
		text: `pi-super-devteam${headline ? ` · ${headline}` : ""}${enabled ? "" : "（固件已关闭）"}`,
	});

	// —— 待澄清排在最前：它是推进的前置条件，不是可选建议。
	for (const question of clarifications.slice(0, 2)) {
		lines.push({ tone: "warn", text: `⁇ ${truncate(question, 70)}` });
	}

	if (plan) lines.push(...planLines(plan, writeLockStepId));

	// 写锁通常就落在 active 步骤上，此时 ▶ 已经表达了归属，再说一遍是噪声。
	// 只有当锁和 active 步骤对不上时才值得警示——那意味着流程状态不一致。
	if (writeLockStepId && !plan?.steps.some((s) => s.id === writeLockStepId && s.status === "active")) {
		lines.push({ tone: "warn", text: `写锁 ${writeLockStepId} 持有中，但它不是当前活动步骤` });
	}

	if (lastReview) {
		const clean = lastReview.clean && residual.length === 0;
		lines.push({ tone: clean ? "done" : "warn", text: describeReview(lastReview, residual) });
	}

	if (residual.length > 0) {
		lines.push({ tone: "warn", text: `残留 finding ${residual.length} 项，须带入最终 QC` });
	}

	return lines;
}

/** 计划步骤行。id 与标题按显示宽度对齐，否则中文标题会让 owner 列参差不齐。 */
function planLines(plan: Plan, writeLockStepId: string | undefined): WidgetLine[] {
	const { steps, hiddenBefore, hiddenAfter } = selectVisibleSteps(plan, WIDGET_PLAN_LINES);
	const idWidth = Math.min(ID_COL_MAX, Math.max(...steps.map((s) => displayWidth(s.id))));
	const titleWidth = Math.min(TITLE_COL_MAX, Math.max(...steps.map((s) => displayWidth(truncate(s.title, TITLE_COL_MAX)))));

	const lines: WidgetLine[] = [];
	if (hiddenBefore > 0) lines.push({ tone: "dim", text: `  ⋯ 前面还有 ${hiddenBefore} 步` });

	for (const step of steps) {
		const id = padEndWide(truncate(step.id, ID_COL_MAX), idWidth);
		const title = padEndWide(truncate(step.title, TITLE_COL_MAX), titleWidth);
		const lock = step.id === writeLockStepId ? "  ←写锁" : "";
		lines.push({ tone: TONE_BY_STATUS[step.status], text: `${STATUS_ICON[step.status]} ${id}  ${title}  ${step.owner}${lock}` });
	}

	if (hiddenAfter > 0) lines.push({ tone: "dim", text: `  ⋯ 后面还有 ${hiddenAfter} 步` });
	return lines;
}

/**
 * 步骤多于上限时展示焦点附近的窗口，而不是永远前 N 步。
 *
 * 计划一长，前几步很快全变成 done，固定取前 N 步会让 widget 一直停留在
 * 已完成的历史上，当前真正在做的那一步反而看不见。
 */
function selectVisibleSteps(plan: Plan, max: number): { steps: PlanStep[]; hiddenBefore: number; hiddenAfter: number } {
	if (plan.steps.length <= max) return { steps: plan.steps, hiddenBefore: 0, hiddenAfter: 0 };

	const focus = focusStep(plan);
	const focusIndex = focus ? plan.steps.indexOf(focus) : 0;
	const start = Math.min(Math.max(0, focusIndex - Math.floor(max / 2)), plan.steps.length - max);

	return {
		steps: plan.steps.slice(start, start + max),
		hiddenBefore: start,
		hiddenAfter: plan.steps.length - start - max,
	};
}

/** 去掉色调，供非 TUI 场景和 `/dev-status` 的折叠态复用。 */
export function widgetToPlainLines(lines: WidgetLine[] | undefined): string[] {
	return lines?.map((line) => line.text) ?? [];
}

// ---------------------------------------------------------------- 评审进度

/**
 * 一律使用确定单宽的符号，不用 emoji。
 *
 * emoji 的终端显示宽度（⏳ 是 U+23F3，落在常见宽字符区间之外却按两列渲染）
 * 在不同终端和字体下并不一致，一旦判断错整列就会错位。对齐的可靠性比图标的
 * 表现力更重要。
 */
const CRITIC_ICON: Record<CriticProgressSeat["status"], string> = {
	pending: "·",
	running: "▸",
	done: "✓",
	failed: "✗",
};

function formatElapsed(ms: number): string {
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

/**
 * 评审进行中的实时进度。
 *
 * 评审要拉起多个子进程、耗时以分钟计，期间用户只能干等。只报一个
 * 「2/3」的计数器有两个问题：看不出谁在跑、跑了多久（分不清进行中和卡死），
 * 也看不出失败的席位到底为什么失败——而失败原因决定了用户该补评还是该改配置。
 * 所以这里把每席的状态、耗时和结论都摊开。
 */
export function renderCriticProgress(state: { done: number; total: number; seats: CriticProgressSeat[] }): string {
	const running = state.seats.filter((s) => s.status === "running").length;
	// 并发窗口下没有单一起点，用最长的那一席近似整体墙钟时间。
	const elapsed = state.seats.reduce((max, s) => Math.max(max, s.elapsedMs), 0);

	const header =
		`只读评审 ${state.done}/${state.total} 席完成` +
		(running > 0 ? ` · ${running} 席进行中` : "") +
		(elapsed > 0 ? ` · 已用 ${formatElapsed(elapsed)}` : "");

	const nameWidth = Math.max(...state.seats.map((s) => displayWidth(s.seat)));
	const lines = state.seats.map((s) => {
		const time = s.status === "pending" ? "" : formatElapsed(s.elapsedMs);
		const note = s.note ?? (s.status === "running" ? "进行中…" : s.status === "pending" ? "排队中" : "");
		return `${CRITIC_ICON[s.status]} ${padEndWide(s.seat, nameWidth)}  ${time.padStart(6)}  ${note}`;
	});

	return [header, ...lines].join("\n");
}

// ---------------------------------------------------------------- 完整报告

/** `/dev-status` 命令的完整状态报告（Markdown）。 */
export function renderStatusReport(snapshot: UiSnapshot): string {
	const { route, plan, enabled, writeLockStepId, lastReview, lastVerify } = snapshot;
	const sections: string[] = ["# dev 状态"];

	sections.push(enabled ? "自动路由：开启" : "自动路由：**关闭**（仅在显式 /dev 时介入）");

	// -------- 路由卡
	if (route) {
		sections.push(
			[
				"## 路由",
				"",
				`- 目标：${route.requirement}`,
				`- 类别：${route.class} / ${route.kind} / ${route.depth}`,
				`- 团队：${route.team.join(", ") || "（未召集）"}`,
				`- 理由：${route.rationale}`,
				`- 创建：${route.createdAt}`,
				route.clarifications.length > 0
					? `- 待澄清（阻塞推进）：\n${route.clarifications.map((q) => `  - ${q}`).join("\n")}`
					: "- 待澄清：无",
			].join("\n"),
		);
	} else {
		sections.push("## 路由\n\n当前没有活动路由。");
	}

	// -------- 计划表
	if (plan) {
		const progress = planProgress(plan);
		sections.push(
			[
				"## 计划",
				"",
				`slug：${plan.slug}　进度：${progress.done}/${progress.total} done` +
					`　active ${progress.active}　pending ${progress.pending}　blocked ${progress.blocked}`,
				// allDone 为 false 时不允许出现「已完成」措辞：部分完成就是部分完成。
				progress.allDone ? "整体：全部步骤已完成" : "整体：**尚未全部完成**",
				"",
				renderPlanMarkdown(plan),
			].join("\n"),
		);
	} else {
		sections.push("## 计划\n\n当前没有计划。");
	}

	// -------- 写锁
	sections.push(
		["## 写锁", "", writeLockStepId ? `由步骤 \`${writeLockStepId}\` 持有，其余席位只读。` : "空闲，无人持有。"].join(
			"\n",
		),
	);

	// -------- 最近验收
	if (lastVerify) {
		const rows = lastVerify.checks.map(
			(c) => `| ${c.name} | ${c.status} | ${c.exitCode ?? "-"} | ${(c.command ?? "-").replace(/\|/g, "\\|")} |`,
		);
		sections.push(
			[
				"## 最近验收",
				"",
				describeVerify(lastVerify),
				`时间：${lastVerify.at}`,
				"",
				"| 检查 | 结果 | exit | 命令 |",
				"|---|---|---|---|",
				...rows,
			].join("\n"),
		);
	} else {
		sections.push("## 最近验收\n\n尚无验收记录。");
	}

	// -------- 最近评审
	if (lastReview) {
		const residual = plan ? residualFindings(plan) : [];
		const verdictRows = lastReview.verdicts.map((v) => {
			// absent 独立成列：把缺席显示成 accepts=false 会让人误以为该席提出了反对，
			// 显示成 accepts=true 更糟 —— 那是把「没人看过」当成「看过且通过」。
			const state = v.absent ? `缺席（${v.absentReason ?? "未返回可解析裁决"}）` : v.accepts ? "接受" : "不接受";
			return `| ${v.role} | ${state} | ${v.blocking.length} | ${v.advisory.length} | ${v.evidence.length} |`;
		});

		sections.push(
			[
				"## 最近评审",
				"",
				describeReview(lastReview, residual),
				`步骤：${lastReview.stepId}　轮次：R${lastReview.round}　时间：${lastReview.at}`,
				"",
				"| 席位 | 裁决 | blocking | advisory | 证据 |",
				"|---|---|---|---|---|",
				...verdictRows,
				"",
				lastReview.mergedBlocking.length > 0
					? `合并后的 blocking：\n${lastReview.mergedBlocking.map((b) => `- ${b}`).join("\n")}`
					: "合并后的 blocking：无",
			].join("\n"),
		);
	} else {
		sections.push("## 最近评审\n\n尚无评审记录。");
	}

	// -------- 残留 finding
	const residual = plan ? residualFindings(plan) : [];
	sections.push(
		[
			"## 残留 finding",
			"",
			residual.length > 0
				? `${residual.length} 项在评审结算后仍未关闭，必须带入最终 QC：\n${residual.map((f) => `- ${f}`).join("\n")}`
				: "无。",
		].join("\n"),
	);

	return sections.join("\n\n");
}
