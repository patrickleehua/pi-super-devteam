/**
 * 教训的指纹、筛选与渲染。
 *
 * UmaDev 的知识晋升有两条硬纪律，本文件只服务这两条：
 *
 * 1. 只晋升验证过的经验。没有真实命令/质量证据的「想法」不该沉淀成教训，
 *    因此这里不提供任何「凭空造一条 lesson」的入口，Lesson 一律由调用方
 *    带着 evidence 交给 store 的 upsertLesson 落盘。
 * 2. 按需注入。知识库会随项目一起长大，把它整份塞进 system prompt 等于用
 *    上下文预算换一堆与当前目标无关的噪声，所以注入前必须先做相关性筛选。
 *
 * 本文件是纯函数模块：不碰磁盘（读写在 store.ts）、不碰 pi API，可独立测试。
 */

import { createHash } from "node:crypto";
import type { Lesson } from "./types.ts";

/** 指纹散列长度。12 位十六进制足以避免项目级规模的碰撞，又短到能直接写进日志和报告。 */
const HASH_LENGTH = 12;

/** 默认注入条数。再多就开始挤占真正的任务上下文。 */
const DEFAULT_LIMIT = 5;

/** 默认复发晋升阈值：同一指纹出现两次即说明旧修法没生效，够格升级为 Reflection。 */
const DEFAULT_RECURRENCE_THRESHOLD = 2;

/** digest 的行数上限。超过这个量级人不会读，模型也只会被稀释注意力。 */
const DIGEST_MAX_LINES = 20;

// ---------------------------------------------------------------- 指纹

/** ANSI 转义序列。用 RegExp 构造而不是字面量，避免把不可见控制符写进源码。 */
const ANSI_PATTERN = new RegExp("\\u001b\\[[0-9;?]*[ -\\/]*[@-~]", "g");

/**
 * 规范化失败详情中的「每次都不同但语义相同」的噪声。
 *
 * 这一步是指纹能否识别复发的关键：如果不做规范化，同一个编译错误在两次运行里
 * 因为行号挪了一行、临时目录换了名字、耗时多了 0.2 秒，就会散列出两个不同的
 * 指纹，`recurrences` 永远停在 1，「复发」这个信号就彻底失效了。
 *
 * 被规范化掉的噪声，以及为什么：
 * - ANSI 转义序列：同一命令在 TTY 与管道下输出的颜色码不同，与失败原因无关。
 * - 时间戳 / 日期：每次必然不同。
 * - UUID、十六进制地址（0x...）、长十六进制串：进程地址、request id、构建哈希。
 * - 绝对路径：只保留文件名。同一个失败在 CI、临时 worktree、别人机器上的前缀
 *   不同，但「哪个文件出错」才是身份。
 * - 行号列号（`a.ts:12:3`、`line 42`）：代码上下增删几行不该产生新指纹。
 * - 端口号、耗时（`1.23s` / `120ms`）、内存大小、pid：运行期变量。
 * - 独立的纯数字 token 统一成 `N`。注意这里刻意**不**动字母数字混合的 token，
 *   因为 `TS2345`、`E404`、`C0301` 这类错误码正是失败的身份，抹掉它们会让
 *   两个不相干的失败被误判成同一个坑，那比漏判更危险。
 */
function normalizeDetail(detail: string): string {
	let text = detail ?? "";

	text = text.replace(ANSI_PATTERN, " ");

	// 时间戳：ISO 8601、`2026-08-20 10:11:12`、裸时钟 `10:11:12.345`
	text = text.replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?/gi, " <ts> ");
	text = text.replace(/\d{4}-\d{2}-\d{2}/g, " <date> ");
	text = text.replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, " <time> ");

	// 路径 -> 文件名。带盘符或斜杠的 token 一律塌缩到最后一段。
	//
	// 顺序很关键：必须在剥离哈希之前做。否则 CI 上的 `/tmp/build-7f3a91c/src/a.ts`
	// 会先被拆成 `build-` 和 `<hash>` 两段，路径就不再是一个完整 token，
	// 目录名残渣会漏进指纹，同一个失败在本地和 CI 上又会散列出两个值。
	text = text.replace(/(?:[a-z]:)?[^\s"'()[\],;]*[\\/][^\s"'()[\],;]*/gi, (match) => {
		const segments = match.split(/[\\/]/).filter(Boolean);
		return segments.length > 0 ? (segments[segments.length - 1] as string) : " ";
	});

	// 行号列号：`a.ts:12:3`、`(12,5)`、`line 42`
	text = text.replace(/:\d+(?::\d+)?(?![0-9a-z_])/gi, " ");
	text = text.replace(/\(\s*\d+\s*[,:]\s*\d+\s*\)/g, " ");
	text = text.replace(/\b(?:line|lines|col|column|row)\s+\d+\b/gi, " ");

	// UUID 与十六进制标识（地址、commit、内容哈希）
	text = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, " <uuid> ");
	text = text.replace(/\b0x[0-9a-f]+\b/gi, " <addr> ");
	text = text.replace(/\b[0-9a-f]{7,}\b/gi, " <hash> ");

	// 运行期变量：端口、耗时、内存、pid
	text = text.replace(/\bport\s*[:=]?\s*\d+\b/gi, " <port> ");
	text = text.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|m|min|h)\b/gi, " <dur> ");
	text = text.replace(/\b\d+(?:\.\d+)?\s*(?:b|kb|mb|gb|kib|mib|gib)\b/gi, " <size> ");
	text = text.replace(/\bpid\s*[:=]?\s*\d+\b/gi, " <pid> ");

	// 剩下的独立纯数字（计数、序号）归一；字母数字混合的错误码保持原样。
	text = text.replace(/(^|[^0-9a-z_])\d+(?:\.\d+)*(?=[^0-9a-z_]|$)/gi, "$1N");

	return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * 为一次失败生成稳定指纹。
 *
 * 前缀保留 source（如 `build-test`），这样指纹在日志里自带可读性：人能一眼看出
 * 这是构建失败还是合同失败，而不必回查 lessons.jsonl。source 也参与散列 ——
 * 同样一句 "cannot find module x" 来自 build 和来自 contract，值得分开记。
 */
export function fingerprintFailure(source: string, detail: string): string {
	const scope =
		(source ?? "")
			.trim()
			.toLowerCase()
			.replace(/[^\w.-]+/g, "-")
			.replace(/^-+|-+$/g, "") || "unknown";
	const normalized = normalizeDetail(detail);
	const digest = createHash("sha256").update(`${scope} ${normalized}`).digest("hex").slice(0, HASH_LENGTH);
	return `${scope}:${digest}`;
}

// ---------------------------------------------------------------- 相关性

/** 中日韩字符区间（含扩展 A、兼容表意文字、假名）。 */
const CJK_CHARS = "\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff";
const CJK_TEST = new RegExp(`[${CJK_CHARS}]`);
const CJK_SPLIT = new RegExp(`[^${CJK_CHARS}]+`);

/**
 * 轻量分词。刻意不引入向量检索或任何外部依赖 —— 教训库是几十到几百条的量级，
 * 词元重叠已经足够，而多一个模型/索引就多一处需要维护和预热的状态。
 *
 * 中文的取舍：按非字母数字切分对中文完全无效（整句会塌成一个 token，命中率非 0 即 1）。
 * 这里对中日韩字符走 2-gram，而不是单字：单字重合噪声太大（「的」「是」「文件」里的
 * 「文」会让几乎所有教训互相命中），2-gram 能保留最小的词义单位；代价是长词会被拆成
 * 多个重叠片段、分数略微偏高 —— 在只用于排序、不用于阈值判定的场景下这个偏差可接受。
 */
function tokenize(text: string): string[] {
	const tokens: string[] = [];
	const lower = (text ?? "").toLowerCase();

	for (const match of lower.matchAll(/[a-z0-9_]{2,}/g)) {
		tokens.push(match[0]);
	}

	for (const run of lower.split(CJK_SPLIT)) {
		if (!run || !CJK_TEST.test(run)) continue;
		if (run.length === 1) {
			tokens.push(run);
			continue;
		}
		for (let i = 0; i + 1 < run.length; i++) {
			tokens.push(run.slice(i, i + 2));
		}
	}

	return tokens;
}

/** 教训的可检索文本：根因、预防措施，以及拆开分隔符后的指纹（source 前缀本身是有效线索）。 */
function lessonHaystack(lesson: Lesson): string {
	return `${lesson.rootCause ?? ""} ${lesson.prevention ?? ""} ${(lesson.fingerprint ?? "").replace(/[:_-]+/g, " ")}`;
}

function relevanceScore(lesson: Lesson, goalTokens: Set<string>): number {
	if (goalTokens.size === 0) return 0;

	const lessonTokens = new Set(tokenize(lessonHaystack(lesson)));
	let hits = 0;
	for (const token of goalTokens) {
		if (lessonTokens.has(token)) hits++;
	}
	if (hits === 0) return 0;

	// 按目标词元数归一，避免长目标天然拿到更高的绝对命中数。
	const base = hits / goalTokens.size;

	// 复发过的坑更值得提醒：同一指纹反复出现，说明上一次的预防措施没有真正落地。
	// 用 log 而不是线性放大，防止一条复发 10 次的教训永久霸占全部名额。
	const recurrenceBoost = 1 + Math.log2(Math.max(1, lesson.recurrences ?? 1)) * 0.5;

	return base * recurrenceBoost;
}

/**
 * 按与当前目标的相关性挑选教训。
 *
 * 分数为 0 的直接排除而不是补位凑满 limit：注入一条明显无关的教训比少注入一条更糟 ——
 * 它会把注意力引到本次任务根本不存在的风险上，而这正是「按需注入」要避免的。
 */
export function selectRelevantLessons(lessons: Lesson[], goal: string, limit = DEFAULT_LIMIT): Lesson[] {
	if (limit <= 0) return [];

	const goalTokens = new Set(tokenize(goal));

	return lessons
		.map((lesson) => ({ lesson, score: relevanceScore(lesson, goalTokens) }))
		.filter((entry) => entry.score > 0)
		.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			// 同分时先看复发次数，再看新鲜度：老而未复发的教训优先级最低。
			const recurrenceDiff = (b.lesson.recurrences ?? 0) - (a.lesson.recurrences ?? 0);
			if (recurrenceDiff !== 0) return recurrenceDiff;
			return (b.lesson.at ?? "").localeCompare(a.lesson.at ?? "");
		})
		.slice(0, limit)
		.map((entry) => entry.lesson);
}

// ---------------------------------------------------------------- 渲染

function compact(text: string, max: number): string {
	const single = (text ?? "").replace(/\s+/g, " ").trim();
	if (single.length <= max) return single;
	return `${single.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * 渲染成注入 system prompt 的紧凑摘要。
 *
 * 无相关教训时返回空字符串，而不是「暂无历史教训」之类的占位文本：占位文本一样
 * 要花 token，还会让模型误以为这里本该有内容。
 */
export function renderLessonsDigest(lessons: Lesson[]): string {
	if (lessons.length === 0) return "";

	const lines: string[] = ["## 相关历史教训（来自本项目复盘，均有证据支撑）"];
	let shown = 0;

	for (const lesson of lessons) {
		if (lines.length >= DIGEST_MAX_LINES) break;
		const recurrences = lesson.recurrences ?? 1;
		// 复发次数摆在标题行：这是「旧修法失效」的强信号，比根因本身更需要先被看见。
		const tag = recurrences > 1 ? ` ×${recurrences} 复发` : "";
		lines.push(`- [${lesson.fingerprint}]${tag} 根因：${compact(lesson.rootCause, 120)}`);
		shown++;
		if (lines.length < DIGEST_MAX_LINES && lesson.prevention?.trim()) {
			lines.push(`  预防：${compact(lesson.prevention, 120)}`);
		}
	}

	if (shown < lessons.length) {
		lines.push(`- …另有 ${lessons.length - shown} 条相关教训未展开`);
	}

	return lines.join("\n");
}

/**
 * 复发次数达到阈值、应当晋升为高层反思的教训。
 *
 * 复发的定义来自运行手册：同一指纹在旧修法之后再次发生。这类教训不该继续以
 * 「再记一条 pitfall」的形式堆积 —— 需要的是回头质疑当初的预防措施为什么没生效。
 */
export function recurringLessons(lessons: Lesson[], threshold = DEFAULT_RECURRENCE_THRESHOLD): Lesson[] {
	return lessons
		.filter((lesson) => (lesson.recurrences ?? 0) >= threshold)
		.sort((a, b) => (b.recurrences ?? 0) - (a.recurrences ?? 0));
}
