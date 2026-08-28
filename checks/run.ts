/**
 * 回归检查入口。
 *
 * 运行方式：
 *
 *     pi -e ./checks/run.ts --no-extensions --offline --list-models
 *
 * 看起来绕，原因是：扩展代码 import 的 `@earendil-works/*` 只有 pi 自己的加载器
 * 知道怎么解析，直接用 node 或 vitest 跑会在模块解析阶段就失败。而扩展工厂函数
 * 在 `--list-models` 时同样会执行，于是可以借它把断言跑完，且不消耗任何模型调用。
 *
 * `--no-extensions` 是必须的：否则项目里的 dev 扩展会被正常加载一遍，
 * 与这里手工构造的假 API 混在一起。
 *
 * 退出码不可用：实测 pi 会自己决定进程退出码，扩展里设置 `process.exitCode`
 * 不会生效（设为 1 后 pi 仍返回 0）。所以失败信号走 stderr 上的
 * CHECKS_FAILED 标记，CI 里这样判定：
 *
 *     pi -e ./checks/run.ts --no-extensions --offline --list-models 2>&1 | tee out
 *     ! grep -q CHECKS_FAILED out
 */

/** 失败标记。退出码不可用，这是唯一可靠的机器可读信号。 */
const FAILURE_MARKER = "CHECKS_FAILED";

import { runFleetChecks } from "./fleet.check.ts";
import { runGuardChecks } from "./guard.check.ts";
import { runInvariantChecks } from "./invariants.check.ts";
import { runSessionChecks } from "./session.check.ts";
import { runUiChecks } from "./ui.check.ts";
import { runWiringChecks } from "./wiring.check.ts";

export default async function () {
	console.error("");
	// 注册链路和并行派发那两组要真正执行 handler / 等待 RPC 超时，所以是异步的。
	const results = [runGuardChecks(), await runWiringChecks(), runInvariantChecks(), runUiChecks(), await runFleetChecks(), await runSessionChecks()];

	const passed = results.reduce((sum, r) => sum + r.passed, 0);
	const failed = results.reduce((sum, r) => sum + r.failed, 0);

	console.error("");
	console.error(`总计：通过 ${passed}，失败 ${failed}`);
	if (failed > 0) console.error(FAILURE_MARKER);
}
