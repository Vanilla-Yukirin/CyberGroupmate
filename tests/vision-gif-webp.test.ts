import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
    DEFAULT_GIF_FRAMES,
    describeGif,
    detectImageMime,
    ensureSupportedFormat,
    extractAnimationFrames,
    isAnimatedWebpBuffer,
} from "../src/core/vision-processor.js";
import type { LLMConfig } from "../src/core/config.js";
import { setVisionCallbacks, visionModule } from "../src/sandbox/modules/vision/index.js";
import { lookupFullDocs } from "../src/sandbox/modules/module-registry.js";
import { getModuleRegistryCache, loadApiTypeDefs, refreshModuleRegistryCache } from "../src/subagent/code-act-executor.js";

function startMockOpenAIServer(replyText: string) {
    const captured: Array<{ url: string; body: any }> = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
            captured.push({ url: String(req.url ?? ""), body });
            const out = JSON.stringify({
                choices: [{ message: { content: replyText } }],
                usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
            });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(out);
        });
    });

    return {
        captured,
        async listen(): Promise<string> {
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const addr = server.address();
            const port = typeof addr === "object" && addr ? addr.port : 0;
            return `http://127.0.0.1:${port}/v1`;
        },
        async close(): Promise<void> {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

function withFixtures<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "cgm-gif-webp-test-"));
    return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("WebP passthrough, magic-byte MIME detection, and animated WebP handling", () => {
    it("passes static WebP straight through and fixes JPEG disguised as .webp without transcoding", async () => {
        await withFixtures(async (dir) => {
            const staticWebpPath = join(dir, "static.webp");
            const jpegPath = join(dir, "real.jpg");
            execFileSync("convert", ["-size", "24x24", "xc:blue", staticWebpPath], { timeout: 10000 });
            execFileSync("convert", ["-size", "24x24", "xc:red", jpegPath], { timeout: 10000 });

            const staticWebpBuf = readFileSync(staticWebpPath);
            const jpegBuf = readFileSync(jpegPath);

            assert.equal(detectImageMime(staticWebpBuf, "image/png"), "image/webp");
            assert.equal(isAnimatedWebpBuffer(staticWebpBuf), false);
            const webpOut = await ensureSupportedFormat(staticWebpBuf, "image/webp");
            assert.equal(webpOut.mimeType, "image/webp");
            assert.equal(webpOut.buffer, staticWebpBuf, "static WebP must pass through with zero conversion");

            // QQ frequently saves JPEG stickers with a .webp fallback MIME
            assert.equal(detectImageMime(jpegBuf, "image/webp"), "image/jpeg");
            const jpgOut = await ensureSupportedFormat(jpegBuf, "image/webp");
            assert.equal(jpgOut.mimeType, "image/jpeg");
            assert.equal(jpgOut.buffer, jpegBuf, "JPEG bytes disguised as WebP must pass through as image/jpeg");
        });
    });

    it("detects animated WebP via VP8X/ANIM and extracts 5 frames (or 1st frame in ensureSupportedFormat) without EPIPE", async () => {
        await withFixtures(async (dir) => {
            const animWebpPath = join(dir, "anim.webp");
            execFileSync(
                "convert",
                ["-size", "24x24", "xc:red", "xc:orange", "xc:yellow", "xc:green", "xc:blue", "xc:purple", "-delay", "10", "-loop", "0", animWebpPath],
                { timeout: 10000 },
            );
            const animWebpBuf = readFileSync(animWebpPath);

            assert.equal(detectImageMime(animWebpBuf), "image/webp");
            assert.equal(isAnimatedWebpBuffer(animWebpBuf), true);

            const extracted = await extractAnimationFrames(animWebpBuf, "image/webp", DEFAULT_GIF_FRAMES);
            assert.equal(extracted.totalFrames, 6);
            assert.equal(extracted.frames.length, 5);
            assert.equal(extracted.frames[0].frameIndex, 0);
            assert.equal(extracted.frames[4].frameIndex, 5);

            const single = await ensureSupportedFormat(animWebpBuf, "image/webp");
            assert.equal(single.mimeType, "image/png");
            assert.equal(detectImageMime(single.buffer), "image/png");
        });
    });
});

describe("GIF 5-frame default sampling and vision.see_gif", () => {
    it("samples first + 3 evenly spaced middle + end frames by default (5) and supports custom frames parameter", async () => {
        await withFixtures(async (dir) => {
            const gifPath = join(dir, "nine_frames.gif");
            execFileSync(
                "convert",
                [
                    "-size", "24x24",
                    "xc:#ff0000", "xc:#ff7f00", "xc:#ffff00",
                    "xc:#00ff00", "xc:#00ffff", "xc:#0000ff",
                    "xc:#4b0082", "xc:#9400d3", "xc:#ffffff",
                    "-delay", "10", "-loop", "0", gifPath,
                ],
                { timeout: 10000 },
            );
            const gifBuf = readFileSync(gifPath);
            assert.equal(detectImageMime(gifBuf, "image/jpeg"), "image/gif");

            const mock = startMockOpenAIServer("角色先挥手，随后露出笑脸。");
            const baseUrl = await mock.listen();
            const cfg: LLMConfig = {
                provider: "openai",
                baseUrl,
                apiKey: "test",
                model: "vision-test",
                temperature: 0,
                maxTokens: 256,
                vision: true,
                chatRequestMode: "non_stream",
            };

            try {
                // Default 5 frames on 9-frame GIF -> exact indices [0, 2, 4, 6, 8] (1, 3, 5, 7, 9)
                const desc5 = await describeGif(gifBuf, "image/gif", [cfg], {
                    prompt: "角色在做什么动作？",
                    displayPath: "Downloads/nine_frames.gif",
                });
                assert.equal(desc5, "角色先挥手，随后露出笑脸。");
                assert.equal(mock.captured.length, 1);

                const parts5 = mock.captured[0].body.messages[0].content;
                assert.equal(parts5[0].type, "text");
                assert.match(parts5[0].text, /原图共 9 帧/);
                assert.match(parts5[0].text, /抽取的 5 个关键帧/);
                assert.match(parts5[0].text, /中间均匀采样 3 帧/);
                assert.match(parts5[0].text, /角色在做什么动作？/);

                const labels5 = parts5.slice(1).filter((p: any) => p.type === "text").map((p: any) => p.text);
                const images5 = parts5.slice(1).filter((p: any) => p.type === "image_url");
                assert.equal(images5.length, 5);
                assert.deepEqual(labels5, [
                    "[帧1/5·首帧，源第1/9帧 | Downloads/nine_frames.gif]",
                    "[帧2/5·中间帧，源第3/9帧 | Downloads/nine_frames.gif]",
                    "[帧3/5·中间帧，源第5/9帧 | Downloads/nine_frames.gif]",
                    "[帧4/5·中间帧，源第7/9帧 | Downloads/nine_frames.gif]",
                    "[帧5/5·末帧，源第9/9帧 | Downloads/nine_frames.gif]",
                ]);

                // Custom frames=3 on 9-frame GIF -> indices [0, 4, 8] (1, 5, 9)
                await describeGif(gifBuf, "image/gif", [cfg], { frames: 3 });
                assert.equal(mock.captured.length, 2);
                const parts3 = mock.captured[1].body.messages[0].content;
                const labels3 = parts3.slice(1).filter((p: any) => p.type === "text").map((p: any) => p.text);
                assert.deepEqual(labels3, [
                    "[帧1/3·首帧，源第1/9帧]",
                    "[帧2/3·中间帧，源第5/9帧]",
                    "[帧3/3·末帧，源第9/9帧]",
                ]);

                await assert.rejects(() => describeGif(gifBuf, "image/gif", [cfg], { frames: 0 }), /1~16/);
                await assert.rejects(() => describeGif(gifBuf, "image/gif", [cfg], { frames: 17 }), /1~16/);
            } finally {
                await mock.close();
            }
        });
    });

    it("normalizes visionModule.see_gif / seeGif arguments and publishes see_gif in executor API docs", async () => {
        const calls: Array<{ method: string; args?: unknown[] }> = [];
        setVisionCallbacks({
            callHost: async (method, args) => {
                calls.push({ method, args });
                return "gif-analysis";
            },
        });

        await assert.rejects(() => visionModule.see_gif(), /至少需要传入一个动图路径/);
        await assert.rejects(() => visionModule.see_gif("a.gif", "问", 0), /1~16/);
        await assert.rejects(() => visionModule.see_gif("a.gif", "问", 2.5), /1~16/);

        assert.equal(await visionModule.see_gif("a.gif"), "gif-analysis");
        assert.equal(await visionModule.see_gif("a.gif", "做什么动作"), "gif-analysis");
        assert.equal(await visionModule.see_gif("a.gif", "做什么动作", 7), "gif-analysis");
        assert.equal(await visionModule.see_gif("a.gif", { prompt: "对象传参", frames: 4 }), "gif-analysis");
        assert.equal(await visionModule.seeGif({ prompt: "兼容前置", frames: 6 }, "a.gif"), "gif-analysis");

        assert.deepEqual(calls, [
            { method: "vision.see_gif", args: [{}, "a.gif"] },
            { method: "vision.see_gif", args: [{ prompt: "做什么动作" }, "a.gif"] },
            { method: "vision.see_gif", args: [{ prompt: "做什么动作", frames: 7 }, "a.gif"] },
            { method: "vision.see_gif", args: [{ prompt: "对象传参", frames: 4 }, "a.gif"] },
            { method: "vision.see_gif", args: [{ prompt: "兼容前置", frames: 6 }, "a.gif"] },
        ]);

        refreshModuleRegistryCache();
        const overview = loadApiTypeDefs("onebot");
        assert.match(overview, /- see_gif: .*首帧 \+ 中间平均 3 帧 \+ 末帧.*frames 默认 5/);
        const fullDocs = lookupFullDocs(getModuleRegistryCache(), ["vision.see_gif"]);
        assert.match(fullDocs, /### vision\.see_gif/);
        assert.match(fullDocs, /VisionSeeGifOptions/);
    });
});
