import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { AttentionAccumulator } from "../src/accumulator/attention-accumulator.js";
import { collectGroupMention } from "../src/accumulator/queue-entry-adapter.js";
import type { GlobalState } from "../src/main-agent/global-state.js";
import { MainAgentLoop } from "../src/main-agent/main-agent-loop.js";
import { CallbackQueue } from "../src/subagent/callback-queue.js";
import { GroupSubagent } from "../src/subagent/group-subagent.js";
import type { SubagentManager } from "../src/subagent/subagent-manager.js";
import type { AttentionQueueEntry } from "../src/subagent/types.js";

const self = [{ userId: "onebot:990001", isSelf: true }];
const a = "onebot:group:920001";
const b = "onebot:group:920002";

function setup(t: TestContext) {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100_000 });
    const groups = new Map([a, b].map(id => [id, new GroupSubagent({ chatId: id })]));
    const acc = new AttentionAccumulator({ setSignalPool() {} } as unknown as GlobalState);
    const callbacks = new CallbackQueue();
    const drain = t.mock.method(callbacks, "drain");
    const loop = new MainAgentLoop(acc, callbacks, groups as unknown as SubagentManager, { pollInterval: 5000 });
    const turns: AttentionQueueEntry[][] = [];
    loop.setMetaSessionHandler(async entries => { turns.push(entries); return null; });
    loop.start();
    t.after(() => loop.stop());

    function send(chatId: string, id: string, text: string, reason = "", user = "1", reply?: string, mentions: unknown = self) {
        const sub = groups.get(chatId)!;
        const _ts = new Date().toISOString();
        const event = { chatId, messageId: id, type: "onebot.message", _id: id, _ts, text,
            userId: "onebot:" + user, mentionsAgent: !!reason, mentions: reason ? mentions : [], replyToMessageId: reply };
        sub.onMessage(event);
        return collectGroupMention(acc, sub, reason, event.mentions);
    }
    async function advance(ms: number) {
        t.mock.timers.tick(ms);
        await setImmediate();
    }
    return { loop, groups, acc, drain, turns, send, advance };
}

test("群 @ 后两次补充在 3100ms 完整交给 Meta，常规轮询仍在 5000ms", async t => {
    const { send, advance, turns, drain } = setup(t);
    const texts = ["@绮梦 帮我查一下", "杭州明天的天气", "还有后天"];
    send(a, "1", texts[0], "@mention");
    await advance(900);
    send(a, "2", texts[1]);
    await advance(700);
    send(a, "3", texts[2]);
    await advance(1499);
    assert.equal(turns.length, 0);
    await advance(1);
    assert.deepEqual(turns[0][0].recentMessages?.map(m => m.text), texts);
    assert.deepEqual(turns[0][0].directAddressMessageIds, ["1"]);
    await advance(1899);
    assert.equal(drain.mock.callCount(), 0);
    await advance(1);
    assert.equal(drain.mock.callCount(), 1);
    assert.equal(turns.length, 1);
});

test("多群同时 @ 分别计时，去重，引用续接，补充最多等待 3500ms", async t => {
    const { send, advance, turns } = setup(t);
    send(a, "1", "A", "@mention");
    send(b, "1", "B", "@mention");
    await advance(1000);
    send(a, "2", "引用", "", "3", "1");
    send(b, "1", "B", "@mention");
    for (let i = 0; i < 7; i++) send(b, "b" + i, "闲聊", "", "4");
    await advance(500);
    assert.deepEqual(turns[0].map(e => e.chatId), [b]);
    assert.equal(turns[0][0].recentMessages?.[0].text, "B");
    await advance(500);
    send(a, "3", "再次提及", "@mention", "2");
    await advance(1000);
    send(a, "4", "补充", "", "2");
    await advance(499);
    assert.equal(turns.length, 1);
    await advance(1);
    assert.deepEqual(turns[1][0].directAddressUserIds, ["onebot:1", "onebot:2"]);
    assert.deepEqual(turns[1][0].directAddressMessageIds, ["1", "3"]);
    assert.deepEqual(turns[1][0].recentMessages?.map(m => m.messageId), ["1", "2", "3", "4"]);
});

test("同期限多群共用一次 Meta，常规任务不提前释放", async t => {
    const { send, advance, acc, turns } = setup(t);
    acc.ingest(0, { chatId: a, enqueuedAt: Date.now(), source: "SCHEDULER", payload: {} });
    for (const chatId of [a, b]) send(chatId, "1", chatId, "@mention");
    await advance(1500);
    assert.deepEqual(turns[0].map(e => e.chatId).sort(), [a, b]);
    for (const e of turns[0]) assert.equal(e.recentMessages?.[0].text, e.chatId);
    await advance(3500);
    assert.equal(turns[1][0].chatId, a);
});

test("非直接 @ 保持原路径，停止时取消唤醒", async t => {
    const { send, advance, turns, loop } = setup(t);
    assert.equal(send(a, "1", "关键词", "name-mention"), false);
    assert.equal(send(a, "2", "戳", "@mention", "1", undefined, []), false);
    assert.equal(send(a, "3", "全体", "@mention", "1", undefined, [{ isAll: true }]), false);
    await advance(2000);
    assert.equal(turns.length, 0);
    send(a, "4", "新消息", "@mention");
    loop.stop();
    await advance(5000);
    assert.equal(turns.length, 0);
});

test("Meta 忙时只调度一次，忙期间收齐的下批消息不被清空", async t => {
    const { send, advance, turns, loop } = setup(t);
    const gate = Promise.withResolvers<void>();
    loop.setMetaSessionHandler(async entries => { turns.push(entries); await gate.promise; return null; });
    send(a, "1", "第一轮", "@mention");
    await advance(1500);
    send(a, "2", "第二轮", "@mention");
    send(a, "3", "补充");
    await advance(1600);
    assert.equal(turns.length, 1);
    gate.resolve();
    await setImmediate();
    await advance(1);
    assert.equal(turns.length, 2);
    assert.deepEqual(turns[1][0].recentMessages?.map(m => m.messageId), ["2", "3"]);
});

test("执行器繁忙时回到普通轮询，避免过期事件不停重试", async t => {
    const { send, advance, turns, groups, acc } = setup(t);
    send(a, "1", "稍后", "@mention");
    groups.get(a)!.codeActExecutor = { isProcessing: () => true };
    await advance(1500);
    assert.equal(acc.nextMentionAt(), Infinity);
    assert.equal(turns.length, 0);
    groups.get(a)!.codeActExecutor = null;
    await advance(3500);
    assert.deepEqual(turns[0][0].directAddressMessageIds, ["1"]);
});
