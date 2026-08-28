/**
 * 宪法守卫：单写者 + 不可逆动作升级。
 *
 * 两条纪律在这里落地：
 *
 * 一、单写者。任何时刻只有一个步骤持有工作区写权。两个角色并发改同一个文件时，
 *    它们各自基于不同的假设写入，后写的一方会静默覆盖前者，且双方都以为自己成功了。
 *    序列化写入不是为了效率，是为了让「谁改了什么」始终可归因。
 *
 * 二、不可逆动作始终升级。这里最容易出错的不是漏判危险命令，而是把**业务方向批准**
 *    误当成**工具权限授权**：用户说「这版设计可以实施」，授权的是写代码，不是
 *    push、deploy、删库或替他发消息。因此不可逆动作必须**单独**确认，且不因
 *    「自动模式已开启」而豁免 —— 自动模式只能自动批准可逆的本地常规动作。
 *
 * 本文件保持纯粹：只做判定与状态读写，不碰 ctx.ui / pi API。交互（confirm、block）
 * 由 index.ts 完成，这样这里的规则可以脱离 pi 运行时单独测试。
 */

import { patchState, readState } from "./store.ts";
import type { DevState, SessionStoreScope } from "./types.ts";

// ---------------------------------------------------------------- 写工具名单

/**
 * pi 的内置工具真实名单，来自安装包本体而非猜测：
 * - `dist/core/extensions/types.d.ts` 中 `isToolCallEventType` 的重载签名精确枚举了
 *   `bash | read | edit | write | grep | find | ls`，这是内置工具的权威清单；
 * - `docs/extensions.md`「Extensions can override built-in tools (read, bash, edit,
 *   write, grep, find, ls)」与之一致；
 * - `dist/core/tools/write.d.ts` / `edit.d.ts` 显示两者的输入 schema 都以 `path`
 *   字段承载目标文件（write 为 `{path, content}`，edit 为 `{path, edits[]}`）。
 *
 * 结论：pi **没有** `patch` / `multi_edit` 内置工具。名单里仍然收录这些名字，是因为
 * 扩展可以注册同名自定义工具（`pi.addTool`），届时它们同样会写工作区。宁可多锁一个
 * 不存在的工具名，也不要因为某个扩展引入了写工具而让单写者约束出现缺口。
 *
 * `bash` 刻意不在此列：它确实能写文件，但对它的管控走 classifyCommand 这条更精细的
 * 路径，若同时算作写工具会让每一次 `ls`、`npm test` 都去抢写锁。
 */
const WRITE_TOOLS = new Set([
	"write",
	"edit",
	// 以下为可能的扩展自定义写工具变体，pi 内置不含它们
	"patch",
	"apply_patch",
	"multi_edit",
	"multiedit",
	"str_replace",
	"str_replace_editor",
	"create_file",
	"notebook_edit",
]);

/** pi 内置写工具名单 + 判定 */
export function isWriteTool(toolName: string): boolean {
	return WRITE_TOOLS.has(toolName.trim().toLowerCase());
}

// ---------------------------------------------------------------- 不可逆动作

export interface IrreversibleAction {
	category: string; // 如 "vcs-push" | "deploy" | "destructive-delete" | "database-write" | "external-message" | "publish" | "vcs-history"
	label: string; // 人类可读的动作名，如 "推送到远端"
	target: string; // 从命令中提取的具体目标，提取不到写 "未能从命令中识别"
	blastRadius: string; // 影响范围
	recoverability: string; // 可恢复性/回滚路径
	action: string; // 将执行的确切命令
}

const UNKNOWN_TARGET = "未能从命令中识别";

interface RuleContext {
	/** 原始片段，保留引号，用于展示 */
	segment: string;
	/** 去掉包装器（sudo/npx/环境变量）与引号后的归一化片段，用于匹配 */
	normalized: string;
	tokens: string[];
}

type Field = string | ((ctx: RuleContext) => string);

interface Rule {
	category: string;
	label: Field;
	/** 命中即视为不可逆。全部锚定 `^`，见下方「误报取舍」注释。 */
	test: RegExp;
	/** 命中则本规则不适用：演练、只读子命令、纯本地回环等 */
	unless?: RegExp;
	/** 正则难以表达的额外条件（例如「ssh 后面还带了远端命令」） */
	guard?: (ctx: RuleContext) => boolean;
	target: Field;
	blastRadius: Field;
	recoverability: Field;
}

/**
 * 误报取舍（重要）：
 *
 * 1. **所有规则锚定片段开头**。命令先按 `&& || ; | 换行` 拆成片段，每个片段剥掉
 *    `sudo` / `npx` / `FOO=bar` 这类包装后，再从**第一个词**开始匹配。这样
 *    `echo "rm -rf /"`、`git commit -m "drop table users"`、`grep "git push" log`
 *    天然不会命中 —— 危险词出现在参数里和出现在命令位是两回事。代价是
 *    `foo $(git push)` 这类命令替换内部的写动作会漏判；这种写法在 agent 生成的命令里
 *    极罕见，用漏判换掉大面积误报是划算的。
 * 2. **演练一律放行**：`--dry-run` / `--help` / `--version`，以及 `git push -n`。
 *    确认疲劳本身就是风险 —— 每次都弹窗会训练用户闭眼点「是」，真正危险的那次也照点。
 * 3. **本地回环网络写放行**：`curl -X POST http://localhost:3000/...` 是开发自测，
 *    不是对外发消息；打到公网地址才升级。
 * 4. **只读/查询子命令放行**：`terraform plan`、`vercel logs`、`kubectl get`
 *    不在危险子命令白名单内，自然返回 null。
 * 5. **可重建目标仍要确认，但如实标注**：`rm -rf node_modules` 依然弹确认（它可能
 *    误写成 `rm -rf node_modules ../src`），但影响面写清楚它可由 lockfile 重装恢复，
 *    让用户能快速判断而不是被吓住。
 * 6. **刻意的漏报**：`git restore <file>` / `git checkout -- <file>` 会丢弃未提交的
 *    本地修改，严格说不可逆，但它是修复流程里的高频动作，纳入会产生持续噪音；
 *    这一项交由单写者约束（同一时刻只有一个写者）来兜底。
 */
const DRY_RUN = /(^|\s)--dry[-_]?run\b/i;
const HELP_OR_VERSION = /(^|\s)(--help|--version)(\s|$)/i;

/** 只有单横线的短选项簇里出现 r/R/f，或显式长选项。避免 `--interactive` 里的 "r" 造成误判。 */
const RM_DESTRUCTIVE = /(^|\s)(-(?!-)[a-z]*[rRf][a-z]*|--recursive|--force|--no-preserve-root)(\s|$)/i;

/** 内网/回环地址：打到这些地方的写请求属于本地自测，可逆 */
const LOCAL_HOST = /https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)/i;
const REMOTE_URL = /https?:\/\/\S+/i;
const WRITE_METHOD = /(^|\s)(-X\s*|--request\s*)(POST|PUT|PATCH|DELETE)\b/i;

/** 可由构建/安装重建的目录。命中后影响面描述要如实降级，否则确认信息会失真。 */
const REBUILDABLE = /(^|[/\\])(node_modules|dist|build|out|\.next|\.nuxt|\.turbo|\.cache|__pycache__|coverage|\.venv|venv|target)([/\\]|$)/i;

/** 指向主目录或根的删除目标。 */
const CATASTROPHIC_TARGETS = new Set(["/", "/*", "~", "~/", "~/*", "*", ".", "./", "./*", "..", "$HOME", "${HOME}", "%USERPROFILE%"]);

const RULES: Rule[] = [
	// ---------------------------------------------------- VCS 网络写
	{
		// 强制推送单列一条：它同时是网络写和远端历史改写，影响面和回滚路径都和普通 push 不同。
		category: "vcs-push",
		label: "强制推送到远端（覆盖远端历史）",
		test: /^git\s+(?:-\S+\s+)*push\b(?=.*(^|\s)(-f|--force|--force-with-lease|--mirror|--delete)(\s|=|$))/i,
		unless: /(^|\s)-n(\s|$)/,
		target: (c) => restAfter(c, /\bpush\s+(.*)$/i, "当前分支的默认上游"),
		blastRadius: "远端分支历史被本地历史覆盖，所有已拉取该分支的协作者本地历史与远端分叉；被覆盖的提交在远端不再可达",
		recoverability: "仅能靠远端 reflog（多数托管平台不开放）或某个协作者本地仍存有旧提交来恢复，实践中常等同于不可恢复",
	},
	{
		category: "vcs-push",
		label: "推送到远端",
		test: /^git\s+(?:-\S+\s+)*push\b/i,
		unless: /(^|\s)-n(\s|$)/,
		target: (c) => restAfter(c, /\bpush\s+(.*)$/i, "当前分支的默认上游"),
		blastRadius: "提交进入远端仓库，对所有协作者与 CI/CD 立即可见，可能触发流水线与自动部署",
		recoverability: "可用 git revert 追加反向提交；但一旦被他人拉取，就无法静默撤回",
	},
	{
		category: "vcs-push",
		label: "新增远端仓库地址",
		test: /^git\s+(?:-\S+\s+)*remote\s+add\b/i,
		target: (c) => restAfter(c, /\bremote\s+add\s+(.*)$/i),
		blastRadius: "为本仓库配置新的推送目标，后续 push 可能把代码送到非预期的仓库（含私有代码外泄风险）",
		recoverability: "git remote remove 可撤销配置本身；但若期间已推送过，代码已经离开本机，不可撤回",
	},

	// ---------------------------------------------------- VCS 历史改写
	{
		category: "vcs-history",
		label: "硬重置工作区与历史",
		test: /^git\s+(?:-\S+\s+)*reset\b(?=.*(^|\s)--hard(\s|$))/i,
		target: (c) => restAfter(c, /\breset\s+(.*)$/i, "当前 HEAD"),
		blastRadius: "丢弃工作区与暂存区的全部未提交修改，并把分支指针移动到目标提交",
		recoverability: "已提交的部分可经 git reflog 找回；**未提交**的修改没有任何副本，直接永久丢失",
	},
	{
		// --abort / --quit / --show-current-patch 是恢复或只读操作，不该弹确认。
		// --continue / --skip 保留确认：它们会真正产出改写后的提交。
		category: "vcs-history",
		label: "变基改写提交历史",
		test: /^git\s+(?:-\S+\s+)*rebase\b/i,
		unless: /(^|\s)--(abort|quit|show-current-patch|edit-todo)(\s|$)/i,
		target: (c) => restAfter(c, /\brebase\s+(.*)$/i, "当前分支"),
		blastRadius: "重写提交 SHA，历史与远端及协作者的本地副本分叉；若随后推送需强制推送",
		recoverability: "改写前的 HEAD 在 reflog 中保留（默认 90 天），可 git reset --hard ORIG_HEAD 回退",
	},
	{
		category: "vcs-history",
		label: "批量重写全部历史",
		test: /^git\s+(?:-\S+\s+)*filter-(branch|repo)\b/i,
		target: (c) => restAfter(c, /\bfilter-(?:branch|repo)\s+(.*)$/i, "整个仓库历史"),
		blastRadius: "重写仓库中每一个提交的 SHA，所有分支、标签、PR 引用与协作者副本全部失效",
		recoverability: "filter-repo 会移除 origin 并拒绝二次运行；除非事先另做仓库备份，否则不可回退",
	},
	{
		category: "vcs-history",
		label: "修改已有提交",
		test: /^git\s+(?:-\S+\s+)*commit\b(?=.*(^|\s)--amend(\s|$))/i,
		target: "当前分支的最新提交",
		blastRadius: "替换最近一次提交（SHA 改变）；若该提交已推送，本地与远端历史分叉",
		recoverability: "原提交在 reflog 中可找回；已推送的情况需强制推送才能同步，代价见强制推送条目",
	},
	{
		category: "destructive-delete",
		label: "清除未跟踪文件",
		test: /^git\s+(?:-\S+\s+)*clean\b(?=.*(^|\s)-(?!-)[a-z]*f)/i,
		unless: /(^|\s)(-n|--dry-run)(\s|$)/i,
		target: (c) => restAfter(c, /\bclean\s+(.*)$/i, "整个工作区的未跟踪文件"),
		blastRadius: "删除所有未被 git 跟踪的文件；带 -x 时连 .gitignore 忽略的文件（本地配置、密钥、构建缓存）一并删除",
		recoverability: "未跟踪文件从未进入 git 对象库，删除后没有任何副本，不可恢复",
	},

	// ---------------------------------------------------- 破坏性删除
	{
		category: "destructive-delete",
		label: "递归/强制删除文件",
		test: /^rm\s+/i,
		guard: (c) => RM_DESTRUCTIVE.test(c.normalized),
		target: (c) => nonFlagArgs(c.tokens.slice(1)),
		blastRadius: (c) => deleteBlastRadius(nonFlagArgs(c.tokens.slice(1))),
		recoverability: (c) => deleteRecoverability(nonFlagArgs(c.tokens.slice(1))),
	},
	{
		category: "destructive-delete",
		label: "递归/强制删除文件（Windows）",
		test: /^(rmdir|rd|del|erase)\s+.*(^|\s)\/[sSqQfF]\b/i,
		target: (c) => nonFlagArgs(c.tokens.slice(1)).replace(/(^|\s)\/[a-z]+/gi, "").trim() || UNKNOWN_TARGET,
		blastRadius: (c) => deleteBlastRadius(nonFlagArgs(c.tokens.slice(1))),
		recoverability: "Windows 命令行删除不进回收站，除非有备份否则不可恢复",
	},
	{
		category: "destructive-delete",
		label: "PowerShell 递归删除",
		test: /^remove-item\b(?=.*-recurse)/i,
		target: (c) => nonFlagArgs(c.tokens.slice(1)),
		blastRadius: (c) => deleteBlastRadius(nonFlagArgs(c.tokens.slice(1))),
		recoverability: "-Force/-Recurse 删除不进回收站，除非有备份否则不可恢复",
	},
	{
		category: "destructive-delete",
		label: "截断文件内容",
		test: /^truncate\s+/i,
		// -s 的尺寸参数不是目标，剔除掉，否则目标会显示成 "0 app.log"
		target: (c) => nonFlagArgs(c.tokens.slice(1).filter((t) => !/^[+-]?\d+[kmgtKMGT]?[bB]?$/.test(t))),
		blastRadius: "直接改写文件长度，被截掉的内容立即从磁盘释放",
		recoverability: "文件内容无副本，除非该文件已被提交或备份，否则不可恢复",
	},
	{
		category: "destructive-delete",
		label: "查找并删除匹配文件",
		test: /^find\b(?=.*(^|\s)(-delete\b|-exec\s+rm\b))/i,
		target: (c) => nonFlagArgs(c.tokens.slice(1, 2)),
		blastRadius: "递归删除所有匹配条件的文件；表达式写错时影响范围远超预期且无预览",
		recoverability: "被删文件无副本，不可恢复；建议先去掉 -delete 跑一次确认匹配结果",
	},
	{
		category: "destructive-delete",
		label: "写入块设备",
		test: /^dd\b(?=.*(^|\s)of=)/i,
		target: (c) => c.tokens.find((t) => t.startsWith("of=")) ?? UNKNOWN_TARGET,
		blastRadius: "按字节覆盖目标设备/文件；目标为磁盘设备时整块磁盘的数据与分区表被销毁",
		recoverability: "不可恢复",
	},
	{
		category: "destructive-delete",
		label: "删除容器资源",
		test: /^docker\s+(system\s+prune|volume\s+rm|volume\s+prune|image\s+prune|rm\s+-f)\b/i,
		target: (c) => restAfter(c, /^docker\s+(.*)$/i),
		blastRadius: "删除容器/卷/镜像；数据卷中的数据库文件等持久化数据一并消失",
		recoverability: "镜像可重新拉取或构建；数据卷内容不可恢复",
	},
	{
		category: "destructive-delete",
		label: "远端同步并删除多余文件",
		test: /^rsync\b(?=.*(^|\s)--delete\b)/i,
		target: (c) => nonFlagArgs(c.tokens.slice(1)),
		blastRadius: "目标端所有源端没有的文件都会被删除；源路径写错（例如少了结尾斜杠）会清空目标目录",
		recoverability: "目标端被删文件无副本，不可恢复",
	},

	// ---------------------------------------------------- 发布
	{
		category: "publish",
		label: "发布包到公共 registry",
		test: /^(npm|pnpm|yarn|bun)\s+publish\b/i,
		target: (c) => restAfter(c, /\bpublish\s+(.*)$/i, "当前 package.json 声明的包与版本"),
		blastRadius: "包被推送到 registry，任何人可安装；下游项目可能立即通过版本范围拉到这一版",
		recoverability: "npm 仅允许 72 小时内且无依赖者时 unpublish，且**版本号永久不可复用**；实践中只能发补丁版覆盖，等同不可撤销",
	},
	{
		category: "publish",
		label: "发布 crate 到 crates.io",
		test: /^cargo\s+publish\b/i,
		target: "当前 Cargo.toml 声明的 crate 与版本",
		blastRadius: "crate 版本进入 crates.io 公共索引",
		recoverability: "crates.io **不支持删除**，只能 yank（阻止新依赖，已有 lockfile 仍可用），发布不可撤销",
	},
	{
		category: "publish",
		label: "上传发行包到 PyPI",
		test: /^(twine\s+upload|pip\s+upload)\b/i,
		target: (c) => nonFlagArgs(c.tokens.slice(2)),
		blastRadius: "发行包进入 PyPI，全网可 pip install",
		recoverability: "PyPI 删除版本后版本号不可复用，等同不可撤销",
	},
	{
		category: "publish",
		label: "推送镜像到 registry",
		test: /^docker\s+(compose\s+|image\s+)?push\b/i,
		target: (c) => restAfter(c, /\bpush\s+(.*)$/i),
		blastRadius: "镜像进入远端 registry；覆盖同名 tag 会让所有拉取该 tag 的环境在下次部署时换成新镜像",
		recoverability: "被覆盖的 tag 指向的旧镜像若无其他 tag 引用会被垃圾回收，通常不可恢复",
	},
	{
		category: "publish",
		label: "创建 Release",
		test: /^gh\s+release\s+create\b/i,
		target: (c) => restAfter(c, /\brelease\s+create\s+(.*)$/i),
		blastRadius: "创建公开 Release 与 git tag，触发订阅通知与依赖发布流水线",
		recoverability: "可删除 Release 与 tag，但已发出的通知和已下载的产物无法收回",
	},
	{
		category: "publish",
		label: "推送 NuGet 包",
		test: /^dotnet\s+nuget\s+push\b/i,
		target: (c) => nonFlagArgs(c.tokens.slice(3)),
		blastRadius: "包进入 NuGet 源，全网可引用",
		recoverability: "NuGet 仅支持 unlist，版本不可删除、不可复用",
	},

	// ---------------------------------------------------- 部署
	{
		// vercel 裸命令即部署当前目录，因此必须反向排除只读子命令，而不是正向列举部署子命令。
		category: "deploy",
		label: "部署到 Vercel",
		test: /^vercel\b/i,
		unless: /^vercel\s+(dev|env|logs|whoami|link|pull|inspect|list|ls|login|logout|switch|teams|projects|domains|certs|secrets|bisect|help)\b/i,
		target: (c) => (/--prod|--production/i.test(c.normalized) ? "生产环境（--prod）" : "Preview 环境"),
		blastRadius: "构建产物发布到 Vercel；带 --prod 时线上域名立即切换到本次构建，影响全部真实用户",
		recoverability: "可在控制台 Instant Rollback 回滚到上一次部署；回滚期间的用户请求已经受影响",
	},
	{
		category: "deploy",
		label: "部署到 Netlify",
		test: /^netlify\s+deploy\b/i,
		target: (c) => (/--prod/i.test(c.normalized) ? "生产站点（--prod）" : "Draft 预览"),
		blastRadius: "站点内容发布到 Netlify CDN；--prod 直接影响线上访问者",
		recoverability: "可在控制台回滚到历史部署",
	},
	{
		category: "deploy",
		label: "部署到 Fly.io",
		test: /^(fly|flyctl)\s+(deploy|scale|apps\s+destroy|machine(s)?\s+(destroy|stop)|volumes?\s+destroy|secrets\s+set)\b/i,
		target: (c) => restAfter(c, /^(?:fly|flyctl)\s+(.*)$/i),
		blastRadius: "替换线上运行的机器实例；destroy 类子命令会连同卷上的持久化数据一起销毁",
		recoverability: "deploy 可回滚到上一 release；volume/machine destroy 后数据不可恢复",
	},
	{
		category: "deploy",
		label: "变更 Kubernetes 集群状态",
		test: /^kubectl\s+(apply|delete|create|replace|patch|scale|drain|cordon|taint|rollout\s+(undo|restart))\b/i,
		unless: /(^|\s)--dry-run\b/i,
		target: (c) => restAfter(c, /^kubectl\s+\S+\s*(.*)$/i, "当前 kubecontext 指向的集群"),
		blastRadius: "直接改动集群实际状态；当前 kubecontext 若指向生产集群，影响该命名空间下全部在线服务",
		recoverability: "apply 可用上一版清单重新 apply；delete 掉的 PVC/Secret 等有状态资源不可恢复",
	},
	{
		category: "deploy",
		label: "变更云基础设施",
		test: /^(terraform|tofu)\s+(apply|destroy|import|state\s+(rm|mv|push)|taint)\b/i,
		target: (c) => restAfter(c, /^(?:terraform|tofu)\s+(.*)$/i, "当前 workspace 管理的全部资源"),
		blastRadius: "创建/替换/销毁真实云资源；destroy 会拆掉该 workspace 管理的一切，含数据库与存储桶",
		recoverability: "被销毁的云资源及其数据不可恢复；state 文件被破坏后需人工重建资源映射",
	},
	{
		category: "deploy",
		label: "变更 Pulumi 栈",
		test: /^pulumi\s+(up|update|destroy|refresh|import)\b/i,
		target: (c) => restAfter(c, /^pulumi\s+(.*)$/i, "当前 stack"),
		blastRadius: "创建/替换/销毁真实云资源",
		recoverability: "被销毁的资源及其数据不可恢复",
	},
	{
		category: "deploy",
		label: "部署 Serverless 应用",
		test: /^(serverless|sls)\s+(deploy|remove)\b/i,
		target: (c) => restAfter(c, /^(?:serverless|sls)\s+(.*)$/i, "当前 stage"),
		blastRadius: "更新或删除线上函数与其网关、队列绑定",
		recoverability: "remove 会连同栈内资源一起删除，数据不可恢复",
	},
	{
		category: "deploy",
		label: "部署到 Cloudflare",
		test: /^wrangler\s+(deploy|publish|d1\s+execute|r2\s+object\s+delete|kv:key\s+delete)\b/i,
		target: (c) => restAfter(c, /^wrangler\s+(.*)$/i),
		blastRadius: "Worker 立即在全球边缘节点生效，或直接改动 D1/R2/KV 中的线上数据",
		recoverability: "Worker 可回滚到上一版本；D1/R2/KV 的数据改动不可恢复",
	},
	{
		category: "deploy",
		label: "变更云厂商资源",
		test: /^(aws|gcloud|az)\s+(?!.*\b(list|describe|get|ls|show)\b).*\b(delete|destroy|terminate|deploy|remove|rm|sync|put-object|update-function-code|delete-stack)\b/i,
		target: (c) => nonFlagArgs(c.tokens.slice(1, 4)),
		blastRadius: "直接改动云账号下的真实资源；s3 sync/rm 会按本地状态删除桶内对象",
		recoverability: "未开启版本控制/软删除的资源不可恢复",
	},
	{
		category: "deploy",
		label: "在远端主机执行命令",
		test: /^ssh\s+/i,
		// 只有真正带了远端命令才升级：`ssh host` 是开交互会话，agent 场景下不会发生，
		// 且没有具体动作可确认。
		guard: (c) => sshRemoteCommand(c.tokens) !== null,
		target: (c) => sshRemoteCommand(c.tokens)?.host ?? UNKNOWN_TARGET,
		blastRadius: (c) => `在远端主机 ${sshRemoteCommand(c.tokens)?.host ?? "?"} 上执行命令，影响范围由该命令本身决定，且不受本地任何防护约束`,
		recoverability: "取决于远端命令自身；本地没有任何撤销手段，远端也没有自动快照",
	},
	{
		category: "deploy",
		label: "执行 Ansible 剧本",
		test: /^ansible(-playbook)?\b/i,
		unless: /(^|\s)(--check|--list-hosts|--syntax-check)(\s|$)/i,
		target: (c) => nonFlagArgs(c.tokens.slice(1)),
		blastRadius: "对 inventory 中全部目标主机批量执行变更",
		recoverability: "取决于剧本内容；批量操作出错时需要逐台人工修复",
	},
	{
		// 脚本名里带 deploy/publish/release 的，真实动作藏在 package.json 里，
		// 无法静态判定，因此一律升级 —— 这里宁可误报。
		category: "deploy",
		label: "执行发布/部署类脚本",
		test: /^(npm|pnpm|yarn|bun)\s+(run\s+)?(deploy|publish|release|prod|ship)\b/i,
		target: (c) => `package.json 脚本 ${c.tokens[c.tokens.length - 1]}`,
		blastRadius: "脚本的真实内容定义在 package.json 中，可能包含推送、发布或部署；无法静态判定影响面",
		recoverability: "先阅读 package.json 中该脚本的定义再决定；未确认内容前应视为不可逆",
	},

	// ---------------------------------------------------- 数据库写
	{
		category: "database-write",
		label: "对数据库执行写/删语句",
		test: /^(psql|mysql|mysqladmin|mongosh|mongo|sqlite3|clickhouse-client|cqlsh|cockroach|pg_restore)\b(?=.*\b(drop|truncate|delete\s+from|alter\s+table|update\s+\S+\s+set|insert\s+into|grant|revoke|create\s+database)\b)/i,
		target: (c) => dbTarget(c),
		blastRadius: "直接改动数据库中的真实数据或结构；连接串指向生产库时，影响所有依赖该库的服务",
		recoverability: "DDL/DML 在事务外提交后无法撤销，只能依赖最近一次备份或 PITR 恢复，期间的写入会丢失",
	},
	{
		// 裸 SQL（例如通过 `-c` 传入后被归一化剥掉引号，或直接作为命令片段出现）。
		// 锚定行首，避免命中 `git commit -m "drop table support"` 这类文本。
		category: "database-write",
		label: "删除数据库对象",
		test: /^(drop|truncate)\s+(database|schema|table|index|view|collection)\b/i,
		target: (c) => nonFlagArgs(c.tokens.slice(2)),
		blastRadius: "对象及其全部数据立即消失，依赖该对象的服务开始报错",
		recoverability: "只能从备份恢复；备份点之后的数据丢失",
	},
	{
		category: "database-write",
		label: "清空 Redis 数据",
		test: /^redis-cli\b(?=.*\b(flushall|flushdb)\b)/i,
		target: (c) => (/flushall/i.test(c.normalized) ? "该实例的全部数据库" : "当前数据库"),
		blastRadius: "实例内所有键立即清空，缓存穿透会把流量直接压到后端存储",
		recoverability: "若未开启 RDB/AOF 持久化则不可恢复；开启也只能回到最近一次落盘点",
	},
	{
		category: "database-write",
		label: "回滚/重置数据库迁移",
		test: /^(prisma\s+(migrate\s+reset|db\s+push|db\s+execute)|knex\s+migrate:rollback|sequelize\s+db:migrate:undo|alembic\s+downgrade|(rails|rake)\s+db:(rollback|drop|reset)|(php\s+)?artisan\s+migrate:(rollback|reset|fresh|refresh)|dbmate\s+(down|drop)|goose\s+(down|reset)|migrate\s+.*\bdown\b|drizzle-kit\s+(drop|push)|atlas\s+schema\s+apply)\b/i,
		target: (c) => `${c.tokens.slice(0, 3).join(" ")}（目标库由环境变量/配置文件决定）`,
		blastRadius: "执行 down 迁移或重建 schema；reset/fresh 类命令会先删表再重建，表中数据一并清空",
		recoverability: "down 迁移通常不还原数据，只还原结构；数据只能从备份恢复。务必先确认连接串不指向生产库",
	},

	// ---------------------------------------------------- 外部消息
	{
		category: "external-message",
		label: "向外部服务发送写请求",
		test: /^(curl|wget|http|https|xh)\b/i,
		unless: LOCAL_HOST,
		guard: (c) => REMOTE_URL.test(c.normalized) && (WRITE_METHOD.test(c.normalized) || /(^|\s)(-d|--data(-raw|-binary|-urlencode)?|--json|--post-data|--upload-file|-T)(\s|=)/i.test(c.normalized)),
		target: (c) => c.normalized.match(REMOTE_URL)?.[0] ?? UNKNOWN_TARGET,
		blastRadius: "向外部系统写入数据或投递消息；若目标是 webhook（Slack/飞书/企业微信等），消息会立即出现在真人面前",
		recoverability: "HTTP 写请求没有通用撤销机制；已投递的消息与已创建的远端记录需要人工到对方系统清理",
	},
	{
		category: "external-message",
		label: "在 GitHub 上创建/变更对外内容",
		test: /^(gh|glab)\s+(pr|mr|issue)\s+(create|comment|merge|close|reopen|edit|review|ready)\b/i,
		target: (c) => restAfter(c, /^(?:gh|glab)\s+(\S+\s+\S+.*)$/i),
		blastRadius: "创建或改动对外可见的 PR/Issue，触发 reviewer、订阅者与机器人的通知；merge 会直接改动目标分支",
		recoverability: "内容可关闭或删除，但通知邮件已发出无法收回；merge 后需额外 revert 提交",
	},
	{
		category: "external-message",
		label: "调用 GitHub API 写接口",
		test: /^gh\s+api\b(?=.*((^|\s)(-X|--method)\s*(POST|PUT|PATCH|DELETE)\b|(^|\s)(-f|--field|--input)(\s|=)))/i,
		target: (c) => nonFlagArgs(c.tokens.slice(2)),
		blastRadius: "直接调用 GitHub 写接口，可改动仓库设置、分支保护、Release 等",
		recoverability: "取决于具体接口；权限与保护规则类改动无自动回滚",
	},
];

/** 判定一条 bash 命令是否是不可逆动作。可逆的常规命令返回 null。 */
export function classifyCommand(command: string): IrreversibleAction | null {
	if (!command || !command.trim()) return null;

	for (const segment of splitSegments(command)) {
		const hit = classifySegment(segment);
		if (hit) return hit;
	}
	return null;
}

function classifySegment(segment: string): IrreversibleAction | null {
	// `bash -c "..."` 只是一层壳，真正的动作在引号里。不拆开就会漏掉所有被包一层的危险命令。
	const inner = unwrapShellC(segment);
	if (inner !== null) return classifySegment(inner);

	const tokens = stripWrappers(tokenize(segment));
	if (tokens.length === 0) return null;

	const normalized = tokens.join(" ");
	if (DRY_RUN.test(normalized) || HELP_OR_VERSION.test(normalized)) return null;

	const ctx: RuleContext = { segment: segment.trim(), normalized, tokens };

	for (const rule of RULES) {
		if (!rule.test.test(normalized)) continue;
		if (rule.unless?.test(normalized)) continue;
		if (rule.guard && !rule.guard(ctx)) continue;

		return {
			category: rule.category,
			label: resolve(rule.label, ctx),
			target: resolve(rule.target, ctx) || UNKNOWN_TARGET,
			blastRadius: resolve(rule.blastRadius, ctx),
			recoverability: resolve(rule.recoverability, ctx),
			// 展示原始片段而不是归一化结果：确认信息必须与用户即将看到的命令逐字一致，
			// 否则「我确认的是这条」这一前提就不成立了。
			action: ctx.segment,
		};
	}
	return null;
}

/** 渲染成上面那个五行确认格式 */
export function renderActionConfirmation(action: IrreversibleAction): string {
	return [
		`动作：${action.label}`,
		`目标：${action.target}`,
		`影响：${action.blastRadius}`,
		`可恢复性：${action.recoverability}`,
		`将使用的命令/系统：${action.action}`,
	].join("\n");
}

// ---------------------------------------------------------------- 命令解析

/**
 * 按 shell 控制符拆分片段，但跳过引号内部。
 * 不跳过引号的话，`git commit -m "a; b"` 会被拆成两段，第二段的首词变成 `b`，
 * 首词锚定的判定就全部失真了。
 */
function splitSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: string | null = null;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];

		if (quote) {
			current += ch;
			if (ch === "\\" && quote === '"' && i + 1 < command.length) current += command[++i];
			else if (ch === quote) quote = null;
			continue;
		}

		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "\\" && i + 1 < command.length) {
			current += ch + command[++i];
			continue;
		}
		if (command.startsWith("&&", i) || command.startsWith("||", i)) {
			segments.push(current);
			current = "";
			i++;
			continue;
		}
		if (ch === ";" || ch === "|" || ch === "&" || ch === "\n") {
			segments.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	segments.push(current);

	return segments.map((s) => s.trim()).filter(Boolean);
}

/** 分词并去掉引号。去引号是有意为之：`psql -c "DROP TABLE x"` 去引号后才能用同一套正则匹配。 */
function tokenize(segment: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: string | null = null;
	let quoted = false;

	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i];

		if (quote) {
			if (ch === "\\" && quote === '"' && i + 1 < segment.length) current += segment[++i];
			else if (ch === quote) quote = null;
			else current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			quoted = true;
			continue;
		}
		if (ch === "\\" && i + 1 < segment.length) {
			current += segment[++i];
			continue;
		}
		if (/\s/.test(ch)) {
			if (current || quoted) tokens.push(current);
			current = "";
			quoted = false;
			continue;
		}
		current += ch;
	}
	if (current || quoted) tokens.push(current);

	return tokens;
}

const WRAPPERS = new Set(["sudo", "doas", "command", "time", "nohup", "exec", "env", "npx", "bunx", "pnpx"]);

/**
 * 剥掉前置的环境变量赋值与执行包装器，让真正的命令回到首位。
 * `sudo rm -rf /` 和 `rm -rf /` 危险程度相同，`npx vercel --prod` 也一样是部署。
 */
function stripWrappers(tokens: string[]): string[] {
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i];

		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
			i++;
			continue;
		}
		if (WRAPPERS.has(token.toLowerCase())) {
			i++;
			// 包装器自身的开关（sudo -u、npx -y）不属于被包装的命令
			while (i < tokens.length && tokens[i].startsWith("-")) i++;
			continue;
		}
		// `pnpm dlx` / `yarn dlx` / `pnpm exec` 是包装器；`pnpm publish` 不是
		if (/^(pnpm|yarn|bun)$/i.test(token) && /^(dlx|exec)$/i.test(tokens[i + 1] ?? "")) {
			i += 2;
			continue;
		}
		break;
	}
	return tokens.slice(i);
}

/** `bash -c "git push"` → `git push`。返回 null 表示这不是一层 shell 包装。 */
function unwrapShellC(segment: string): string | null {
	const match = segment.trim().match(/^(?:ba|z|k|d)?sh\s+(?:-[a-z]*\s+)*-[a-z]*c\s+(['"])([\s\S]*)\1\s*$/i);
	return match ? match[2] : null;
}

function resolve(field: Field, ctx: RuleContext): string {
	return typeof field === "function" ? field(ctx) : field;
}

/** 取正则第一个捕获组中的非选项部分作为目标。 */
function restAfter(ctx: RuleContext, pattern: RegExp, fallback = UNKNOWN_TARGET): string {
	const rest = ctx.normalized.match(pattern)?.[1] ?? "";
	return nonFlagArgs(tokenize(rest), fallback);
}

function nonFlagArgs(tokens: string[], fallback = UNKNOWN_TARGET): string {
	const args = tokens.filter((t) => t && !t.startsWith("-")).join(" ").trim();
	return args || fallback;
}

/** 数据库目标优先取连接串/数据库名，其次退回可执行文件名 —— 至少让人知道打的是哪个客户端。 */
function dbTarget(ctx: RuleContext): string {
	const url = ctx.tokens.find((t) => /^(postgres(ql)?|mysql|mongodb(\+srv)?|redis):\/\//i.test(t));
	if (url) return url.replace(/:\/\/[^@/]*@/, "://***@"); // 不把密码打进确认框和账本
	const dbFlag = ctx.tokens.findIndex((t) => t === "-d" || t === "--dbname" || t === "-D");
	if (dbFlag >= 0 && ctx.tokens[dbFlag + 1]) return ctx.tokens[dbFlag + 1];
	return `${ctx.tokens[0]} 当前连接的数据库（由命令行参数或环境变量决定）`;
}

/** ssh 是否携带了远端命令。跳过带独立取值的选项，避免把 `-p 22` 的 `22` 当成主机。 */
const SSH_FLAGS_WITH_VALUE = new Set(["-p", "-i", "-o", "-l", "-F", "-b", "-c", "-D", "-e", "-I", "-J", "-L", "-m", "-O", "-Q", "-R", "-S", "-W", "-w"]);

function sshRemoteCommand(tokens: string[]): { host: string; command: string } | null {
	const rest: string[] = [];
	for (let i = 1; i < tokens.length; i++) {
		const token = tokens[i];
		if (token.startsWith("-")) {
			if (SSH_FLAGS_WITH_VALUE.has(token)) i++;
			continue;
		}
		rest.push(token);
	}
	if (rest.length < 2) return null;
	return { host: rest[0], command: rest.slice(1).join(" ") };
}

function deleteBlastRadius(target: string): string {
	if (isCatastrophic(target)) return `目标 \`${target}\` 指向主目录或文件系统根，将递归删除其下全部内容`;
	if (REBUILDABLE.test(target)) return `目标 \`${target}\` 是可重建的依赖或构建产物目录；但命令一旦多写一个路径，多出来的那个不可重建`;
	return `递归删除 \`${target}\` 及其下全部内容，未跟踪/未备份的文件同时消失`;
}

function deleteRecoverability(target: string): string {
	if (REBUILDABLE.test(target) && !isCatastrophic(target)) return "重新安装依赖或重新构建即可完全恢复";
	return "命令行删除不进回收站；只有已提交到 git 或已备份的内容能找回，其余不可恢复";
}

function isCatastrophic(target: string): boolean {
	return target.split(/\s+/).some((t) => CATASTROPHIC_TARGETS.has(t));
}

// ---------------------------------------------------------------- 单写者写锁

export type LockResult = { ok: true } | { ok: false; heldBy: string; heldBySession?: string };

/**
 * 关于这把锁的语义边界，必须说清楚：
 *
 * 它是**协作协议**，不是 OS 级互斥量。它挡不住任何绕过本插件的写入（用户手动改文件、
 * 外部进程、另一个 pi 实例），也不保证文件系统层面的原子性。它防的是**流程失序**：
 * 计划里两个本该串行的步骤同时进入写阶段，各自基于过期的文件状态生成 edit，后写的
 * 覆盖先写的且双方都报成功。
 *
 * 锁状态落在 state.json 而不是内存，因为 `/reload`、换会话、进程崩溃之后，工作区里
 * 那半截被写坏的文件仍然存在 —— 如果锁随进程消失，下一个步骤会以为一切干净并继续
 * 覆盖；如果锁只存在内存里而进程重启，则又会永远显示「没人在写」。持久化让这两种
 * 错误状态都可被观察和人工解除（/dev-unlock 之类的显式操作）。
 *
 * 读-改-写之间存在理论上的竞态窗口，但 pi 扩展在单进程内串行处理 tool_call 事件，
 * 且这把锁的粒度是「计划步骤」而非「单次工具调用」，该窗口在实际编排中不可达。
 */
export async function acquireWriteLock(scope: SessionStoreScope, stepId: string): Promise<LockResult> {
	const state: DevState = await readState(scope);
	const held = state.writeLockStepId;

	// 重入必须成功：一个步骤在自己的写阶段里会调用多次 write/edit，
	// 如果重入被拒，第一次写入之后步骤就会把自己锁死。
	if (held === stepId) return { ok: true };
	if (held) return { ok: false, heldBy: held, heldBySession: state.writeLockSessionId };

	await patchState(scope, { writeLockStepId: stepId });
	return { ok: true };
}

/**
 * 释放写锁。非持锁者调用是 no-op —— 让它静默成功而不是抛错，是因为
 * 释放通常出现在 finally / 清理路径上，那里再抛异常只会掩盖真正的失败原因；
 * 而「抢走别人的锁」比「没释放成功」危险得多，所以宁可什么都不做。
 */
export async function releaseWriteLock(scope: SessionStoreScope, stepId: string): Promise<void> {
	const state: DevState = await readState(scope);
	if (state.writeLockStepId !== stepId || (state.writeLockSessionId && state.writeLockSessionId !== scope.sessionId)) return;
	// undefined 在 JSON.stringify 时字段会被整个丢掉，磁盘上表现为「无锁」
	await patchState(scope, { writeLockStepId: undefined });
}

/** 当前持锁步骤，无锁时 undefined */
export async function currentWriteLock(scope: SessionStoreScope): Promise<string | undefined> {
	const state: DevState = await readState(scope);
	return state.writeLockStepId;
}

// ---------------------------------------------------------------- 受保护路径

/** 允许写入的 .env 变体：这些是提交进仓库的模板，本来就不该含真实密钥。 */
const ENV_TEMPLATE = /^\.env\.(example|sample|template|defaults?)$/i;

/** 目录名一旦出现在路径任意一段就整段拒绝。 */
const PROTECTED_DIRS = new Set([".git", "node_modules", ".ssh", ".gnupg"]);

const SECRET_FILE = /(\.pem|\.key|\.p12|\.pfx|\.keystore|\.jks|\.asc|\.gpg)$/i;
const SSH_KEY_FILE = /^id_(rsa|dsa|ecdsa|ed25519)/i;
/** 锁文件由包管理器生成，手写编辑几乎总是错的：它会让 lockfile 与真实依赖树脱节。 */
const LOCK_FILE = /(-lock\.(json|ya?ml)|\.lock|\.lockb)$/i;

/** 受保护路径：命中则应当阻断写入 */
export function isProtectedPath(filePath: string): boolean {
	if (!filePath) return false;

	// Windows 反斜杠与 POSIX 斜杠统一；小写化是因为 Windows/macOS 默认文件系统本就
	// 大小写不敏感，`.ENV` 和 `.env` 指向同一个文件，按原样匹配会留下绕过口子。
	const normalized = filePath.replace(/\\/g, "/").toLowerCase();
	const parts = normalized.split("/").filter((p) => p && p !== ".");
	const name = parts[parts.length - 1] ?? "";

	if (parts.some((p) => PROTECTED_DIRS.has(p))) return true;

	if (name === ".env" || name.startsWith(".env")) {
		return !ENV_TEMPLATE.test(name);
	}
	if (SECRET_FILE.test(name) || SSH_KEY_FILE.test(name)) return true;
	if (LOCK_FILE.test(name)) return true;

	return false;
}
