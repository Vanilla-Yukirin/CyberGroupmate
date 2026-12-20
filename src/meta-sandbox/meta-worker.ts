import { serialize } from "node:v8";
import { MetaSandbox } from "./meta-sandbox.js";

const pending = new Map<number, (reply: { error?: string; value?: unknown }) => void>();
let next = 0;
let sandbox: MetaSandbox;

function invoke(method: string, args: unknown[]) {
    if (pending.size >= 32) throw new Error("Meta API 并发上限 32，请先 await 当前批次。");
    if (serialize(args).byteLength > 1024 * 1024) throw new Error("Meta API 参数超过 1 MiB，请只传必要字段。");
    return new Promise((resolve, reject) => {
        const id = ++next;
        pending.set(id, reply => reply.error ? reject(new Error(reply.error)) : resolve(reply.value));
        process.send!({ type: "call", method, args, id });
    });
}

process.on("disconnect", () => process.exit(0));
process.on("message", async (msg: { type: "init"; methods: string[]; owner: string }
    | { type: "execute"; code: string; timeoutMs: number }
    | { type?: undefined; id: number; value?: unknown; error?: string }) => {
    if (msg.type === "init") {
        const api: Record<string, Record<string, unknown>> = {};
        for (const method of msg.methods) {
            const [group, name] = method.split(".");
            (api[group] ??= {})[name] = (...args: unknown[]) => invoke(method, args);
        }
        sandbox = new MetaSandbox(api);
        sandbox.beginSession(msg.owner, msg.owner);
    } else if (msg.type === "execute") {
        const result = await sandbox.execute(msg.code, { timeoutMs: msg.timeoutMs });
        process.send!({ type: "result", result, errors: sandbox.drainPendingAsyncErrors() });
    } else {
        const accept = pending.get(msg.id);
        pending.delete(msg.id);
        accept?.(msg);
    }
});
