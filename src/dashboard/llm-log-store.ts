import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import type { LLMCallEvent, LLMResponseEvent, LLMRetryEvent } from "../core/llm.js";

type Message = LLMCallEvent["messageSummaries"][number];
type PackedMessage = Omit<Message, "imageUrls"> & { imageUrls?: (string | { sha256: string })[] };
type RequestBody = { messageSummaries: PackedMessage[]; contextManifest?: LLMCallEvent["contextManifest"] };
export type LLMLogEntry = Omit<LLMCallEvent, "extraBody" | "customHeaders"> & {
    response: LLMResponseEvent | null;
    retries: LLMRetryEvent[];
};

// Only these fields can enter the index, WebSocket replay and list pages.
// In particular, never serialize the provider headers or custom request body.
export function summarizeCall(data: LLMCallEvent) {
    const { callId, timestamp, model, caller, provider, temperature, maxTokens, profileName } = data;
    return {
        callId, timestamp, model, caller, provider, temperature, maxTokens, profileName,
        messageCount: data.messageSummaries.length,
        hasImages: data.messageSummaries.some(m => m.imageCount > 0),
        engineId: data.contextManifest?.engineId,
        sectionCount: data.contextManifest?.sections?.length ?? 0,
    };
}

export function summarizeResponse(r: LLMResponseEvent) {
    const { callId, timestamp, caller, usage, durationMs, contentLength, error, reasoning } = r;
    return {
        callId, timestamp, caller, usage, durationMs, contentLength,
        error: error?.slice(0, 2048),
        reasoning: reasoning && { visibility: reasoning.visibility, tokenCount: reasoning.tokenCount },
    };
}

type IndexRow = {
    seq: number;
    meta: string;
    result: string | null;
    retries: string;
};

function readSummary(row: IndexRow) {
    return {
        ...JSON.parse(row.meta) as ReturnType<typeof summarizeCall>,
        response: row.result ? JSON.parse(row.result) as ReturnType<typeof summarizeResponse> : null,
        retries: JSON.parse(row.retries) as LLMRetryEvent[],
    };
}

function pack(value: unknown) {
    return gzipSync(JSON.stringify(value), { level: 1 });
}

function unpack<T>(value: Buffer): T {
    return JSON.parse(gunzipSync(value).toString("utf8")) as T;
}

function usageTotal(usage: LLMResponseEvent["usage"], provider: string) {
    if (!usage) return 0;
    const raw = usage.totalTokens ?? ((usage.promptTokens ?? 0) + (usage.completionTokens ?? 0));
    return raw + (provider === "anthropic" ? (usage.cachedTokens ?? 0) + (usage.cacheCreationTokens ?? 0) : 0);
}

/** One writer per Dashboard. Large compressed payloads live outside the list index. */
export class LLMLogStore {
    private readonly db: Database.Database;
    private readonly limit: number;

    constructor(path: string, maxEntries = 10_000) {
        if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) throw new Error("Invalid LLM log retention");
        this.limit = maxEntries;
        if (path !== ":memory:") {
            mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
            closeSync(openSync(path, "a", 0o600));
        }
        const db = this.db = new Database(path, { timeout: 500 });
        try {
            db.pragma("journal_mode = WAL");
            db.pragma("foreign_keys = ON");
            db.pragma("cache_size = -8192");
            db.pragma("journal_size_limit = 16777216");
            db.exec(`
                CREATE TABLE IF NOT EXISTS calls (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT UNIQUE NOT NULL,
                    started INTEGER NOT NULL, meta TEXT NOT NULL, result TEXT,
                    retries TEXT NOT NULL DEFAULT '[]', failed INTEGER NOT NULL DEFAULT 0,
                    tokens INTEGER NOT NULL DEFAULT 0, cached INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS calls_started ON calls(started);
                CREATE TABLE IF NOT EXISTS details (
                    seq INTEGER PRIMARY KEY REFERENCES calls ON DELETE CASCADE,
                    request BLOB NOT NULL, response BLOB
                );
                CREATE TABLE IF NOT EXISTS images (digest TEXT PRIMARY KEY, data BLOB NOT NULL);
                CREATE TABLE IF NOT EXISTS call_images (
                    seq INTEGER NOT NULL REFERENCES calls ON DELETE CASCADE,
                    digest TEXT NOT NULL REFERENCES images,
                    PRIMARY KEY (seq, digest)
                );
                CREATE INDEX IF NOT EXISTS image_refs ON call_images(digest);
                CREATE TRIGGER IF NOT EXISTS drop_unused_image AFTER DELETE ON call_images
                WHEN NOT EXISTS (SELECT 1 FROM call_images WHERE digest = OLD.digest)
                BEGIN DELETE FROM images WHERE digest = OLD.digest; END;
            `);
            // A restarted process cannot complete or cancel its predecessor's calls.
            db.prepare(`UPDATE calls SET failed=1, result=json_object(
                'callId', call_id, 'caller', json_extract(meta,'$.caller'),
                'timestamp', json_extract(meta,'$.timestamp'), 'durationMs',0,
                'contentLength',0, 'error','interrupted_by_restart')
                WHERE result IS NULL`).run();
        } catch (err) {
            db.close();
            throw err;
        }
    }

    close() { this.db.close(); }

    private saveImage(seq: number, url: string) {
        if (!url.startsWith("data:")) return url;
        const sha256 = createHash("sha256").update(url).digest("hex");
        if (!this.db.prepare("SELECT 1 FROM images WHERE digest=?").get(sha256)) {
            this.db.prepare("INSERT INTO images VALUES (?,?)").run(sha256, gzipSync(url, { level: 1 }));
        }
        this.db.prepare("INSERT OR IGNORE INTO call_images VALUES (?,?)").run(seq, sha256);
        return { sha256 };
    }

    addCall(data: LLMCallEvent) {
        this.db.transaction(() => {
            const row = this.db.prepare("INSERT INTO calls(call_id,started,meta) VALUES (?,?,?)")
                .run(data.callId, Date.parse(data.timestamp), JSON.stringify(summarizeCall(data)));
            const seq = Number(row.lastInsertRowid);
            const request: RequestBody = {
                messageSummaries: data.messageSummaries.map(({ imageUrls, ...m }) => ({
                    ...m, imageUrls: imageUrls?.map(url => this.saveImage(seq, url)),
                })),
                contextManifest: data.contextManifest,
            };
            this.db.prepare("INSERT INTO details(seq,request) VALUES (?,?)").run(seq, pack(request));
            // Keep the newest N plus any older requests still running. Prune only
            // at insert time, after recording references shared with older calls.
            if (this.limit > 0) {
                this.db.prepare(`DELETE FROM calls WHERE result IS NOT NULL AND seq <=
                    (SELECT seq FROM calls ORDER BY seq DESC LIMIT 1 OFFSET ?)`).run(this.limit);
            }
        })();
    }

    addResponse(data: LLMResponseEvent) {
        this.db.transaction(() => {
            const row = this.db.prepare("SELECT seq, json_extract(meta,'$.provider') AS provider FROM calls WHERE call_id=?")
                .get(data.callId) as { seq: number; provider: string } | undefined;
            if (!row) return;
            this.db.prepare("UPDATE calls SET result=?, failed=?, tokens=?, cached=? WHERE seq=?")
                .run(JSON.stringify(summarizeResponse(data)), Number(!!data.error),
                    usageTotal(data.usage, row.provider), data.usage?.cachedTokens ?? 0, row.seq);
            this.db.prepare("UPDATE details SET response=? WHERE seq=?").run(pack(data), row.seq);
        })();
    }

    addRetry(data: LLMRetryEvent) {
        this.db.prepare("UPDATE calls SET retries=json_insert(retries,'$[#]',json(?)) WHERE call_id=?")
            .run(JSON.stringify(data), data.callId);
    }

    getPage(offset: number, limit: number) {
        const rows = this.db.prepare<[number, number], IndexRow>(
            "SELECT seq,meta,result,retries FROM calls ORDER BY seq DESC LIMIT ? OFFSET ?"
        ).all(limit, offset);
        const total = this.size;
        return { logs: rows.map(readSummary), total, hasMore: offset + rows.length < total };
    }

    getByCallId(id: string): LLMLogEntry | undefined {
        const row = this.db.prepare<[string], IndexRow & { request: Buffer; response: Buffer | null }>(
            "SELECT * FROM calls JOIN details USING(seq) WHERE call_id=?"
        ).get(id);
        if (!row) return;
        const request = unpack<RequestBody>(row.request);
        const image = this.db.prepare<[string], {data: Buffer}>("SELECT data FROM images WHERE digest=?");
        const messageSummaries = request.messageSummaries.map(({ imageUrls, ...m }) => ({
            ...m, imageUrls: imageUrls?.map(url => {
                if (typeof url === "string") return url;
                const img = image.get(url.sha256);
                if (!img) throw new Error("Missing LLM image");
                return gunzipSync(img.data).toString("utf8");
            }),
        }));
        const meta = JSON.parse(row.meta);
        return {
            ...meta, messageSummaries, contextManifest: request.contextManifest,
            response: row.response ? unpack<LLMResponseEvent>(row.response) :
                row.result ? { ...JSON.parse(row.result), contentPreview: "" } : null,
            retries: JSON.parse(row.retries),
        };
    }

    get size() {
        return this.db.prepare<[], { n: number }>("SELECT count(*) AS n FROM calls").get()!.n;
    }

    getStats() {
        return this.db.prepare(`SELECT count(*) AS total, count(result)-total(failed) AS success,
            total(failed) AS error, total(tokens) AS totalTokens, total(cached) AS totalCachedTokens
            FROM calls`).get();
    }

    // Never hold a live SQLite iterator while the HTTP client is applying backpressure.
    *range(from: number, to: number) {
        const statement = this.db.prepare<[number, number, number], IndexRow>(`
            SELECT seq,meta,result,retries FROM calls
            WHERE seq < ? AND started BETWEEN ? AND ? ORDER BY seq DESC LIMIT 64`);
        let before = Number.MAX_SAFE_INTEGER;
        while (true) {
            const rows = statement.all(before, from, to);
            if (!rows.length) return;
            for (const row of rows) yield readSummary(row);
            before = rows[rows.length - 1].seq;
        }
    }
}
