/**
 * 极简断言工具。
 *
 * 不引入测试框架是刻意的：这些检查跑在 pi 的扩展加载器里（见 run.ts 的说明），
 * 多一个 runner 就多一层需要自己解析 `@earendil-works/*` 的东西。断言本身足够简单，
 * 不值得为它引入依赖。
 */

export class Harness {
	private passed = 0;
	private failed = 0;
	private readonly failures: string[] = [];

	constructor(private readonly group: string) {}

	check(name: string, actual: unknown, expected: unknown): void {
		if (actual === expected) {
			this.passed++;
			return;
		}
		this.failed++;
		this.failures.push(`${name}: 期望 ${String(expected)}，实际 ${String(actual)}`);
	}

	/** 断言必须抛错。用于校验那些「宁可拒绝也不静默修正」的入口。 */
	expectThrow(name: string, fn: () => unknown): void {
		try {
			fn();
			this.failed++;
			this.failures.push(`${name}: 应当抛错但没有`);
		} catch {
			this.passed++;
		}
	}

	/** 直接记一条失败，用于断言之外的异常路径。 */
	fail(reason: string): void {
		this.failed++;
		this.failures.push(reason);
	}

	report(): { passed: number; failed: number } {
		for (const failure of this.failures) {
			// 走 stderr：stdout 被 pi 用于正常输出，混在一起不好读。
			console.error(`  FAIL ${failure}`);
		}
		const mark = this.failed === 0 ? "OK  " : "FAIL";
		console.error(`${mark} ${this.group}：通过 ${this.passed}，失败 ${this.failed}`);
		return { passed: this.passed, failed: this.failed };
	}
}
