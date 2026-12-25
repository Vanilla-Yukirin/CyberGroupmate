import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { describeImage, describeImages } from "../src/core/vision-processor.js";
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
            const url = String(req.url ?? "");
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
            captured.push({ url, body });
            const out = JSON.stringify({
                choices: [{ message: { content: replyText } }],
                usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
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

describe("vision.sees joint multi-image analysis", () => {
    it("sends a single interleaved request with [图片1]/[图片2] anchors and preserves newlines", async () => {
        const mock = startMockOpenAIServer("[图片1] 紫发垂耳少女\n[图片2] 蓝发人类少女\n结论：并非同一角色");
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
            const result = await describeImages(
                [
                    { buffer: Buffer.from("img-a"), mimeType: "image/png", displayPath: "tmp/target.png" },
                    { buffer: Buffer.from("img-b"), mimeType: "image/jpeg", displayPath: "tmp/candidate.jpg" },
                ],
                [cfg],
                "对比 [图片1] 和 [图片2] 是否为同一角色",
            );

            assert.equal(mock.captured.length, 1, "describeImages must send exactly 1 joint request");
            assert.equal(typeof result, "string");
            assert.equal(result, "[图片1] 紫发垂耳少女\n[图片2] 蓝发人类少女\n结论：并非同一角色");

            const parts = mock.captured[0].body.messages[0].content;
            assert.equal(parts.length, 5);
            assert.equal(parts[0].type, "text");
            assert.match(parts[0].text, /\[图片1\] 至 \[图片2\]/);
            assert.match(parts[0].text, /对比 \[图片1\] 和 \[图片2\] 是否为同一角色/);
            assert.deepEqual(
                parts.slice(1).map((p: any) => (p.type === "text" ? `text:${p.text}` : `img:${p.image_url.url}`)),
                [
                    "text:[图片1: tmp/target.png]",
                    `img:data:image/png;base64,${Buffer.from("img-a").toString("base64")}`,
                    "text:[图片2: tmp/candidate.jpg]",
                    `img:data:image/jpeg;base64,${Buffer.from("img-b").toString("base64")}`,
                ],
            );

            // Contrast: describeImage runs independently per image (N separate requests -> string[])
            const perImage = await Promise.all([
                describeImage(Buffer.from("img-a"), "image/png", [cfg]),
                describeImage(Buffer.from("img-b"), "image/jpeg", [cfg]),
            ]);
            assert.equal(mock.captured.length, 3, "two describeImage calls must send 2 separate requests");
            assert.equal(perImage.length, 2);
            assert.doesNotMatch(perImage[0], /\n/, "default describeImage collapses newlines for inline placeholders");
        } finally {
            await mock.close();
        }
    });

    it("handles empty input rejection and single-image / default-prompt describeImages", async () => {
        const mock = startMockOpenAIServer("line1\nline2");
        const baseUrl = await mock.listen();
        const cfg: LLMConfig = {
            provider: "openai",
            baseUrl,
            apiKey: "test",
            model: "vision-test",
            temperature: 0,
            maxTokens: 128,
            vision: true,
            chatRequestMode: "non_stream",
        };

        try {
            await assert.rejects(() => describeImages([], [cfg]), /至少需要传入一张图片/);

            const out = await describeImages(
                [{ buffer: Buffer.from("only-one"), mimeType: "image/png" }],
                [cfg],
            );
            assert.equal(out, "line1\nline2");
            assert.equal(mock.captured.length, 1);
            const parts = mock.captured[0].body.messages[0].content;
            assert.equal(parts[1].text, "[图片1]");
        } finally {
            await mock.close();
        }
    });

    it("forwards visionModule.see and visionModule.sees arguments accurately and rejects empty paths", async () => {
        const calls: Array<{ method: string; args?: unknown[] }> = [];
        setVisionCallbacks({
            callHost: async (method, args) => {
                calls.push({ method, args });
                return method === "vision.sees" ? "joint-answer" : ["desc-1", "desc-2"];
            },
        });

        await assert.rejects(() => visionModule.see(), /vision\.see\(\) 至少需要传入一个图片路径/);
        await assert.rejects(() => visionModule.sees(), /vision\.sees\(\) 至少需要传入一个图片路径/);
        await assert.rejects(() => visionModule.sees({ prompt: "对比" }), /vision\.sees\(\) 至少需要传入一个图片路径/);

        const seeRes = await visionModule.see("a.png", "b.png");
        assert.deepEqual(seeRes, ["desc-1", "desc-2"]);
        const seesRes1 = await visionModule.sees("a.png", "b.png");
        assert.equal(seesRes1, "joint-answer");
        const seesRes2 = await visionModule.sees({ prompt: "对比 [图片1] 和 [图片2]" }, "a.png", "b.png");
        assert.equal(seesRes2, "joint-answer");

        assert.deepEqual(calls, [
            { method: "vision.see", args: ["a.png", "b.png"] },
            { method: "vision.sees", args: ["a.png", "b.png"] },
            { method: "vision.sees", args: [{ prompt: "对比 [图片1] 和 [图片2]" }, "a.png", "b.png"] },
        ]);
    });

    it("publishes clear see vs sees briefs in executor API overview and lookupFullDocs", () => {
        refreshModuleRegistryCache();
        const overview = loadApiTypeDefs("onebot");
        assert.match(overview, /## vision/);
        assert.match(overview, /- see: .*逐图独立.*Promise<string\[\]>/);
        assert.match(overview, /- sees: .*多图同屏.*\[图片1\].*Promise<string>/);

        const fullDocs = lookupFullDocs(getModuleRegistryCache(), ["vision.sees"]);
        assert.match(fullDocs, /### vision\.sees/);
        assert.match(fullDocs, /\[图片1\]/);
        assert.match(fullDocs, /sees\(options: VisionSeeOptions, \.\.\.imagePaths: string\[\]\): Promise<string>/);
    });
});
