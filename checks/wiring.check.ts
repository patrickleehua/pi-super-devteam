/**
 * 注册链路检查：用一个假的 ExtensionAPI 调用扩展工厂。
 *
 * 这一组能抓住的是「加载即失败」类问题——typebox schema 构造错误、导出签名对不上、
 * 工具漏注册。这些在 pi 里的表现往往是扩展静默不生效，比抛异常更难排查。
 */

import * as os from "node:os";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import createDev, { renderToolResult } from "../src/index.ts";
import { sessionScope, writeRoute } from "../src/store.ts";
import type { RoutePlan } from "../src/types.ts";
import { Harness } from "./harness.ts";

/** 主题在非交互模式下不初始化，这里只需要恒等着色函数即可驱动渲染路径。 */
const FAKE_THEME = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

function toolResult(text: string) {
	return { content: text ? [{ type: "text" as const, text }] : [], details: {} };
}

const EXPECTED_TOOLS = ["dev_route", "dev_plan", "dev_verify", "dev_review", "dev_dispatch", "dev_steer", "dev_deliver", "dev_note", "dev_lesson"];
const EXPECTED_COMMANDS = ["dev", "dev-status", "dev-fleet", "dev-off", "dev-on", "dev-unlock", "dev-adopt-legacy"];
const EXPECTED_EVENTS = ["session_start", "before_agent_start", "agent_settled", "tool_call", "session_shutdown"];

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

export async function runWiringChecks(): Promise<{ passed: number; failed: number }> {
	const h = new Harness("注册链路");

	const tools: Array<{ name: string; params: unknown; hasRenderResult: boolean }> = [];
	const commands: string[] = [];
	const events: string[] = [];
	const eventHandlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
	const entryRenderers: string[] = [];
	const appendedEntries: string[] = [];
	const sentMessages: string[] = [];
	const handlers = new Map<string, CommandHandler>();

	const fake = {
		registerTool: (def: { name: string; parameters: unknown; renderResult?: unknown }) => {
			tools.push({ name: def.name, params: def.parameters, hasRenderResult: typeof def.renderResult === "function" });
		},
		registerCommand: (name: string, options: { handler: CommandHandler }) => {
			commands.push(name);
			handlers.set(name, options.handler);
		},
		registerEntryRenderer: (customType: string) => {
			entryRenderers.push(customType);
		},
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => {
			events.push(event);
			eventHandlers.set(event, handler);
		},
		exec: async () => ({ stdout: "", stderr: "", code: 0 }),
		sendMessage: (message: { customType?: string }) => {
			sentMessages.push(message.customType ?? "?");
		},
		sendUserMessage: () => {},
		appendEntry: (customType: string) => {
			appendedEntries.push(customType);
		},
	} as unknown as ExtensionAPI;

	try {
		createDev(fake);
	} catch (error) {
		h.fail(`扩展工厂抛出异常：${error instanceof Error ? error.message : String(error)}`);
		return h.report();
	}

	for (const name of EXPECTED_TOOLS) h.check(`工具已注册 ${name}`, tools.some((t) => t.name === name), true);
	for (const name of EXPECTED_COMMANDS) h.check(`命令已注册 /${name}`, commands.includes(name), true);
	for (const name of EXPECTED_EVENTS) h.check(`事件已订阅 ${name}`, events.includes(name), true);

	// schema 必须可序列化成 JSON Schema，否则模型侧拿到的是坏定义。
	for (const tool of tools) {
		let serialized = "";
		try {
			serialized = JSON.stringify(tool.params) ?? "";
		} catch (error) {
			h.fail(`工具 ${tool.name} 的 parameters 无法序列化：${String(error)}`);
			continue;
		}
		h.check(`工具 ${tool.name} 的 parameters 非空`, serialized !== "" && serialized !== "{}", true);
	}

	// —— 工具结果渲染：这些工具返回的都是 Markdown，不挂渲染器就会把 ## 和表格
	// 管道符原样摆给用户看。
	for (const tool of tools) {
		h.check(`工具 ${tool.name} 挂了结果渲染器`, tool.hasRenderResult, true);
	}

	// 渲染必须在主题未初始化时也不抛错。这里就是非交互环境，正好覆盖降级路径：
	// 一个工具结果的渲染异常不应该把整个 TUI 带崩。
	try {
		const expandedOut = renderToolResult(toolResult("## 工作协议\n- 第一条\n- 第二条"), { expanded: true, isPartial: false }, FAKE_THEME).render(76);
		h.check("Markdown 渲染返回行数组", Array.isArray(expandedOut), true);
		h.check("渲染降级后仍保留内容", expandedOut.join("\n").includes("工作协议"), true);

		const long = Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行`).join("\n");
		const collapsedOut = renderToolResult(toolResult(long), { expanded: false, isPartial: false }, FAKE_THEME)
			.render(76)
			.join("\n");
		h.check("折叠态提示剩余行数", collapsedOut.includes("还有 14 行"), true);
		h.check("折叠态不展示全部内容", collapsedOut.includes("第 20 行"), false);

		const partialOut = renderToolResult(toolResult("只读评审 1/3 席完成"), { expanded: false, isPartial: true }, FAKE_THEME)
			.render(76)
			.join("\n");
		h.check("流式进度按纯文本渲染", partialOut.includes("只读评审 1/3 席完成"), true);

		const emptyOut = renderToolResult(toolResult(""), { expanded: false, isPartial: false }, FAKE_THEME).render(76).join("\n");
		h.check("空输出有占位文案", emptyOut.includes("无输出"), true);
	} catch (error) {
		h.fail(`工具结果渲染抛出异常：${error instanceof Error ? error.message : String(error)}`);
	}

	// /dev-status 的输出通道：这里真的把 handler 跑一遍。
	//
	// 曾经的实现走 sendMessage + deliverAs:"nextTurn"，结果是状态要等下一轮对话
	// 才显示，而且那份纯展示文本被当成消息喂进了模型上下文。两个症状同一个根因，
	// 光看注册清单查不出来，必须执行。
	h.check("dev-status 的 entry 渲染器已注册", entryRenderers.includes("dev-status"), true);

	const statusHandler = handlers.get("dev-status");
	if (!statusHandler) {
		h.fail("dev-status 没有注册 handler，无法验证输出通道");
		return h.report();
	}

	// 指向一个不存在的 cwd，让状态读取走空分支：这一组只关心走哪条输出通道。
	const emptyCwd = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-dev-checks-no-state-"));
	const fakeCtx = {
		cwd: emptyCwd,
		mode: "tui",
		hasUI: true,
		ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {}, confirm: async () => false },
	} as unknown as ExtensionCommandContext;

	try {
		await statusHandler("", fakeCtx);
		h.check("dev-status 立即写入自定义 entry", appendedEntries.includes("dev-status"), true);
		h.check("dev-status 不向模型上下文发消息", sentMessages.length, 0);
	} catch (error) {
		h.fail(`dev-status handler 抛出异常：${error instanceof Error ? error.message : String(error)}`);
	}

	const lifecycle = eventHandlers.get("session_start");
	if (!lifecycle) {
		h.fail("session_start 没有 handler，无法验证会话 UI 生命周期");
		return h.report();
	}
	const lifecycleCalls: Array<{ kind: string; value: unknown }> = [];
	const lifecycleUi = {
		setStatus: (_key: string, value: unknown) => lifecycleCalls.push({ kind: "status", value }),
		setWidget: (_key: string, value: unknown) => lifecycleCalls.push({ kind: "widget", value }),
		notify: () => {},
		confirm: async () => false,
	};
	const lifecycleManager = {
		getSessionId: () => "lifecycle-session",
		getSessionFile: () => undefined,
		getBranch: () => [],
	};
	const lifecycleCtx = {
		cwd: emptyCwd,
		mode: "tui",
		hasUI: true,
		ui: lifecycleUi,
		sessionManager: lifecycleManager,
	};
	try {
		await lifecycle({ type: "session_start", reason: "new" }, lifecycleCtx);
		h.check("new session 清除旧 status", lifecycleCalls.some((call) => call.kind === "status" && call.value === undefined), true);
		h.check("new session 清除旧 widget", lifecycleCalls.some((call) => call.kind === "widget" && call.value === undefined), true);

		const resumeRoute: RoutePlan = {
			requirement: "resume-only-route",
			class: "build",
			kind: "bugfix",
			depth: "standard",
			team: [],
			rationale: "test",
			clarifications: [],
			createdAt: "",
		};
		await writeRoute(sessionScope(emptyCwd, "lifecycle-session"), resumeRoute);
		lifecycleCalls.length = 0;
		await lifecycle({ type: "session_start", reason: "resume" }, lifecycleCtx);
		h.check("resume 使用当前 session route", lifecycleCalls.some((call) => typeof call.value === "string" && call.value.includes("standard·bugfix")), true);
	} catch (error) {
		h.fail(`session_start 生命周期检查抛出异常：${error instanceof Error ? error.message : String(error)}`);
	}
	await fsp.rm(emptyCwd, { recursive: true, force: true });

	return h.report();
}
