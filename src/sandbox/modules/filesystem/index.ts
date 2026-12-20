/**
 * modules/filesystem.ts — 沙箱文件系统模块
 *
 * 提供给 LLM 代码使用的文件操作 API。
 * 所有路径操作限定在 workspace/ 目录下（防目录穿越）。
 * 完全在 Worker 进程内本地执行，不经过 Host callHost。
 */

import {
    openSync, closeSync, readSync, realpathSync, fstatSync, constants,
    writeFileSync,
    appendFileSync,
    readdirSync,
    existsSync,
    unlinkSync,
    mkdirSync,
    statSync,
} from "node:fs";
import { join, resolve, relative } from "node:path";

interface ReadFileOptions {
    withLineNumbers?: boolean;
    startLine?: number;
    endLine?: number;
}

interface ReplaceOptions {
    all?: boolean;
}

interface PatchHunk {
    oldStart: number;
    oldLines: number;
    newLines: string[];
}

// ─── 安全路径解析 ───

/** workspace 根目录（Worker 进程 CWD 已被设置为 workspace/） */
const WORKSPACE_ROOT = resolve(process.cwd());

/** 单文件大小限制 (bytes) */
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB

/**
 * 解析并验证路径安全性。
 * 所有路径必须在 workspace/ 下。
 * 支持相对路径（相对于 workspace/）和绝对路径。
 * 
 * @throws 路径超出 workspace 范围时抛出错误
 */
function safePath(userPath: string): string {
    let resolved: string;
    if (userPath.startsWith("/")) {
        resolved = resolve(userPath);
    } else {
        // 相对路径基于 workspace/
        resolved = resolve(WORKSPACE_ROOT, userPath);
    }

    // 检查是否在 workspace/ 下
    const rel = relative(WORKSPACE_ROOT, resolved);
    if (rel.startsWith("..") || resolve(WORKSPACE_ROOT, rel) !== resolved) {
        throw new Error(
            `[fs 安全限制] 路径 "${userPath}" 超出 workspace 范围。所有文件操作必须在 workspace/ 目录下。`
        );
    }

    return resolved;
}

function checkSize(bytes: number, writing = false): void {
    if (bytes > MAX_FILE_SIZE) {
        const hint = writing
            ? "未写入。请缩小结果或分文件保存。"
            : "请用 fs.readLines(path, { offset: 1, limit: 100 }) 分页预览，或用 bash 流式筛选。";
        throw new Error(`[fs.size] ${bytes} bytes 超过单文件限制 ${MAX_FILE_SIZE} bytes (5 MiB)。${hint}`);
    }
}

/** Read and edit share a bounded snapshot. Never pass a truncated document to JS. */
function readText(file: string): string {
    const fd = openSync(safePath(realpathSync(file)), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) throw new Error("fs 只支持普通文件，请先用 fs.readdir 查看目录。");
        checkSize(stat.size);
        const data = Buffer.allocUnsafe(stat.size);
        for (let offset = 0; offset < data.length;) {
            const n = readSync(fd, data, offset, data.length - offset, null);
            if (!n) throw new Error("文件读取时已变化，请重新读取。");
            offset += n;
        }
        if (fstatSync(fd).size !== stat.size) throw new Error("文件读取时已变化，请重新读取。");
        return data.toString("utf8");
    } finally { closeSync(fd); }
}

function normalizeReadOptions(options?: ReadFileOptions): Required<ReadFileOptions> {
    const startLine = options?.startLine == null ? 1 : Math.trunc(options.startLine);
    const endLine = options?.endLine == null ? Number.MAX_SAFE_INTEGER : Math.trunc(options.endLine);
    if (!Number.isInteger(startLine) || startLine < 1) {
        throw new Error("startLine 必须是大于等于 1 的整数");
    }
    if (!Number.isInteger(endLine) || endLine < startLine) {
        throw new Error("endLine 必须是大于等于 startLine 的整数");
    }
    return {
        withLineNumbers: options?.withLineNumbers === true,
        startLine,
        endLine,
    };
}

function sliceLines(content: string, options?: ReadFileOptions): string {
    const normalized = normalizeReadOptions(options);
    const endsWithNewline = content.endsWith("\n");
    const lines = content.split("\n");
    const effectiveLines = endsWithNewline ? lines.slice(0, -1) : lines;
    const selected = effectiveLines.slice(normalized.startLine - 1, normalized.endLine);
    if (normalized.withLineNumbers) {
        return selected.map((line, index) => `${normalized.startLine + index}: ${line}`).join("\n");
    }
    return selected.join("\n");
}

function parseUnifiedPatch(diff: string): PatchHunk[] {
    const lines = diff.replace(/\r\n/g, "\n").split("\n");
    const hunks: PatchHunk[] = [];
    let index = 0;

    while (index < lines.length) {
        const line = lines[index];
        if (!line) {
            index++;
            continue;
        }
        const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (!match) {
            throw new Error(`无效 patch hunk 头: ${line}`);
        }

        const oldStart = Number(match[1]);
        const oldLines = Number(match[2] ?? "1");
        const newLines: string[] = [];
        index++;

        while (index < lines.length && !lines[index].startsWith("@@ ")) {
            const hunkLine = lines[index] ?? "";
            if (hunkLine.startsWith("+") || hunkLine.startsWith(" ")) {
                newLines.push(hunkLine.slice(1));
            } else if (hunkLine.startsWith("-")) {
                // 删除行由 oldLines 体现
            } else if (hunkLine === "\\ No newline at end of file") {
                // ignore
            } else if (hunkLine === "") {
                newLines.push("");
            } else {
                throw new Error(`无效 patch 内容: ${hunkLine}`);
            }
            index++;
        }

        hunks.push({ oldStart, oldLines, newLines });
    }

    return hunks;
}

function applyUnifiedPatch(original: string, diff: string): string {
    const endsWithNewline = original.endsWith("\n");
    const lines = original.split("\n");
    const bodyLines = endsWithNewline ? lines.slice(0, -1) : lines;
    const hunks = parseUnifiedPatch(diff);
    let offset = 0;

    for (const hunk of hunks) {
        const startIndex = hunk.oldStart - 1 + offset;
        if (startIndex < 0 || startIndex > bodyLines.length) {
            throw new Error(`patch 行号超出范围: ${hunk.oldStart}`);
        }
        bodyLines.splice(startIndex, hunk.oldLines, ...hunk.newLines);
        offset += hunk.newLines.length - hunk.oldLines;
    }

    const next = bodyLines.join("\n");
    return endsWithNewline ? `${next}\n` : next;
}

// ─── API 实现 ───

/**
 * Page a text file without decoding or splitting the entire file. fs.readFile
 * remains the programmatic API and never silently shortens a caller's input.
 */
export function readLines(path: string, { offset = 1, limit = 2000 }: { offset?: number; limit?: number } = {}) {
    if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 2000) {
        throw new Error("readLines: offset >= 1, limit 1..2000");
    }
    const file = safePath(realpathSync(safePath(path)));
    if (!statSync(file).isFile()) throw new Error("readLines requires a regular file");
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        const decoder = new TextDecoder("utf-8", { fatal: true });
        const buffer = Buffer.allocUnsafe(16 * 1024);
        const lines: string[] = [];
        let remaining = fstatSync(fd).size;
        let number = 1;
        let bytes = 0;
        let line = "";
        let unfinished = false;
        let more = false;
        const flush = () => {
            if (number >= offset) {
                if (lines.length >= limit) return false;
                const clean = line.replace(/\r$/, "");
                let text = clean;
                if (clean.length > 2000) {
                    text = clean.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, "") + "…[line truncated]";
                }
                const entry = `${number}: ${text}`;
                bytes += Buffer.byteLength(entry) + (lines.length ? 1 : 0);
                if (bytes > 50 * 1024) return false;
                lines.push(entry);
            }
            number++;
            line = "";
            unfinished = false;
            return true;
        };
        while (remaining > 0 && !more) {
            const n = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
            if (!n) break;
            remaining -= n;
            const chunk = decoder.decode(buffer.subarray(0, n), { stream: remaining > 0 });
            if (chunk.includes("\0")) throw new Error("readLines cannot read binary data");
            for (let start = 0; start < chunk.length;) {
                const newline = chunk.indexOf("\n", start);
                const end = newline < 0 ? chunk.length : newline;
                if (number >= offset && line.length < 2002) {
                    line += chunk.slice(start, Math.min(end, start + 2002 - line.length));
                }
                unfinished = true;
                if (newline < 0) break;
                if (!flush()) { more = true; break; }
                start = end + 1;
            }
        }
        if (!more && unfinished) more = !flush();
        return { text: lines.join("\n"), nextOffset: more ? number : null };
    } finally { closeSync(fd); }
}

export const filesystem = {
    readLines,

    /**
     * 读取文件内容
     */
    readFile(path: string, options?: ReadFileOptions): string {
        const resolved = safePath(path);
        if (!existsSync(resolved)) {
            throw new Error(`文件不存在: ${path}`);
        }
        const text = readText(resolved);
        return options ? sliceLines(text, options) : text;
    },

    /**
     * 写入文件（自动创建目录）
     */
    writeFile(path: string, content: string): void {
        const resolved = safePath(path);
        checkSize(Buffer.byteLength(content), true);
        const dir = resolve(resolved, "..");
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
        }
        writeFileSync(resolved, content, "utf-8");
    },

    /**
     * 以二进制模式写入文件（base64 → bytes）。
     * 用于保存 telegram.downloadMedia / downloadAsBuffer 返回的 data.buffer（base64 字符串）。
     * 不要用 writeFile() 写二进制数据，那样会把 base64 字符串当 UTF-8 文本存入，导致文件损坏。
     */
    writeFileBinary(path: string, base64: string): void {
        const resolved = safePath(path);
        checkSize(Buffer.byteLength(base64, "base64"), true);
        const buf = Buffer.from(base64, "base64");
        const dir = resolve(resolved, "..");
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
        }
        writeFileSync(resolved, buf);
    },

    /**
     * 追加写入文件
     */
    appendFile(path: string, content: string): void {
        const resolved = safePath(path);
        const dir = resolve(resolved, "..");
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
        }
        const current = existsSync(resolved) ? statSync(resolved).size : 0;
        checkSize(current + Buffer.byteLength(content), true);
        appendFileSync(resolved, content, "utf-8");
    },

    /**
     * 按字符串查找替换（类似 sed）
     */
    replace(path: string, search: string, replacement: string, options?: ReplaceOptions): { ok: true; count: number } {
        const resolved = safePath(path);
        if (!existsSync(resolved)) {
            throw new Error(`文件不存在: ${path}`);
        }
        if (!search) throw new Error("search 不能为空");
        const original = readText(resolved);
        let count = 0;
        for (let i = original.indexOf(search); i >= 0; i = original.indexOf(search, i + search.length)) {
            count++;
            if (!options?.all) break;
        }
        if (!count) throw new Error(`未找到要替换的内容: ${search.slice(0, 200)}`);
        checkSize(Buffer.byteLength(original) + count * (Buffer.byteLength(replacement) - Buffer.byteLength(search)), true);
        // Both arguments are literals, including dollar signs in source code.
        const next = options?.all ? original.replaceAll(search, () => replacement) : original.replace(search, () => replacement);
        writeFileSync(resolved, next, "utf-8");
        return { ok: true, count };
    },

    /**
     * 应用 unified diff patch
     */
    patch(path: string, diff: string): { ok: true } {
        const resolved = safePath(path);
        if (!existsSync(resolved)) {
            throw new Error(`文件不存在: ${path}`);
        }
        checkSize(Buffer.byteLength(diff));
        const next = applyUnifiedPatch(readText(resolved), diff);
        checkSize(Buffer.byteLength(next), true);
        writeFileSync(resolved, next, "utf-8");
        return { ok: true };
    },

    /**
     * 列出目录内容
     */
    readdir(path: string): string[] {
        const resolved = safePath(path);
        if (!existsSync(resolved)) {
            throw new Error(`目录不存在: ${path}`);
        }
        return readdirSync(resolved);
    },

    /**
     * 检查文件或目录是否存在
     */
    exists(path: string): boolean {
        const resolved = safePath(path);
        return existsSync(resolved);
    },

    /**
     * 删除文件
     */
    unlink(path: string): void {
        const resolved = safePath(path);
        if (!existsSync(resolved)) {
            throw new Error(`文件不存在: ${path}`);
        }
        unlinkSync(resolved);
    },

    /**
     * 创建目录（递归）
     */
    mkdir(path: string): void {
        const resolved = safePath(path);
        if (!existsSync(resolved)) {
            mkdirSync(resolved, { recursive: true });
        }
    },

    /**
     * 获取文件/目录状态
     */
    stat(path: string): { size: number; isDirectory: boolean; isFile: boolean; mtime: number } {
        const resolved = safePath(path);
        if (!existsSync(resolved)) {
            throw new Error(`路径不存在: ${path}`);
        }
        const s = statSync(resolved);
        return {
            size: s.size,
            isDirectory: s.isDirectory(),
            isFile: s.isFile(),
            mtime: s.mtime.getTime(),
        };
    },
};
