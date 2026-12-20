import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { compactOutput } from "../core/tool-output.js";
import { exitHint, sandboxProcess } from "../sandbox/process-limits.js";
import { MetaSandbox, type MetaSandboxExecutionResult, type MetaSandboxOptions } from "./meta-sandbox.js";

type Invocation = { type: "call"; id: number; method: string; args: unknown[] };
type Result = { type: "result"; result: MetaSandboxExecutionResult; errors: string[] };
type Method = (...args: unknown[]) => unknown;

/** One process per Meta session. Only named API methods cross into the scheduler. */
export class IsolatedMetaSandbox extends MetaSandbox {
    private readonly methods = new Map<string, Method>();
    private child?: ChildProcess;
    private current?: string;
    private owner = randomUUID();
    private pending?: (result: MetaSandboxExecutionResult) => void;

    constructor(api: Record<string, unknown>) {
        super({});
        for (const [group, object] of Object.entries(api)) {
            for (const [name, fn] of Object.entries(object as Record<string, unknown>)) {
                if (typeof fn === "function") this.methods.set(group + "." + name, (fn as Method).bind(object));
            }
        }
    }

    override beginSession(id: string) {
        this.endSession();
        this.current = id;
        this.owner = randomUUID();
        super.beginSession(id, this.owner);
    }

    override endSession(id?: string) {
        if (id && this.current !== id) return;
        this.current = undefined;
        this.close("Meta session ended");
        super.endSession(id);
    }

    private close(message: string) {
        const child = this.child;
        this.child = undefined;
        child?.kill("SIGKILL");
        this.pending?.({ output: message, error: true, logs: [] });
    }

    private start(): ChildProcess {
        const path = fileURLToPath(new URL("./meta-worker.ts", import.meta.url));
        const command = sandboxProcess("meta", process.execPath, ["--import", "tsx", path]);
        const child = spawn(command.file, command.args, {
            stdio: ["ignore", "ignore", "inherit", "ipc"], serialization: "advanced",
        });
        this.child = child;
        child.once("error", err => {
            if (this.child === child) this.close(err.message);
        });
        child.once("exit", (code, signal) => {
            command.cleanup();
            if (this.child === child) this.close(`Meta worker exited (${signal ?? code}).${exitHint(command.limits)}`);
        });
        child.on("message", async (msg: Invocation | Result) => {
            if (child !== this.child || !this.pending) return;
            if (msg.type === "result") {
                this.pendingAsyncErrors.push(...msg.errors);
                this.pending(msg.result);
                return;
            }
            const respond = (data: object) => {
                if (this.child === child && child.connected) child.send({ id: msg.id, ...data }, () => {});
            };
            try {
                const fn = this.methods.get(msg.method);
                if (!fn) throw new Error("Unknown Meta API method");
                respond({ value: await fn(...msg.args) });
            } catch (error) {
                respond({ error: compactOutput(String(error)) });
            }
        });
        child.send({ type: "init", methods: [...this.methods.keys()], owner: this.owner });
        return child;
    }

    override async execute(code: string, options: MetaSandboxOptions = {}): Promise<MetaSandboxExecutionResult> {
        if (this.pending) throw new Error("Meta sandbox busy");
        const child = this.child ?? this.start();
        const timeoutMs = options.timeoutMs ?? 30000;
        const result = await new Promise<MetaSandboxExecutionResult>(resolve => {
            const timer = setTimeout(() => this.close(
                `Meta timeout (${timeoutMs}ms)，已重置执行进程。请缩小批次并核实已派发任务，勿重复派发。`
            ), timeoutMs);
            this.pending = value => {
                clearTimeout(timer);
                this.pending = undefined;
                resolve(value);
            };
            child.send({ type: "execute", code, timeoutMs });
        });
        this.recordOutput(result.output, result.error);
        return result;
    }
}
