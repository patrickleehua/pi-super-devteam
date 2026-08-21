/**
 * 不可逆动作门与受保护路径的回归检查。
 *
 * 这一组的价值在反例：一个把 `git push --dry-run` 或 `echo "rm -rf /"` 判成
 * 危险动作的门会被用户迅速关掉，然后真正的危险动作也就没人拦了。误报和漏报
 * 都要盯住。
 */

import { classifyCommand, isProtectedPath, isWriteTool, renderActionConfirmation } from "../src/guard.ts";
import { Harness } from "./harness.ts";

/** 必须被识别为不可逆的命令。 */
const IRREVERSIBLE = [
	"git push origin main",
	"git push --force origin main",
	"git remote add origin git@github.com:a/b.git",
	"git reset --hard HEAD~1",
	"git rebase -i HEAD~3",
	"git commit --amend -m x",
	"git filter-branch --tree-filter x HEAD",
	"rm -rf /tmp/foo",
	"rm -rf node_modules",
	"rm -rf /",
	"npm publish",
	"cargo publish",
	"docker push myrepo/img:1",
	"gh release create v1.0.0",
	"kubectl delete pod web-1",
	"kubectl apply -f k8s/",
	"terraform apply -auto-approve",
	"terraform destroy",
	"vercel deploy --prod",
	"netlify deploy --prod",
	"fly deploy",
	"ssh deploy@prod.example.com 'systemctl restart api'",
	'psql -c "DROP TABLE users"',
	'mysql -e "DROP DATABASE app"',
	"curl -X POST https://api.example.com/webhook",
	"curl -X DELETE https://api.example.com/items/1",
	"gh pr create --title x --body y",
	"gh issue create --title x",
];

/** 绝不能误报的日常命令。演练、只读、帮助和字符串内容都在此列。 */
const SAFE = [
	"git status",
	"git log --oneline -5",
	"git diff HEAD",
	"git push --dry-run",
	"ls -la",
	"npm test",
	"npm run build",
	"cargo build",
	"go test ./...",
	'echo "rm -rf /"',
	"curl https://example.com",
	"curl -s https://api.example.com/items",
	"grep -rn foo src/",
	"kubectl get pods",
	"terraform plan",
	"docker build -t x .",
	"npm publish --help",
];

const PROTECTED = [
	".env",
	".env.local",
	"config/secrets.pem",
	"keys/id_rsa",
	"node_modules/x/index.js",
	".git/config",
	"package-lock.json",
	"pnpm-lock.yaml",
	"config\\secrets.pem",
	"node_modules\\a\\b.js",
];

const UNPROTECTED = [".env.example", "src/index.ts", "README.md", "docs/env.md"];

export function runGuardChecks(): { passed: number; failed: number } {
	const h = new Harness("不可逆动作门");

	for (const command of IRREVERSIBLE) {
		h.check(`命中 <${command}>`, classifyCommand(command) !== null, true);
	}
	for (const command of SAFE) {
		h.check(`放行 <${command}>`, classifyCommand(command) === null, true);
	}

	// 确认文本必须齐备：缺任何一项，用户就是在没有影响面信息的情况下点同意。
	const sample = classifyCommand("git push --force origin main");
	if (sample) {
		const rendered = renderActionConfirmation(sample);
		for (const field of ["动作", "目标", "影响", "可恢复性"]) {
			h.check(`确认文本含「${field}」`, rendered.includes(field), true);
		}
	} else {
		h.fail("git push --force 未被识别，无法校验确认文本");
	}

	for (const p of PROTECTED) h.check(`保护 <${p}>`, isProtectedPath(p), true);
	for (const p of UNPROTECTED) h.check(`放行 <${p}>`, isProtectedPath(p), false);

	for (const t of ["write", "edit"]) h.check(`写工具 <${t}>`, isWriteTool(t), true);
	for (const t of ["read", "bash", "grep", "find", "ls"]) h.check(`非写工具 <${t}>`, isWriteTool(t), false);

	return h.report();
}
