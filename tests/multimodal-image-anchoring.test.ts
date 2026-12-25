import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { formatMessages, type RawMessage } from "../src/core/message-enricher.js";
import type { ImagePart } from "../src/core/llm/types.js";
import { callOpenAI } from "../src/core/llm/openai.js";
import { callOpenAIResponses } from "../src/core/llm/openai-responses.js";

describe("multimodal image anchoring & OG cover suppression", () => {
    it("omits OG imageBase64 when imageDescription is present and attaches per-image labels to user photos", () => {
        const imageParts: ImagePart[] = [];
        const rows: RawMessage[] = [
            {
                id: "940101",
                sender: "林川",
                userId: "onebot:930088",
                text: "看文档 http://example.org/docs",
                timestamp: "2026-12-25T10:00:00Z",
                ogPreviews: [
                    {
                        url: "http://example.org/docs",
                        title: "APEX-9 Docs",
                        imageDescription: "深蓝横幅 APEX-9 搜索文档封面",
                        imageBase64: "T0dfQkFOTkVS",
                        imageMimeType: "image/png",
                    },
                ],
            },
            {
                id: "940201",
                sender: "阿哲",
                userId: "onebot:930099",
                text: "[📷 图片]",
                timestamp: "2026-12-25T10:35:00Z",
                processedMedia: [{ index: 0, base64Data: "TU9NRQ==", mimeType: "image/png", filePath: "Downloads/photos/a.png" }],
            },
            {
                id: "940202",
                sender: "小满",
                userId: "onebot:930001",
                text: "[📷 图片]",
                timestamp: "2026-12-25T10:36:00Z",
                processedMedia: [{ index: 0, base64Data: "U1RBR0U=", mimeType: "image/png", filePath: "Downloads/photos/b.png" }],
            },
            {
                id: "940203",
                sender: "小满",
                userId: "onebot:930001",
                text: "[📷 图片]",
                timestamp: "2026-12-25T10:37:00Z",
                processedMedia: [{ index: 0, base64Data: "Q0hBUkE=", mimeType: "image/png", filePath: "Downloads/photos/c.png" }],
            },
        ];

        const formatted = formatMessages(rows, imageParts, { omitAge: true });
        assert.equal(imageParts.length, 3, "OG imageBase64 must not enter imageParts when imageDescription exists");
        assert.match(formatted, /封面: 深蓝横幅 APEX-9 搜索文档封面/);
        assert.doesNotMatch(formatted, /封面图\d/);

        assert.match(imageParts[0].label ?? "", /图片1.*msgId:940201.*阿哲.*Downloads\/photos\/a\.png/);
        assert.match(imageParts[1].label ?? "", /图片2.*msgId:940202.*小满.*Downloads\/photos\/b\.png/);
        assert.match(imageParts[2].label ?? "", /图片3.*msgId:940203.*小满.*Downloads\/photos\/c\.png/);
    });

    it("falls back to labeled OG cover image when imageDescription is absent", () => {
        const imageParts: ImagePart[] = [];
        const formatted = formatMessages(
            [
                {
                    id: "940101",
                    sender: "林川",
                    text: "http://example.org",
                    timestamp: "2026-12-25T10:00:00Z",
                    ogPreviews: [{ url: "http://example.org", imageBase64: "T0dfQkFOTkVS", imageMimeType: "image/png" }],
                },
            ],
            imageParts,
            { omitAge: true },
        );
        assert.equal(imageParts.length, 1);
        assert.match(formatted, /\[🖼 封面图1\]/);
        assert.match(imageParts[0].label ?? "", /封面图1.*msgId:940101.*非用户发送的原图/);
    });

    it("interleaves image labels before each image block in OpenAI Chat Completions and Responses APIs", async () => {
        const captured: Array<{ url: string; body: any }> = [];
        const server = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", (c) => chunks.push(c));
            req.on("end", () => {
                const url = String(req.url ?? "");
                const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
                captured.push({ url, body });
                if (url.endsWith("/chat/completions")) {
                    const out = JSON.stringify({
                        choices: [{ message: { content: "ok" } }],
                        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
                    });
                    res.writeHead(200, { "Content-Type": "application/json" });
                    res.end(out);
                    return;
                }
                const out = JSON.stringify({
                    id: "resp_1",
                    object: "response",
                    status: "completed",
                    output: [{ id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
                    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
                });
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(out);
            });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const baseUrl = `http://127.0.0.1:${port}/v1`;

        try {
            const msgs = [
                {
                    role: "user" as const,
                    content: "主文本",
                    imageParts: [
                        { url: "data:image/png;base64,AAA=", label: "[图片1 — msgId:101]" },
                        { url: "data:image/png;base64,BBB=", label: "[图片2 — msgId:102]" },
                    ],
                },
            ];
            await callOpenAI(
                msgs,
                { provider: "openai", baseUrl, apiKey: "test", model: "step-5", chatRequestMode: "non_stream" } as any,
                "step-5",
                0.2,
                64,
            );
            await callOpenAIResponses(
                msgs,
                { provider: "openai_responses", baseUrl, apiKey: "test", model: "deepseek-v4.1-flash", responsesRequestMode: "non_stream" } as any,
                "deepseek-v4.1-flash",
                0.2,
                64,
            );
            // Unlabeled backward compatibility check
            await callOpenAI(
                [{ role: "user", content: "无标签", imageParts: [{ url: "data:image/png;base64,CCC=" }] }],
                { provider: "openai", baseUrl, apiKey: "test", model: "step-5", chatRequestMode: "non_stream" } as any,
                "step-5",
                0.2,
                64,
            );

            assert.equal(captured.length, 3);
            const chatParts = captured[0].body.messages[0].content;
            assert.deepEqual(
                chatParts.map((p: any) => p.type === "text" ? `text:${p.text}` : `img:${p.image_url.url}`),
                [
                    "text:主文本",
                    "text:[图片1 — msgId:101]",
                    "img:data:image/png;base64,AAA=",
                    "text:[图片2 — msgId:102]",
                    "img:data:image/png;base64,BBB=",
                ],
            );

            const respParts = captured[1].body.input[0].content;
            assert.deepEqual(
                respParts.map((p: any) => p.type === "input_text" ? `text:${p.text}` : `img:${p.image_url}`),
                [
                    "text:主文本",
                    "text:[图片1 — msgId:101]",
                    "img:data:image/png;base64,AAA=",
                    "text:[图片2 — msgId:102]",
                    "img:data:image/png;base64,BBB=",
                ],
            );

            const unlabeledParts = captured[2].body.messages[0].content;
            assert.equal(unlabeledParts.length, 2);
            assert.equal(unlabeledParts[0].type, "text");
            assert.equal(unlabeledParts[1].type, "image_url");
        } finally {
            server.close();
        }
    });
});
