import { test } from "node:test";
import assert from "node:assert/strict";
import { createSandboxHostCallHandler } from "../src/sandbox/host-call-handler.js";
import { MemoryStoreV2 } from "../src/memory-v2/index.js";

test("a timed-out send triggers one bound history read, no resend and no guessed task ACK", async () => {
    const chat = "onebot:group:987654";
    const memory = new MemoryStoreV2(":memory:", { enableVectorWorker: false });
    const actions: string[] = [];
    let failure = "OneBot action timeout: send_group_msg";
    const adapter = {
        platform: "onebot", canHandle: () => true, getWriteMethods: () => ["onebot.sendText"],
        handleCall: async (method: string, args: unknown[]) => {
            actions.push(method);
            if (method === "onebot.sendText") throw new Error(failure);
            assert.deepEqual(args, ["get_group_msg_history", { group_id: 987654, count: 50, reverse_order: false }]);
            const row = { group_id: 987654, user_id: 42, message_id: -987, time: Math.floor(Date.now() / 1000),
                message: [{ type: "text", data: { text: "sent" } }] };
            const invalid = [{ group_id: 8 }, { sender: { user_id: 43 } }, { user_id: 77 },
                { self_id: 99 }, { time: 1 }, { message_type: "private" }, { message_id: undefined }];
            return { messages: [row, row, { ...row, group_id: undefined, message_id: 123 },
                ...invalid.map((patch, i) => ({ ...row, message_id: i + 1, ...patch }))] };
        },
    };
    const handler = createSandboxHostCallHandler(chat, {
        appConfig: { onebot: { selfId: "42" } }, memory, adapters: [adapter],
        globalState: {}, accumulator: {}, sandbox: {}, sandboxPool: {}, mcpBridge: {},
    } as any);
    try {
        await assert.rejects(handler("onebot.sendText", [chat, "sent"]), /timeout/);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(actions, ["onebot.sendText", "onebot.callApi"]);
        const messages = memory.getRecentMessages(chat, 10);
        assert.deepEqual(messages.map(m => m.messageId).sort(), ["-987", "123"]);
        assert.equal(messages[0].text, "sent");
        assert.equal(memory.getRecentInteractions(chat).length, 0);
        failure = "denied";
        await assert.rejects(handler("onebot.sendText", [chat, "no"]), /denied/);
        assert.equal(actions.length, 3);
    } finally { memory.close(); }
});
