# host-gateway

从云端给用户电脑上的 agent 派活：登录一次，发任务，跟踪到结束，拿回结果。只用 T3 Code 现成的 MCP 接口，T3 Code 本身不用改。

下文的 **Host** 指运行 T3 Code 的那台电脑。

## 真机验证

已经验证过的是真实的 T3 Code 0.1.17 加免费的回放 agent。真实的 Claude Code 和公网地址，要靠下面两次来验证。

准备：

- Host 上装好 T3 Code 和 Claude Code，并且已经在 Claude Code 里登录你自己的账号。
- 运行命令行的电脑上有 Node 22 或更新版本，以及单文件 `t3-host-gateway.mjs`。
- 验证期间不要关掉 T3 Code 桌面版的窗口。关掉最后一个窗口，Host 就停了。

### 一、在同一台电脑上

1. 在 T3 Code 里打开 **Settings → Sharing & access**，复制 **MCP URL**。
2. 列出可用的 agent：

   ```sh
   node t3-host-gateway.mjs agents --host <MCP URL>
   ```

   第一次会打印一个登录链接，在这台电脑的浏览器里打开它。

3. 在登录页批准：
   - **Sign-in code**：回到 **Sharing & access**，点 **Create link → Create → Copy code**，粘贴过来。5 分钟内有效。
   - **What it may do**：一定要改选 **Supervised**。页面默认选中的是 Read only，填了验证码以后会变成 Auto，两个都不对。
4. 终端会列出 agent 和模型。挑一个派活：

   ```sh
   node t3-host-gateway.mjs run --host <MCP URL> --model <agent>/<模型> "新建三个文件：一份会议记录、一张购物清单、一封感谢信。再写一份 summary.md，各用一句话说明内容。"
   ```

   任务会在 `~/.t3/scratch` 里新建一个空文件夹来跑，做出来的文件也在那里。

5. 终端会显示 agent 想执行什么，并给出任务链接。在 T3 Code 里打开这个任务，点 **Approve**。
6. 终端打印出 `[completed]` 和 agent 的回复，就算通过。

### 二、从另一台电脑，走公网

1. 在 Host 的 **Settings → Sharing & access** 里登录并打开 **T3 Connect**。**MCP URL** 会变成 `https://` 开头的公网地址。
2. 在另一台电脑上用这个地址重做上面的第 2 到 6 步。登录页可以直接用 T3 Connect 账号批准，不需要验证码，但仍然要选 **Supervised**。
3. 再派一个任务，运行中把 Host 断网半分钟。终端应该先提示 `Lost the host`，随后自己恢复，最后仍然打印 `[completed]`。

终端窗口可以随时用 Ctrl-C 关掉，任务会在 Host 上继续。`watch --host <MCP URL>` 可以接着跟踪。

## 已知限制

- **审批必须在 T3 Code 里点。** 链接默认打开 `app.t3.codes`，只有已经连上这台 Host 的 T3 Code 才看得到任务。
- **登录能看到 Host 上的全部任务和对话**，不只是它自己派的。Supervised 会拦住命令和文件改动，但 T3 Code 的文档说明，有些只读操作不会询问。所以登录凭证一旦泄露，对方能读到内容，只是改不了东西。
- **等审批时 Host 重启，任务会停止**，需要重新派。等回答时重启没有影响。
- **Host 重启后，状态会晚一些才同步**：长连接几秒到十几秒，webhook 模式最多 5 分钟。
- **agent 再委派出去的子任务如果请求审批，这里看不到**，只能在 T3 Code 里看到。
- **任务做出来的文件留在 Host 上。** 这里只能拿到文字和结构化结果，T3 Code 没有让外部服务取文件的接口。
- **登录 30 天后到期**，不能自动续期。

## 接进你的服务

```ts
import { HostConnection, TaskTracker } from "@t3tools/host-gateway";

const connection = new HostConnection({
  host, // 用户填的 MCP URL
  credentials, // 你的数据库，实现 CredentialStore。令牌要加密保存
  clientName: "My agent", // 用户在登录页看到的名字
  webhookUrl, // 可选，每台 Host 一个公网地址。不填就用长连接收事件
  fetch: publicOnlyFetch, // 必须拒绝内网地址，否则用户可以借这个地址访问你的内网
});
const tracker = new TaskTracker({ connection, tasks, notify });
await tracker.open(); // 服务每次启动都调一次，会把没完成的任务接上
await tracker.start({ title, message });
```

- **登录**：`beginSignIn` 返回要让用户打开的页面。用户批准后，浏览器会回到你的 `redirectUrl`，把完整地址交给 `completeSignIn`，再调一次 `tracker.open()`。
- **审批**：`notify` 收到 `waitingOn.kind === "approval"` 时，把 `waitingOn.request` 和 `task.link` 发给用户。这里没有代替用户批准的接口，这是有意的。
- **提问**：`waitingOn.kind === "answer"` 时，把用户的回答交给 `tracker.answer`。
- **webhook**：把收到的请求原样交给 `connection.handleWebhook`，它会检查签名。

## 测试

```sh
vp test run packages/host-gateway
```

会启动真实的 T3 Code，用回放 agent，不花订阅额度。T3 Code 出新版时，可以先拿新版跑一遍：

```sh
T3_HOST_BINARY=/path/to/t3 vp test run packages/host-gateway
```
