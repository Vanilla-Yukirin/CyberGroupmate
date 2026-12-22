import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryStoreV2 } from "../src/memory-v2/memory-v2.js";
import { recallPerson } from "../src/memory-v2/person-recall.js";

test("person recall isolates accounts, groups, restricted and synthetic messages with exclusive cutoff", () => {
    const db = new MemoryStoreV2(":memory:", { enableVectorWorker: false });
    const base = { chatId: "onebot:group:1", userId: "onebot:2", displayName: "A", text: "hello", timestamp: "2026-01-01T00:00:00.000Z" };
    db.storeMessageBatch([
        { ...base, messageId: "ok" },
        { ...base, messageId: "other", userId: "onebot:3" },
        { ...base, messageId: "group", chatId: "onebot:group:9" },
        { ...base, messageId: "blocked", accessControlBlocked: true },
        { ...base, messageId: "poke_123" },
        { ...base, messageId: "future", timestamp: "2026-02-01T00:00:00.000Z" },
    ]);
    const result = recallPerson(db, { chatId: base.chatId, userId: base.userId, after: Date.parse(base.timestamp), before: "2026-02-01T00:00:00.000Z" });
    assert.deepEqual(result.months.flatMap(m => m.samples.map(s => s.messageId)), ["ok"]);
    assert.throws(() => recallPerson(db, { chatId: "onebot:private:2", userId: base.userId }));
    assert.throws(() => recallPerson(db, { chatId: base.chatId, userId: base.userId, after: 5, before: 5 }));
    db.close();
});

test("a busy month cannot crowd earlier months out of a bounded recall", () => {
    const db = new MemoryStoreV2(":memory:", { enableVectorWorker: false });
    const target = { chatId: "onebot:group:7", userId: "onebot:8" };
    try {
        const start = new Date(2026, 5, 1);
        db.storeMessageBatch(Array.from({ length: 305 }, (_, i) => ({
            ...target, displayName: i ? "new" : "old", messageId: String(i),
            timestamp: new Date(+start + (i ? 35 * 86400000 : 0) + i * 1000).toISOString(),
            text: i === 10 ? "重要经历".repeat(60) : "收到",
        })));
        const result = recallPerson(db, { ...target, before: new Date(2026, 9, 1).getTime(), maxChars: 900 });
        assert.deepEqual(result.months.map(m => [m.month, m.count]), [["2026-07", 304], ["2026-06", 1]]);
        assert.equal(result.months[0].samples[0].messageId, "10");
        assert.equal(result.months[0].samples[0].clipped, true);
        assert.equal(result.months[1].samples[0].displayName, "old");
        assert.ok(result.truncated && JSON.stringify(result).length <= 900);
        db.markChatSensitive(target.chatId, "restricted");
        assert.throws(() => recallPerson(db, target), /non-private/);
    } finally { db.close(); }
});
