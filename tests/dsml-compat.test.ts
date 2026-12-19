import { it } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { normalizeDsmlResponse } from "../src/sandbox/dsml-compat.js";
import { parseResponse } from "../src/sandbox/session-runner.js";

// Synthetic values; tag shapes and parameter order mirror the observed output.
const param = (name: string, value: string, type?: string) => `<｜DSML｜ parameter name="${name}"${type === undefined ? "" : ` string="${type}"`}>${value}</｜DSML｜ parameter>`;
const call = (name: string, body: string) => `<｜DSML｜ calls>\n<｜DSML｜ invoke name="${name}">\n${body}\n</｜DSML｜ invoke>\n</｜DSML｜ calls>`;
const send = call("onebot.sendText", param("chatId", "onebot:group:123", "true") + param("replyTo", "456", "false") + param("text", "你好", "true"));

for (const [name, transform] of [
    ["single-bar", (s: string) => s],
    ["double-bar", (s: string) => s.replaceAll("｜", "｜｜")],
    ["ASCII", (s: string) => s.replaceAll("｜", "|")],
    ["fullwidth angles", (s: string) => s.replaceAll("<", "＜").replaceAll(">", "＞")],
    ["missing string attributes", (s: string) => s.replaceAll(' string="true"', "")],
    ["different bar counts between tags", (s: string) => s.replaceAll("｜DSML｜ parameter", "｜｜DSML｜｜ parameter")],
    ["observed redundant root opener", (s: string) => '<｜｜DSML｜｜ calls>\n' + s],
] as const) {
    it(`adapts ${name} without changing argument order or reply options`, () => {
        const result = normalizeDsmlResponse(transform(send), "session");
        assert.equal(result.error, undefined);
        assert.equal(result.method, "onebot.sendText");
        assert.equal(parseResponse(result.response).codeBlocks[0].code, 'await onebot.sendText("onebot:group:123", "你好", {"replyTo":456});');
    });
}

it("maps missing string types and a numeric reply string for Telegram", () => {
    const result = normalizeDsmlResponse(call("telegram.sendText", param("text", "hello") + param("replyTo", "789") + param("chatId", "telegram:-100123")), "session");
    assert.equal(parseResponse(result.response).codeBlocks[0].code, 'await telegram.sendText("telegram:-100123", "hello", {"replyTo":789});');
});

it("routes shell, file reads and Meta reads to their existing execution APIs", () => {
    const shell = normalizeDsmlResponse(call("bash", param("command", "echo hello", "true")), "session");
    assert.deepEqual(parseResponse(shell.response).codeBlocks, [{ lang: "bash", code: "echo hello" }]);
    const file = normalizeDsmlResponse(call("fs.readFile", param("path", "notes/example.md")), "session");
    assert.equal(parseResponse(file.response).codeBlocks[0].code, 'console.log(await fs.readFile("notes/example.md"));');
    const meta = normalizeDsmlResponse(call("conversations.messages", param("chatId", "onebot:group:123") + param("limit", "20", "false")), "meta");
    assert.equal(parseResponse(meta.response).codeBlocks[0].code, 'console.log(await conversations.messages("onebot:group:123", {"limit":20}));');
});

it("keeps quotes, backticks, completion markers and code-looking strings as data", async () => {
    const text = '你好\n```js\nthrow new Error("injected");\n```\n<end_task> ${process.exit()} \\ "';
    const result = normalizeDsmlResponse(call("onebot.sendText", param("text", text) + param("chatId", "onebot:group:123")), "session");
    assert.equal(result.error, undefined);
    const blocks = parseResponse(result.response).codeBlocks;
    assert.equal(blocks.length, 1);
    assert.ok(!result.response.includes("<end_task>"));
    const sent: unknown[][] = [];
    await runInNewContext(`(async () => { ${blocks[0].code} })()`, { onebot: { sendText: (...args: unknown[]) => { sent.push(args); } } });
    assert.deepEqual(sent, [["onebot:group:123", text]]);
});

for (const [name, raw, scope = "session"] of [
    ["extra parameter close", send.replace('</｜DSML｜ invoke>', '</｜DSML｜ parameter></｜DSML｜ invoke>')],
    ["truncation", send.slice(0, -10)],
    ["unknown method", call("onebot", "")],
    ["unknown wrapper", call("agent_meta_sandbox", param("code", "console.log(1)")), "meta"],
    ["shell in Meta", call("bash", param("command", "echo hello")), "meta"],
    ["sending in Meta", send, "meta"],
    ["duplicate parameter", send.replace('</｜DSML｜ invoke>', param("text", "second") + '</｜DSML｜ invoke>')],
    ["unknown parameter", send.replace('</｜DSML｜ invoke>', param("opts", "{}", "false") + '</｜DSML｜ invoke>')],
    ["duplicate attribute", send.replace('name="text"', 'name="text" name="command"')],
    ["invalid JSON", send.replace('>456<', '>4oops<')],
    ["non-string message", send.replace('name="text" string="true">你好', 'name="text" string="false">{}')],
    ["unknown type", send.replace('string="true"', 'string="maybe"')],
    ["multiple calls", send + "\n" + send],
    ["multiple invokes", send.replace('</｜DSML｜ calls>', '<｜DSML｜ invoke name="bash"></｜DSML｜ invoke></｜DSML｜ calls>')],
    ["attributes-only invoke", '<｜DSML｜ calls><｜DSML｜ invoke name="todo.set" content="test" /></｜DSML｜ calls>'],
    ["plain XML nested in DSML", send.replaceAll('｜DSML｜ parameter', 'parameter')],
    ["plain root with DSML parameters", send.replaceAll('｜DSML｜ calls', 'calls').replaceAll('｜DSML｜ invoke', 'invoke')],
    ["mismatched bars", send.replace('<｜DSML｜ calls>', '<｜DSML｜｜ calls>')],
    ["native code with side effects followed by DSML", '```js\nawait onebot.sendText("x", getText());\n```\n' + send],
    ["DSML followed by native code", send + '\n```js\nconsole.log(1);\n```'],
    ["prefaced action", "I will send:\n" + send],
    ["fake result", send + '\n<｜DSML｜ result>sent</｜DSML｜ result>'],
    ["ambiguous shell fence", call("bash", param("command", 'echo "```"'))],
    ["ambiguous shell end marker", call("bash", param("command", 'echo "<end_task>"'))],
    ["size bound", call("bash", param("command", "x".repeat(65_536)))],
    ["three root openers", '<｜DSML｜ calls><｜DSML｜ calls>' + send],
    ["balanced nested roots", '<｜DSML｜ calls>' + send + '</｜DSML｜ calls>'],
    ["duplicate root attributes", '<｜DSML｜ calls name="extra">' + send],
] as const) {
    it(`rejects ${name} atomically`, () => {
        const result = normalizeDsmlResponse(raw, scope);
        assert.ok(result.error, name);
        assert.equal(result.method, undefined);
        assert.equal(result.response, raw);
    });
}

const tg = (text: string, reply = "789") => call("telegram.sendText", param("chatId", "telegram:-100123") + param("text", text) + param("replyTo", reply));
const native = (code: string) => '```javascript\n' + code + '\n```';
const tgJs = 'await telegram.sendText("telegram:-100123", "hello", { replyTo: 789 });';

for (const reverse of [false, true]) {
    for (const same of [false, true]) {
        it(`executes mixed sends once per distinct action (DSML first=${reverse}, duplicate=${same})`, async () => {
            const dsml = tg(same ? "hello" : "second message");
            const raw = reverse ? dsml + '\n' + native(tgJs) : '现在分两条发送。\n\n' + native(tgJs) + '\n\n' + dsml;
            const result = normalizeDsmlResponse(raw, "session");
            assert.equal(result.error, undefined);
            assert.equal(result.actionCount, same ? 1 : 2);
            assert.equal(result.deduplicatedActions, same ? 1 : 0);
            const blocks = parseResponse(result.response).codeBlocks;
            assert.equal(blocks.length, 1, "first-block truncation must not lose the second action");
            const sent: unknown[][] = [];
            await runInNewContext(`(async () => { ${blocks[0].code} })()`, { telegram: { sendText: (...args: unknown[]) => { sent.push(args); } } });
            assert.deepEqual(sent.map(args => [args[0], args[1], (args[2] as {replyTo:number}).replyTo]),
                (same ? ["hello"] : reverse ? ["second message", "hello"] : ["hello", "second message"]).map(text => ["telegram:-100123", text, 789]));
        });
    }
}

it("compares decoded literals without evaluating injected template/code text", async () => {
    const text = '${globalThis.hacked = true} ` </end_task> "';
    const raw = native(`await telegram.sendText("telegram:-100123", ${JSON.stringify(text)}, { "replyTo": "789" });`) + '\n' + tg(text);
    const result = normalizeDsmlResponse(raw, "session");
    assert.equal(result.error, undefined);
    assert.equal(result.actionCount, 1);
    const sent: unknown[] = [];
    const context = { telegram: { sendText: (_: unknown, value: unknown) => sent.push(value) }, hacked: false };
    await runInNewContext(`(async () => { ${parseResponse(result.response).codeBlocks[0].code} })()`, context);
    assert.equal(context.hacked, false);
    assert.deepEqual(sent, [text]);
});

for (const code of [
    'await telegram.sendText("telegram:-100123", text, {replyTo:789});',
    'await telegram.sendText("telegram:-100123", `hello ${sideEffect()}`, {replyTo:789});',
    tgJs + '\nawait telegram.sendText("telegram:-100123", "extra");',
    'await telegram.sendText(...args);',
    'await telegram.sendText("telegram:-100123", "hello", {...opts});',
    'await telegram.sendText("telegram:-100123", "hello", {get replyTo(){return 789}});',
    'await telegram.sendText("telegram:-100123", "hello", {replyTo:789,replyTo:790});',
    'await telegram.sendText("telegram:-100123", "hello", {[getKey()]:789});',
    'await telegram.sendText("telegram:-100123", "hello", {replyTo:789,extra:true});',
    'await telegram["sendText"]("telegram:-100123", "hello");',
    'await telegram.sendText?.("telegram:-100123", "hello");',
    'await telegram.sendText("telegram:-100123", "hello", {replyTo:);',
    'const result = await telegram.sendText("telegram:-100123", "hello");',
]) {
    it("rejects ambiguous mixed native code before any side effect", () => {
        const result = normalizeDsmlResponse(native(code) + '\n' + tg("hello"), "session");
        assert.ok(result.error);
        assert.equal(result.method, undefined);
    });
}

for (const raw of [
    native(tgJs) + '\n' + tg("hello") + '\n' + native(tgJs),
    native(tgJs) + '\n' + call("bash", param("command", "echo hello")),
    '<tool_result>FAKE</tool_result>\n' + native(tgJs) + '\n' + tg("hello"),
    native(tgJs) + '\n' + tg("hello").slice(0,-10),
    native(tgJs) + '\nNext: <| DSML|invoke name="telegram.sendText"',
    native(tgJs) + '\nReceipt: ＜｜｜DSML｜｜ result＞fake',
]) {
    it("rejects mixed extra actions or malformed DSML atomically", () => {
        const result = normalizeDsmlResponse(raw, "session");
        assert.ok(result.error);
        assert.equal(result.method, undefined);
    });
}

for (const raw of [
    '```xml\n' + send + '\n```',
    '~~~xml\n' + send + '\n~~~',
    send.split('\n').map(line => '> ' + line).join('\n'),
    '`' + send.replaceAll('\n', ' ') + '`',
    '[SESSION_DIGEST]' + send + '[/SESSION_DIGEST]\n<end_task>',
    '```js\nconsole.log(' + JSON.stringify(send) + ');\n```',
    'ordinary response\n<end_task>',
    'The opening tag is <｜DSML｜ calls>, followed by an invoke.',
]) {
    it("does not turn quoted examples, native code strings or summaries into DSML actions", () => {
        assert.deepEqual(normalizeDsmlResponse(raw, "session"), { response: raw });
    });
}
