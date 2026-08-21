/**
 * 只读并行评审。
 *
 * 评审席从主会话 fork 出独立的 pi 子进程，各自拥有隔离上下文，可以同时评审，
 * 但**只能读**。只读不是靠提示词自律实现的，而是靠 `--tools` 白名单在进程参数
 * 层面硬保证 —— 提示词可以被长上下文冲淡、被产物里的文字影响，工具白名单不会。
 *
 * 另一条纪律：事实控环，意见辅助。评审 verdict 是 advisory 输入，它形成修复清单，
 * 但循环是否终止由确定性验收决定。因此本文件里任何一席的失败都必须降级为「缺席」
 * 而不是抛异常：一个评审席拿不到结论，不能卡死整个团队，更不能被当成通过。
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { BUDGET } from "./route.ts";
import type { Seat, Verdict } from "./types.ts";

/**
 * 宪法级只读白名单。
 *
 * 这是整个并行评审能够安全存在的前提：多个子进程同时观察同一份工作区，只要有
 * 任何一个能写，单写者串行执行的保证就被破坏了 —— 冲突的写入无法归因到具体席位，
 * 产物也不再对应任何一次可复现的验收。所以白名单是常量，不接受参数覆盖，
 * 席位定义只能在它之内做减法（见 resolveTools）。
 */
const READONLY_TOOLS = ["read", "grep", "find", "ls"] as const;

/**
 * 席位定义的查找顺序：项目级优先，包自带兜底。
 *
 * 项目级放在前面是为了让使用者能覆盖单个席位的评审重点（例如给安全席补上本项目
 * 特有的攻击面），而不必 fork 整个包。
 *
 * 包自带的那一份是 `pi install` 之后的唯一来源 —— 那种安装方式下用户项目里
 * 根本不存在 `.pi/agents/`，只查项目级会让八席全部变成「定义缺失」而缺席，
 * 评审静默退化成什么都没做。
 */
const PROJECT_AGENTS_DIR = [".pi", "agents"];
const BUNDLED_AGENTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "agents");

/** 单席超时。评审是只读扫描，超过这个时间基本意味着子进程卡住而不是在思考。 */
const CRITIC_TIMEOUT_MS = 5 * 60 * 1000;

/** SIGTERM 之后的宽限期，到期升级为 SIGKILL。参照官方 subagent 示例。 */
const KILL_GRACE_MS = 5000;

/**
 * 单条 finding 的长度上限。
 *
 * 评审意见会进账本、进交付报告、再回喂给主模型。一个失控的席位把整段源码贴进
 * blocking 会污染后续所有回合，截断比事后清理便宜。
 */
const ITEM_LIMIT = 600;

export interface CriticContext {
	cwd: string;
	goal: string;
	stepTitle?: string;
	scope: string;
	blackboard?: string;
	deterministicFindings?: string[];
}

export interface RunCriticsOptions {
	seats: Seat[];
	context: CriticContext;
	model?: string;
	signal?: AbortSignal;
	onProgress?: (state: {
		seat: Seat;
		status: "running" | "done" | "failed";
		done: number;
		total: number;
		/** 全部席位的当前状态，供调用方渲染完整进度而不是只显示最后一个事件。 */
		seats: CriticProgressSeat[];
	}) => void;
}

/** 单个评审席在进度上报里的状态。 */
export interface CriticProgressSeat {
	seat: Seat;
	status: "pending" | "running" | "done" | "failed";
	/** 已耗时毫秒：running 时是进行中的时长，结束后是总时长。 */
	elapsedMs: number;
	/** 结束后的一句话结论；失败时是缺席原因。 */
	note?: string;
}

export interface MergedReview {
	clean: boolean;
	blocking: string[];
	advisory: string[];
	evidence: string[];
	absentSeats: Seat[];
}

/** 从 `.pi/agents/<seat>.md` 读出的席位定义。 */
interface SeatAgent {
	systemPrompt: string;
	model?: string;
	tools?: string[];
}

type SeatFrontmatter = {
	name?: unknown;
	description?: unknown;
	model?: unknown;
	tools?: unknown;
};

/**
 * 调度一组只读评审席。
 *
 * 并发但有窗口：一次拉起全部席位会把本机和上游配额同时打爆，而评审本身没有
 * 时序依赖，用固定窗口逐个补位即可拿到同样的墙钟收益。
 */
export async function runCritics(options: RunCriticsOptions): Promise<Verdict[]> {
	const seats = dedupe(options.seats);
	if (seats.length === 0) return [];

	const total = seats.length;
	let completed = 0;

	const limit = Math.max(1, Math.min(BUDGET.maxConcurrentCritics, seats.length));
	const verdicts: Verdict[] = new Array(seats.length);
	let nextIndex = 0;

	// 每席的实时状态。评审是分钟级的子进程调用，只上报「done/total」会让用户
	// 面对一个几分钟不动的计数器，既看不出谁在跑、跑了多久，也看不出失败的原因。
	const startedAt = new Map<Seat, number>();
	const progress = new Map<Seat, CriticProgressSeat>(
		seats.map((seat) => [seat, { seat, status: "pending" as const, elapsedMs: 0 }]),
	);

	/** 每次上报都带上全部席位的快照，调用方据此渲染完整列表而不是单个事件。 */
	const snapshot = (): CriticProgressSeat[] =>
		seats.map((seat) => {
			const entry = progress.get(seat) as CriticProgressSeat;
			const since = startedAt.get(seat);
			// 进行中的席位要持续累加耗时，否则界面上看不出它是在跑还是卡死了。
			return entry.status === "running" && since !== undefined ? { ...entry, elapsedMs: Date.now() - since } : entry;
		});

	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= seats.length) return;
			const seat = seats[current];

			const began = Date.now();
			startedAt.set(seat, began);
			progress.set(seat, { seat, status: "running", elapsedMs: 0 });
			options.onProgress?.({ seat, status: "running", done: completed, total, seats: snapshot() });

			// 这里不 try/catch 外层是因为 reviewSeat 本身承诺不抛：任何异常路径
			// 都在内部收敛成 absent verdict，避免一席异常带走整个 worker。
			const verdict = await reviewSeat(seat, options);
			verdicts[current] = verdict;
			completed++;

			progress.set(seat, {
				seat,
				status: verdict.absent ? "failed" : "done",
				elapsedMs: Date.now() - began,
				// 缺席原因必须一路带到界面：只显示 failed 而不说为什么，用户既
				// 不知道该补评还是该修配置，也无从判断这次评审覆盖了多少面。
				note: verdict.absent
					? (verdict.absentReason ?? "未返回可解析裁决")
					: `${verdict.blocking.length} blocking / ${verdict.advisory.length} advisory`,
			});

			options.onProgress?.({
				seat,
				status: verdict.absent ? "failed" : "done",
				done: completed,
				total,
				seats: snapshot(),
			});
		}
	});

	await Promise.all(workers);
	return verdicts;
}

/** 单席评审。所有失败路径都收敛成缺席，不抛异常。 */
async function reviewSeat(seat: Seat, options: RunCriticsOptions): Promise<Verdict> {
	const { context } = options;

	const agent = await loadSeatAgent(context.cwd, seat);
	if (!agent) {
		// 席位定义缺失是常态而非异常：团队定义可能还没建立，或者这个项目根本
		// 没有这一席。记为缺席让 clean 落为 false，人就知道这一面没有被看过。
		// 两个候选路径都报出来：使用者才知道该在项目里补一份，还是包安装出了问题。
		return absentVerdict(
			seat,
			`未找到席位定义（查找过 ${path.join(...PROJECT_AGENTS_DIR, `${seat}.md`)} 和包自带的 agents/${seat}.md）`,
		);
	}

	const systemPrompt = [agent.systemPrompt.trim(), REVIEW_PROTOCOL].filter(Boolean).join("\n\n");
	const task = buildTask(seat, context);

	// 席位自己声明的 model 优先于调用方传入的默认值：把某一席固定在特定模型上
	// 通常是刻意的能力配置，不应该被一次统一派发悄悄改掉。
	const model = agent.model ?? options.model;
	const tools = resolveTools(agent.tools);

	const run = await runPiProcess({
		cwd: context.cwd,
		seat,
		systemPrompt,
		task,
		model,
		tools,
		signal: options.signal,
	});

	if (!run.ok) return absentVerdict(seat, run.reason ?? "子进程未返回可用输出");

	const parsed = extractJson(run.text);
	if (!parsed) {
		return absentVerdict(seat, "输出中未找到可解析的裁决 JSON");
	}

	return normalizeVerdict(seat, parsed);
}

/**
 * 读取席位定义。
 *
 * 文件可能尚不存在，也可能内容损坏。两种情况都返回 null 而不是抛错 ——
 * 这是「所有增强能力都可降级」的直接落地。
 *
 * 导出是为了让回归检查能验证「包安装后仍能找到席位」：那条路径一旦断掉，
 * 八席会全部缺席，评审静默退化成什么都没做，而表面上流程还在正常走。
 */
export async function loadSeatAgent(cwd: string, seat: Seat): Promise<SeatAgent | null> {
	const candidates = [path.join(cwd, ...PROJECT_AGENTS_DIR, `${seat}.md`), path.join(BUNDLED_AGENTS_DIR, `${seat}.md`)];

	let content: string | null = null;
	for (const candidate of candidates) {
		try {
			content = await fs.promises.readFile(candidate, "utf-8");
			break;
		} catch {
			// 继续试下一个候选路径。
		}
	}

	if (content === null) return null;

	try {
		const { frontmatter, body } = parseFrontmatter<SeatFrontmatter>(content);
		if (!body.trim()) return null;
		return {
			systemPrompt: body,
			model: typeof frontmatter.model === "string" && frontmatter.model.trim() ? frontmatter.model.trim() : undefined,
			tools: parseToolList(frontmatter.tools),
		};
	} catch {
		return null;
	}
}

/** 兼容 `tools: read, grep` 与 `tools: [read, grep]` 两种写法，其余一律视为未声明。 */
function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((t): t is string => typeof t === "string")
		.map((t) => t.trim().toLowerCase())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

/**
 * 计算实际传给子进程的工具集。
 *
 * 取「席位声明 ∩ 只读白名单」：席位可以进一步收窄（例如一个只看文档的席位只要
 * read），但永远无法扩张。交集为空时退回完整白名单而不是空集 —— 空的 `--tools`
 * 语义不确定，可能被解释成「不限制」，那正是最危险的方向。
 */
function resolveTools(declared: string[] | undefined): string[] {
	if (!declared || declared.length === 0) return [...READONLY_TOOLS];
	const intersection = READONLY_TOOLS.filter((tool) => declared.includes(tool));
	return intersection.length > 0 ? intersection : [...READONLY_TOOLS];
}

/**
 * 统一裁决协议。作为系统提示词的固定尾部下发，而不是混在任务文本里 ——
 * 任务文本随每次评审变化，协议不能随之漂移。
 */
const REVIEW_PROTOCOL = `## 评审协议（不可协商）

你现在是只读评审席。你的进程只有 read / grep / find / ls，无法写入任何文件，也不应尝试。
你的产出只有一份结构化意见，不是补丁，不是重写建议的实现。

### blocking 的唯一标准

只有满足下列之一才写进 blocking：
- 当前明确范围内的需求或验收无法满足
- 造成实际的安全、数据、合同、运行或发布风险
- 关键失败路径没有实现，或没有任何测试覆盖
- 违反已经批准的合同（接口、数据结构、协议）
- 证据不足以支撑「可合并」这一判断

以下一律只能是 advisory，写进 blocking 视为无效裁决：
个人风格偏好、与本次范围无关的重构建议、纯命名偏好、超出批准范围的新功能提议。

### 自律

- 不要重复机械扫描已经列出的 finding，那些已由确定性检查覆盖。
- 找语义风险：意图与实现的偏离、边界条件、隐含契约、失败路径。
- 没有证据时明确写「无法判断：<原因>」并放进 advisory，不要为了显得尽责而制造 blocking。
- evidence 必须引用真实读到的位置（文件路径、行号或函数名），不要凭印象编造。

### 输出格式

最后一条消息只输出一个 JSON 对象，不要附加任何解释文字：

{
  "role": "<你的席位名>",
  "accepts": true | false,
  "blocking": ["..."],
  "advisory": ["..."],
  "evidence": ["..."]
}

blocking 非空时 accepts 必须为 false。四个数组字段都必须存在，没有内容就给空数组。`;

/** 组装本次评审的任务文本。范围与已知事实都在这里，协议在系统提示词里。 */
function buildTask(seat: Seat, context: CriticContext): string {
	const parts: string[] = [
		`你的席位：${seat}`,
		`总目标：${context.goal}`,
	];

	if (context.stepTitle?.trim()) parts.push(`被评审的计划步骤：${context.stepTitle.trim()}`);

	parts.push(`评审范围：\n${context.scope.trim() || "（未提供范围说明，请只评审你能在工作区中实际读到的内容）"}`);

	if (context.blackboard?.trim()) {
		parts.push(`共享黑板（团队已确认的事实，可直接引用，不要重新推翻）：\n${context.blackboard.trim()}`);
	}

	const findings = (context.deterministicFindings ?? []).map((f) => f.trim()).filter(Boolean);
	if (findings.length > 0) {
		// 明确告诉评审席哪些问题已被机械检查抓到：重复报告会让 blocking 列表
		// 被已知问题填满，真正需要人判断的语义风险反而被淹没。
		parts.push(
			`确定性检查已发现以下问题，**不要重复报告**，只在你能补充新的语义风险或影响面时才提及：\n${findings
				.map((f) => `- ${f}`)
				.join("\n")}`,
		);
	}

	parts.push("请在你的职责范围内完成只读评审，然后按协议输出唯一的 JSON 裁决对象。");

	return parts.join("\n\n");
}

interface RunPiOptions {
	cwd: string;
	seat: Seat;
	systemPrompt: string;
	task: string;
	model?: string;
	tools: string[];
	signal?: AbortSignal;
}

interface RunPiResult {
	ok: boolean;
	text: string;
	reason?: string;
}

/**
 * 拉起一个只读 pi 子进程并收集它的最终文本输出。
 *
 * 用 `--mode json` 的 NDJSON 事件流而不是抓 stdout 原文：只有事件流能可靠地区分
 * 「模型的最终回答」与「工具输出、进度噪声」，而我们要解析的 JSON 只能来自前者。
 */
async function runPiProcess(options: RunPiOptions): Promise<RunPiResult> {
	let tmpDir: string | null = null;
	let tmpPath: string | null = null;

	try {
		const tmp = await writeSystemPrompt(options.seat, options.systemPrompt);
		tmpDir = tmp.dir;
		tmpPath = tmp.filePath;

		// `--no-session` 保证评审不落会话状态：评审是一次性观察，不应污染主会话历史。
		const args = ["--mode", "json", "-p", "--no-session", "--tools", options.tools.join(",")];
		if (options.model) args.push("--model", options.model);
		args.push("--append-system-prompt", tmpPath);
		args.push(options.task);

		return await new Promise<RunPiResult>((resolve) => {
			const invocation = getPiInvocation(args);

			let proc: ReturnType<typeof spawn>;
			try {
				proc = spawn(invocation.command, invocation.args, {
					cwd: options.cwd,
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
			} catch (error) {
				resolve({ ok: false, text: "", reason: `无法启动评审子进程：${describeError(error)}` });
				return;
			}

			const assistantTexts: string[] = [];
			let stderr = "";
			let buffer = "";
			let settled = false;
			let timedOut = false;
			let aborted = false;
			let stopReason: string | undefined;
			let errorMessage: string | undefined;

			const kill = () => {
				proc.kill("SIGTERM");
				// 子进程可能正卡在网络等待上，SIGTERM 未必立即生效；给一段宽限后强杀，
				// 否则一个挂死的评审席会一直占着并发窗口。
				const grace = setTimeout(() => {
					if (!proc.killed) proc.kill("SIGKILL");
				}, KILL_GRACE_MS);
				grace.unref?.();
			};

			const timer = setTimeout(() => {
				timedOut = true;
				kill();
			}, CRITIC_TIMEOUT_MS);
			timer.unref?.();

			const onAbort = () => {
				aborted = true;
				kill();
			};
			if (options.signal) {
				if (options.signal.aborted) onAbort();
				else options.signal.addEventListener("abort", onAbort, { once: true });
			}

			const finish = (result: RunPiResult) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				options.signal?.removeEventListener("abort", onAbort);
				resolve(result);
			};

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: { type?: string; message?: Record<string, unknown> };
				try {
					event = JSON.parse(line);
				} catch {
					// 事件流里混入的非 JSON 行（启动横幅、警告）直接丢弃，不影响解析。
					return;
				}

				if (event.type !== "message_end" || !event.message) return;
				const message = event.message;
				if (message.role !== "assistant") return;

				if (typeof message.stopReason === "string") stopReason = message.stopReason;
				if (typeof message.errorMessage === "string") errorMessage = message.errorMessage;

				const content = message.content;
				if (!Array.isArray(content)) return;
				for (const part of content) {
					if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
						const text = (part as { text?: unknown }).text;
						if (typeof text === "string" && text.trim()) assistantTexts.push(text);
					}
				}
			};

			proc.stdout?.on("data", (data: Buffer) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) processLine(line);
			});

			proc.stderr?.on("data", (data: Buffer) => {
				stderr += data.toString();
			});

			proc.on("error", (error) => {
				finish({ ok: false, text: "", reason: `评审子进程启动失败：${describeError(error)}` });
			});

			proc.on("close", (code) => {
				if (buffer.trim()) processLine(buffer);

				if (timedOut) {
					finish({ ok: false, text: "", reason: `评审超时（${Math.round(CRITIC_TIMEOUT_MS / 1000)} 秒）已终止` });
					return;
				}
				if (aborted) {
					finish({ ok: false, text: "", reason: "评审被中断" });
					return;
				}
				// 退出码非 0 时仍尝试用已收到的文本：模型可能已经给出了完整裁决，
				// 只是收尾阶段出错。拿得到裁决就不该白白丢掉一席意见。
				const text = assistantTexts.join("\n\n").trim();
				if (text) {
					finish({ ok: true, text });
					return;
				}
				const detail = errorMessage || stopReason || stderr.trim().split("\n").slice(-3).join(" ") || `exit=${code}`;
				finish({ ok: false, text: "", reason: `评审席未产出文本输出：${clip(detail, 200)}` });
			});
		});
	} catch (error) {
		return { ok: false, text: "", reason: `评审准备阶段失败：${describeError(error)}` };
	} finally {
		if (tmpPath) {
			try {
				await fs.promises.unlink(tmpPath);
			} catch {
				/* 清理失败不影响评审结论 */
			}
		}
		if (tmpDir) {
			try {
				await fs.promises.rmdir(tmpDir);
			} catch {
				/* 同上 */
			}
		}
	}
}

/** 系统提示词经临时文件传递，避免超长参数触碰命令行长度限制。0o600 是因为它可能包含项目内部约定。 */
async function writeSystemPrompt(seat: Seat, prompt: string): Promise<{ dir: string; filePath: string }> {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-super-devteam-critic-"));
	const filePath = path.join(dir, `${seat.replace(/[^\w.-]+/g, "_")}.md`);
	await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	return { dir, filePath };
}

/** 定位 pi 可执行入口。逻辑与官方 subagent 示例一致，覆盖 node / bun / 打包二进制三种运行形态。 */
function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

/**
 * 从模型输出中提取裁决对象。
 *
 * 模型经常在 JSON 前后附加说明文字或 markdown 围栏。三级回退依次放宽，越靠后
 * 越容易误匹配，所以严格的先试。三级都失败就认缺席 —— 猜测一份裁决比没有裁决更危险。
 */
function extractJson(text: string): Record<string, unknown> | null {
	const direct = tryParseObject(text.trim());
	if (direct) return direct;

	// 取最后一个围栏：模型常先给示例格式，真正的裁决在结尾。
	const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
	for (let i = fences.length - 1; i >= 0; i--) {
		const parsed = tryParseObject(fences[i][1]);
		if (parsed) return parsed;
	}

	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start >= 0 && end > start) {
		const parsed = tryParseObject(text.slice(start, end + 1));
		if (parsed) return parsed;
	}

	return null;
}

function tryParseObject(candidate: string): Record<string, unknown> | null {
	if (!candidate.trim()) return null;
	try {
		const value = JSON.parse(candidate);
		if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
	} catch {
		/* 交给下一级回退 */
	}
	return null;
}

/**
 * 校验并归一化裁决。
 *
 * blocking 与 advisory / evidence 采取不对称策略：blocking 是控环输入，字段类型
 * 不对就无法确定「有没有阻塞项」，只能判缺席；advisory / evidence 是辅助信息，
 * 丢失不会让人误判可合并，因此归一化为空数组即可。
 */
function normalizeVerdict(seat: Seat, raw: Record<string, unknown>): Verdict {
	const blocking = normalizeStrings(raw.blocking);
	if (blocking === null) {
		return absentVerdict(seat, "裁决中的 blocking 字段不是字符串数组，无法判断是否存在阻塞项");
	}

	const advisory = normalizeStrings(raw.advisory) ?? [];
	const evidence = normalizeStrings(raw.evidence) ?? [];

	// accepts 一律由 blocking 推导，模型自报的 raw.accepts 直接丢弃。
	//
	// 实测中模型会给出 `accepts: true` 却同时列出 blocking 的自相矛盾输出。信任自报值
	// 会让这些阻塞项被静默吞掉 —— 那是本流程最危险的失效方式：不是漏看，而是看见了
	// 还放行。席位负责提供 finding，结构化字段的语义归一由调度方负责，这正是
	// 「事实控环，意见辅助」在字段层面的落地。
	const accepts = blocking.length === 0;

	// role 同样一律用我们派发的席位覆盖模型自报值，raw.role 不参与判断。
	//
	// 两份来源文档的 schema 并不一致（一份要求 role，一份没有），模型漏写或写错
	// 都属于常态；而合并逻辑要靠 role 打席位标签、把修复项落到具体的人身上。
	// 派发方本来就知道自己 spawn 的是哪一席，没有任何理由去采信子进程的自述。
	// 因此 role 缺失或错误都不构成缺席 —— 它不影响 finding 本身的可信度。
	return { role: seat, accepts, blocking, advisory, evidence };
}

/** 数组或单个字符串都接受；其余结构返回 null 表示无法归一化。 */
function normalizeStrings(value: unknown): string[] | null {
	if (value === undefined || value === null) return [];
	if (typeof value === "string") {
		const single = value.trim();
		return single ? [clip(single, ITEM_LIMIT)] : [];
	}
	if (!Array.isArray(value)) return null;

	const out: string[] = [];
	for (const item of value) {
		if (typeof item === "string") {
			const text = item.trim();
			if (text) out.push(clip(text, ITEM_LIMIT));
		} else if (item && typeof item === "object") {
			// 模型偶尔会给 `{ "issue": "...", "file": "..." }` 这类结构化条目。
			// 它仍然承载了真实信息，压成一行比整席判缺席更划算。
			const flattened = Object.values(item as Record<string, unknown>)
				.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
				.join(" — ");
			if (flattened) out.push(clip(flattened, ITEM_LIMIT));
		}
	}
	return out;
}

function absentVerdict(seat: Seat, reason: string): Verdict {
	return {
		role: seat,
		// 缺席席位的 accepts 必须是 false：没有意见不等于同意。
		accepts: false,
		blocking: [],
		advisory: [],
		evidence: [],
		absent: true,
		absentReason: reason,
	};
}

/**
 * 合并多席裁决。
 *
 * clean 的定义比「没有 blocking」更严：只要有席位缺席就不算干净。缺席意味着那一面
 * 从来没有被看过，把「没看」当作「看过且没问题」是本流程最容易出现、也最贵的谎。
 */
export function mergeVerdicts(verdicts: Verdict[]): MergedReview {
	const present = verdicts.filter((v) => !v.absent);
	const absentSeats = verdicts.filter((v) => v.absent).map((v) => v.role);

	const blocking = collectLabeled(present, (v) => v.blocking);
	const advisory = collectLabeled(present, (v) => v.advisory);
	const evidence = collectLabeled(present, (v) => v.evidence);

	return {
		clean: blocking.length === 0 && absentSeats.length === 0,
		blocking,
		advisory,
		evidence,
		absentSeats,
	};
}

/**
 * 收集并去重，条目带 `[席位]` 标签。
 *
 * 去重按规范化文本（去大小写、去标点空白）判定：多个席位常常用不同措辞指出同一个
 * 问题，逐字去重根本抓不到。保留首次出现的席位标签，让修复清单仍可追溯到人。
 */
function collectLabeled(verdicts: Verdict[], pick: (v: Verdict) => string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];

	for (const verdict of verdicts) {
		for (const item of pick(verdict)) {
			const key = normalizeKey(item);
			if (!key || seen.has(key)) continue;
			seen.add(key);
			out.push(`[${verdict.role}] ${item}`);
		}
	}

	return out;
}

function normalizeKey(text: string): string {
	return text
		.toLowerCase()
		.replace(/[\s\p{P}\p{S}]+/gu, "")
		.trim();
}

/** 渲染评审结论，供主模型与账本引用。三个区块必须泾渭分明，否则 advisory 会被当成必须修。 */
export function renderReview(verdicts: Verdict[], merged: MergedReview): string {
	const present = verdicts.filter((v) => !v.absent);
	const header = merged.clean
		? `评审结算：无阻塞项（${present.length} 席全部出席）`
		: `评审结算：${merged.blocking.length} 项阻塞，${merged.absentSeats.length} 席缺席（出席 ${present.length}/${verdicts.length}）`;

	const lines: string[] = [header, ""];

	lines.push("席位裁决：");
	if (verdicts.length === 0) {
		lines.push("- （本次未召集评审席）");
	}
	for (const verdict of verdicts) {
		if (verdict.absent) {
			lines.push(`- ${verdict.role}: 缺席 — ${verdict.absentReason ?? "原因未知"}`);
		} else {
			lines.push(
				`- ${verdict.role}: ${verdict.accepts ? "通过" : "不通过"}（阻塞 ${verdict.blocking.length} / 建议 ${verdict.advisory.length}）`,
			);
		}
	}

	if (merged.blocking.length > 0) {
		lines.push("", "阻塞项（必须修复后复评）：");
		for (const item of merged.blocking) lines.push(`- ${item}`);
	}

	if (merged.advisory.length > 0) {
		lines.push("", "建议项（不阻塞交付，可记入残留清单）：");
		for (const item of merged.advisory) lines.push(`- ${item}`);
	}

	if (merged.evidence.length > 0) {
		lines.push("", "证据：");
		for (const item of merged.evidence) lines.push(`- ${item}`);
	}

	if (merged.absentSeats.length > 0) {
		lines.push(
			"",
			`缺席席位：${merged.absentSeats.join(", ")}`,
			"缺席不等于通过：这些评审面本次没有被覆盖，交付时应按未验证处理。",
		);
	}

	return lines.join("\n");
}

function dedupe(seats: Seat[]): Seat[] {
	return [...new Set(seats)];
}

function clip(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}…（已截断 ${text.length - limit} 字符）`;
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
