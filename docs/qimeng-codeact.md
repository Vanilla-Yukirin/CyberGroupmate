# 绮梦的原生工具调用与执行资源

两项开关相互独立。已有配置默认保留文本协议和原进程布局。

## 原生工具调用

在 `config.yaml` 的 `llm_profiles` 中给 `llm_routing.session` 和 `llm_routing.meta` 各自的首选 profile 设置 `native_codeact: true`。同一任务的备用模型沿用首选协议。当前支持 OpenAI 兼容 Chat Completions 和 Responses 的函数调用。通道需支持单次函数调用及其结果回传。

| 工具 | 唯一字符串参数 | 可用范围 |
| --- | --- | --- |
| `execute_code` | `code` | Subagent 执行 TypeScript 或 JavaScript，Meta 执行 JavaScript |
| `bash` | `command` | 仅 Subagent |
| `finish` | `summary` | 两者均可。收尾专用轮只开放此工具 |

普通正文中的代码和结束标记不执行。每轮最多一个动作，运行后按调用 ID 回传结果。读文件和发送消息仍通过现有沙箱 API 进行。发送是否成功看平台回执，不能从摘要推断。遇到未确认的操作先核实结果。

## 进程资源

在 Linux 主进程环境中设置 `CGM_SANDBOX_SCOPE=system` 使用系统级 systemd 管理器，或设置 `CGM_SANDBOX_SCOPE=user` 使用用户管理器。需要可用的 cgroup v2 内存、CPU 和任务数控制器，以及创建 scope 的权限。启用后创建失败会报错。停用时移除该变量并重启。

每个 Subagent Worker、每个 Bash 终端和每个 Meta 执行进程各使用独立 scope。默认每个 scope 限制 512 MiB 内存、零交换空间、一个逻辑 CPU 的时间和 64 个任务（含线程）。可用 `CGM_SANDBOX_MEMORY_MIB` 调整单个 scope 的内存。并行进程的占用会累加，部署时应核对容器总预算。这只限制执行进程的资源，主进程仍负责调度、数据库和平台调用。

- Worker 因超时或退出而丢失执行状态时，本次任务返回错误，不自动重放代码。下一次任务重新获取 Worker。
- Meta 执行进程退出后，下一轮可以新建进程。临时变量已丢失。
- Bash 命令等待超时仍可能在后台执行。若终端进程退出，下次调用会创建新终端。

## 数据边界

- `fs.readFile` 完整读取和文件修改上限为 5 MiB。追加按最终大小检查，替换按字面量处理。大文件用 `fs.readLines` 分页预览，完整统计使用流式命令。
- MCP Streamable HTTP 的单次 POST 响应最多 16 MiB，包含分块传输和 SSE。自定义 Skill 的其他网络请求仍按各自实现处理。
- `memory.semanticSearch` 的 `limit` 范围为 1 至 100。其他查询沿用各自的数据库限制。
- 模型只接收受限预览。大结果在成功落盘后才会带有本会话的 `outputs.read` 和 `outputs.search` 引用。

## 模拟 QQ 回放

在仓库根目录执行下列命令。它会调用配置中的真实模型，消耗额度。请用合成或已脱敏的题目。

```sh
node --import tsx scripts/replay-codeact.ts --live config.yaml
```

可在命令末尾加一个 JSON 文件路径替换内置题目。每项是一组按顺序到达的群消息和一条预期回复。只有消息会发给模型。

```json
[{"messages":["请算一下 6 × 7，只回数字。"],"expect":"42"}]
```

每题取 `session` 和 `meta` 的首选模型，分别用文本协议和原生协议跑同一个 `runCodeActSession`，相邻题目交换协议顺序。每场最多三轮，使用短提示词，关闭额外的回复提示词和备用模型。默认两题共八场，包含简单计算和上下文纠正。该测试不经过 Meta 调度、长会话、真实 QQ、模拟打字或平台网络。

脚本只识别发往模拟群的单条 `await onebot.sendText("123456", "回复正文");`，两个参数必须是字面量。它把回执交给真实的消息收集器，不执行模型给的代码或 Shell。其他写法计入 `rejected`，包括一些正常沙箱能够执行的代码。

每场输出一行 `REPLAY` 和 JSON。任一场失败则退出码非零。

- `replyOk` 表示只发了一条且内容完全符合预期，`ok` 还要求会话正常结束。超出轮数时查看 `endReason` 和 `sent`。
- `firstReplyMs` 是从开始到第一条模拟回执的时间，无回执时为 `null`。`elapsedMs` 包含收尾耗时，`turns` 是会话记录的轮数。
- `input`、`output`、`cached`、`total` 累加各轮接口返回的 Token 用量，缺失时为 `null`。缓存命中属于输入的一部分。计费、失败重试和线上速度需另查服务商账单与生产记录。
