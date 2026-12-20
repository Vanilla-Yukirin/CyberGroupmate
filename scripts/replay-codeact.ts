/**
 * Real LLMs, synthetic QQ input and receipts. No adapter, worker, eval or shell.
 * node --import tsx scripts/replay-codeact.ts --live /path/to/config.yaml [cases.json]
 */
import { readFileSync, statSync } from "node:fs";
import ts from "typescript";
import { loadConfig, resolveComponentProfiles, type LLMConfig } from "../src/core/config.js";
import { configureLogger } from "../src/core/logger.js";
import { NotificationCenter } from "../src/event/notification-center.js";
import { runCodeActSession, SentMessageCollector } from "../src/sandbox/session-runner.js";
import type { Sandbox } from "../src/sandbox/sandbox.js";

type Case = { messages: string[]; expect: string };
const fixtures: Case[] = [
    { messages: ["请算一下 6 × 7，只回数字。"], expect: "42" },
    { messages: ["集合地点是北门。", "更正，改在南门。", "最后在哪集合？只回地点。"], expect: "南门" },
];
const chatId = "123456";

// Recognize only a literal send to the simulated group. Never run the program.
function readSend(code: string): string | undefined {
    const file = ts.createSourceFile("send.ts", code, ts.ScriptTarget.Latest);
    const [statement] = file.statements;
    if (file.statements.length !== 1 || !ts.isExpressionStatement(statement)) return;
    const expr = statement.expression;
    if (!ts.isAwaitExpression(expr) || !ts.isCallExpression(expr.expression)) return;
    const call = expr.expression;
    if (call.expression.getText(file) !== "onebot.sendText" || call.arguments.length !== 2) return;
    const [id, text] = call.arguments;
    if (!(ts.isStringLiteral(id) || ts.isNumericLiteral(id)) || id.text !== chatId || !ts.isStringLiteral(text)) return;
    // TypeScript's parser recovers incomplete calls (e.g. a missing close parenthesis).
    const parsed = ts.transpileModule(code, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        reportDiagnostics: true,
    });
    if (parsed.diagnostics?.length) return;
    return text.text;
}

async function replay(test: Case, profile: LLMConfig, native: boolean) {
    const start = performance.now();
    const elapsed = () => Math.round(performance.now() - start);
    const receipts = new SentMessageCollector();
    let firstReplyMs: number | null = null;
    let rejected = 0;
    const reject = () => {
        rejected++;
        return { error: true, output: '仅支持一条语句 await onebot.sendText("123456", "回复正文"); 参数必须是字面量。' };
    };
    const sandbox = {
        isAlive: () => true,
        consumeExecutionControl: () => ({ extendSteps: 0 }),
        resetNotebookScope: async () => {},
        executeShell: async () => reject(),
        execute: async (code: string) => {
            const text = readSend(code);
            if (text === undefined) return reject();
            firstReplyMs ??= elapsed();
            const messageId = String(receipts.allSent.length + 1);
            receipts.collect({ type: "system.agent_message_sent", chatId, text, messageId });
            return { output: JSON.stringify({ messageId }), error: false };
        },
    };
    const system = '这是模拟 QQ 群。回答最后一条消息，只能写一条语句 await onebot.sendText("123456", "回复正文"); 两个参数使用字面量。收到回执后结束，不得重发。'
        + (native ? "用 execute_code 执行，结束调用 finish。" :
            "用 Markdown typescript 代码块执行，结束时写纯文本 [SESSION_DIGEST]摘要[/SESSION_DIGEST] <end_task>。");
    const input = test.messages.map((text, i) => ({ chatId, messageId: String(i + 1), text }));
    const result = await runCodeActSession(
        [{ role: "system", content: system }, { role: "user", content: JSON.stringify(input) }],
        sandbox as unknown as Sandbox, new NotificationCenter(),
        [{ ...profile, nativeCodeAct: native, maxTokens: 1024, replyPrompt: undefined }],
        3000, receipts, undefined, undefined, undefined, ["[Execution Output]"], chatId, 3,
    );
    const { turns, endReason } = result;
    function sum(key: "promptTokens" | "completionTokens" | "cachedTokens" | "totalTokens") {
        if (!turns.length || turns.some(turn => turn.usage?.[key] == null)) return null;
        return turns.reduce((n, turn) => n + turn.usage![key]!, 0);
    }
    const sent = receipts.allSent;
    const replyOk = sent.length === 1 && sent[0].text === test.expect;
    return {
        ok: endReason === "end_turn" && replyOk, replyOk,
        endReason, sent: sent.length, rejected, firstReplyMs, elapsedMs: elapsed(), turns: turns.length,
        input: sum("promptTokens"), output: sum("completionTokens"), cached: sum("cachedTokens"), total: sum("totalTokens"),
    };
}

async function main() {
    const [mode, config, file] = process.argv.slice(2);
    if (mode !== "--live" || !config) throw new Error("Usage: --live config.yaml [cases.json]");
    const cases: Case[] = file ? JSON.parse(readFileSync(file, "utf8")) : fixtures;
    if (!Array.isArray(cases) || !cases.length || cases.some(c => !Array.isArray(c?.messages) || !c.messages.length
        || !c.messages.every((s: unknown) => typeof s === "string") || typeof c.expect !== "string")) {
        throw new Error("Expected [{ messages: string[], expect: string }]");
    }
    if (!statSync(config).isFile()) throw new Error("Expected a configuration file");
    configureLogger({ sink: () => {} });
    const cfg = loadConfig(config, true);
    for (const [index, test] of cases.entries()) {
        for (const route of ["session", "meta"] as const) {
            const profile = resolveComponentProfiles(route, cfg)[0];
            for (const native of index % 2 ? [true, false] : [false, true]) {
                const meta = { case: index + 1, route, model: profile.model, native };
                try {
                    const stats = await replay(test, profile, native);
                    console.log("REPLAY", JSON.stringify({ ...meta, ...stats }));
                    if (!stats.ok) process.exitCode = 1;
                } catch {
                    console.log("REPLAY", JSON.stringify({ ...meta, ok: false, endReason: "exception" }));
                    process.exitCode = 1;
                }
            }
        }
    }
}
await main();
