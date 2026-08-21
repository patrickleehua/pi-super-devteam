/**
 * 界面渲染的回归检查。
 *
 * 这一组盯的是两类实际踩过的问题：
 * 1. widget 在无事可报时仍然占地方（fast 档只路由过一次，却把用户刚说的话复述回去）；
 * 2. 中文与符号的显示宽度算错导致整列错位。
 *
 * 宽度在这里独立实现一遍，不复用 ui.ts 的内部函数：若两边共用同一个有 bug 的
 * 宽度算法，测试会跟着一起错，等于没测。
 */

import { buildPlan } from "../src/plan.ts";
import type { Plan, RoutePlan, Seat } from "../src/types.ts";
import { renderCriticProgress, renderStatus, renderWidget, widgetToPlainLines } from "../src/ui.ts";
import { Harness } from "./harness.ts";

const OWNERS: Seat[] = ["architect", "backend-engineer", "frontend-engineer", "security-engineer"];

function route(over: Partial<RoutePlan> = {}): RoutePlan {
	return {
		requirement: "写入一个md文件给我留档",
		class: "quick_edit",
		kind: "docs_only",
		depth: "fast",
		team: [],
		rationale: "",
		clarifications: [],
		createdAt: "",
		...over,
	};
}

function samplePlan(): Plan {
	const plan = buildPlan("todolist", "给待办加分享能力", [
		{ id: "contract", title: "定义分享 API 合同", owner: "architect", acceptance: "build-test" },
		{ id: "be-share", title: "实现分享接口与鉴权", owner: "backend-engineer", dependsOn: ["contract"], acceptance: "build-test" },
		{ id: "fe-share", title: "分享面板与复制链接交互", owner: "frontend-engineer", dependsOn: ["contract"], acceptance: "build-test" },
		{ id: "audit", title: "只读安全评审", owner: "security-engineer", kind: "review", dependsOn: ["be-share"], acceptance: "review-clean" },
	]);
	plan.steps[0].status = "done";
	plan.steps[1].status = "active";
	return plan;
}

/** 独立实现的显示宽度：CJK 与全角占两列。 */
function width(text: string): number {
	let total = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		const wide =
			(code >= 0x1100 && code <= 0x115f) ||
			(code >= 0x2e80 && code <= 0xa4cf) ||
			(code >= 0xac00 && code <= 0xd7a3) ||
			(code >= 0xf900 && code <= 0xfaff) ||
			(code >= 0xfe30 && code <= 0xfe6f) ||
			(code >= 0xff00 && code <= 0xff60) ||
			(code >= 0xffe0 && code <= 0xffe6);
		total += wide ? 2 : 1;
	}
	return total;
}

export function runUiChecks(): { passed: number; failed: number } {
	const h = new Harness("界面渲染");

	// —— 显示门槛：这正是用户截图里的情形，只路由过一次不该占用编辑器上方空间。
	h.check("fast 档只有路由时不显示 widget", renderWidget({ route: route(), plan: null, enabled: true }), undefined);
	h.check("完全空状态不显示 widget", renderWidget({ route: null, plan: null, enabled: true }), undefined);

	// 但阻塞推进的信息即使没有计划也必须显示出来。
	h.check(
		"有待澄清时仍显示 widget",
		renderWidget({ route: route({ clarifications: ["数据要不要跨租户共享？"] }), plan: null, enabled: true }) !== undefined,
		true,
	);
	h.check(
		"持有写锁时仍显示 widget",
		renderWidget({ route: route(), plan: null, enabled: true, writeLockStepId: "be-share" }) !== undefined,
		true,
	);

	const plan = samplePlan();
	const lines = widgetToPlainLines(renderWidget({ route: route({ depth: "standard" }), plan, enabled: true, writeLockStepId: "be-share" }));

	h.check("有计划时显示 widget", lines.length > 0, true);
	h.check("首行带 pi-super-devteam 标识", lines[0]?.startsWith("pi-super-devteam"), true);
	h.check("不再出现「团队 0 席」这类空字段", lines.some((l) => l.includes("团队")), false);

	// 档位和进度常驻在底部状态栏，widget 再写一遍就是同一句话占两个地方。
	// 首行应当给状态栏没有的信息：当前在做什么。
	h.check("首行不重复状态栏的档位", lines[0]?.includes("standard·"), false);
	h.check("首行不重复状态栏的进度", /\d+\/\d+/.test(lines[0] ?? ""), false);
	h.check("首行给出当前焦点步骤", lines[0]?.includes("实现分享接口与鉴权"), true);

	// 已交付完的计划属于历史，不该继续占着编辑器上方。
	const finished = samplePlan();
	for (const step of finished.steps) step.status = "done";
	h.check(
		"计划全部结算后收起 widget",
		renderWidget({ route: route({ depth: "standard" }), plan: finished, enabled: true }),
		undefined,
	);

	// 但残留 finding 是未关闭的问题，必须一直可见。
	const finishedWithResidual = samplePlan();
	for (const step of finishedWithResidual.steps) step.status = "done";
	finishedWithResidual.steps[3].residualFindings = ["登录失败路径没有测试"];
	h.check(
		"有残留 finding 时即使全部结算也显示",
		renderWidget({ route: route({ depth: "standard" }), plan: finishedWithResidual, enabled: true }) !== undefined,
		true,
	);

	// —— 对齐：owner 列在所有步骤行必须从同一列开始，否则中文标题会让整块参差。
	const stepLines = lines.filter((line) => /^[✓▸·✗] /.test(line));
	h.check("四个步骤都渲染出来", stepLines.length, 4);

	const ownerStarts = stepLines.map((line) => {
		const owner = OWNERS.find((o) => line.includes(o));
		return owner ? width(line.slice(0, line.indexOf(owner))) : -1;
	});
	h.check("owner 列全部对齐", new Set(ownerStarts).size, 1);
	h.check("owner 列定位成功", ownerStarts.includes(-1), false);
	h.check("写锁步骤有标记", stepLines.some((l) => l.includes("←写锁")), true);

	// —— 图标必须是单宽字符，否则对齐无从谈起。
	for (const line of stepLines) {
		h.check(`步骤行图标单宽 <${line.slice(0, 1)}>`, width(line.slice(0, 1)), 1);
	}

	// —— 状态栏
	h.check("关闭固件时状态栏明示", renderStatus({ route: route(), plan: null, enabled: false })?.includes("dev off"), true);
	h.check("空状态时状态栏返回 undefined", renderStatus({ route: null, plan: null, enabled: true }), undefined);

	// —— 评审进度：截图里 "product-manager failed" 完全看不出原因，这是关键缺陷。
	const progress = renderCriticProgress({
		done: 2,
		total: 4,
		seats: [
			{ seat: "security-engineer", status: "done", elapsedMs: 28_000, note: "3 blocking / 5 advisory" },
			{ seat: "product-manager", status: "failed", elapsedMs: 12_000, note: "席位定义缺失" },
			{ seat: "qa-engineer", status: "running", elapsedMs: 84_000 },
			{ seat: "devops-engineer", status: "pending", elapsedMs: 0 },
		],
	});

	h.check("进度列出全部席位", progress.split("\n").length, 5);
	h.check("失败席位给出原因", progress.includes("席位定义缺失"), true);
	h.check("进行中席位显示耗时", progress.includes("1m24s"), true);
	h.check("完成席位显示结论", progress.includes("3 blocking"), true);
	h.check("排队席位可见", progress.includes("排队中"), true);

	const progressLines = progress.split("\n").slice(1);
	const seatStarts = progressLines.map((line) => width(line.slice(0, 2)));
	h.check("进度行图标列对齐", new Set(seatStarts).size, 1);

	return h.report();
}
