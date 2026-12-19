import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { LLMCallEvent, LLMResponseEvent } from "../src/core/llm.js";
import { LLMLogStore } from "../src/dashboard/llm-log-store.js";

const timestamp = "2026-01-01T00:00:00.000Z";
const image = "data:image/png;base64,QUJD";
function call(callId: string): LLMCallEvent {
    return {
        callId, timestamp, caller: "test", model: "test", provider: "anthropic",
        temperature: 0.2, maxTokens: 60, customHeaders: { Authorization: "must-not-be-stored" },
        extraBody: { private: "must-not-be-stored" },
        messageSummaries: [{ role: "user", contentPreview: "full prompt", imageCount: 2, imageUrls: [image, image] }],
    };
}

function response(callId: string): LLMResponseEvent {
    return {
        callId, timestamp, caller: "test", durationMs: 8, contentLength: 12,
        contentPreview: "full content", reasoning: { visibility: "plain", content: "details only" },
        usage: { promptTokens: 12, completionTokens: 6, cachedTokens: 7, cacheCreationTokens: 3 },
    };
}

function database(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "cgm-logs-"));
    const handles: Array<{ close(): void }> = [];
    t.after(() => {
        for (const handle of handles.reverse()) handle.close();
        rmSync(dir, { recursive: true, force: true });
    });
    return { path: join(dir, "calls.db"), handles };
}

it("restores ordered calls and retries without replaying payloads or reviving orphaned requests", t => {
    const { path, handles } = database(t);
    const first = new LLMLogStore(path);
    first.addCall(call("a"));
    first.addRetry({ callId: "a", caller: "test", timestamp, reason: "timeout", attempt: 1,
        maxRetries: 2, retryDelayMs: 50, error: "timeout" });
    first.addCall(call("b"));
    first.addResponse(response("a"));
    first.close();

    const reopened = new LLMLogStore(path);
    handles.push(reopened);
    const page = reopened.getPage(0, 1);
    assert.equal(page.hasMore, true);
    assert.equal(page.logs[0].response?.error, "interrupted_by_restart");
    const second = reopened.getPage(1, 1);
    assert.equal(second.logs[0].callId, "a");
    assert.equal(second.logs[0].retries.length, 1);
    assert.equal(second.hasMore, false);
    assert.doesNotMatch(JSON.stringify(second), /full prompt|full content|base64|details only/);
    const detail = reopened.getByCallId("a")!;
    assert.deepEqual(detail.messageSummaries, call("a").messageSummaries);
    assert.deepEqual(detail.response, response("a"));
    assert.doesNotMatch(JSON.stringify(detail), /must-not-be-stored/);
    assert.deepEqual(reopened.getStats(), { total: 2, success: 1, error: 1, totalTokens: 28, totalCachedTokens: 7 });
    const ms = Date.parse(timestamp);
    assert.deepEqual([...reopened.range(ms, ms)].map(row => row.callId), ["b", "a"]);
    assert.equal([...reopened.range(ms + 1, ms + 2)].length, 0);
});

it("evicts only completed calls, deleting shared images only after their last reference", t => {
    const { path, handles } = database(t);
    const store = new LLMLogStore(path, 1);
    const db = new Database(path, { readonly: true });
    handles.push(store, db);
    const count = () => db.prepare("SELECT count(*) FROM images").pluck().get();
    store.addCall(call("a"));
    store.addCall(call("b"));
    assert.equal(store.size, 2);
    assert.equal(count(), 1);
    store.addResponse(response("a"));
    store.addCall({ ...call("c"), messageSummaries: [] });
    assert.equal(store.getByCallId("a"), undefined);
    assert.equal(store.getByCallId("b")?.messageSummaries[0].imageUrls?.[1], image);
    store.addResponse(response("b"));
    store.addCall({ ...call("d"), messageSummaries: [] });
    assert.equal(count(), 0);
    assert.equal(store.getByCallId("b"), undefined);
});

it("rolls back incomplete writes and permits writes between export batches", t => {
    const store = new LLMLogStore(":memory:", 0);
    t.after(() => store.close());
    const broken = call("broken");
    Object.assign(broken.messageSummaries[0], { extra: 1n });
    assert.throws(() => store.addCall(broken));
    assert.equal(store.size, 0);
    for (let i = 0; i < 70; i++) store.addCall(call(String(i)));
    const it = store.range(0, Date.parse(timestamp));
    assert.equal(it.next().value?.callId, "69");
    store.addResponse(response("69"));
    store.addCall(call("new"));
    const ids = Array.from(it, r => r.callId);
    assert.equal(ids.length, 69);
    assert.equal(new Set(ids).size, 69);
    assert.ok(!ids.includes("new"));
});
