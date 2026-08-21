/**
 * pi-subagents 集成层。
 *
 * pi-subagents 已经把并行扇出、git worktree 隔离、FleetView 可视化、向运行中的
 * 子代理投递消息这些基础设施做完了。pi-super-devteam 的价值在治理（路由、计划、验收、
 * 诚实交付），不在重造执行层，所以这里只做一层薄桥接。
 *
 * 桥接分两条路径，划分依据是「谁必须掌控结果」：
 *
 * - **只读评审**仍由 pi-super-devteam 自己执行。八席位的结构化裁决、去重合并、有界结算
 *   是「事实控环」的落点，交出去就等于把质量门交给了别人。这条路径只借用
 *   `external-runs` 把席位登记进 FleetView，让用户看得见。
 * - **worktree 并行实现**走 RPC `spawn`。它需要的分支、patch、交接清单和清理
 *   都是成熟的生命周期，自己重写一遍只会更差。
 *
 * 整层可降级：pi-subagents 没装就返回不可用，调用方退回自建实现。这正是
 * 第四条宪法「所有增强能力都不得成为存活的单点依赖」。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Seat } from "./types.ts";

const RPC_REQUEST = "subagents:rpc:v1:request";
const replyChannel = (requestId: string) => `subagents:rpc:v1:reply:${requestId}`;

/** ping 的超时。只是探活，不该让启动卡住。 */
const PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_TIMEOUT_MS = 20_000;

export interface FleetCapabilities {
	available: boolean;
	/** 能否向运行中的子代理投递消息。 */
	steer: boolean;
	/** 能否查询舰队状态。 */
	fleetStatus: boolean;
	/** 不可用时说明原因，便于在交付说明里如实披露降级。 */
	reason?: string;
}

interface RpcReply {
	success: boolean;
	data?: Record<string, unknown>;
	error?: { code?: string; message?: string };
}

/**
 * 发一次进程内 RPC。
 *
 * 必带超时并在任何出口移除监听：pi-subagents 不在时没有人会回复，
 * 不设超时会让调用方永久挂起，而残留的监听器会在长会话里累积成泄漏。
 */
export async function fleetRequest(
	pi: ExtensionAPI,
	method: string,
	params: Record<string, unknown> = {},
	timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<RpcReply> {
	const requestId = crypto.randomUUID();
	const channel = replyChannel(requestId);

	return new Promise<RpcReply>((resolve) => {
		let settled = false;

		const finish = (reply: RpcReply) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			// 事件总线的解绑方法不在公开类型里，能解就解：监听器绑在一次性 requestId 上，
			// 解不掉也不会被再次触发，只是长会话里会留下少量死监听。
			const bus = pi.events as unknown as { off?: (channel: string, handler: (data: unknown) => void) => void };
			try {
				bus.off?.(channel, handler);
			} catch {
				// 忽略：解绑失败不影响本次结果。
			}
			resolve(reply);
		};

		const handler = (reply: unknown) => finish(normalizeReply(reply));

		// 这个 timer 刻意不 unref。unref 过的定时器不会维持事件循环，当 RPC 没有任何
		// 回复时（pi-subagents 未安装，正是最常见的情形）进程会在超时前直接退出，
		// Promise 永不 resolve，调用方静默挂起 —— 超时机制反而失效了。
		const timer = setTimeout(
			() => finish({ success: false, error: { code: "timeout", message: `RPC ${method} 超时（${timeoutMs}ms）` } }),
			timeoutMs,
		);

		try {
			pi.events.on(channel, handler);
			pi.events.emit(RPC_REQUEST, { version: 1, requestId, method, params });
		} catch (error) {
			finish({ success: false, error: { code: "emit_failed", message: error instanceof Error ? error.message : String(error) } });
		}
	});
}

function normalizeReply(reply: unknown): RpcReply {
	if (!reply || typeof reply !== "object") {
		return { success: false, error: { code: "malformed", message: "回复不是对象" } };
	}
	const record = reply as Record<string, unknown>;
	return {
		success: record.success === true,
		data: (record.data as Record<string, unknown>) ?? undefined,
		error: (record.error as RpcReply["error"]) ?? undefined,
	};
}

/**
 * 探测 pi-subagents 是否可用及其能力。
 *
 * 走 `ping` 而不是检查包是否安装：装了但版本不匹配、或 RPC 未就绪时，
 * 能力探测才是可信的判据。
 */
export async function probeFleet(pi: ExtensionAPI): Promise<FleetCapabilities> {
	const reply = await fleetRequest(pi, "ping", {}, PROBE_TIMEOUT_MS);

	if (!reply.success) {
		return {
			available: false,
			steer: false,
			fleetStatus: false,
			reason: reply.error?.message ?? "pi-subagents 未响应（未安装或 RPC 未就绪）",
		};
	}

	const capabilities = (reply.data?.capabilities as Record<string, unknown>) ?? {};
	return {
		available: true,
		steer: capabilities.nonRecoveringSteer !== undefined || "steer" in capabilities,
		fleetStatus: Boolean(capabilities.fleetStatus),
	};
}

// ---------------------------------------------------------------- 并行派发

export interface DispatchItem {
	/** 稳定键，用于 runs.steer 定位；同时也是计划步骤 id。 */
	key: string;
	/** 席位 id。pi-subagents 的项目级发现路径就是 .pi/agents/**\/*.md，八席位可直接引用。 */
	agent: Seat | string;
	task: string;
	/** 写步骤应当隔离；只读步骤没必要付出建分支的成本。 */
	worktree: boolean;
}

/**
 * 生成 workflowScript。
 *
 * 任务文本一律走 JSON.stringify 嵌入：这些内容来自用户目标和计划步骤，
 * 直接拼进代码字符串会因为引号、反引号或换行破坏脚本，甚至改变脚本语义。
 *
 * 脚本里不写 async 辅助函数 —— pi-subagents 明确拒绝嵌套 async helper，
 * 因为那会让子进程启动在 Bun 下无法被观测到。
 */
export function buildParallelScript(items: DispatchItem[]): string {
	const entries = items
		.map(
			(item) =>
				`  { key: ${JSON.stringify(item.key)}, agent: ${JSON.stringify(item.agent)}, ` +
				`task: ${JSON.stringify(item.task)}, worktree: ${item.worktree ? "true" : "false"} }`,
		)
		.join(",\n");

	return [
		"const results = await runs.all([",
		entries,
		"]);",
		// 只回传编排需要的字段：完整输出可能很大，而 pi-super-devteam 真正要的是
		// 产物路径（用于合并）和结论摘要。
		"return results.map((result, index) => ({",
		"  key: result.key ?? index,",
		"  output: result.output,",
		"  artifactPaths: result.artifactPaths ?? [],",
		"}));",
	].join("\n");
}

/** 并行派发一批步骤。返回 runId，供后续 steer 或状态查询使用。 */
export async function dispatchParallel(
	pi: ExtensionAPI,
	items: DispatchItem[],
	timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<{ ok: true; runId: string } | { ok: false; reason: string }> {
	if (items.length === 0) return { ok: false, reason: "没有可派发的步骤" };

	const reply = await fleetRequest(
		pi,
		"spawn",
		{ workflowScript: buildParallelScript(items), context: "fresh", async: true },
		timeoutMs,
	);

	if (!reply.success) {
		return { ok: false, reason: reply.error?.message ?? "spawn 失败" };
	}

	const runId = typeof reply.data?.runId === "string" ? reply.data.runId : undefined;
	if (!runId) return { ok: false, reason: "spawn 未返回 runId" };

	return { ok: true, runId };
}

/** 向运行中的子代理投递消息。 */
export async function steerRun(
	pi: ExtensionAPI,
	runId: string,
	message: string,
	mode: "steer" | "follow_up" | "auto" = "auto",
): Promise<{ ok: boolean; detail: string }> {
	const reply = await fleetRequest(pi, "steer", { id: runId, message, mode });
	if (!reply.success) return { ok: false, detail: reply.error?.message ?? "steer 失败" };

	const status = typeof reply.data?.deliveryStatus === "string" ? reply.data.deliveryStatus : "delivered";
	return { ok: true, detail: status === "queued" ? "已排队，子代理空闲后投递" : "已投递" };
}

/** 查询当前会话的舰队状态。 */
export async function fleetSnapshot(pi: ExtensionAPI): Promise<Record<string, unknown> | null> {
	const reply = await fleetRequest(pi, "status", {});
	return reply.success ? ((reply.data?.fleet as Record<string, unknown>) ?? null) : null;
}

// ---------------------------------------------------------------- FleetView 登记

/**
 * 把 pi-super-devteam 自己执行的作业登记进 FleetView。
 *
 * 评审席由 pi-super-devteam 亲自 spawn（结构化裁决必须自己掌控），但那样它们默认不会
 * 出现在 FleetView 里，用户就看不到这几分钟究竟在跑什么。external-runs 正是
 * 为这种「执行归调用方、展示归 FleetView」的场景准备的。
 *
 * 注意它是 display-only：FleetView 不会为外部作业提供 stop / steer 控制，
 * 生命周期仍由 pi-super-devteam 负责。
 */
export interface ExternalRunRecord {
	id: string;
	sessionId: string;
	label: string;
	state: "running" | "completed" | "failed";
	startedAt: number;
	currentAction?: string;
	updatedAt?: number;
	endedAt?: number;
	preview?: string;
	reportPath?: string;
}

type ExternalRunsModule = {
	registerExternalRun: (record: Record<string, unknown>) => void;
	updateExternalRun: (sessionId: string, id: string, patch: Record<string, unknown>) => void;
	unregisterExternalRun: (sessionId: string, id: string) => void;
};

/**
 * 动态载入 external-runs。
 *
 * 用动态 import 而不是顶层 import：pi-subagents 是可选依赖，顶层引用会让
 * 未安装它的项目连扩展都加载不起来 —— 那就把「可降级」变成了硬依赖。
 */
async function loadExternalRuns(): Promise<ExternalRunsModule | null> {
	try {
		// specifier 存成变量是有意的：pi-subagents 是可选依赖，写成字面量会让
		// TypeScript 在未安装它的项目里报模块解析失败，而这恰恰是必须支持的场景。
		const specifier = "pi-subagents/external-runs";
		return (await import(specifier)) as unknown as ExternalRunsModule;
	} catch {
		return null;
	}
}

export async function publishRun(record: ExternalRunRecord): Promise<boolean> {
	const mod = await loadExternalRuns();
	if (!mod) return false;
	try {
		mod.registerExternalRun({ ...record, source: "pi-super-devteam" });
		return true;
	} catch {
		// 展示登记失败绝不能影响真正的评审执行。
		return false;
	}
}

export async function patchRun(sessionId: string, id: string, patch: Partial<ExternalRunRecord>): Promise<void> {
	const mod = await loadExternalRuns();
	if (!mod) return;
	try {
		mod.updateExternalRun(sessionId, id, { ...patch, updatedAt: Date.now() });
	} catch {
		// 同上：展示层异常不回传给执行层。
	}
}

export async function retireRun(sessionId: string, id: string): Promise<void> {
	const mod = await loadExternalRuns();
	if (!mod) return;
	try {
		mod.unregisterExternalRun(sessionId, id);
	} catch {
		// 同上。
	}
}
