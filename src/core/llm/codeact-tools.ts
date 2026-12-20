import type { ChatMessage, LLMResponse } from "./types.js";

const definitions = {
    execute_code: ["code", "在当前沙箱执行一段完整代码。直接传源码，不加 Markdown 围栏。用 console.log 输出需要的结果。"],
    bash: ["command", "在当前工作区运行 Shell 命令。尽量先在本地筛选大文件。"],
    finish: ["summary", "结束本轮任务，简述已确认的结果、失败和遗留事项。不会发送消息。"],
} as const;

export type ToolScope = "session" | "meta" | "finish";
export type Action = { id: string; name: keyof typeof definitions };
export interface ToolCall { id: string; name: string; arguments: string }

function available(scope: ToolScope): Action["name"][] {
    if (scope === "finish") return ["finish"];
    return scope === "meta" ? ["execute_code", "finish"] : ["execute_code", "bash", "finish"];
}

export function codeActTools(scope: ToolScope) {
    return available(scope).map(name => {
        const [key, description] = definitions[name];
        return {
            type: "function" as const, name, strict: true,
            description: name === "execute_code"
                ? (scope === "meta" ? "JavaScript。 " : "TypeScript / JavaScript。 ") + description
                : description,
            parameters: {
                type: "object", properties: { [key]: { type: "string" } },
                required: [key], additionalProperties: false,
            },
        };
    });
}

export const nativeInstructions = "当前使用原生工具协议，替代历史中的 Markdown 代码块、DSML 和结束标签格式。每轮只调用一个工具。正文不会执行或发给用户。先检查真实执行结果，再调用 finish 提交摘要。遇到资源限制请缩小范围或分批处理，未确认的发送不要重试。";

// A single input string doubles as the display/token-budget text. No copy of large code in metadata.
export function parseAction(response: LLMResponse, scope: ToolScope) {
    const calls = response.toolCalls ?? [];
    const call = calls[0];
    const name = available(scope).find(n => n === call?.name);
    if (calls.length !== 1 || !name || typeof call.id !== "string" || !call.id.trim()) {
        return { error: `未执行。请只调用一个原生工具（${available(scope).join(" / ")}），不要在正文写调用。` };
    }
    const [key] = definitions[name];
    let args: Record<string, unknown> | undefined;
    try { args = JSON.parse(call.arguments); } catch { /* Invalid arguments get a correction turn. */ }
    const input = args?.[key];
    if (!args || typeof input !== "string" || !input.trim() || Object.keys(args).length !== 1) {
        return { error: `未执行。请以合法 JSON 调用 ${name}，仅传一个非空字符串字段 ${key}。` };
    }
    return { action: { id: call.id, name }, input };
}

export function actionArguments(action: Action, input: string): string {
    return JSON.stringify({ [definitions[action.name][0]]: input });
}

// Trimming history can leave half a pair. Only replay adjacent, matched pairs as protocol items.
export function pairedAction(messages: ChatMessage[], index: number): Action | undefined {
    const msg = messages[index];
    const result = messages[index + 1];
    return msg?.role === "assistant" && msg.toolCall && result?.role === "user"
        && result.toolCallId === msg.toolCall.id ? msg.toolCall : undefined;
}
