import type { Request, Response, Router } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import type { LLMLogStore } from "./llm-log-store.js";

function dateRange(req: Request, res: Response) {
    const from = typeof req.query.from === "string" ? Date.parse(req.query.from) : NaN;
    const to = typeof req.query.to === "string" ? Date.parse(req.query.to) : NaN;
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
        res.status(400).json({ error: "Expected valid ISO datetime range: from <= to" });
        return;
    }
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    return { from, to, name: day(from) + "_" + day(to) };
}

function csvCell(value: string | number | undefined) {
    const text = String(value ?? "");
    return /[,"\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

function* statsCSV(store: LLMLogStore, from: number, to: number) {
    yield "timestamp,caller,model,provider,temperature,maxTokens,promptTokens,completionTokens,cachedTokens,cacheCreationTokens,totalTokens,durationMs,error";
    for (const e of store.range(from, to)) {
        const u = e.response?.usage;
        yield "\n" + [e.timestamp, e.caller, e.model, e.provider, e.temperature, e.maxTokens,
            u?.promptTokens, u?.completionTokens, u?.cachedTokens, u?.cacheCreationTokens,
            u?.totalTokens, e.response?.durationMs, e.response?.error].map(csvCell).join(",");
    }
}

// Emit one file at a time. Never accumulate the uncompressed archive or all responses.
function* tarLogs(store: LLMLogStore, from: number, to: number) {
    for (const row of store.range(from, to)) {
        const entry = store.getByCallId(row.callId);
        if (!entry) continue;
        const body = Buffer.from(JSON.stringify(entry));
        const header = Buffer.alloc(512);
        const id = row.callId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
        header.write("llm-logs/" + id + ".json", 0, 100);
        header.write("0000600\0", 100, 8);
        header.write("0000000\0", 108, 8);
        header.write("0000000\0", 116, 8);
        header.write(body.length.toString(8).padStart(11, "0") + "\0", 124, 12);
        const mtime = Math.floor(Date.parse(row.timestamp) / 1000);
        header.write(mtime.toString(8).padStart(11, "0") + "\0", 136, 12);
        header.fill(32, 148, 156);
        header[156] = 0x30;
        const checksum = header.reduce((sum, byte) => sum + byte, 0);
        header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
        yield header;
        yield body;
        if (body.length % 512) yield Buffer.alloc(512 - body.length % 512);
    }
    yield Buffer.alloc(1024);
}

function* fullPage(store: LLMLogStore, page: ReturnType<LLMLogStore["getPage"]>) {
    yield '{"logs":[';
    let first = true;
    for (const row of page.logs) {
        const entry = store.getByCallId(row.callId);
        if (!entry) continue;
        if (!first) yield ",";
        yield JSON.stringify(entry);
        first = false;
    }
    yield '],"total":' + page.total + ',"hasMore":' + page.hasMore + '}';
}

export function registerLLMLogRoutes(router: Router, store?: LLMLogStore) {
    if (!store) {
        router.use("/llm-logs", (_req, res) => { res.status(503).json({ error: "LLM log storage unavailable" }); });
        return;
    }

    router.get("/llm-logs", async (req, res) => {
        const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit), 10) || 30));
        const offset = Math.max(0, parseInt(String(req.query.offset), 10) || 0);
        const page = store.getPage(offset, limit);
        res.setHeader("Cache-Control", "no-store");
        if (req.query.summary === "1") {
            res.json(page);
            return;
        }
        // Preserve the original paginated API for existing consumers.
        res.type("json");
        await pipeline(Readable.from(fullPage(store, page)), res);
    });

    router.get("/llm-logs/export/stats", async (req, res) => {
        const range = dateRange(req, res);
        if (!range) return;
        res.attachment("llm-stats-" + range.name + ".csv").type("text/csv; charset=utf-8");
        await pipeline(Readable.from(statsCSV(store, range.from, range.to)), res);
    });

    router.get("/llm-logs/export/full", async (req, res) => {
        const range = dateRange(req, res);
        if (!range) return;
        res.attachment("llm-logs-" + range.name + ".tar.gz").type("application/gzip");
        await pipeline(Readable.from(tarLogs(store, range.from, range.to)), createGzip(), res);
    });

    router.get("/llm-logs/:callId", (req, res) => {
        const entry = store.getByCallId(req.params.callId);
        res.setHeader("Cache-Control", "no-store");
        if (!entry) {
            res.status(404).json({ error: "log not found" });
            return;
        }
        res.json(entry);
    });
}
