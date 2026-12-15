# dsh-aws-quick

把你的 **Amazon Quick**（AWS Quick / QuickWork）账号接入 DeepSeek Harness，当作模型提供方。

原先是手工拼的一套：一个桥进程 + 一个 supervisor + 一个计划任务 + 手改 `cordis.patch.yml`。现在是**一个插件**，装上就用，不用碰配置文件，不用建计划任务。

- 仓库：<https://github.com/1807763192ni/dsh-aws-quick>
- 下载安装包：到 [Releases](https://github.com/1807763192ni/dsh-aws-quick/releases) 取 `dsh-aws-quick-2.2.0.tgz`
- 支持的 DSH：`>=0.2.2-rc.3 <0.4.0-0`（实测 0.2.2-rc.5 和 0.3.0-rc.2；manifest 里的 `engines.dsh`）

## 给朋友：怎么装

前提：这台电脑有 DSH，并且有他自己的 Amazon Quick 账号。

从 [Releases](https://github.com/1807763192ni/dsh-aws-quick/releases) 下载 `dsh-aws-quick-2.2.0.tgz`，或者直接克隆本仓库，然后：

```sh
dsh plugin --profile <profile 名> add dsh-aws-quick-2.2.0.tgz
```

桌面版没有全局 `dsh` 命令的话，看 [`发给AI装.md`](./发给AI装.md)：那是写给 AI 的安装说明，连同 tgz 一起发给它，照着做就行。

装完重启 DSH。插件会自己做这几件事：

1. 把桥接进程拉起来（用 DSH 自带的运行时，不额外装 Node）
2. 在模型列表里注册 `Amazon Quick` 一路，三个模式
3. 在 **设置 → Amazon Quick** 挂一个设置页：登录、看账号池、切换/移除账号
4. 提供一个 `aws_quick_account` 工具，让模型也能查状态、发起登录

## 设置页（可视化）

**设置 → Amazon Quick** 有一整个页，不用再让 AI 改配置：

- **账号池列表**：每个账号显示邮箱、当前是否在用、token 到期时间。可以「使用」切换、可以「移除」
- **登录新账号按钮**：签入新账号时自动打开系统浏览器到 Amazon Quick 授权页，登完自动回到这里刷新
- **登录进行中时按钮变成「等待浏览器里完成…」**，点一下可以取消这次登录（关掉浏览器后也能从这里重来）
- **状态**：桥在不在跑、在用的账号是谁
- **上下文窗口**：一个输入框，默认 128000，可改 32000–1000000，保存后对下一次请求 / 压缩生效，不用重启（存在 `~/.aws-quick-bridge/plugin-settings.json`）

账号池行为：

- 每个账号的 token 各自独立存储，自动续期
- 只有「当前使用」的账号会响应请求
- **一个账号额度用尽时，会自动切到池里另一个账号重试**（仅限配额耗尽，不是临时限流）
- 池里没账号了，参数就只是一次普通登录

**登录一次就好**，之后 token 自动续期，DSH 重启也不用手动做什么。不想开设置页的话，也可以让模型调 `aws_quick_account`（`action: "sign_in"`）。

## 为什么这样分发

- **每个插件自带依赖**：`magpie-aws-quick-bridge` 声明在 `dependencies` 里，装插件时一起装上。
- **不 import 任何 `@deepseek-ai/*`**：profile 的 `node_modules` 里没有 harness 的包，写死这种 import 会让插件加载时报 `ERR_MODULE_NOT_FOUND`。适配器是鸭子类型实现的，只实现注册表真正会调的那几个方法。
- **不写用户的配置**：早先的做法要把 `aws-quick` 塞进 `llm-pi-ai` 的 providers，那会把用户原有的 ollama / gemini 配置一起覆盖掉。插件走 `ctx.llm.registerAdapter()`，只拥有自己这一条路由。
- **桥进程归插件管**：插件加载时启动、卸载时杀掉、请求时发现挂了就重拉。不需要外面再挂一个守护进程。

## 可配置项（都在插件行的 config 里）

| 键 | 默认 | 说明 |
|---|---|---|
| `provider` | `aws-quick` | 路由 id，和别的插件撞了可以改 |
| `displayName` | `Amazon Quick` | 选择器里的显示名 |
| `manageBridge` | `true` | 关掉它，就自己起桥，插件只做客户端 |
| `baseURL` | 空 | `manageBridge: false` 时桥的地址 |
| `apiKey` | 空 | `manageBridge: false` 时的 key；空则读桥自己的配置文件 |

## 已经验证过的

在真账号上跑过：

- 插件启动 → 桥起来 → `/health` 200
- 纯文本对话、流式输出、token 统计
- 工具调用完整往返（模型调工具 → 喂回结果 → 继续作答）
- 图片读入（图片字节从 DSH 的附件服务读出后转成 base64 data URL 发给桥，模型读出了图上的文字）
- 杀掉桥进程 → 下一次请求自动重拉 → 成功
- 卸载/重载插件不残留端口
- 账号池：加入、切换、移除、旧单账号自动并入
- 配额耗尽自动换号重试（mock 429 验证）
- 设置页路由的 loopback / 跨源检查
- **设置页在真实 DSH 里用过了**：登录（含取消重来）、账号池列表、切换/移除账号、启动时路由 404 的修复

自动测试：`npm test`（Node 内置 test runner，无需额外依赖），覆盖 SSE 正常流 / 截断 / 推理与正文交错、错误帧、换号上限、账号池 token 收割、路由的来源检查、登录子进程的成功 / 失败 / 取消 / 超时。

## 已知限制

- **上下文窗口是设置项**（默认 128k，设置页可调）：桥要把一轮请求塞进 Amazon Quick 的单条消息（默认 63,000 字节，超了会被裁短或转成附件；多轮上下文主要靠 Quick 侧的 thread 延续）。模型层名义窗口大得多（桥自己的清单写的是 1M，来自 Quick 每轮回报的 usage）。默认 128k 在 DSH 自带 compaction-basic（默认 64k headroom）还能工作的下限附近；调大意味着 DSH 更晚压缩、桥更早裁旧轮次，调小则压缩更频繁。
- **maxTokens / temperature 不生效**：桥的 chat 层（0.3.19）不解析这两个字段，实际输出长度由上游 Quick 决定。插件现在不再把它们发给桥，免得 DSH 里的设置看起来生效。
- **首字延迟**：短请求约 10 秒，很长的请求 20 秒以上。
- **推理档位**：只开放 `off/low/medium/high`，因为桥不认识的档位会一律变成 high。
- **推理文本**：桥会把上游给的 `reasoning_content` 透传出来，插件也按块映射；但实测这个账号的 Quick 没有返回过它，所以界面上看不到“思考过程”。上游哪天给了，会自动显示。
- **依赖锁在 `magpie-aws-quick-bridge@0.3.19`**：登录靠它的命令行（`login --no-open`）在子进程里完成，插件不引用它的内部文件；升级桥版本前先跑 `npm test` 和一次真登录。

## 说明

- 非官方项目，与 Amazon / AWS 没有关系。
- 账号池里的账号都应该是你自己的；额度用尽后换到另一个你自己的账号重试，不是共享账号或绕过额度。
- 使用请遵守 Amazon Quick 的服务条款。

## 许可

本插件 MIT。依赖的 `magpie-aws-quick-bridge` 是 GPL-3.0：桥以独立进程运行（`serve`），登录也通过它的命令行（`login --no-open`）在子进程里完成，插件进程不 import 任何桥的代码，不链接进本插件。
