import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";

/** Opt in on a host with a systemd manager and cgroup v2. No unbounded fallback on failure. */
export function scopeEnabled(): boolean {
    return !!process.env.CGM_SANDBOX_SCOPE;
}

export function sandboxProcess(kind: "worker" | "meta" | "shell", file: string, args: string[]) {
    const manager = process.env.CGM_SANDBOX_SCOPE;
    if (!manager) return { file, args, limits: "", cleanup() {} };
    if (manager !== "user" && manager !== "system") throw new Error("CGM_SANDBOX_SCOPE must be user or system");
    const memory = Number(process.env.CGM_SANDBOX_MEMORY_MIB ?? 512);
    if (!Number.isSafeInteger(memory) || memory < 64) throw new Error("CGM_SANDBOX_MEMORY_MIB must be >= 64");
    const unit = `cgm-${kind}-${randomUUID()}.scope`;
    const target = manager === "user" ? ["--user"] : [];
    const limits = `${kind}: memory=${memory} MiB, CPU=100%, tasks=64`;
    return {
        file: "/usr/bin/systemd-run",
        args: [...target, "--quiet", "--scope", "--collect", "--unit", unit,
            "-p", `MemoryMax=${memory}M`, "-p", "MemorySwapMax=0", "-p", "OOMPolicy=kill",
            "-p", "CPUQuota=100%", "-p", "TasksMax=64", "--", file, ...args],
        limits,
        cleanup() {
            // Kill descendants still in this generation's scope, including detached processes.
            execFile("/usr/bin/systemctl", [...target, "kill", "--signal=KILL", unit],
                { timeout: 3000 }, () => {});
        },
    };
}

export function exitHint(limits: string): string {
    return `${limits ? " [" + limits + "]" : ""} 执行进程已退出，临时变量丢失。请分页读取、分批处理或减少并发，先核对已有回执，勿重复发送。`;
}
