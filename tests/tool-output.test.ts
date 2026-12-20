import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { AUTO_BUDGET, TOOL_BUDGET, TURN_BUDGET, ToolOutputs, compactOutput, writeValues } from "../src/core/tool-output.js";
import { runMetaSession } from "../src/meta-sandbox/meta-session-runner.js";
import { MetaSandbox } from "../src/meta-sandbox/meta-sandbox.js";
import { filesystem } from "../src/sandbox/modules/filesystem/index.js";

function temporary(t: TestContext, base = tmpdir()) {
    const root = mkdtempSync(join(base, "output-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return root;
}

function handle(text: string) {
    const id = /out_[a-f0-9]{32}/.exec(text)?.[0];
    assert.ok(id, "missing full output reference");
    return id;
}

// Replay only the sizes and shape of the two observations. No production text or media.
function taskReplay() {
    const repeated = "</think_12345678>".repeat(69249 / 3);
    const tasks = Array.from({ length: 5 }, (_, i) => ({
        turns: i < 3 ? 15 : 1, summary: i < 3 ? repeated : "done",
    }));
    tasks[2].summary += " ".repeat(1281374 - JSON.stringify({ tasks }).length);
    const todo = [{ description: "t ".repeat(238181) }];
    return { tasks, todo };
}

function imageReplay() {
    const pictures = [3019392, 3019392, 3019392, 3019392, 3019404]
        .map(n => "data:image/png;base64," + "A".repeat(n));
    return pictures.join("\n") + "\nfinal-记录";
}

it("13:31 replay: automatic task and todo logs stay bounded even when the caller keeps all summaries", async t => {
    const { tasks, todo } = taskReplay();
    const sandbox = new MetaSandbox({
        dispatch: { listTasks: async () => ({ tasks }) },
        conversations: { messages: async () => "m".repeat(11207) },
        todo: { list: async () => todo },
    }, { root: temporary(t) });
    sandbox.beginSession("tasks");
    const result = await sandbox.execute(`
const list = await dispatch.listTasks();
const messages = await conversations.messages();
const items = await todo.list();
console.log(list.tasks.length, list.tasks.reduce((n,t) => n + t.summary.split("</think_12345678>").length - 1,0), messages.length, items[0].description.length);
`);
    assert.equal(result.error, false);
    assert.match(result.output, /repeated thinking markers omitted/);
    assert.match(result.output, /5 69249 11207 476362/);
    for (const log of result.logs.slice(0, 3)) {
        assert.ok(Buffer.byteLength(log.text) <= AUTO_BUDGET);
        handle(log.text);
    }
    const id = handle(result.output);
    const verify = await sandbox.execute(`console.log(outputs.read("${id}").bytes, list.tasks[2].summary.length)`);
    assert.equal(verify.output, `[log] 1281374 ${tasks[2].summary.length}`);
    assert.equal(sandbox.getOutput(0)?.output, result.output);
    assert.ok(Buffer.byteLength(result.output) < 4 * AUTO_BUDGET);
    t.diagnostic(`tasks + messages + todo: ${1281374 + 11207 + JSON.stringify(todo).length} chars -> ${Buffer.byteLength(result.output)} bytes`);
});

it("14:02 replay: five inline images are omitted even before a query caller slices content", async t => {
    const content = imageReplay();
    const sandbox = new MetaSandbox({
        conversations: { query: async () => ({ messages: [{ content }] }) },
    }, { root: temporary(t) });
    sandbox.beginSession("images");
    const result = await sandbox.execute(`
const q = await conversations.query();
const raw = q.messages[0].content;
console.log(raw.slice(0, 80));
console.log(raw.length, raw.endsWith("final-记录"));
`);
    assert.equal(result.error, false);
    assert.match(result.output, new RegExp(`${content.length} true`));
    assert.doesNotMatch(result.output, /data:image|A{64}/);
    assert.doesNotMatch(compactOutput(content), /data:image|A{64}/);
    assert.ok(Buffer.byteLength(result.logs[0].text) <= AUTO_BUDGET);
    const id = handle(result.output);
    const verify = await sandbox.execute(`
const pos = outputs.search("${id}", {keyword:"final-记录"}).matches[0].offset;
console.log(pos > 15096972, outputs.read("${id}", {offset:pos, limit:12}).text);
`);
    assert.equal(verify.output, "[log] true final-记录");
    sandbox.endSession("images");
    sandbox.beginSession("images");
    assert.equal((await sandbox.execute(`console.log(outputs.read("${id}"))`)).error, true);
    t.diagnostic(`15,096,972 Base64 chars -> ${Buffer.byteLength(result.output)} bytes`);
});

it("keeps both replays small in the next model requests, including earlier observations and repeated output", async t => {
    const { tasks, todo } = taskReplay();
    const content = imageReplay();
    const sandbox = new MetaSandbox({
        dispatch: { listTasks: async () => ({ tasks }) },
        todo: { list: async () => todo },
        conversations: { query: async () => ({ messages: [{ content }] }) },
    }, { root: temporary(t) });
    const calls: string[] = [];
    const steps = [
        "const all = await dispatch.listTasks();",
        "await todo.list();",
        "const row = await conversations.query();\nconsole.log(row.messages[0].content.slice(0,80));",
        'for(let i=0;i<10;i++) console.log("line ".repeat(800));\nconsole.log(all.tasks.length, row.messages[0].content.endsWith("final-记录"));',
    ];
    const run = await runMetaSession([{ role: "user", content: "replay" }], sandbox, [], {
        llmCaller: async messages => {
            calls.push(JSON.stringify(messages));
            const step = steps.shift();
            return { content: step ? "```js\n" + step + "\n```" : "[SESSION_DIGEST]done[/SESSION_DIGEST]<end_turn>" };
        },
    });
    assert.equal(run.endReason, "end_turn");
    assert.equal(calls.length, 5);
    assert.match(calls.at(-1)!, /5 true/);
    for (const call of calls) {
        assert.ok(Buffer.byteLength(call) < 24 * 1024);
        assert.doesNotMatch(call, /data:image|A{64}/);
    }
    for (const msg of run.messages.filter(m => m.role === "user")) {
        assert.ok(Buffer.byteLength(msg.content) <= TURN_BUDGET);
    }
    t.diagnostic(`serialized model requests (bytes): ${calls.map(c => Buffer.byteLength(c)).join(", ")}`);
});

it("bounds the aggregate of many logs, return values and failures, without breaking a tool on storage failure", async t => {
    const root = temporary(t);
    const sandbox = new MetaSandbox({ example: { get: () => "字".repeat(10000) } }, { root, maxFileBytes: 1000 });
    sandbox.beginSession("failure");
    const result = await sandbox.execute(`
const full = await example.get();
for (let i=0;i<100;i++) console.log("line ".repeat(100));
return full.length;
`);
    assert.equal(result.error, false);
    assert.match(result.output, /10000/);
    assert.match(result.output, /full output unavailable/);
    assert.doesNotMatch(result.output, /out_[a-f0-9]{32}/);
    assert.ok(Buffer.byteLength(result.output) <= TURN_BUDGET);
    assert.ok(result.logs.reduce((n, l) => n + Buffer.byteLength(l.text), 0) <= TURN_BUDGET);
    const err = await sandbox.execute('throw new Error("bad ".repeat(10000))');
    assert.equal(err.error, true);
    assert.ok(Buffer.byteLength(err.output) <= TOOL_BUDGET + 7);
    assert.deepEqual(readdirSync(root), []);
});

it("preserves streamed JSON and UTF-8 across byte windows, keyword boundaries, expiry and access checks", t => {
    const root = temporary(t);
    const store = new ToolOutputs("one", { root, maxStoreBytes: 20000 });
    const output = store.capture();
    const obj = { v: " ".repeat(16384 - 7) + "猫😺x\n猫😺" };
    writeValues(output, [obj]);
    const view = output.finish();
    assert.ok(Buffer.byteLength(view) <= TOOL_BUDGET);
    const id = handle(view);
    assert.throws(() => store.api(() => false).read(id));
    const match = store.search(id, { keyword: "猫😺", limit: 1 });
    assert.equal(match.matches[0].offset, 16383);
    assert.equal(store.search(id, { keyword: "猫😺", offset: match.nextOffset! }).matches.length, 1);
    const page = store.read(id, { limit: 16385 });
    assert.equal(page.nextOffset, 16383);
    assert.equal(page.text + store.read(id, { offset: page.nextOffset! }).text, JSON.stringify(obj));
    assert.throws(() => store.read(id, { offset: 16384 }));
    assert.throws(() => store.read(id, { limit: 1000000 }));
    assert.throws(() => store.read("../other"));
    assert.throws(() => new ToolOutputs("two", { root }).read(id));
    assert.match(store.preview(" ".repeat(10000)), /full output unavailable/);
    const path = join(root, readdirSync(root)[0]);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o077, 0);
    utimesSync(path, 0, 0);
    assert.throws(() => store.read(id));
    handle(store.preview(" ".repeat(10000)));
    assert.equal(readdirSync(root).length, 1);
});

it("pages files by line with bounded byte and long-line previews, rejecting binary input", t => {
    const path = join(temporary(t, process.cwd()), "fixture.txt");
    const source = "一".repeat(50000) + "\r\n" + ("二".repeat(2000) + "\n").repeat(20) + "end";
    writeFileSync(path, source);
    const page = filesystem.readLines(path);
    assert.ok(Buffer.byteLength(page.text) <= 51200);
    assert.match(page.text, /line truncated/);
    assert.equal(page.nextOffset, 9);
    assert.match(filesystem.readLines(path, { offset: 9, limit: 1 }).text, /^9: 二/);
    assert.equal(filesystem.readFile(path), source);
    writeFileSync(path, "x\n".repeat(2001));
    assert.equal(filesystem.readLines(path).nextOffset, 2001);
    writeFileSync(path, Buffer.from([1, 0, 10]));
    assert.throws(() => filesystem.readLines(path));
    writeFileSync(path, Buffer.from([0xff, 0xfe]));
    assert.throws(() => filesystem.readLines(path));
});

it("rejects oversized file edits before modifying the original, including multi-byte growth", t => {
    const path = join(temporary(t, process.cwd()), "cap.txt");
    const max = 5 * 1024 * 1024;
    writeFileSync(path, "a".repeat(max + 1));
    assert.throws(() => filesystem.readFile(path), /fs.readLines/);
    assert.throws(() => filesystem.patch(path, "@@ -1 +1 @@\n+ok"), /fs.size/);
    assert.throws(() => filesystem.replace(path, "a", ""), /fs.size/);
    const original = "a".repeat(max - 1);
    writeFileSync(path, original);
    assert.throws(() => filesystem.appendFile(path, "好"), /fs.size/);
    assert.throws(() => filesystem.replace(path, "a", "你好", { all: true }), /fs.size/);
    assert.throws(() => filesystem.patch(path, "@@ -1,0 +1 @@\n+好"), /fs.size/);
    assert.equal(filesystem.readFile(path), original);
    filesystem.appendFile(path, "\n");
    assert.equal(filesystem.readFile(path), original + "\n");
});
