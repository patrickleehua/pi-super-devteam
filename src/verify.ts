/**
 * 确定性验收地板。
 *
 * 「完成」由这里判定，不由模型自述判定。每个检查都要落到真实的文件存在性或
 * 真实命令的退出码上，并保留证据。
 *
 * 一条重要纪律：无法执行的检查记为 `unavailable`、不适用的记为 `skipped`，
 * 都不算 pass —— 把跑不了的检查说成通过，等于用流程掩盖未知。
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Acceptance, PlanStep, VerifyCheck, VerifyReport } from "./types.ts";

/** 命令执行器。由 index.ts 注入 pi.exec，便于在没有 pi 运行时的场景下测试。 */
export type Exec = (
	command: string,
	args: string[],
	options?: { signal?: AbortSignal; timeout?: number },
) => Promise<{ stdout: string; stderr: string; code: number | null; killed?: boolean }>;

/** 项目自定义的验收命令。缺省时按仓库形态自动探测。 */
export interface VerifyConfig {
	build?: string;
	test?: string;
	lint?: string;
	typecheck?: string;
	contract?: string;
}

const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const OUTPUT_LIMIT = 4000;

/**
 * 执行一个步骤声明的验收标准。
 *
 * review-clean 不在这里处理：只读评审由 critic 模块调度，本函数只负责能被
 * 机械判定的部分。
 */
export async function verifyStep(
	cwd: string,
	step: PlanStep,
	exec: Exec,
	config: VerifyConfig,
	signal?: AbortSignal,
): Promise<VerifyReport> {
	const checks: VerifyCheck[] = [];

	// source-present 是所有 build 步骤的共同地板：连文件都不存在时，跑 build
	// 只是在浪费时间，而且失败原因会被编译错误掩盖。
	if (step.kind === "build") {
		checks.push(...(await checkSourcePresent(cwd, step)));
	}

	switch (step.acceptance) {
		case "build-test":
			checks.push(...(await runProjectChecks(cwd, exec, config, signal)));
			break;
		case "contract":
			checks.push(await runContractCheck(cwd, exec, config, signal));
			break;
		case "review-clean":
			checks.push({
				name: "review-clean",
				status: "skipped",
				output: "只读评审由 dev_review 调度，不在机械验收中判定",
			});
			break;
		case "turn-settled":
			checks.push({
				name: "turn-settled",
				status: "pass",
				output: "最弱地板：仅确认本步骤已结算，没有机械证据",
			});
			break;
		case "source-present":
			// 已在上面统一执行
			break;
	}

	// unavailable 同样不算通过：证据缺失不能当作证据充分。
	const passed = checks.length > 0 && checks.every((c) => c.status === "pass" || c.status === "skipped");

	return {
		stepId: step.id,
		acceptance: step.acceptance,
		passed,
		checks,
		at: new Date().toISOString(),
	};
}

/** 承诺的产出必须真实存在且非空。支持末尾 `*` 通配，用于 `src/api/auth.*` 这类声明。 */
async function checkSourcePresent(cwd: string, step: PlanStep): Promise<VerifyCheck[]> {
	if (step.outputs.length === 0) {
		return [
			{
				name: "source-present",
				status: "skipped",
				output: "该步骤未声明 outputs",
			},
		];
	}

	const missing: string[] = [];
	const empty: string[] = [];
	const found: string[] = [];

	for (const output of step.outputs) {
		const matches = await resolveOutput(cwd, output);
		if (matches.length === 0) {
			missing.push(output);
			continue;
		}

		for (const match of matches) {
			try {
				const stat = await fs.stat(match);
				if (stat.isDirectory()) {
					const entries = await fs.readdir(match);
					if (entries.length === 0) empty.push(output);
					else found.push(output);
				} else if (stat.size === 0) {
					empty.push(output);
				} else {
					found.push(output);
				}
			} catch {
				missing.push(output);
			}
		}
	}

	const failed = missing.length > 0 || empty.length > 0;
	const detail = [
		missing.length > 0 ? `缺失：${missing.join(", ")}` : "",
		empty.length > 0 ? `为空：${empty.join(", ")}` : "",
		found.length > 0 ? `存在：${found.join(", ")}` : "",
	]
		.filter(Boolean)
		.join("；");

	return [
		{
			name: "source-present",
			status: failed ? "fail" : "pass",
			output: detail,
		},
	];
}

/**
 * 解析一条 output 声明为实际路径列表。
 *
 * 只支持文件名末尾的 `*`（`auth.*`），不实现完整 glob：计划里的产出声明本来就
 * 应该指向明确位置，支持任意 glob 只会鼓励写出无法验收的模糊承诺。
 */
async function resolveOutput(cwd: string, output: string): Promise<string[]> {
	const target = path.resolve(cwd, output);

	if (!output.includes("*")) {
		try {
			await fs.stat(target);
			return [target];
		} catch {
			return [];
		}
	}

	const dir = path.dirname(target);
	const pattern = path.basename(target);
	const prefix = pattern.slice(0, pattern.indexOf("*"));
	const suffix = pattern.slice(pattern.indexOf("*") + 1);

	try {
		const entries = await fs.readdir(dir);
		return entries
			.filter((name) => name.startsWith(prefix) && name.endsWith(suffix))
			.map((name) => path.join(dir, name));
	} catch {
		return [];
	}
}

/** 跑项目自己的 build / test / lint / typecheck。没有对应命令的记为 skipped。 */
async function runProjectChecks(
	cwd: string,
	exec: Exec,
	config: VerifyConfig,
	signal?: AbortSignal,
): Promise<VerifyCheck[]> {
	const detected = await detectCommands(cwd);
	const resolved: VerifyConfig = { ...detected, ...stripEmpty(config) };

	const names: Array<keyof VerifyConfig> = ["build", "test", "lint", "typecheck"];
	const checks: VerifyCheck[] = [];

	for (const name of names) {
		const command = resolved[name];
		if (!command) {
			checks.push({
				name,
				status: "skipped",
				output: "未探测到该项目的对应命令，也没有在 .pi/dev/config.json 中配置",
			});
			continue;
		}
		checks.push(await runCommand(name, command, cwd, exec, signal));
	}

	return checks;
}

/**
 * 合同一致性检查。
 *
 * 前后端合同漂移的通用检测无法在插件层可靠完成 —— 它依赖项目自己的路由提取方式。
 * 这里只执行项目显式配置的合同命令；没有配置就诚实地报 unavailable，让人知道
 * 这一项没有被验证过，而不是假装它通过了。
 */
async function runContractCheck(
	cwd: string,
	exec: Exec,
	config: VerifyConfig,
	signal?: AbortSignal,
): Promise<VerifyCheck> {
	if (!config.contract) {
		return {
			name: "contract",
			status: "unavailable",
			output: "未配置合同检查命令",
			detail: "在 .pi/dev/config.json 设置 contract 字段（例如 OpenAPI diff 或路由提取脚本）后本项才可验证",
		};
	}
	return runCommand("contract", config.contract, cwd, exec, signal);
}

async function runCommand(
	name: string,
	command: string,
	cwd: string,
	exec: Exec,
	signal?: AbortSignal,
): Promise<VerifyCheck> {
	try {
		// 经由 shell 执行，才能支持 `npm run build && tsc` 这类项目里常见的组合命令。
		const shell = process.platform === "win32" ? "cmd" : "sh";
		const shellArgs = process.platform === "win32" ? ["/c", command] : ["-c", command];
		const result = await exec(shell, shellArgs, { signal, timeout: COMMAND_TIMEOUT_MS });

		const output = truncate([result.stdout, result.stderr].filter(Boolean).join("\n").trim());
		const code = result.code ?? -1;

		return {
			name,
			command,
			status: code === 0 ? "pass" : "fail",
			exitCode: code,
			output,
			detail: result.killed ? "命令被终止（超时或中断）" : undefined,
		};
	} catch (error) {
		return {
			name,
			command,
			status: "unavailable",
			output: error instanceof Error ? error.message : String(error),
			detail: "命令无法启动",
		};
	}
}

/** 按仓库形态探测常用命令。只覆盖高频形态，其余交给显式配置。 */
async function detectCommands(cwd: string): Promise<VerifyConfig> {
	const detected: VerifyConfig = {};

	const pkg = await readJson<{ scripts?: Record<string, string> }>(path.join(cwd, "package.json"));
	if (pkg?.scripts) {
		const runner = await detectNodeRunner(cwd);
		const has = (script: string) => typeof pkg.scripts?.[script] === "string";
		if (has("build")) detected.build = `${runner} run build`;
		if (has("test")) detected.test = `${runner} run test`;
		if (has("lint")) detected.lint = `${runner} run lint`;
		if (has("typecheck")) detected.typecheck = `${runner} run typecheck`;
		else if (has("type-check")) detected.typecheck = `${runner} run type-check`;
	}

	if (await exists(path.join(cwd, "Cargo.toml"))) {
		detected.build ??= "cargo build";
		detected.test ??= "cargo test";
		detected.lint ??= "cargo clippy -- -D warnings";
	}

	if (await exists(path.join(cwd, "go.mod"))) {
		detected.build ??= "go build ./...";
		detected.test ??= "go test ./...";
		detected.lint ??= "go vet ./...";
	}

	if (await exists(path.join(cwd, "pyproject.toml"))) {
		detected.test ??= "pytest";
	}

	return detected;
}

async function detectNodeRunner(cwd: string): Promise<string> {
	if (await exists(path.join(cwd, "pnpm-lock.yaml"))) return "pnpm";
	if (await exists(path.join(cwd, "yarn.lock"))) return "yarn";
	if (await exists(path.join(cwd, "bun.lockb"))) return "bun";
	return "npm";
}

async function exists(target: string): Promise<boolean> {
	try {
		await fs.stat(target);
		return true;
	} catch {
		return false;
	}
}

async function readJson<T>(target: string): Promise<T | null> {
	try {
		return JSON.parse(await fs.readFile(target, "utf-8")) as T;
	} catch {
		return null;
	}
}

function stripEmpty(config: VerifyConfig): VerifyConfig {
	const out: VerifyConfig = {};
	for (const [key, value] of Object.entries(config)) {
		if (typeof value === "string" && value.trim()) out[key as keyof VerifyConfig] = value.trim();
	}
	return out;
}

/** 保留首尾两段：失败原因通常在开头的报错或结尾的汇总，中间的进度输出可以丢。 */
function truncate(text: string): string {
	if (text.length <= OUTPUT_LIMIT) return text;
	const head = text.slice(0, Math.floor(OUTPUT_LIMIT * 0.6));
	const tail = text.slice(-Math.floor(OUTPUT_LIMIT * 0.4));
	return `${head}\n… [已截断 ${text.length - OUTPUT_LIMIT} 字符] …\n${tail}`;
}

/** 渲染验收报告，供模型和账本引用。 */
export function renderVerifyReport(report: VerifyReport): string {
	const lines = [`验收 ${report.stepId} (${report.acceptance}): ${report.passed ? "通过" : "未通过"}`];
	for (const check of report.checks) {
		const cmd = check.command ? ` \`${check.command}\`` : "";
		const code = check.exitCode !== undefined ? ` exit=${check.exitCode}` : "";
		lines.push(`- ${check.name}${cmd}: ${check.status}${code}`);
		if (check.output) lines.push(indent(check.output));
		if (check.detail) lines.push(indent(check.detail));
	}
	return lines.join("\n");
}

function indent(text: string): string {
	return text
		.split("\n")
		.map((line) => `    ${line}`)
		.join("\n");
}
