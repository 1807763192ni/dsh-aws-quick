# 交接说明：把这个插件装进 DeepSeek Harness

这段话是给 AI 看的。收到 `dsh-aws-quick-2.2.0.tgz` 的人，把整段内容连同那个文件一起发给 AI 助手，让它照着做。

---

## 你要做的事

给用户装一个 DSH 插件，它把 Amazon Quick 账号接成模型提供方。

**核心：先确定这台机器怎么调用 `dsh` 命令，再装。** 桌面版通常没有全局 `dsh` 命令，必须用下面第 2 节的办法。

### 你的责任清单

整个流程你有两处**必须主动说**的话，别等用户问：

| 时机 | 你要说 |
|---|---|
| 装完之后 | 「装好了。现在请完全退出 DSH 再重新打开，开好之后回来跟我说一声，我带你登录。」 |
| 用户重启完说「好了」之后 | 「打开 **设置 → Amazon Quick**，点 **登录新账号**，在出来的浏览器页面里登完就行。」 |

**登录现在有设置页，不用走模型工具。** 用户说「重启好了」「好了」「开了」这类话时，直接引导他去 **设置 → Amazon Quick**，不要反问、不要再去验证安装。

设置页里：点「登录新账号」会自动打开浏览器到授权页；登完自动刷新；登录进行中按钮会变成「等待浏览器里完成…」，**点一下就能取消**（用户关掉浏览器后，从这里重来）。

### 1. 确认装了 DeepSeek Harness

Windows 上看这两个路径存不存在（安装位置可能不同，按实际的来）：

```
<DSH安装目录>\DeepSeek Harness.exe
<DSH安装目录>\resources\app\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js
```

macOS 上是 `/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`。

两个都在 = 可以继续。找不到 = 这台机器没装 DSH，**停下来告诉用户先装**。

### 2. 先试能不能直接用 `dsh`

```sh
dsh --version
```

**能用**就直接用，把所有命令里的 `dsh` 换成它。

**不能用**（桌面版最常见）就用这一套替代：

Windows（PowerShell）：

```powershell
# 把 <DSH安装目录> 换成你自己的 DSH 安装目录（就是 DeepSeek Harness.exe 所在的那个文件夹）
$dshDir = "<DSH安装目录>"
$env:DSH_DESKTOP_NODE_EXECUTABLE = "$dshDir\DeepSeek Harness.exe"
$nodeCmd = "$dshDir\resources\runtime\bin\node.cmd"
$bin = "$dshDir\resources\app\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js"
```

> 不知道装在哪：右键桌面上的 DeepSeek Harness 快捷方式 →「打开文件所在的位置」，地址栏里就是。

之后用 `& cmd /c "`"$nodeCmd`" `"$bin`" <子命令>"` 代替 `dsh <子命令>`。

macOS / Linux：

```sh
DSH_NODE="<安装目录>/resources/app/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"
# 用系统 node 跑：node "$DSH_NODE" <子命令>
```

> 两条路都要先确认命令有反应（能打印 help），再往下走。别闷头装。

### 3. 确定装到哪个 profile

```sh
dsh plugin --help
```

列一下 profile 目录，每个目录名就是一个 profile：

- Windows：`%USERPROFILE%\.dsh\profiles\`
- macOS / Linux：`~/.dsh/profiles/`

多数人只有一个，名字通常是 `desktop` 或 `default`。拿不准就用唯一那个。

### 4. 安装

**先解决 pnpm。** `dsh plugin add` 内部会调用 `pnpm add`，机器上没有 pnpm 会直接失败：

```
'pnpm' 不是内部或外部命令
```

按顺序试：

1. `pnpm --version` 能用 → 直接进下一步
2. 不能用：DSH 自带了一份 pnpm，但只有 `pnpm.mjs`，**PATH 里没有 `pnpm` 这个名字**，得造一个转发器。Windows 上在 `resources\runtime\bin\` 建 `pnpm.cmd`：

   ```bat
   @echo off
   set ELECTRON_RUN_AS_NODE=1
   "<DSH安装目录>\DeepSeek Harness.exe" "<DSH安装目录>\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs" %*
   ```

   然后把 `resources\runtime\bin` 加进当前会话的 PATH：

   ```powershell
   $env:PATH = "<DSH安装目录>\resources\runtime\bin;$env:PATH"
   pnpm --version   # 能打印版本号就对了
   ```

3. 还不行 → `npm i -g pnpm`

pnpm 就绪后：

```sh
dsh plugin --profile <profile名> add dsh-aws-quick-2.2.0.tgz
```

会联网下载它依赖的桥接程序，几十秒。

**成功的标志**：输出里有 `+ dsh-aws-quick 2.2.0`，并且 `Done in ... using pnpm`，没有红字。

装完可以列一下确认：

```sh
ls <profile目录>/node_modules    # 应该有 dsh-aws-quick 和 magpie-aws-quick-bridge
```

### 5. 重启 DSH

插件必须重启才生效。**完全退出** DSH（不是关窗口，是退到托盘退出或任务管理器结束），再打开。

**装完这一步，你必须主动告诉用户这句话**，别等他问：

> 装好了。现在请完全退出 DSH 再重新打开，开好之后回来跟我说一声，我带你登录。

这一步不能省。用户重启完如果只说「好了」，接住这句话直接进第 7 步，不要再去验证一遍安装、也不要反问「好了是指什么」。

### 6. 验证

打开 DSH 的模型选择器，应该看到 **Amazon Quick** 一路，下面三个模型：

- `Quick Smart`
- `Quick Balanced`
- `Quick Fast`

看到 = 装好了。没看到就先解决，别往下走。

### 7. 登录

**现在有设置页了**：打开 **设置 → Amazon Quick**，那里可以登录、看账号池、切换或移除账号，还能调上下文窗口。这是推荐方式——不用让模型代劳。

打开设置页后：

- 点 **登录新账号** → 自动打开系统浏览器到 Amazon Quick 授权页
- 登完回来，设置页会自动刷新，账号出现在列表里
- 登录进行中按钮会变成 **等待浏览器里完成…**。**关掉浏览器或不想等了，点它就能取消**，然后可以重新登录
- 列表里点 **使用** 切换当前使用中的账号；点 **移除** 移除
- 最下面有 **上下文窗口（token）**，默认 128000，可改（32000–1000000），改完点 **保存**，对下一次请求生效，不用重启。设太大 DSH 压缩会太晚，桥会先裁旧轮次

如果设置页打不开或用户更习惯用对话，也可以让模型调 `aws_quick_account` 工具：

> 登录我的 Amazon Quick 账号

模型会调用 `aws_quick_account`：

- `action: "status"` —— 只报告状态：桥在不在跑、登录了没、登的是谁
- `action: "sign_in"` —— 真正发起登录，自动打开浏览器并等待用户完成

浏览器弹出后，**AI 那边会挂起等待**，这是正常的，不是卡死。

**登录只需要一次**，之后 token 自动续期。

### 7b. 账号池

设置页里登录的每个账号都会进账号池（`~/.aws-quick-bridge/accounts.json`）。行为：

- 只有「当前使用」的账号响应请求
- 某个账号**配额用尽**时，自动切到池里下一个账号重试这一次请求
- 临时限流（不是配额耗尽）不会换号
- 旧版单账号（`~/.aws-quick-bridge/account.json`）会在启动时自动并入池里

### 7c. 确认登录成功

设置页里账号列表显示账号邮箱、标记「In use」= 一切就绪。

也可以用模型调 `status`，看到 `signedIn: true` 和邮箱。


---

## 出问题怎么办

| 现象 | 原因 | 怎么办 |
|---|---|---|
| `dsh: 命令未找到` | 桌面版没有全局命令 | 用第 2 节的替代命令 |
| `'pnpm' 不是内部或外部命令` | 没装 pnpm | 见第 4 节，用 DSH 自带的或 `npm i -g pnpm` |
| 装完看不到 Amazon Quick | 没重启，或装的 profile 不对 | 完全退出重开；确认 profile 名 |
| `bridge did not start` | 端口 18765 被占 | 关掉占用该端口的程序再重启 DSH |
| `not signed in` | 没登录 / 登录过期 | 重走第 7 步 |
| 第一次请求要等约 10 秒 | 桥接程序在启动 | **正常**，之后会快 |
| `ERR_MODULE_NOT_FOUND` | 包没装全 | 重装一次，确认联网 |

---

## 提前告诉用户的事

- 用的是**他自己的 Amazon Quick 订阅额度**，不是免费的。
- **别设成默认模型**。它是 Opus 档，日常聊天烧得快，当备用更合适。
- **图片可以发**，模型能读图，实测能读出图上的文字。
- 每台电脑装每台电脑的，账号不共享。

## 卸载

```sh
dsh plugin --profile <profile名> remove dsh-aws-quick
```

登录信息留在 `~/.aws-quick-bridge/`，想彻底清掉就删这个目录。
