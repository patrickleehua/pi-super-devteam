/**
 * 意图路由与团队伸缩。
 *
 * 这里只放确定性规则表：给定「类别 × 任务种类 × 深度」，默认召集谁、要不要
 * 计划、要不要评审、修复预算多少。语义判断（这句话到底是闲聊还是构建）由主
 * 模型调用 dev_route 时给出，规则表负责把它收敛成不会失控的团队规模。
 *
 * 之所以把预算写死成常量而不是让模型决定：有界返工是硬约束，否则「再优化一下」
 * 可以无限循环下去。
 */

import type { Depth, RouteClass, Seat, TaskKind } from "./types.ts";
import { ALL_SEATS } from "./types.ts";

/** 每个任务种类的默认常驻团队。路由可以按需扩大，但不应无故召集全员。 */
const DEFAULT_TEAM: Record<TaskKind, Seat[]> = {
	greenfield: [
		"product-manager",
		"architect",
		"uiux-designer",
		"frontend-engineer",
		"backend-engineer",
		"qa-engineer",
		"security-engineer",
	],
	frontend_only: ["product-manager", "uiux-designer", "frontend-engineer", "qa-engineer"],
	backend_only: ["architect", "backend-engineer", "qa-engineer", "security-engineer"],
	// Bugfix / Refactor 不设常驻团队：主会话定向修复 + 复现测试地板即可，
	// 召集全队反而会把一个窄修复扩散成重构。
	bugfix: [],
	refactor: [],
	docs_only: [],
	light: [],
};

/** 分阶段评审组。评审面决定召集哪些只读席位。 */
export type ReviewFace = "docs" | "preview" | "quality";

const REVIEW_GROUPS: Record<ReviewFace, Seat[]> = {
	docs: ["product-manager", "architect", "uiux-designer"],
	preview: ["uiux-designer", "frontend-engineer"],
	quality: ["qa-engineer", "security-engineer", "devops-engineer"],
};

/** 有界返工预算。超出即标记状态，不再继续语言层面的改写。 */
export const BUDGET = {
	/** Build 步骤：1 次实施 + 2 次额外修复。 */
	buildFixAttempts: 2,
	/** Review 步骤：首评有 blocking 时 1 次主写修复 + 1 次复评。 */
	reviewFixRounds: 1,
	/** 全局 QC：最多 2 个主写修复回合。 */
	qcFixRounds: 2,
	/** 并发评审席上限。与官方 subagent 示例保持一致，避免打爆本机。 */
	maxConcurrentCritics: 4,
} as const;

export interface DepthProfile {
	/** 是否需要可见计划 DAG。fast 档不做重型调度。 */
	requiresPlan: boolean;
	/** 计划步骤数的建议区间。 */
	planSteps: [number, number];
	/** 是否召集只读评审席。 */
	requiresReview: boolean;
	/** 该深度下最多召集几席评审，防止小任务被流程压垮。 */
	maxCritics: number;
	/** 是否产出完整规划文档与证据包。 */
	requiresFullDocs: boolean;
}

const DEPTH_PROFILES: Record<Depth, DepthProfile> = {
	fast: {
		requiresPlan: false,
		planSteps: [0, 0],
		requiresReview: false,
		maxCritics: 0,
		requiresFullDocs: false,
	},
	standard: {
		requiresPlan: true,
		planSteps: [3, 6],
		requiresReview: true,
		maxCritics: 3,
		requiresFullDocs: false,
	},
	deep: {
		requiresPlan: true,
		planSteps: [5, 8],
		requiresReview: true,
		requiresFullDocs: true,
		maxCritics: ALL_SEATS.length,
	},
};

export function depthProfile(depth: Depth): DepthProfile {
	return DEPTH_PROFILES[depth];
}

/** 该类别是否允许写工作区。chat / explain 一律只读。 */
export function writesWorkspace(cls: RouteClass): boolean {
	return cls === "quick_edit" || cls === "debug" || cls === "build";
}

/**
 * 计算本次召集的团队。
 *
 * 规则表给出基线，`extraSeats` 允许路由按目标表面扩大（例如一个 bugfix 触及
 * 鉴权，就该把安全席拉进来）。fast 档不返回常驻团队 —— 它本来就不做重型调度。
 */
export function resolveTeam(kind: TaskKind, depth: Depth, extraSeats: Seat[] = []): Seat[] {
	if (depth === "fast") return dedupeSeats(extraSeats);
	return dedupeSeats([...DEFAULT_TEAM[kind], ...extraSeats]);
}

/**
 * 计算某个评审面实际要召集的席位。
 *
 * 取「评审组 ∩ 本次团队」，避免让一个没有前端的后端任务去召集设计评审；团队为空
 * 时（bugfix / refactor）退回评审组本身，否则窄任务将完全失去评审覆盖。
 * 最后按深度上限截断。
 */
export function resolveCritics(face: ReviewFace, team: Seat[], depth: Depth): Seat[] {
	const profile = DEPTH_PROFILES[depth];
	if (!profile.requiresReview) return [];

	const group = REVIEW_GROUPS[face];
	const scoped = team.length > 0 ? group.filter((seat) => team.includes(seat)) : group;
	const chosen = scoped.length > 0 ? scoped : group;
	return chosen.slice(0, profile.maxCritics);
}

function dedupeSeats(seats: Seat[]): Seat[] {
	return ALL_SEATS.filter((seat) => seats.includes(seat));
}

/**
 * 显式 `/dev` 永远把类别提升为 build，但深度仍由目标大小决定 ——
 * 用户说「跑一下」不代表这是个需要全套证据包的商业级构建。
 */
export function promoteForExplicitRun(cls: RouteClass): RouteClass {
	return cls === "chat" || cls === "explain" ? "build" : cls;
}

/** 该路由是否应当在开工前建立可见计划。 */
export function needsPlan(cls: RouteClass, depth: Depth): boolean {
	return writesWorkspace(cls) && DEPTH_PROFILES[depth].requiresPlan;
}
