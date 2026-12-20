import assert from "node:assert/strict";
import { it } from "node:test";
import type { LLMConfig } from "../src/core/config.js";
import { parseAction, pairedAction } from "../src/core/llm/codeact-tools.js";
import { callOpenAI } from "../src/core/llm/openai.js";
import { collectResponseFromStream } from "../src/core/llm/openai-responses.js";

it("never interprets prose, extra arguments, parallel calls or out-of-scope tools as actions", () => {
    const content = "<end_task>\n```ts\nprint('example')\n```";
    const shell = { id: "a", name: "bash", arguments: '{"command":"pwd"}' };
    assert.ok(parseAction({ content }, "session").error);
    assert.ok(parseAction({ content, toolCalls: [shell] }, "meta").error);
    assert.ok(parseAction({ content, toolCalls: [shell] }, "finish").error);
    assert.ok(parseAction({ content, toolCalls: [shell, shell] }, "session").error);
    for (const args of ['{"command":', '{"command":" "}', '{"command":"pwd","oops":true}']) {
        assert.ok(parseAction({ content, toolCalls: [{ ...shell, arguments: args }] }, "session").error);
    }
});

it("does not pair a trimmed call with an unrelated user message", () => {
    const call = { role: "assistant", content: "pwd", toolCall: { id: "a", name: "bash" } } as const;
    assert.equal(pairedAction([call, { role: "user", content: "text", toolCallId: "b" }], 0), undefined);
    assert.equal(pairedAction([call], 0), undefined);
});

it("assembles split Chat arguments with null text and refuses a length-truncated tool stream", async t => {
    const config = { baseUrl: "http://localhost", chatRequestMode: "stream" } as LLMConfig;
    const code = 'console.log("`<end_task>`")';
    const args = JSON.stringify({ code });
    let reason = "tool_calls";
    t.mock.method(globalThis, "fetch", async () => {
        const entries = [
            { tool_calls: [{ index: 0, id: "a", function: { name: "execute_code", arguments: args.slice(0, 5) } }] },
            { tool_calls: [{ index: 0, function: { arguments: args.slice(5) } }] },
            {},
        ].map((delta, i) => ({ choices: [{ index: 0, delta, finish_reason: i === 2 ? reason : null }] }));
        return new Response(entries.map(x => "data: " + JSON.stringify(x) + "\n\n").join("") + "data: [DONE]\n\n");
    });
    const run = () => callOpenAI([], config, "offline", 0, 128, undefined, undefined, undefined, undefined, "session");
    assert.equal(parseAction(await run(), "session").input, code);
    reason = "length";
    await assert.rejects(run, /Incomplete/);
});

it("Responses done and completed describe one call even when the gateway omits the item id", async () => {
    const item = { type: "function_call", call_id: "a", name: "finish", arguments: '{"summary":"ok"}' };
    async function* stream() {
        yield { type: "response.output_item.done", item };
        yield { type: "response.completed", response: { output: [item] } };
    }
    assert.deepEqual((await collectResponseFromStream(stream() as any)).output, [item]);
});
