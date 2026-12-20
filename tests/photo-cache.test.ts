import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, unlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaDownloader } from "../src/core/media-downloader.js";
import { processMediaBatch } from "../src/core/vision-processor.js";
import type { LLMConfig } from "../src/core/config.js";

function fixture(t: TestContext) {
    const downloadDir = mkdtempSync(join(tmpdir(), "photo-cache-"));
    t.after(() => rmSync(downloadDir, { recursive: true, force: true }));
    return (maxPhotoCacheBytes?: number) => {
        const cache = new MediaDownloader({ downloadDir, maxPhotoCacheBytes });
        t.after(() => cache.dispose());
        return cache;
    };
}

const photo = { chatId: "onebot:group:42", messageId: "-17", mediaType: "photo", uniqueFileId: "photo_1" };
const bytes = Buffer.from("test");
const offline = async (): Promise<Buffer> => { throw new Error("unexpected download"); };

it("merges concurrent misses, clears failed requests, and reads a reindexed photo after restart", async t => {
    const open = fixture(t);
    const cache = open();
    let calls = 0;
    const download = async () => {
        if (++calls === 1) throw new Error("expired");
        return bytes;
    };
    const batch = () => Promise.allSettled(Array.from({ length: 5 }, () => cache.loadImage(photo, download)));
    assert.ok((await batch()).every(r => r.status === "rejected"));
    assert.equal(calls, 1);
    assert.ok((await batch()).every(r => r.status === "fulfilled" && r.value.buffer.equals(bytes)));
    assert.equal(calls, 2);
    const file = cache.getExistingPath(photo.uniqueFileId)!;
    cache.dispose();
    unlinkSync(join(file, "../../_manifest.json"));
    const restarted = open();
    assert.deepEqual((await restarted.loadImage(photo, offline)).buffer, bytes);
    unlinkSync(file);
    assert.deepEqual((await restarted.loadImage(photo, download)).buffer, bytes);
    assert.equal(calls, 3);
});

it("applies age and FIFO capacity only to photos, even after a restart", async t => {
    const open = fixture(t);
    const cache = open();
    function save(uniqueFileId: string, days: number, mediaType = "photo") {
        const { path } = cache.saveMedia(bytes, { ...photo, uniqueFileId, mediaType })!;
        const then = new Date(Date.now() - days * 86_400_000);
        utimesSync(path, then, then);
        return path;
    }
    const old = save("old", 31);
    const kept = save("kept", 29);
    const newer = save("newer", 2);
    const sticker = save("sticker", 90, "sticker");
    const video = save("video", 4, "video");
    cache.dispose();
    const restarted = open(8);
    assert.deepEqual([old, kept, newer, sticker, video].map(existsSync), [false, true, true, true, false]);
    assert.equal(restarted.saveMedia(Buffer.alloc(9), photo), null);
    assert.ok(existsSync(kept));
    await restarted.loadImage(photo, async () => bytes);
    assert.equal(restarted.getExistingPath("kept"), null);
    assert.deepEqual([kept, newer, sticker].map(existsSync), [false, true, true]);
    restarted.dispose();
    const smaller = open(4);
    assert.equal(smaller.getExistingPath("newer"), null);
    assert.deepEqual((await smaller.loadImage(photo, offline)).buffer, bytes);
});

it("does not repeat a failed inline download for description fallback", async t => {
    let calls = 0;
    await processMediaBatch([{ ...photo, type: "photo", fileId: "missing", messageIndex: 0 }],
        {}, { vision: true } as LLMConfig, undefined,
        async () => { calls++; throw new Error("failed"); }, undefined, fixture(t)());
    assert.equal(calls, 1);
});
