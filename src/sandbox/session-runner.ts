/**
 * session-runner.ts — CodeAct Session Runner
 *
 * 运行一个完整的 CodeAct 交互 session：LLM 生成思考和代码 → 
 * sandbox 执行代码 → 结果作为 observation 反馈 → 重复直到完成。
 *
 * 支持运行时错误后的 API 文档恢复：
 * - LLM 基于轻量 API 概览直接生成并执行代码
 * - 只有代码出现运行时错误时，才提取代码中调用的 API 方法并按需注入完整 d.ts 文档
 * - 注入文档时保留上一条 assistant/code 消息，让模型能同时看到原代码、错误和文档
 *
 * 在整体架构中的位置：
 * - Orchestrator (main.ts) 在处理事件时调用 runCodeActSession
 */

import { parseAction } from "../core/llm/codeact-tools.js";
import { compactOutput, ToolOutputs, TURN_BUDGET } from "../core/tool-output.js";
import { Sandbox, ExecutionResult } from "./sandbox.js";
import type { NotificationCenter } from "../event/notification-center.js";
import {
    callLLMWithFallback,
    ChatMessage,
    isLLMInterruptedByPendingMessage,
    LLM_PENDING_MESSAGE_ABORT,
    LLMResponse,
    type ImagePart,
} from "../core/llm.js";
import type { LLMConfig } from "../core/config.js";
import { resolveComponentTimeout } from "../core/config.js";
import { estimateMessagesTokens, forceTrim, shouldCompact } from "../memory-v2/context-manager.js";
import type { ContextManifest } from "../context-engine/types.js";
import { ulid } from "ulid";
import { createLogger } from "../core/logger.js";
import { EventEmitter } from "node:events";
import { extractApiCalls, getDocLookupMethods } from "./api-intent-extractor.js";
import { sanitizePromptTimestamps } from "../core/timezone.js";
import { DSML_ACTION, normalizeDsmlResponse } from "./dsml-compat.js";
import {
    formatMessageBody,
    formatMessageThreadTags,
    normalizeMessageMediaFields,
    type StickerDescriptionLookup,
} from "../core/message-enricher.js";
import {
    getPendingMessageSignal,
    parseSendInterruptedPayload,
    type InterruptedSendPayload,
} from "./send-interrupt.js";

// ─── CodeAct Progress Events ───

/** 全局 CodeAct 进度事件发射器（与 llmEvents 同模式） */
export const codeActEvents = new EventEmitter();
codeActEvents.setMaxListeners(20);

/** CodeAct 进度事件 payload */
export interface CodeActProgressEvent {
    chatId: string;
    sessionId: string;
    turn: number;
    phase: "thinking" | "executing" | "observation" | "new_messages" | "task" | "end" | "type_resolving";
    thinking?: string;
    codeBlocks?: CodeBlock[];
    executionOutput?: string;
    isProcessing: boolean;
    endReason?: string;
    /** 注入的用户消息文本（phase=new_messages 时） */
    userMessage?: string;
    timestamp: string;
}

const log = createLogger("session");

// ─── Sent Message Collector ───

/** 收集 sandbox 执行期间发出的消息 */
export interface SentMessageRecord {
    threadId?: string;
    rootId?: string;
    chatId: string;
    text: string;
    messageId?: string;
    timestamp: string;
    mediaType?: string;
    mediaInfo?: string;
}

/**
 * SentMessageCollector — 在 session 执行期间收集已发送消息和重复消息拦截警告
 *
 * 用法：调用方在 runCodeActSession 前创建，注册 sandbox notify
 * 监听器，每轮代码执行后调用 drainTurn() 取得本轮新发消息。
 */
export class SentMessageCollector {
    private buffer: SentMessageRecord[] = [];
    /** 整个 session 的累计记录 */
    readonly allSent: SentMessageRecord[] = [];

    /** 本轮被拦截的重复消息警告 */
    private duplicateWarningBuffer: string[] = [];
    /** 整个 session 累计的重复拦截次数 */
    duplicateBlockedCount = 0;

    constructor(private readonly stickerDescriptionLookup?: StickerDescriptionLookup) {}

    /** 由 sandbox notify 事件回调调用 */
    collect(event: Record<string, unknown>): void {
        const type = String(event.type ?? "");

        // 处理重复消息拦截事件
        if (type === "system.duplicate_message_blocked") {
            this.duplicateBlockedCount++;
            const chatId = String(event.chatId ?? "");
            const text = String(event.text ?? "");
            const preview = text.length > 80 ? text.slice(0, 80) + "..." : text;
            this.duplicateWarningBuffer.push(
                `- chat=${chatId}: "${preview}" 已在本次 session 中发送过，重复发送已被拦截`
            );
            return;
        }

        if (type !== "system.agent_message_sent") return;
        const text = String(event.text ?? "");
        const mediaFields = normalizeMessageMediaFields(event.mediaInfo, text);
        const record: SentMessageRecord = {
            chatId: String(event.chatId ?? ""),
            text,
            messageId: event.messageId != null ? String(event.messageId) : undefined,
            threadId: event.threadId != null ? String(event.threadId) : undefined,
            rootId: event.rootId != null ? String(event.rootId) : undefined,
            timestamp: String(event.timestamp ?? new Date().toISOString()),
            mediaType: mediaFields.mediaType,
            mediaInfo: mediaFields.mediaInfo,
        };
        this.buffer.push(record);
        this.allSent.push(record);
    }

    /** 取出本轮新收集的消息并清空 buffer */
    drainTurn(): SentMessageRecord[] {
        const drained = this.buffer.splice(0);
        return drained;
    }

    /** 取出本轮重复拦截警告并清空 buffer */
    drainDuplicateWarnings(): string[] {
        const drained = this.duplicateWarningBuffer.splice(0);
        return drained;
    }

    /** 格式化为 observation 文本（含已发消息确认 + 重复拦截警告） */
    formatAsObservation(records: SentMessageRecord[], duplicateWarnings?: string[]): string {
        return SentMessageCollector.formatAsObservation(records, duplicateWarnings, this.stickerDescriptionLookup);
    }

    static formatAsObservation(
        records: SentMessageRecord[],
        duplicateWarnings?: string[],
        stickerDescriptionLookup?: StickerDescriptionLookup,
    ): string {
        const parts: string[] = [];

        if (records.length > 0) {
            const lines = records.map(r =>
                `- 发送到 chat=${r.chatId}: "${formatSentMessageText(r, stickerDescriptionLookup)}"`
            );
            parts.push(`[📤 已发送消息确认]\n${lines.join("\n")}`);
        }

        if (duplicateWarnings && duplicateWarnings.length > 0) {
            parts.push(`[⚠ 运行时警告: 重复消息已拦截]\n${duplicateWarnings.join("\n")}\n请勿重复发送相同内容的消息。`);
        }

        return parts.join("\n\n");
    }
}

function formatSentMessageText(
    record: SentMessageRecord,
    stickerDescriptionLookup?: StickerDescriptionLookup,
): string {
    const content = formatMessageBody({
        text: record.text,
        timestamp: record.timestamp,
        mediaType: record.mediaType,
        mediaInfo: record.mediaInfo,
    }, {
        includeMediaTags: true,
        stickerDescriptionLookup,
    });
    const preview = content.length > 160 ? `${content.slice(0, 160)}...` : content;
    const tags = formatMessageThreadTags(record);
    return `${tags ? `${tags} ` : ""}${preview}`;
}


// ─── 常量 ───

/** 默认最大交互轮次 */
const DEFAULT_MAX_TURNS = 30;


/** LLM 推理中收到新消息后稍等片刻，合并连续 direct attention */
const LLM_PENDING_ABORT_DEBOUNCE_MS = 2000;

/** 模型显式终止标记 */
const END_TURN_MARKER = "<end_task>";

// ─── 类型 ───

/** 解析出的代码块（携带语言标记） */
export interface CodeBlock {
    /** 代码块语言类型 */
    lang: "js" | "bash";
    /** 代码内容 */
    code: string;
}

/** Session 中的一个交互轮次记录 */
export interface SessionTurn {
    /** 轮次编号 */
    turn: number;
    /** LLM 原始 response */
    assistantMessage: string;
    /** 解析出的思考文本 */
    thinking: string;
    /** 解析出的代码块列表 */
    codeBlocks: CodeBlock[];
    /** 各代码块执行结果 */
    executionResults: ExecutionResult[];
    /** 无效工具调用格式；原始输出仅用于诊断，不作为后续任务的执行示例。 */
    formatError?: string;
    /** LLM token 用量 */
    usage?: LLMResponse["usage"];
}

/** Session 最终结果 */
export interface SessionResult {
    /** Session ID */
    sessionId: string;
    /** 所有轮次的记录 */
    turns: SessionTurn[];
    /** 完整的消息历史 */
    messages: ChatMessage[];
    /** 结束原因 */
    endReason: "end_turn" | "max_turns" | "error" | "interrupted";
    /** 错误或轮次耗尽时的失败原因 */
    error?: string;
}

// ─── 代码块解析 ───

/** 支持的代码围栏语言标记（用于构建正则） */
const CODE_FENCE_LANGS = "typescript|ts|javascript|js|bash|shell|sh";

/** 判断语言标记是否为 JS/TS 类 */
function isJsLang(lang: string): boolean {
    return ["typescript", "ts", "javascript", "js"].includes(lang);
}

/** 判断语言标记是否为 bash/shell 类 */
function isBashLang(lang: string): boolean {
    return ["bash", "shell", "sh"].includes(lang);
}

/**
 * 截断 LLM 输出：只保留第一个完整代码块及其前面的自然语言，
 * 丢弃第一个代码块结束围栏之后的所有内容。
 * （如果截断前有 <end_task> 但被截断了，则补回 <end_task>）
 */
export function trimAfterFirstCodeBlock(response: string, hasEndTurn: boolean = false): string {
    // 非贪婪匹配第一个完整代码块（含闭合 ```）
    const firstBlockRe = new RegExp(
        "```(?:" + CODE_FENCE_LANGS + ")\\s*\\n[\\s\\S]*?```"
    );
    const m = firstBlockRe.exec(response);
    
    let trimmed = response;
    if (m) {
        // 保留：从开头到第一个代码块闭合围栏的末尾
        trimmed = response.slice(0, m.index + m[0].length);
    }
    
    if (hasEndTurn && !trimmed.includes(END_TURN_MARKER)) {
        trimmed += "\n" + END_TURN_MARKER;
    }
    
    return trimmed;
}

/**
 * 从 LLM response 中提取思考文本和代码块
 *
 * 代码块匹配 ```typescript, ```ts, ```js, ```javascript,
 * ```bash, ```shell, ```sh 围栏。
 * 围栏外的文本作为「思考」返回。
 *
 * @param response - LLM 的原始响应文本
 * @returns 思考文本和代码块数组（含语言标记）
 */
export function parseResponse(response: string): {
    thinking: string;
    codeBlocks: CodeBlock[];
} {
    const codeBlocks: CodeBlock[] = [];
    let thinking = response;

    // 匹配 ```typescript/ts/js/javascript/bash/shell/sh ... ``` 代码块
    const codeBlockRegex =
        new RegExp("```(" + CODE_FENCE_LANGS + ")\\s*\\n([\\s\\S]*?)```", "g");

    let match;
    while ((match = codeBlockRegex.exec(response)) !== null) {
        const langTag = match[1].toLowerCase();
        const lang: "js" | "bash" = isBashLang(langTag) ? "bash" : "js";
        codeBlocks.push({ lang, code: match[2].trim() });
    }

    // 思考 = 原文去掉所有代码块
    thinking = response.replace(codeBlockRegex, "").trim();

    return { thinking, codeBlocks };
}

/** 识别动作位置的伪调用/伪结果；围栏、行内代码、引用及摘要中的示例不算动作。 */
function hasUnsupportedToolCall(response: string): boolean {
    let fence = "";
    const actionText = response
        .split(/\r?\n/)
        .filter(line => {
            const marker = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
            if (fence) {
                if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
                    fence = "";
                }
                return false;
            }
            if (/^[ \t]*>/.test(line)) return false;
            if (marker) {
                fence = marker[1];
                return false;
            }
            return true;
        })
        .join("\n")
        .replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, "")
        .replace(/\[SESSION_DIGEST\][\s\S]*?\[\/SESSION_DIGEST\]/g, "");
    // 不依赖载荷格式：JSON、tool_name/function_name，以及单独伪造的结果都不受支持。
    // 拦截独立动作块或成对的调用/结果；普通思考中仅提及标签名不算调用。
    // 合法 DSML 已在解析前转换并去重。剩余的动作（包括行内、残缺标签）走格式纠错。
    return /(?:^|\n)[ \t]*<tool_(?:call|result)(?=[\s/>])[^>]*>/i.test(actionText)
        || /<(tool_(?:call|result))(?=[\s/>])[^>]*>[\s\S]*?<\/\1\s*>/i.test(actionText)
        || DSML_ACTION.test(actionText);
}

const MAX_TOOL_FORMAT_ERRORS = 3; // 首次错误后最多两次纠正机会。
const TOOL_FORMAT_ERROR_HISTORY = "[CodeAct 格式错误：本轮生成了不支持的工具调用或结果文本，未执行任何动作；原始输出见 LLM 调用日志。]";

function buildToolFormatObservation(attempt: number): string {
    return [
        `[CodeAct 格式错误 ${attempt}/${MAX_TOOL_FORMAT_ERRORS}] 本轮没有执行代码，也没有发送消息。`,
        "本轮工具协议未通过校验（例如不支持的 tool_call/tool_result，或残缺、未知接口的 DSML）。生成的调用和结果文本不是发送回执。请使用 ```typescript 或 ```javascript 代码围栏，按已有 API 签名编写实际代码，并等待运行器返回真实结果。不要把伪调用包在代码围栏里。",
        '语法示例（只演示代码格式）：\n```typescript\nconsole.log("CodeAct ready");\n```',
        "请重新处理当前任务，不能把生成的调用文本当成执行结果；无需动作时用 SESSION_DIGEST 和 <end_task> 正常结束。",
    ].join("\n");
}

function hasSessionDigest(thinking?: string): boolean {
    const trimmed = thinking?.trim();
    if (!trimmed) return false;

    const match = trimmed.match(/\[SESSION_DIGEST\]([\s\S]*?)(?:\[\/SESSION_DIGEST\]|$)/);
    return Boolean(match?.[1]?.trim());
}

function buildMissingDigestObservation(): string {
    return [
        "[⚠ 结束前缺少 SESSION_DIGEST]",
        "你已经输出 <end_task>，但没有输出 [SESSION_DIGEST]...[/SESSION_DIGEST]。",
        "请用纯文本补充本次任务摘要，格式必须包含 [SESSION_DIGEST]做了什么、结果如何、是否还有遗留[/SESSION_DIGEST]，然后再输出 <end_task>。",
    ].join("\n");
}

interface RuntimeDocInjectionConfig {
    getPrefixMap: () => Record<string, string>;
    lookupDocs: (calledMethods: string[]) => string;
}

function hasInjectedMethodDoc(messages: ChatMessage[], method: string): boolean {
    const marker = `### ${method}`;
    return messages.some((message) =>
        typeof message.content === "string" && message.content.includes(marker)
    );
}

function findMissingRuntimeDocMethods(
    code: string,
    messages: ChatMessage[],
    config: RuntimeDocInjectionConfig,
): { calledMethods: string[]; missingMethods: string[] } {
    const calledMethods = extractApiCalls(code, config.getPrefixMap());
    const docLookupMethods = getDocLookupMethods(calledMethods);
    const missingMethods = docLookupMethods.filter((method) => !hasInjectedMethodDoc(messages, method));
    return { calledMethods, missingMethods };
}

function buildRuntimeErrorDocsMessage(missingMethods: string[], fullDocs: string): string {
    return `[📚 运行时错误后加载 API d.ts 文档]

刚才的代码出现了运行时错误，并且用到了以下 API: ${missingMethods.join(", ")}。
以下是这些方法的完整类型定义和用法文档。请结合上面的错误信息修正代码；不要删除或改写前一条代码消息，也不要重复已经成功完成的外部发送动作。

${fullDocs}

注意：获取完信息 console.log 出来看看再决定下一步行动。`;
}

function stripNewMessageHeader(content: string): string {
    return content.replace(/^\[📩 新消息到达\]\n?/, "").trim();
}

function buildInterruptedSendObservation(
    sentConfirmation: string,
    sentCount: number,
    pendingContent?: string,
): string {
    const parts: string[] = [];
    parts.push(sentCount > 0
        ? "[📩 发送过程中收到新消息，后续发送已暂停]"
        : "[📩 发送前收到新消息，原计划发送已暂停]");

    if (sentConfirmation) {
        parts.push(sentConfirmation.replace("[📤 已发送消息确认]", "[📤 已发送]"));
    }

    if (pendingContent?.trim()) {
        parts.push(`[👂 新消息]\n${stripNewMessageHeader(pendingContent)}`);
    }

    parts.push([
        "[⏸ 原计划未发送]",
        "剩余 1 条消息未发送。",
    ].join("\n"));

    parts.push("请基于已发送内容、新消息和未发送草稿重新判断下一步。不要重复发送已经发送过的内容；如果未发送草稿仍然合适，可以修改后继续发送。");

    return parts.join("\n\n");
}

// ─── Session Runner ───

/**
 * 运行一个完整的 CodeAct 交互 session
 *
 * 流程：
 * 1. 调用 LLM 获取 response
 * 2. 解析 response：分离思考和代码块，检测 <end_task> 标记
 * 3. 有 <end_task> → session 结束（若有代码块则先执行）
 * 4. 无代码块且无 <end_task> → 纯文本思考轮次，继续下一轮
 * 5. 有代码块 → 在 sandbox 中依次执行，收集输出
 * 6. 输出作为 [Execution Output] 追加到消息历史
 * 7. 每轮检查是否有新通知；若有新的外部消息/回复任务，则中断当前 session 交还主循环
 * 8. 重复直到 <end_task> 或达到最大轮次
 *
 * @param initialMessages - 初始消息（含 system prompt、context 等）
 * @param sandbox - Sandbox 实例
 * @param nc - NotificationCenter 实例（用于检查新通知）
 * @param llmConfig - LLM 配置
 * @returns Session 结果
 *
 * @example
 * ```ts
 * const result = await runCodeActSession(
 *   [{ role: "system", content: systemPrompt }, { role: "user", content: eventContext }],
 *   sandbox, nc, llmConfig
 * );
 * ```
 */
export async function runCodeActSession(
    messages: ChatMessage[],
    sandbox: Sandbox,
    nc: NotificationCenter,
    llmConfig: LLMConfig | LLMConfig[],
    /** 每段代码的执行超时（毫秒），默认 30s */
    executeTimeout: number = 30000,
    /** 已发消息收集器，用于将 notify 事件中确认的消息反馈到 observation */
    sentMessageCollector?: SentMessageCollector,
    /** 层 2 消息前送：每轮 LLM 调用前检查是否有新消息到达 */
    pendingMessagesDrain?: () => Promise<{ content: string; imageParts?: ImagePart[] } | null>,
    /** 层 2 observation 注入：当前 turn 结束时优先并入 direct attention 新消息 */
    pendingMessagesObservationDrain?: () => Promise<{ content: string; imageParts?: ImagePart[] } | null>,
    /** LLM prefill（预填充回复开头） */
    prefill?: string,
    /** LLM stop sequences */
    stopSequences?: string[],
    /** 关联的 chatId，用于进度事件 */
    chatId?: string,
    /** 最大交互轮次，默认 15 */
    maxTurns: number = DEFAULT_MAX_TURNS,
    /**
     * 运行时错误后的文档注入配置。
     * - getPrefixMap: 每个 turn 动态获取最新模块前缀映射（支持 MCP 热插拔）
     * - lookupDocs: 接收方法调用列表，返回完整 d.ts / TypeDoc 文档
     */
    twoPassConfig?: {
        getPrefixMap: () => Record<string, string>;
        lookupDocs: (calledMethods: string[]) => string;
    },
    /** 当前任务 prompt 的 ContextEngine manifest（供 Dashboard 关联到 LLM log） */
    contextManifest?: ContextManifest,
): Promise<SessionResult> {
    const sessionId = ulid();
    const outputs = sandbox.outputsFor?.(sessionId) ?? new ToolOutputs(sessionId);
    const turns: SessionTurn[] = [];
    let toolFormatErrors = 0;
    let effectiveMaxTurns = maxTurns;
    let effectiveExecuteTimeout = executeTimeout;

    messages = messages.map((message) => {
        if (typeof message.content !== "string") return message;
        const previousOutput = message.role === "user" && /^\[(?:Execution Output|⚠ Execution Error|⚠ Sandbox Error)\]/.test(message.content);
        const content = previousOutput
            ? compactOutput(message.content).replace(/out_[0-9a-f]{32}/g, "[expired]")
            : message.content;
        return { ...message, content: sanitizePromptTimestamps(content) };
    });

    // 清理可能残留的控制指令（避免上一个 session 泄漏）
    sandbox.consumeExecutionControl();

    // ─── 层 3: session 内上下文守卫的基准 ───
    // prefix（system + 历史 + 任务 prompt）由调用方在任务前预检/压缩，这里不动；
    // session 运行中每轮检查完整 messages，超窗时只对 initialPrefixLength 之后
    // 新增的 turn 消息做强制裁剪。限定裁剪范围是为了保住调用方的切分约定
    // （executor 按前缀长度从 sessionResult.messages 切出新消息）。
    const initialPrefixLength = messages.length;
    const prefixOverheadTokens = estimateMessagesTokens(messages);
    const primaryLlmConfig = Array.isArray(llmConfig) ? llmConfig[0] : llmConfig;

    const native = primaryLlmConfig.nativeCodeAct === true;

    /** 发射进度事件的辅助函数 */
    const emitProgress = (event: Omit<CodeActProgressEvent, "chatId" | "sessionId" | "timestamp">) => {
        if (!chatId) return;
        const payload: CodeActProgressEvent = {
            chatId,
            sessionId,
            timestamp: new Date().toISOString(),
            ...event,
        };
        codeActEvents.emit("codeact:progress", payload);
    };

    const injectPendingBeforeEnd = async (turnNum: number, turn: SessionTurn, source: string): Promise<boolean> => {
        const drained = await pendingMessagesDrain?.();
        if (!drained) return false;
        const sanitizedContent = sanitizePromptTimestamps(drained.content);
        log.info(`Turn ${turnNum}: ${source}<end_task> 前收到新消息，继续处理`, { length: drained.content.length });
        turns.push(turn);
        messages.push({
            role: "user",
            content: sanitizedContent,
            ...(drained.imageParts?.length ? { imageParts: drained.imageParts } : {}),
        });
        emitProgress({
            turn: turnNum,
            phase: "new_messages",
            userMessage: sanitizedContent,
            isProcessing: true,
        });
        return true;
    };

    // ─── 发射初始任务 prompt 进度事件 ───
    // 取 messages 中最后一条 user 消息作为任务 prompt 展示
    const lastUserMsg = [...messages].reverse().find(m => m.role === "user");
    if (lastUserMsg) {
        emitProgress({
            turn: -1,
            phase: "task",
            userMessage: typeof lastUserMsg.content === "string"
                ? lastUserMsg.content
                : JSON.stringify(lastUserMsg.content),
            isProcessing: true,
        });
    }

    try {
    for (let turnNum = 0; turnNum <= effectiveMaxTurns; turnNum++) {
        const finalizationOnly = turnNum === effectiveMaxTurns;
        if (finalizationOnly) {
            // A last-turn execution needs one observation-only completion pass.
            // This never extends the action budget and never executes model code.
            if (!turns.at(-1)?.executionResults.length) break;
            messages.push({ role: "user", content: native ? "操作预算用尽，只能调用 finish，报告已确认的结果和未完成事项。" : "[收尾专用轮：操作预算已用尽] 只依据已有执行结果，用纯文本 [SESSION_DIGEST] 写明实际完成、失败和未完成事项，再输出 <end_task>。本轮不能执行代码、调用工具、发消息或增加轮次。accepted 只表示平台受理，超时或未知结果不得当作未发送。不得补发或重复执行。" });
        }
        // ─── 层 2: turn 间消息注入 ───
        if (pendingMessagesDrain) {
            const drained = await pendingMessagesDrain();
            if (drained) {
                const sanitizedContent = sanitizePromptTimestamps(drained.content);
                log.info(`Turn ${turnNum}: 注入前送消息`, { length: drained.content.length, hasImages: !!drained.imageParts?.length });
                messages.push({
                    role: "user",
                    content: sanitizedContent,
                    ...(drained.imageParts?.length ? { imageParts: drained.imageParts } : {}),
                });

                // 发射进度事件：新消息到达
                emitProgress({
                    turn: turnNum,
                    phase: "new_messages",
                    userMessage: sanitizedContent,
                    isProcessing: true,
                });
            }
        }

        // ─── 层 3: session 内超窗守卫 ───
        // compaction 只发生在任务前后，session 内每轮追加的 observation（最大 32KB 输出
        // + 注入的 d.ts 文档 + 各种确认段落）会让上下文无界增长。这里在每次 LLM 调用前
        // 按完整 messages 检查预算，超窗时对 session 内新增的 turn 消息做无 LLM 强制裁剪。
        if (messages.length > initialPrefixLength && shouldCompact(messages, undefined, primaryLlmConfig)) {
            const sessionTail = messages.slice(initialPrefixLength);
            const trimmed = forceTrim(sessionTail, undefined, {
                targetLlmConfig: primaryLlmConfig,
                overheadTokens: prefixOverheadTokens,
                reason: `CodeAct session 中途超窗（turn ${turnNum}，session 内消息 ${sessionTail.length} 条）`,
            });
            if (trimmed.dropped > 0 || trimmed.truncated) {
                messages.length = initialPrefixLength;
                messages.push(...trimmed.messages);
                log.warn(`Turn ${turnNum}: session 内上下文超窗，已强制裁剪 turn 消息`, {
                    sessionId,
                    dropped: trimmed.dropped,
                    truncated: trimmed.truncated,
                    remainingSessionMessages: trimmed.messages.length,
                    stillOverBudget: trimmed.stillOverBudget,
                });
            }
        }

        // ─── 调用 LLM ───
        let llmResponse: LLMResponse;
        const configs = Array.isArray(llmConfig) ? llmConfig : [llmConfig];
        const pendingSignal = chatId ? getPendingMessageSignal(chatId) : undefined;
        const pendingAbortController = pendingSignal && pendingSignal.getPendingCount() === 0
            ? new AbortController()
            : undefined;
        let unsubscribePendingAbort: (() => void) | undefined;
        let pendingAbortTimer: ReturnType<typeof setTimeout> | undefined;
        if (pendingSignal && pendingAbortController) {
            const pendingVersion = pendingSignal.getVersion();
            unsubscribePendingAbort = pendingSignal.onChange(() => {
                if (
                    !pendingAbortController.signal.aborted &&
                    !pendingAbortTimer &&
                    pendingSignal.getVersion() !== pendingVersion
                ) {
                    pendingAbortTimer = setTimeout(() => {
                        if (!pendingAbortController.signal.aborted) {
                            pendingAbortController.abort(new DOMException(LLM_PENDING_MESSAGE_ABORT, "AbortError"));
                        }
                    }, LLM_PENDING_ABORT_DEBOUNCE_MS);
                    if (pendingAbortTimer.unref) pendingAbortTimer.unref();
                }
            });
        }
        try {
            llmResponse = await callLLMWithFallback(messages, configs, {
                caller: "session-runner",
                timeoutMs: resolveComponentTimeout("session"),
                // reply 路径：让实际选中的 profile 追加自己的 replyPrompt（fallback 时不会错用 profile[0] 的）。
                applyReplyPrompt: true,
                ...(native ? { nativeTools: finalizationOnly ? "finish" as const : "session" as const }
                    : { prefill, stop: stopSequences }),
                ...(contextManifest ? { contextManifest } : {}),
                ...(pendingAbortController ? { abortSignal: pendingAbortController.signal } : {}),
            });
        } catch (err: unknown) {
            if (isLLMInterruptedByPendingMessage(err)) {
                const drained = await pendingMessagesDrain?.();
                if (drained) {
                    const sanitizedContent = sanitizePromptTimestamps(drained.content);
                    log.info(`Turn ${turnNum}: LLM 推理被新消息中断，注入后重算`, {
                        length: drained.content.length,
                        hasImages: !!drained.imageParts?.length,
                    });
                    messages.push({
                        role: "user",
                        content: sanitizedContent,
                        ...(drained.imageParts?.length ? { imageParts: drained.imageParts } : {}),
                    });
                    emitProgress({
                        turn: turnNum,
                        phase: "new_messages",
                        userMessage: sanitizedContent,
                        isProcessing: true,
                    });
                    continue;
                }
            }
            const errorMsg =
                err instanceof Error ? err.message : String(err);

            // 重要：如果在请求 LLM 时就失败（如 400 Bad Request），我们不能将当前这轮（破损的）遗留下来，
            // 不然外层拿到断裂的 sessionMessages 可能会出问题。
            // 直接带着出错原因返回即可保护 session 不被完全销毁，或者至少日志能体现。
            emitProgress({ turn: turnNum, phase: "end", isProcessing: false, endReason: "error" });
            return {
                sessionId,
                turns,
                messages,
                endReason: "error",
                error: `LLM call failed: ${errorMsg}`,
            };
        } finally {
            if (pendingAbortTimer) clearTimeout(pendingAbortTimer);
            unsubscribePendingAbort?.();
        }

        const request = native ? parseAction(llmResponse, finalizationOnly ? "finish" : "session") : undefined;
        const action = request?.action;
        const { assistantText, thinking, codeBlocks, hasEndTurn, formatError, adapted } = request
            ? nativeTurn(request)
            : parseTextTurn(llmResponse.content, turnNum, sessionId);
        messages.push({
            role: "assistant",
            content: assistantText,
            ...(action ? { toolCall: action } : {}),
            ...(!adapted && !formatError && llmResponse.reasoning ? { reasoning: llmResponse.reasoning } : {}),
        });

        if (action?.name === "finish") {
            messages.push({ role: "user", toolCallId: action.id, content: "摘要已记录。" });
        }

        const turn: SessionTurn = {
            turn: turnNum,
            assistantMessage: assistantText,
            thinking,
            codeBlocks,
            executionResults: [],
            usage: llmResponse.usage,
        };

        if (finalizationOnly && (codeBlocks.length > 0 || formatError || !hasEndTurn || (!native && !hasSessionDigest(thinking)))) {
            turn.formatError = native ? "收尾轮只允许 finish，未执行操作。"
                : "Finalization-only turn requires a plain digest and end marker; no code was executed";
            turns.push(turn);
            messages.push({ role: "user", content: turn.formatError });
            break;
        }

        // ─── Debug: 输出本轮的思考和代码 ───
        log.debug(`Turn ${turnNum}: thinking`, { text: thinking, hasEndTurn });

        // 发射 thinking 进度事件
        emitProgress({
            turn: turnNum,
            phase: "thinking",
            thinking,
            codeBlocks: codeBlocks.length > 0 ? codeBlocks : undefined,
            isProcessing: true,
        });

        // 使用解析器已剥离可执行代码后的文本，代码里的字符串不是工具协议。
        if (formatError) {
            toolFormatErrors++;
            turn.formatError = formatError;
            turns.push(turn);
            // 保留 turn/LLM 日志中的原始输出；工作上下文不积累错误 assistant 示例或推理。
            messages[messages.length - 1] = { role: "assistant", content: TOOL_FORMAT_ERROR_HISTORY };
            const observation = native ? formatError : buildToolFormatObservation(toolFormatErrors) + `\n${formatError}`;
            messages.push({ role: "user", content: observation });
            emitProgress({ turn: turnNum, phase: "observation", executionOutput: observation, isProcessing: true });
            log.warn("Unsupported CodeAct tool-call format", { sessionId, turn: turnNum, attempt: toolFormatErrors });
            if (toolFormatErrors >= MAX_TOOL_FORMAT_ERRORS) {
                emitProgress({ turn: turnNum, phase: "end", isProcessing: false, endReason: "error" });
                return {
                    sessionId, turns, messages, endReason: "error",
                    error: "CodeAct format recovery exhausted: unsupported tool-call or tool-result text after two correction attempts; consult actual execution results and send receipts",
                };
            }
            continue;
        }

        // ─── <end_task> 且无代码块 → 直接结束 session ───
        if (hasEndTurn && codeBlocks.length === 0) {
            if (await injectPendingBeforeEnd(turnNum, turn, "")) continue;
            if (!native && !hasSessionDigest(thinking)) {
                log.info(`Turn ${turnNum}: <end_task> 缺少 SESSION_DIGEST，要求补充摘要`);
                turns.push(turn);
                const observation = buildMissingDigestObservation();
                emitProgress({
                    turn: turnNum,
                    phase: "observation",
                    executionOutput: observation,
                    isProcessing: true,
                });
                messages.push({ role: "user", content: observation });
                continue;
            }
            log.debug(`Turn ${turnNum}: 检测到 <end_task>，session 结束`);
            turns.push(turn);
            emitProgress({ turn: turnNum, phase: "end", thinking, isProcessing: false, endReason: "end_turn" });
            return {
                sessionId,
                turns,
                messages,
                endReason: "end_turn",
            };
        }

        // ─── 无代码块且无 <end_task> → 纯文本思考轮次，继续下一轮 ───
        if (codeBlocks.length === 0) {
            log.debug(`Turn ${turnNum}: 纯文本轮次（无代码块、无 <end_task>），继续`);
            turns.push(turn);

            let textOnlyObs = "[你没有执行任何动作，也未成功发送任何信息。如需结束请输出 <end_task>]";

            if (sentMessageCollector) {
                const turnSent = sentMessageCollector.drainTurn();
                const turnDupWarnings = sentMessageCollector.drainDuplicateWarnings();
                const sentConfirmation = sentMessageCollector.formatAsObservation(turnSent, turnDupWarnings);
                if (sentConfirmation) {
                    textOnlyObs += `\n\n${sentConfirmation}`;
                }
            }

            let obsImageParts: ImagePart[] | undefined;
            if (pendingMessagesObservationDrain) {
                const pendingObservation = await pendingMessagesObservationDrain();
                if (pendingObservation) {
                    textOnlyObs += `\n\n${pendingObservation.content}`;
                    if (pendingObservation.imageParts?.length) {
                        obsImageParts = pendingObservation.imageParts;
                    }
                }
            }

            const currentTurn = turnNum + 1;
            const remaining = effectiveMaxTurns - currentTurn;
            let turnStatus = `[📊 轮次状态: 第 ${currentTurn}/${effectiveMaxTurns} 轮，剩余 ${remaining} 轮]`;
            if (turnNum === 0) {
                turnStatus += `\n[💡 JS 顶层变量和函数会在本次 task 的 turn 间保留；task 结束后清理。需要跨 task / remind 保留的状态请存入 ctx 对象]`;
            }
            if (remaining === 0) {
                turnStatus += `\n[⚠ 操作轮次已用尽；只能依据已有结果收尾，不能继续调用工具]`;
            } else if (remaining === 1) {
                turnStatus += `\n[⚠ 仅剩 1 轮，请尽快完成操作]`;
            }
            textOnlyObs = outputs.preview(textOnlyObs + `\n\n${turnStatus}`, TURN_BUDGET);

            emitProgress({
                turn: turnNum,
                phase: "observation",
                executionOutput: textOnlyObs,
                isProcessing: true,
            });

            messages.push({
                role: "user",
                content: sanitizePromptTimestamps(textOnlyObs, "timestamp"),
                ...(obsImageParts?.length ? { imageParts: obsImageParts } : {}),
            });
            continue;
        }

        // ─── 执行代码块 ───
        const { codeBlocks: finalCodeBlocks } = turn;
        const outputParts: string[] = [];
        let executionHadRuntimeError = false;
        const runtimeErrorCodeParts: string[] = [];
        let interruptedSendPayload: Pick<InterruptedSendPayload, "method" | "chatId"> | null = null;

        for (let codeIndex = 0; codeIndex < finalCodeBlocks.length; codeIndex++) {
            const block = finalCodeBlocks[codeIndex];
            log.debug(`Turn ${turnNum}: code[${codeIndex}] (${block.lang})`, { code: block.code });

            let errorOccurred = false;

            try {
                const execution = block.lang === "bash"
                    ? await sandbox.executeShell(block.code, effectiveExecuteTimeout, sessionId)
                    : await sandbox.execute(block.code, effectiveExecuteTimeout, { scopeId: sessionId });
                const result = { ...execution, output: outputs.preview(execution.output) };
                turn.executionResults.push(result);

                // Debug: 输出执行结果
                log.debug(`Turn ${turnNum}: exec[${codeIndex}]`, {
                    error: result.error,
                    output: result.output,
                });

                if (result.error) {
                    const payload = execution.interruptedSend ?? parseSendInterruptedPayload(execution.output);
                    if (payload) {
                        interruptedSendPayload = payload;
                        break;
                    }
                }

                if (result.output) {
                    const prefix = result.error
                        ? "[⚠ Execution Error]"
                        : "[Execution Output]";
                    outputParts.push(`${prefix}\n${result.output}`);
                } else if (result.error) {
                    outputParts.push("[⚠ Execution completed with error, no output]");
                } else {
                    outputParts.push("[Execution completed without output]");
                }

                if (result.error) {
                    errorOccurred = true;
                    executionHadRuntimeError = true;
                    runtimeErrorCodeParts.push(block.code);
                }
            } catch (err: unknown) {
                const errorMsg = outputs.preview(err instanceof Error ? err.message : String(err));
                turn.executionResults.push({
                    output: errorMsg,
                    error: true,
                });
                outputParts.push(`[⚠ Sandbox Error]\n${errorMsg}`);
                errorOccurred = true;
                executionHadRuntimeError = true;
                runtimeErrorCodeParts.push(block.code);

                // 如果 sandbox 进程已死或本轮执行超时，立即终止 session（不再用卡住的 worker 重试）。
                if (!sandbox.isAlive() || isCodeExecutionTimeoutError(errorMsg)) {
                    if (action) messages.push({ role: "user", toolCallId: action.id, content: errorMsg });
                    log.error("Sandbox execution aborted, ending session", { sessionId, turn: turnNum, error: errorMsg });
                    turns.push(turn);

                    emitProgress({ turn: turnNum, phase: "end", isProcessing: false, endReason: "error" });
                    return {
                        sessionId,
                        turns,
                        messages,
                        endReason: "error",
                        error: `Sandbox execution aborted: ${errorMsg}`,
                    };
                }
            }

            if (errorOccurred) {
                break; // 如果沙箱捕捉到了运行时错误或者宿主层面抛出异常，停止执行后续代码块
            }
        }

        turns.push(turn);

        if (interruptedSendPayload) {
            let sentConfirmation = "";
            let interruptedSentCount = 0;
            if (sentMessageCollector) {
                const turnSent = sentMessageCollector.drainTurn();
                const turnDupWarnings = sentMessageCollector.drainDuplicateWarnings();
                interruptedSentCount = turnSent.length;
                sentConfirmation = sentMessageCollector.formatAsObservation(turnSent, turnDupWarnings);
            }
            const pending = await pendingMessagesDrain?.();
            const observation = outputs.preview(sanitizePromptTimestamps(
                buildInterruptedSendObservation(sentConfirmation, interruptedSentCount, pending?.content),
                "timestamp",
            ), TURN_BUDGET);
            log.info(`Turn ${turnNum}: 发送被新消息打断，已注入 observation`, {
                method: interruptedSendPayload.method,
                chatId: interruptedSendPayload.chatId,
                hasPendingImages: !!pending?.imageParts?.length,
            });
            emitProgress({
                turn: turnNum,
                phase: "observation",
                executionOutput: observation,
                isProcessing: true,
            });
            messages.push({
                role: "user",
                content: observation,
                ...(action ? { toolCallId: action.id } : {}),
                ...(pending?.imageParts?.length ? { imageParts: pending.imageParts } : {}),
            });
            continue;
        }

        // ─── 组装 observation ───
        let observation = outputParts.join("\n\n");

        if (executionHadRuntimeError && twoPassConfig) {
            const failedCode = runtimeErrorCodeParts.join("\n");
            const { calledMethods, missingMethods } = findMissingRuntimeDocMethods(failedCode, messages, twoPassConfig);

            if (missingMethods.length > 0) {
                const fullDocs = twoPassConfig.lookupDocs(missingMethods);
                if (fullDocs) {
                    log.info(`Turn ${turnNum}: 运行时错误后注入 API d.ts 文档`, {
                        calledMethods,
                        missingMethods,
                        alreadyInContext: calledMethods.length - missingMethods.length,
                        docsLength: fullDocs.length,
                    });

                    emitProgress({
                        turn: turnNum,
                        phase: "type_resolving",
                        thinking: `运行时错误后查阅 API d.ts 文档: ${missingMethods.join(", ")}`,
                        isProcessing: true,
                    });

                    const docsMessage = buildRuntimeErrorDocsMessage(missingMethods, fullDocs);
                    observation = observation ? `${observation}\n\n${docsMessage}` : docsMessage;
                }
            } else {
                log.debug(`Turn ${turnNum}: 运行时错误后无需注入 API d.ts 文档`, {
                    calledMethods,
                });
            }
        }

        // Fix 1: 追加本轮已发送消息确认 + 重复拦截警告到 observation
        if (sentMessageCollector) {
            const turnSent = sentMessageCollector.drainTurn();
            const turnDupWarnings = sentMessageCollector.drainDuplicateWarnings();
            const sentConfirmation = sentMessageCollector.formatAsObservation(turnSent, turnDupWarnings);
            if (sentConfirmation) {
                observation = observation ? `${observation}\n\n${sentConfirmation}` : sentConfirmation;
            }
        }

        let execObsImageParts: ImagePart[] | undefined;
        if (pendingMessagesObservationDrain) {
            const pendingObservation = await pendingMessagesObservationDrain();
            if (pendingObservation) {
                observation = observation ? `${observation}\n\n${pendingObservation.content}` : pendingObservation.content;
                if (pendingObservation.imageParts?.length) {
                    execObsImageParts = pendingObservation.imageParts;
                }
            }
        }

        // ─── 轮次状态注入 ───
        const currentTurn = turnNum + 1; // 1-indexed for display
        const remaining = effectiveMaxTurns - currentTurn;
        let turnStatus = `[📊 轮次状态: 第 ${currentTurn}/${effectiveMaxTurns} 轮，剩余 ${remaining} 轮]`;
        if (turnNum === 0) {
            turnStatus += `\n[💡 JS 顶层变量和函数会在本次 task 的 turn 间保留；task 结束后清理。需要跨 task / remind 保留的状态请存入 ctx 对象]`;
        }
        if (remaining === 0) {
            turnStatus += native ? "\n操作轮次已用尽，下一轮仅调用 finish。" : `\n[⚠ 操作轮次已用尽；下一轮仅允许纯文本 SESSION_DIGEST 和 <end_task>，不会执行代码]`;
        } else if (remaining === 1) {
            turnStatus += `\n[⚠ 仅剩 1 轮，请尽快完成操作]`;
        }
        observation = observation ? `${observation}\n\n${turnStatus}` : turnStatus;
        observation = outputs.preview(sanitizePromptTimestamps(observation, "timestamp"), TURN_BUDGET);

        // 发射 observation 进度事件
        emitProgress({
            turn: turnNum,
            phase: "observation",
            executionOutput: observation || undefined,
            isProcessing: true,
        });

        // 将 observation 作为 user 消息追加
        if (observation.trim()) {
            messages.push({
                role: "user",
                content: observation,
                ...(action ? { toolCallId: action.id } : {}),
                ...(execObsImageParts?.length ? { imageParts: execObsImageParts } : {}),
            });
        }

        // 消费本轮 runtime.extendSteps / runtime.modifyTimeout 控制指令
        const control = sandbox.consumeExecutionControl();
        if (control.extendSteps > 0) {
            const oldMaxTurns = effectiveMaxTurns;
            effectiveMaxTurns += control.extendSteps;
            log.info(`Turn ${turnNum}: runtime.extendSteps 生效`, {
                extendedBy: control.extendSteps,
                from: oldMaxTurns,
                to: effectiveMaxTurns,
            });
        }
        if (control.timeoutMs != null) {
            const oldTimeout = effectiveExecuteTimeout;
            effectiveExecuteTimeout = control.timeoutMs;
            log.info(`Turn ${turnNum}: runtime.modifyTimeout 生效`, {
                from: oldTimeout,
                to: effectiveExecuteTimeout,
            });
        }

        // ─── <end_task> 检查：代码已执行完毕，终止 session ───
        // 注意：正常情况下 hasEndTurn 在有代码块时已被强制设为 false，
        // 此处仅作为最终防线保留。
        if (hasEndTurn) {
            if (!hasSessionDigest(turn.thinking)) {
                log.info(`Turn ${turnNum}: 代码执行后 <end_task> 缺少 SESSION_DIGEST，要求补充摘要`);
                const observation = buildMissingDigestObservation();
                emitProgress({
                    turn: turnNum,
                    phase: "observation",
                    executionOutput: observation,
                    isProcessing: true,
                });
                messages.push({ role: "user", content: observation });
                continue;
            }
            log.debug(`Turn ${turnNum}: 代码已执行，检测到 <end_task>，session 结束`);
            emitProgress({ turn: turnNum, phase: "end", isProcessing: false, endReason: "end_turn" });
            return {
                sessionId,
                turns,
                messages,
                endReason: "end_turn",
            };
        }

    }

    // 达到最大轮次
    emitProgress({ turn: effectiveMaxTurns, phase: "end", isProcessing: false, endReason: "max_turns" });

    return {
        sessionId,
        turns,
        messages,
        endReason: "max_turns",
        error: "CodeAct turn limit reached before explicit completion; consult actual execution results and send receipts",
    };
    } finally {
        if (sandbox.isAlive()) {
            await sandbox.resetNotebookScope(sessionId).catch((err) => {
                log.warn("清理 notebook scope 失败", { sessionId, error: String(err) });
            });
        }
    }
}

function nativeTurn(request: ReturnType<typeof parseAction>) {
    const { action, input, error } = request;
    const done = action?.name === "finish";
    const codeBlocks: CodeBlock[] = action && input && !done
        ? [{ lang: action.name === "bash" ? "bash" : "js", code: input }] : [];
    return {
        assistantText: input ?? TOOL_FORMAT_ERROR_HISTORY, codeBlocks, hasEndTurn: done,
        thinking: done ? `[SESSION_DIGEST]${input}[/SESSION_DIGEST]` : "",
        formatError: error, adapted: false,
    };
}

function parseTextTurn(content: string, turnNum: number, sessionId: string) {
    // Validate the whole output before first-code-block truncation. A mixed
    // native/DSML response must not execute one action and hide the other.
    const dsml = normalizeDsmlResponse(content, "session");
    let rawAssistantText = dsml.response;
    if (dsml.method) log.info("DSML action adapted to CodeAct", { sessionId, turn: turnNum, method: dsml.method });

    // ─── 检测 <end_task> 显式终止标记 ───
    let hasEndTurn = rawAssistantText.includes(END_TURN_MARKER);

    // ─── 防御：代码块 + <end_task> 共存时，剥离 <end_task> ───
    // 模型有时会急于在代码块后附加 <end_task>，但它还没看到执行结果。
    // 此处强制忽略，让代码执行后照常回送 observation，模型在下一轮再决定是否结束。
    const { codeBlocks: probeBlocks } = parseResponse(rawAssistantText);
    if (hasEndTurn && probeBlocks.length > 0) {
        log.info(`Turn ${turnNum}: 代码块与 <end_task> 共存，剥离 <end_task>（强制继续）`);
        hasEndTurn = false;
        // 从原文中移除 <end_task> 标记，避免存入 history 成为坏 few-shot 信号
        rawAssistantText = rawAssistantText.replace(END_TURN_MARKER, "").trimEnd();
    }

    // ─── 截断：只保留第一个完整代码块及其前面的文本 ───
    // 剥离 <end_task> 后，trimAfterFirstCodeBlock 不再补回 <end_task>
    const assistantText = trimAfterFirstCodeBlock(rawAssistantText, hasEndTurn);
    if (assistantText.length < rawAssistantText.length) {
        log.info(`Turn ${turnNum}: 截断模型输出`, {
            before: rawAssistantText.length,
            after: assistantText.length,
            discarded: rawAssistantText.length - assistantText.length,
        });
    }
    const { thinking, codeBlocks } = parseResponse(assistantText);
    const formatError = dsml.error ?? (hasUnsupportedToolCall(thinking)
        ? "Unsupported tool-call or tool-result text; no code executed in this turn" : undefined);
    return { assistantText, thinking, codeBlocks, hasEndTurn, formatError, adapted: !!dsml.method };
}

function isCodeExecutionTimeoutError(message: string): boolean {
    return message.includes("Code execution timed out after");
}
