/**
 * 共享类型定义。
 *
 * 这些类型同时是磁盘格式：plan.json / route.json / ledger.jsonl 都直接
 * 序列化本文件的结构。改动字段名等于改动磁盘格式，需要考虑旧状态的兼容读取。
 */

/** 意图类别。决定是否写工作区、投入多少流程。 */
export type RouteClass = "chat" | "explain" | "quick_edit" | "debug" | "build";

/** 任务种类。决定默认团队与文档深度。 */
export type TaskKind =
	| "greenfield"
	| "frontend_only"
	| "backend_only"
	| "bugfix"
	| "refactor"
	| "docs_only"
	| "light";

/** 交付深度。决定计划、评审和证据的规模。 */
export type Depth = "fast" | "standard" | "deep";

/** 八个稳定席位。director 是编排者，不占席位。 */
export type Seat =
	| "product-manager"
	| "architect"
	| "uiux-designer"
	| "frontend-engineer"
	| "backend-engineer"
	| "qa-engineer"
	| "security-engineer"
	| "devops-engineer";

export const ALL_SEATS: Seat[] = [
	"product-manager",
	"architect",
	"uiux-designer",
	"frontend-engineer",
	"backend-engineer",
	"qa-engineer",
	"security-engineer",
	"devops-engineer",
];

/**
 * 机械验收标准，按强度排序。步骤应当声明其适用范围内最强的一种。
 *
 * - `source-present`  承诺的文件真实存在且非空
 * - `build-test`      项目自己的 build / test / lint 通过
 * - `contract`        前端调用与后端接口合同一致
 * - `review-clean`    只读评审已结算（注意：不等于无 finding）
 * - `turn-settled`    仅用于无法机械验证的步骤，最弱地板
 */
export type Acceptance = "source-present" | "build-test" | "contract" | "review-clean" | "turn-settled";

export const ACCEPTANCE_VALUES: Acceptance[] = [
	"source-present",
	"build-test",
	"contract",
	"review-clean",
	"turn-settled",
];

export type StepKind = "build" | "review";

export type StepStatus = "pending" | "active" | "done" | "blocked";

export interface PlanStep {
	id: string;
	title: string;
	owner: Seat;
	kind: StepKind;
	dependsOn: string[];
	/** 输入契约引用，例如 `output/app-architecture.md#API`。 */
	inputs: string[];
	/** 承诺产出的路径。source-present 地板直接检查这些路径。 */
	outputs: string[];
	acceptance: Acceptance;
	risks: string[];
	status: StepStatus;
	/** 已消耗的修复轮次。超出预算即 blocked。 */
	fixAttempts: number;
	/**
	 * 最近一次验收结论。持久化在计划里而不是只留在内存，是为了让 pi 重启或
	 * `/reload` 之后交付判定仍有证据可依 —— 否则恢复回来的会话会「忘记」自己
	 * 验证过什么，只能退回缺证据的 Partial。
	 */
	lastVerify?: VerifyReport;
	/** 最近一次评审结论，持久化理由同 lastVerify（缺席席位信息也必须能恢复）。 */
	lastReview?: ReviewReport;
	/** review 步骤专用：首评是否无 blocking。 */
	reviewClean?: boolean;
	/** review 步骤专用：结算后仍残留的 finding，必须传递到最终 QC。 */
	residualFindings?: string[];
	/** review 步骤专用：有界评审流程是否已结算。 */
	reviewSettled?: boolean;
	blockedReason?: string;
}

export interface RoutePlan {
	/** 用户原始目标，逐字保存。 */
	requirement: string;
	class: RouteClass;
	kind: TaskKind;
	depth: Depth;
	/** 本次召集的席位。评审时按此名单 fork 只读子进程。 */
	team: Seat[];
	/** 路由理由。写给人看，也用于复盘。 */
	rationale: string;
	/** 必须由用户回答才能继续的问题。为空表示可自主推进。 */
	clarifications: string[];
	createdAt: string;
}

export interface Plan {
	/** 项目短名，决定 output/ 文件名。 */
	slug: string;
	goal: string;
	steps: PlanStep[];
	createdAt: string;
	updatedAt: string;
}

export interface VerifyCheck {
	name: string;
	/** 实际执行的命令；纯文件检查时为空。 */
	command?: string;
	status: "pass" | "fail" | "skipped" | "unavailable";
	exitCode?: number;
	/** 输出摘要，已截断。完整输出留在 evidence/ 下。 */
	output: string;
	detail?: string;
}

export interface VerifyReport {
	stepId: string;
	acceptance: Acceptance;
	passed: boolean;
	checks: VerifyCheck[];
	at: string;
}

/** 评审席的统一裁决协议。JSON 无法解析视为该席缺席，不阻塞团队。 */
export interface Verdict {
	role: Seat;
	accepts: boolean;
	blocking: string[];
	advisory: string[];
	evidence: string[];
	/** 该席未能返回可解析裁决时置位，计为缺席而非通过。 */
	absent?: boolean;
	absentReason?: string;
}

export interface ReviewReport {
	stepId: string;
	round: number;
	verdicts: Verdict[];
	/** 去重并带席位标签合并后的阻塞项。 */
	mergedBlocking: string[];
	clean: boolean;
	at: string;
}

export type DeliveryStatus = "Clean" | "Partial" | "Blocked";

export interface LedgerEntry {
	at: string;
	kind: "route" | "plan" | "verify" | "review" | "gate" | "deliver" | "lesson" | "note";
	summary: string;
	data?: unknown;
}

export interface Lesson {
	/** 错误指纹，用于识别复发。 */
	fingerprint: string;
	rootCause: string;
	prevention: string;
	evidence: string[];
	at: string;
	/** 同一指纹的复发次数。达到阈值应晋升为 Reflection。 */
	recurrences: number;
}

/** 一个 Pi 会话绑定的存储作用域。sessionId 比 sessionFile 更稳定，适合会话文件移动/导入。 */
export interface SessionStoreScope {
	cwd: string;
	sessionId: string;
	sessionFile?: string;
}

/** 项目级写锁记录，跨 session 仍只允许一个步骤写入工作区。 */
export interface DevWriteLock {
	sessionId: string;
	stepId: string;
	acquiredAt: string;
}

/** 插件运行期状态。工作流字段存入 session scope，enabled 保持项目级语义。 */
export interface DevState {
	/** 自动路由开关。/dev-off 关闭后插件只在显式 /dev 时介入。 */
	enabled: boolean;
	/** 当前活动的写者步骤 id。非空即表示工作区已被占用。 */
	writeLockStepId?: string;
	/** 当前锁的 session 所有者，供跨 session 冲突诊断使用。 */
	writeLockSessionId?: string;
	/** 全局 QC 已消耗的主写修复回合。 */
	qcFixRounds: number;
}

/** 写入 Pi transcript 的隐藏 checkpoint。只保存可恢复的小型工作流数据。 */
export interface DevSessionCheckpoint {
	schemaVersion: 1;
	revision: number;
	sessionId: string;
	route: RoutePlan | null;
	plan: Plan | null;
	qcFixRounds: number;
	blackboard: string;
	verifyReports: VerifyReport[];
	reviewReports: ReviewReport[];
}
