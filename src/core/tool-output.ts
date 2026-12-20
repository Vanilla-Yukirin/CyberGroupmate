/**
 * Bound the representation shown to a model, never the value returned to JS.
 * The host, PTY and worker share a private store outside the tool workspace.
 */
import { createHash, randomBytes } from "node:crypto";
import {
    closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync,
    readdirSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Use UTF-8 bytes as a conservative upper bound on tokens for text previews.
// No tokenizer, string-keyed token cache or whole-result stringify on this path.
export const AUTO_BUDGET = 1024;
export const TOOL_BUDGET = 8192;
export const TURN_BUDGET = 16384;
export const SHELL_BYTES = 64 * 1024;
const FILE_BYTES = 64 * 1024 * 1024;
const STORE_BYTES = 512 * 1024 * 1024;
const STORE_ENTRIES = 2048;
const TTL_MS = 7 * 86400_000;
const ROOT = join(tmpdir(), `cybergroupmate-outputs-${process.getuid?.() ?? "local"}-${digest(fileURLToPath(import.meta.url), "").slice(0, 16)}`);
const CHUNK = 16 * 1024;
const noFollow = constants.O_NOFOLLOW ?? 0;
const idPattern = /^out_[a-f0-9]{32}$/;

function digest(owner: string, id: string): string {
    return createHash("sha256").update(owner).update("\0").update(id).digest("hex");
}

function integer(n: number, min: number, max: number): number {
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error("Invalid output window");
    return n;
}

function utf8Prefix(buf: Buffer, limit: number): string {
    let end = Math.min(limit, buf.length);
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    return buf.toString("utf8", 0, end);
}

function utf8Tail(buf: Buffer, limit: number): string {
    let start = Math.max(0, buf.length - limit);
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
    return buf.toString("utf8", start);
}

// Apply to BOTH ends: a tail can start inside an encoded attachment.
function visible(text: string): string {
    return text.replace(/(?:data:[\w.+/-]+(?:;[\w=-]+)*;base64,|base64:\/\/)[A-Za-z0-9+/=_-]*/gi, "[inline media omitted]")
        .replace(/[A-Za-z0-9+/_=-]{128,}/g, "[long encoded segment omitted]")
        .replace(/(?:<\/think(?:_[a-z0-9-]{1,64})?>\s*){4,}/gi, "[repeated thinking markers omitted]");
}

/** Bound persisted history too, including legacy tool observations without a handle. */
export function compactOutput(text: string, budget = AUTO_BUDGET): string {
    if (text.length <= budget && Buffer.byteLength(text) <= budget) {
        return utf8Prefix(Buffer.from(visible(text)), budget);
    }
    const first = Buffer.from(text.slice(0, budget));
    const last = Buffer.from(text.slice(-budget));
    const preview = visible(utf8Prefix(first, Math.floor(budget * 0.65))) + "\n[… shortened …]\n"
        + visible(utf8Tail(last, Math.floor(budget * 0.3)));
    return utf8Prefix(Buffer.from(preview), budget);
}

export interface OutputOptions {
    root?: string;
    maxFileBytes?: number;
    maxStoreBytes?: number;
}

interface ReadOptions { offset?: number; limit?: number }
interface SearchOptions { keyword: string; offset?: number; limit?: number }

export class ToolOutputs {
    private readonly root: string;
    readonly fileLimit: number;
    private readonly storeLimit: number;

    constructor(private readonly owner: string, options: OutputOptions = {}, private readonly backgroundOwner?: string) {
        this.root = options.root ?? ROOT;
        this.fileLimit = options.maxFileBytes ?? FILE_BYTES;
        this.storeLimit = options.maxStoreBytes ?? STORE_BYTES;
    }

    // Only these two functions enter the VM. Neither takes a filesystem path.
    api(isActive: () => boolean) {
        const current = () => {
            if (!isActive()) throw new Error("Output session closed");
            return this;
        };
        return Object.freeze({
            read: (id: string, options?: ReadOptions) => current().read(id, options),
            search: (id: string, options: SearchOptions) => current().search(id, options),
        });
    }

    capture(budget = TOOL_BUDGET, tailOnly = false): OutputCapture {
        return new OutputCapture(this, budget, tailOnly);
    }

    preview(text: string, budget = TOOL_BUDGET): string {
        const output = this.capture(budget);
        output.push(text);
        return output.finish();
    }

    private checkDirectory(): void {
        const info = lstatSync(this.root);
        if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077)))) {
            throw new Error("Output directory is not private");
        }
    }

    /** Sweep only owned store entries. Never evict recent references to make a write succeed. */
    private remaining(ownPart: string): number {
        let free = this.storeLimit;
        let entries = 0;
        const cutoff = Date.now() - TTL_MS;
        for (const name of readdirSync(this.root)) {
            if (!/^[a-f0-9]{64}\.(txt|part)$/.test(name)) continue;
            const path = join(this.root, name);
            if (path === ownPart) continue;
            try {
                const st = lstatSync(path);
                if (!st.isFile()) continue;
                if (st.mtimeMs < cutoff) unlinkSync(path);
                else {
                    // Reserve room for active writers in other workers, even before their first write.
                    free -= name.endsWith(".part") ? this.fileLimit : st.size;
                    entries++;
                }
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
            }
        }
        return entries < STORE_ENTRIES ? free : 0;
    }

    openSpill() {
        mkdirSync(this.root, { recursive: true, mode: 0o700 });
        this.checkDirectory();
        const id = "out_" + randomBytes(16).toString("hex");
        const path = join(this.root, digest(this.owner, id));
        const fd = openSync(path + ".part", "wx", 0o600);
        try {
            const available = Math.min(this.fileLimit, this.remaining(path + ".part"));
            if (available <= 0) throw new Error("Output quota exhausted");
            return { id, fd, path, available };
        } catch (err) {
            closeSync(fd);
            unlinkSync(path + ".part");
            throw err;
        }
    }

    private access<T>(id: string, run: (fd: number, size: number) => T): T {
        if (typeof id !== "string" || !idPattern.test(id)) throw new Error("Invalid output ID");
        for (const owner of [this.owner, this.backgroundOwner]) {
            if (!owner) continue;
            let fd: number;
            try {
                this.checkDirectory();
                fd = openSync(join(this.root, digest(owner, id) + ".txt"), constants.O_RDONLY | noFollow);
            } catch { continue; }
            try {
                const st = fstatSync(fd);
                if (st.isFile() && st.mtimeMs >= Date.now() - TTL_MS) return run(fd, st.size);
            } finally { closeSync(fd); }
        }
        throw new Error("Output unavailable in this session or expired");
    }

    read(id: string, { offset = 0, limit = 4096 }: ReadOptions = {}) {
        return this.access(id, (fd, size) => {
            integer(offset, 0, size);
            integer(limit, 4, 50 * 1024);
            const buf = Buffer.allocUnsafe(limit + 1);
            const n = readSync(fd, buf, 0, buf.length, offset);
            if (n && (buf[0] & 0xc0) === 0x80) throw new Error("Offset must be a UTF-8 boundary");
            const text = utf8Prefix(buf.subarray(0, n), limit);
            const next = offset + Buffer.byteLength(text);
            return { text, offset, bytes: size, nextOffset: next < size ? next : null };
        });
    }

    search(id: string, { keyword, offset = 0, limit = 10 }: SearchOptions) {
        if (typeof keyword !== "string" || !keyword || Buffer.byteLength(keyword) > 512) throw new Error("Invalid keyword");
        const needle = Buffer.from(keyword);
        return this.access(id, (fd, size) => {
            integer(offset, 0, size);
            integer(limit, 1, 20);
            const matches: { offset: number; excerpt: string }[] = [];
            // Include lookahead for matches and UTF-8 excerpts spanning a chunk boundary.
            const buf = Buffer.allocUnsafe(CHUNK + needle.length + 161);
            let pos = offset;
            while (pos < size) {
                const n = readSync(fd, buf, 0, buf.length, pos);
                if (!n) break;
                const data = buf.subarray(0, n);
                let start = 0;
                let index: number;
                while ((index = data.indexOf(needle, start)) >= 0 && index < CHUNK) {
                    const at = pos + index;
                    matches.push({ offset: at, excerpt: utf8Prefix(data.subarray(index), needle.length + 160) });
                    start = index + needle.length;
                    if (matches.length === limit) return { matches, nextOffset: at + needle.length };
                }
                pos += Math.max(CHUNK, start);
            }
            return { matches, nextOffset: null };
        });
    }
}

/** UTF-8 stream with a bounded preview, spilling the prefix as soon as it overflows. */
export class OutputCapture {
    private head: Buffer = Buffer.alloc(0);
    private tail: Buffer = Buffer.alloc(0);
    private bytes = 0;
    private spill?: ReturnType<ToolOutputs["openSpill"]>;
    private failed = false;
    private closed = false;
    private pending = "";
    constructor(private readonly store: ToolOutputs, private readonly budget: number, private readonly tailOnly: boolean) {}

    get hasData(): boolean { return this.bytes > 0 || this.pending.length > 0; }

    push(text: string): void {
        if (this.closed) return;
        // Coalesce many small console writes instead of copying the preview for every line.
        if (this.pending.length + text.length < CHUNK) {
            this.pending += text;
            return;
        }
        this.flush();
        for (let i = 0; i < text.length;) {
            let end = Math.min(i + CHUNK, text.length);
            if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
            this.append(Buffer.from(text.slice(i, end)));
            i = end;
        }
    }

    private flush(): void {
        if (this.pending) this.append(Buffer.from(this.pending));
        this.pending = "";
    }

    private append(chunk: Buffer): void {
        this.bytes += chunk.length;
        if (this.bytes <= this.budget) {
            this.head = Buffer.concat([this.head, chunk]);
            return;
        }
        if (this.bytes > this.store.fileLimit) this.discard();
        if (!this.failed) {
            try {
                if (!this.spill) {
                    this.spill = this.store.openSpill();
                    this.write(this.head);
                }
                this.write(chunk);
            } catch { this.discard(); }
        }
        const previous = this.tail.length ? this.tail : this.head;
        const merged = Buffer.concat([previous, chunk]);
        this.tail = Buffer.from(merged.subarray(-this.budget));
        if (this.head.length < this.budget) this.head = Buffer.from(merged.subarray(0, this.budget));
    }

    private write(buf: Buffer): void {
        const spill = this.spill!;
        if (this.bytes > spill.available || (buf.length && writeSync(spill.fd, buf) !== buf.length)) {
            throw new Error("Incomplete spill");
        }
    }

    discard(): void {
        this.failed = true;
        if (!this.spill) return;
        try { closeSync(this.spill.fd); } catch { /* best effort */ }
        try { unlinkSync(this.spill.path + ".part"); } catch { /* stale partials expire */ }
        this.spill = undefined;
    }

    finish(limit = this.budget): string {
        const budget = Math.min(limit, this.budget);
        if (this.closed) throw new Error("Output already finalized");
        this.flush();
        this.closed = true;
        const raw = this.head.toString("utf8");
        if (this.bytes <= budget && visible(raw) === raw) return raw;
        // Even a small embedded data URL is represented by a retrievable reference.
        if (!this.spill && !this.failed) {
            try {
                this.spill = this.store.openSpill();
                this.write(this.head);
            } catch { this.discard(); }
        }
        let id: string | undefined;
        if (this.spill) {
            const spill = this.spill;
            this.spill = undefined;
            try {
                closeSync(spill.fd);
                renameSync(spill.path + ".part", spill.path + ".txt");
                id = spill.id;
            } catch {
                try { unlinkSync(spill.path + ".part"); } catch { /* stale partials expire */ }
            }
        }
        const ref = id ? `outputs.read("${id}") / outputs.search(id, {keyword:"..."})` : "full output unavailable";
        const footer = `\n[truncated · ${this.bytes} bytes · ${ref}]`;
        const space = Math.max(0, budget - Buffer.byteLength(footer) - 32);
        const first = this.tailOnly ? 0 : Math.floor(space / 2);
        const last = this.bytes <= budget ? "" : visible(utf8Tail(this.tail.length ? this.tail : this.head, space - first));
        const preview = this.bytes <= budget ? visible(raw)
            : (first ? visible(utf8Prefix(this.head, first)) + "\n[…]\n" : "") + last;
        return utf8Prefix(Buffer.from(preview), space + 16) + footer;
    }
}

/** Produce compact JSON incrementally. A single large string must not create a second
 * full JSON string before we decide whether to spill. Circular diagnostic values
 * and BigInt must not turn a successful tool call into a failed one. */
export function writeValues(out: OutputCapture, args: unknown[]): void {
    const active = new Set<object>();
    let pending = "";
    const emit = (part: string) => {
        if (part.length >= CHUNK) {
            if (pending) out.push(pending);
            pending = "";
            out.push(part);
            return;
        }
        pending += part;
        if (pending.length >= CHUNK) {
            out.push(pending);
            pending = "";
        }
    };
    const write = (value: unknown, depth: number) => {
        if (typeof value === "string") {
            if (!depth) {
                emit(value);
                return;
            }
            emit('"');
            for (let i = 0; i < value.length;) {
                let end = Math.min(i + CHUNK, value.length);
                if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1])) end--;
                emit(JSON.stringify(value.slice(i, end)).slice(1, -1));
                i = end;
            }
            emit('"');
        } else if (value && typeof value === "object") {
            if (depth > 128 || active.has(value)) {
                emit('"[Circular or too deep]"');
                return;
            }
            active.add(value);
            if (value instanceof Error) {
                write(value.stack ?? value.message, depth);
            } else if (value instanceof Date) {
                emit(JSON.stringify(value));
            } else if (Array.isArray(value)) {
                emit("[");
                for (let i = 0; i < value.length; i++) {
                    if (i) emit(",");
                    write(value[i], depth + 1);
                }
                emit("]");
            } else {
                let first = true;
                emit("{");
                for (const key in value) {
                    if (!Object.hasOwn(value, key)) continue;
                    const item = (value as Record<string, unknown>)[key];
                    if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
                    if (!first) emit(",");
                    first = false;
                    write(key, depth + 1);
                    emit(":");
                    write(item, depth + 1);
                }
                emit("}");
            }
            active.delete(value);
        } else {
            emit(typeof value === "bigint" ? JSON.stringify(String(value)) : JSON.stringify(value) ?? (depth ? "null" : String(value)));
        }
    };
    try {
        args.forEach((value, i) => {
            if (i) emit(" ");
            write(value, 0);
        });
    } catch {
        emit("[unprintable value]");
    }
    if (pending) out.push(pending);
}

/** A background PTY survives task completion. Its random handle is usable by
 * its wake task on the same sandbox only. Foreground handles remain task-local. */
export function sandboxOutputs(namespace: string, scopeId?: string): ToolOutputs {
    return new ToolOutputs(namespace + ":task:" + (scopeId ?? ""), {}, namespace + ":background");
}
