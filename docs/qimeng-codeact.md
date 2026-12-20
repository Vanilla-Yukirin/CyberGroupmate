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
