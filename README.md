# pi-super-devteam

给 [pi](https://github.com/earendil-works/pi) 装一套「项目总监固件」。

pi 本身提供大脑（模型）和身体（读写文件、Shell、搜索）。pi-super-devteam 提供的是另一层东西：**身份、意图路由、可见计划、单写者纪律、只读评审、确定性验收、有界返工和诚实的交付语言**。

同一个模型，不再以「通用助手」方式工作，而以「项目总监带领交付团队」的方式工作。

它不需要额外的 API key，也不在旁边跑第二套推理服务——所有真实读写、构建、测试仍由 pi 自己执行。

## 它解决什么

一个编码 Agent 最常见的失败不是写不出代码，而是：

- 把一句「你好」当成项目立项，或者把一个真正的产品目标当成随手补丁；
- 说「已完成」，但文件根本没落盘、测试根本没跑；
- 说「测试应该能过」；
- 评审意见提了一堆，然后无限循环地「再优化一下」；
- 把「循环结束」当成「质量通过」；
- 中断之后，目标只存在于聊天记录里，无法恢复。

pi-super-devteam 针对每一条都设了硬约束。

## 四条宪法

1. **单写者** — 只有主会话能改工作区，所有写步骤按计划串行执行。
2. **评审并行但只读** — 评审席跑在隔离子进程里，工具白名单只有 `read/grep/find/ls`，物理上无法修改产物。
3. **事实控环，意见辅助** — 循环是否继续由文件是否存在、构建是否通过、退出码是多少决定；模型的评审意见只形成修复清单，不能单独决定放行。
4. **所有增强能力都可降级** — 路由、计划、评审、教训检索任何一环失败，都退回确定性地板，而不是卡死。

## 安装

需要 pi ≥ 0.84。

```bash
pi install npm:pi-super-devteam          # 用户级，对所有项目生效
pi install npm:pi-super-devteam -l       # 仅当前项目
```

也可以直接从 git 装，或者先试用不安装：

```bash
pi install git:github.com/patrickleehua/pi-super-devteam
pi -e npm:pi-super-devteam               # 只对本次运行生效
```

装完直接运行 `pi` 即可，无需额外配置。八个评审席随包分发，开箱可用。

**想改某一席的评审重点**，在自己项目里放同名文件覆盖即可，不必 fork 整个包：

```
你的项目/.pi/agents/security-engineer.md    # 优先于包自带的那份
```

开发本插件时，修改代码后在 pi 中输入 `/reload` 热重载。

## 用法

日常什么都不用做。固件默认开启，闲聊和纯解释请求**零开销**——不注入流程、不建计划、不召集团队。

当请求会修改工作区时，模型会先调用 `dev_route` 确定投入多少流程：

| 类别 | 场景 | 是否写工作区 |
|---|---|---:|
| `chat` | 闲聊、问能力 | 否 |
| `explain` | 只读理解、代码讲解 | 否 |
| `quick_edit` | 范围明确的小改 | 是 |
| `debug` | 诊断并修复缺陷 | 是 |
| `build` | 新功能、真实产品、非平凡改动 | 是 |

深度决定组织方式：

| 深度 | 计划 | 评审席 | 适用 |
|---|---|---:|---|
| `fast` | 不建计划 | 0 | 小改、窄修复 |
| `standard` | 3-6 步 DAG | ≤3 | 正常功能、中型改动 |
| `deep` | 5-8 步 DAG | ≤8 | 复杂产品、高风险改动 |

### 命令

| 命令 | 作用 |
|---|---|
| `/dev <目标>` | 以总监路径执行一个目标（强制按 build 路由） |
| `/dev-status` | 显示当前路由、计划、验收和评审状态 |
| `/dev-fleet` | 显示并行子代理能力与舰队状态 |
| `/dev-off` | 关闭固件自动注入（**不可逆动作确认门仍然保留**） |
| `/dev-on` | 重新开启固件 |
| `/dev-unlock` | 强制释放工作区写锁（崩溃或中断后的恢复） |

### 模型可调用的工具

| 工具 | 作用 |
|---|---|
| `dev_route` | 确定类别、任务种类、深度和团队 |
| `dev_plan` | 建立/推进计划 DAG，认领步骤并获取写锁 |
| `dev_verify` | 跑确定性验收，通过才允许标记完成 |
| `dev_review` | 召集只读评审席并行交叉评审 |
| `dev_dispatch` | 并行派发互不依赖的实现步骤到隔离 worktree（需 pi-subagents） |
| `dev_steer` | 向运行中的子代理投递消息（需 pi-subagents） |
| `dev_deliver` | 按证据判定 Clean / Partial / Blocked 并生成交付说明 |
| `dev_note` | 向共享黑板追加决策、假设、待确认项 |
| `dev_lesson` | 沉淀有真实证据的教训（同指纹会累加复发次数） |

## 硬约束是怎么强制的

固件（system prompt）是软约束，模型可以忽略。真正的地板走 `tool_call` 拦截，模型绕不过去：

- **不可逆动作门** — `git push --force`、`rm -rf`、`npm publish`、`kubectl delete`、`terraform destroy`、数据库 DROP、发 PR 等，执行前逐条展示「动作 / 目标 / 影响 / 可恢复性 / 确切命令」并要求确认。**无 UI 的非交互环境一律阻断，不会静默放行。**
- **业务批准 ≠ 工具授权** — 用户批准了「方案可以实施」，不等于授权推送、部署或删库。这两类确认永远分开。
- **单写者** — 计划中还有未结算步骤、却没有任何步骤持有写锁时，写操作被阻断，必须先 `dev_plan start` 认领。
- **受保护路径** — `.env`、密钥文件、`node_modules/`、`.git/`、锁文件的写入需要单独确认。

`/dev-off` 关闭的是**流程**，不是**安全**：不可逆动作确认门始终生效。

## 完成的定义

`dev_verify` 按步骤声明的验收标准执行，强度从高到低：

| 标准 | 判定方式 |
|---|---|
| `build-test` | 跑项目自己的 build / test / lint / typecheck，看退出码 |
| `contract` | 跑项目配置的合同检查命令 |
| `source-present` | 承诺的文件真实存在且非空 |
| `review-clean` | 只读评审已结算（**注意：不等于无 finding**） |
| `turn-settled` | 最弱地板，仅在确实无法机械验证时使用 |

关键纪律：**跑不了的检查记为 `unavailable`，不适用的记为 `skipped`，两者都不算通过。** 把跑不了的检查说成通过，等于用流程掩盖未知。

验收失败会返回定点修复单（失败事实 / 证据 / 修复范围 / 不要改动的范围 / 已失败做法 / 重验方式），而不是「再优化一下」。修复预算用尽（默认 2 次）后步骤标记 `blocked` 并级联下游，不会无限重试。

## 交付语言

`dev_deliver` 只看证据，不看自述：

- 有 `blocked` 步骤或失败验收 → **Blocked**
- 有未结算步骤、残留 finding、缺席评审席或 `unavailable` 检查 → **Partial**
- 全部步骤 done、全部验收 passed、无残留 finding、无缺席席位 → **Clean**
- **没有任何计划和验收证据 → Partial**，绝不会因为「没报错」就判 Clean

特别地，评审步骤的 `done` 只表示「有界评审流程已结算」，**不表示评审席都接受了**。残留 finding 会显式传递到最终交付判定，不会随 `done` 消失。

## 八个评审席

八个角色定义随包分发（`agents/`），项目里的 `.pi/agents/<席位>.md` 会覆盖同名的那一份。按评审面和深度召集：

| 评审面 | 席位 |
|---|---|
| 文档 | 产品经理、架构师、UI/UX 设计师 |
| 预览 | UI/UX 设计师、前端工程师 |
| 质量 | QA、安全、DevOps 工程师 |

每席在隔离子进程中运行（`pi --mode json -p --no-session --tools read,grep,find,ls`），返回统一裁决：

```json
{
  "role": "qa-engineer",
  "accepts": false,
  "blocking": ["FR-12 的无权限路径没有测试；tests/auth.spec.ts 仅覆盖成功登录"],
  "advisory": ["可以增加会话过期的边界测试"],
  "evidence": ["output/app-prd.md#FR-12", "tests/auth.spec.ts"]
}
```

评审席无法运行命令，所以扩展会把确定性检查的**真实输出**一并喂给它们——否则 QA / DevOps / 安全三席只能反复回答「无法判断」。

某席不可用、超时或返回无法解析的 JSON 时，记为**缺席**：既不卡死团队，也不算通过。

## 并行执行（可选）

装了 [`pi-subagents`](https://github.com/nicobailon/pi-subagents) 就自动启用，没装则退回串行——**不硬依赖**，这是第四条宪法在这里的落点。

```bash
pi install npm:pi-subagents
```

启用后多出两个工具：

| 工具 | 作用 |
|---|---|
| `dev_dispatch` | 把计划中多个互不依赖的就绪 build 步骤并行派发到各自隔离的 git worktree |
| `dev_steer` | 向运行中的子代理补充信息或纠偏，不打断它已完成的工作 |

`/dev-fleet` 查看能力与当前舰队状态。评审席也会登记进 FleetView，这样那几分钟里在跑什么是看得见的。

**并行不等于放弃单写者。** 宪法在这里被精确化为：

> 同一工作区同一时刻只有一个写者。worktree 是**隔离的独立工作区**，因此并行写不违反宪法；但**合并回主干必须串行，且合并前每个分支要各自过验收地板**。

`dev_dispatch` 在派发前强制三项校验，任何一项不过就拒绝：

1. 都是**就绪的 build 步骤**（评审有自己的有界协议）
2. 批次内部**没有互相依赖**，且各自的外部依赖都已 done
3. **产出不重叠**——两个子代理即使在各自 worktree 里写同一个文件，合并时仍会冲突

第 3 条最容易被忽略：隔离只解除了并行写的冲突，没有解除合并时的冲突。放行本不该并行的步骤，只会把问题推迟到更难定位的时刻。

包清单里声明了 `"pi-subagents": { "agents": ["./agents"] }`，所以并行派发时 pi-subagents 能直接按席位 id 找到这八个角色，无需任何转换。

## 状态与产物

```
.pi/dev/                 # 运行期状态（已 gitignore）
├── state.json           # 固件开关、写锁
├── route.json           # 当前路由卡
├── plan.json            # 计划 DAG，中断后可恢复
├── blackboard.md        # 共享黑板：决策、假设、待确认项
├── ledger.jsonl         # append-only 审计账本
├── lessons.jsonl        # 教训库，按指纹去重并累加复发次数
├── config.json          # 可选：覆盖验收命令
└── evidence/            # 命令输出与评审原文

output/                  # 交付产物
└── <slug>-delivery.md   # 交付说明
```

计划是**可见数据**而不是模型脑内的承诺——这是中断后能恢复的前提。

### 自定义验收命令

多数项目会被自动探测（npm / pnpm / yarn / bun scripts、Cargo、Go、pytest）。需要覆盖时写 `.pi/dev/config.json`：

```json
{
  "build": "pnpm build",
  "test": "pnpm test -- --run",
  "lint": "pnpm lint",
  "typecheck": "tsc --noEmit",
  "contract": "node scripts/check-openapi-drift.js"
}
```

`contract` 没有配置时，合同检查会诚实地报 `unavailable`，而不是假装通过。

## 验证

回归检查覆盖 208 项断言，重点是那些「破了插件就失去价值」的不变量：

```bash
npm install
npm test        # 回归检查
npm run typecheck
```

| 组 | 断言数 | 覆盖 |
|---|---:|---|
| 不可逆动作门 | 70 | 27 类危险命令必须命中；`git push --dry-run`、`echo "rm -rf /"`、`npm publish --help` 等易误报项必须放行；受保护路径与写工具判定 |
| 注册链路 | 46 | 9 工具 / 6 命令 / 4 事件全部注册、schema 可序列化、结果渲染降级、`/dev-status` 的输出通道 |
| 业务不变量 | 32 | 计划 DAG 拒绝环与无效结构、阻塞级联、单写者、**8 项交付判定**、评审缺席处理、团队伸缩、失败指纹稳定性 |
| 界面渲染 | 28 | widget 显示门槛、中文列对齐、图标单宽、评审进度含失败原因 |
| 并行派发 | 31 | **拒绝依赖未完成 / 批次内互相依赖 / 产出重叠**、脚本转义、RPC 超时降级 |

这套检查跑在 pi 自己的扩展加载器里（工厂函数在 `--list-models` 时会执行），因此**不需要 API key，也不消耗任何模型调用**。之所以不用 vitest：扩展 import 的 `@earendil-works/*` 只有 pi 的加载器知道怎么解析，用 node 直接跑会在模块解析阶段就失败。

**已知限制：退出码不可用。** pi 自己决定进程退出码，扩展里设置 `process.exitCode` 不生效（实测设为 1 后 pi 仍返回 0）。所以成败按 stderr 上的 `CHECKS_FAILED` 标记判定——CI 里已经这么做了，手动跑的话：

```bash
npm test 2>&1 | tee out
! grep -q CHECKS_FAILED out
```

## 开发与发布

```bash
git clone https://github.com/patrickleehua/pi-super-devteam.git
cd pi-super-devteam
npm install          # 类型依赖走标准解析，任何机器上都能跑通
```

本地调试：把仓库路径写进某个项目的 `.pi/settings.json`，改完代码在 pi 里 `/reload` 即可热重载。

```json
{ "extensions": ["/绝对路径/pi-super-devteam/src/index.ts"] }
```

**发版**由 tag 触发，无需手动 publish：

```bash
npm version patch          # 或 minor / major，会自动改 package.json 并打 tag
git push --follow-tags
```

推上去之后 `.github/workflows/release.yml` 会依次：校验 tag 与 `package.json` 版本一致 → 类型检查 → 回归检查 → `npm publish --provenance` → 创建 GitHub Release。**任何一步失败都不会发出去。**

首次发版前需要在仓库 Settings → Secrets 里配一个 `NPM_TOKEN`（npm 的 Automation token）。

## 来源

业务模型迁移自 **[UmaDev](https://github.com/umacloud/umadev)** 的项目总监路径：意图分流、显式团队与交付契约、可见可恢复的计划、质量与真实性控制、团队知识复利、可审计交付。

pi-super-devteam 是这套机制在 pi 扩展体系上的**重新实现**，只迁移业务模型，不复用 UmaDev 的 Rust 代码，也不依赖它的 CLI 或运行时。

具体迁移了什么：

| UmaDev 的机制 | 在这里的落点 |
|---|---|
| 四条团队宪法 | `tool_call` 硬拦截 + 按深度伸缩的固件 |
| 意图路由与深度分档 | `dev_route` + `route.ts` 的伸缩表 |
| 可见可恢复的计划 DAG | `dev_plan` + `.pi/dev/plan.json` |
| 八席位只读评审与统一裁决 | `agents/*.md` + `critic.ts` 的工具白名单隔离 |
| 确定性验收地板 | `dev_verify` + `verify.ts` |
| 有界返工与定点修复单 | `BUDGET` + `prompts.ts` 的 `fixDirective` |
| Clean / Partial / Blocked 交付语言 | `deliver.ts` 的纯证据判定 |
| 知识与教训复利 | `dev_lesson` + 失败指纹去重 |

UmaDev 采用 MIT 许可（Copyright (c) 2024 UmaDev）。本项目是独立的 TypeScript 实现，未复制其源码，同样采用 MIT。
