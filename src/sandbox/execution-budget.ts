/**
 * A code block pays for execution and RPC time. Only the host's simulated
 * typing waits can pause its timer. Overlapping waits share one allowance.
 */
export class ExecutionBudget {
    private readonly controller = new AbortController();
    readonly signal = this.controller.signal;
    private timer: ReturnType<typeof setTimeout>;
    private deadline: number;
    private pauses = 0;
    private pausedAt = 0;
    private allowance = 60_000;

    constructor(timeout: number, private readonly onTimeout: () => void) {
        this.deadline = performance.now() + timeout;
        this.timer = setTimeout(this.expire, timeout);
    }

    private expire = () => {
        if (this.signal.aborted) return;
        this.cancel();
        this.onTimeout();
    };

    cancel(): void {
        clearTimeout(this.timer);
        this.controller.abort();
    }

    check(): void {
        if (performance.now() >= this.deadline + (this.pauses ? this.allowance : 0)) this.expire();
        this.signal.throwIfAborted();
    }

    async duringTyping<T>(wait: () => Promise<T>): Promise<T> {
        this.check();
        if (this.pauses++ === 0) {
            this.pausedAt = performance.now();
            clearTimeout(this.timer);
            this.timer = setTimeout(this.expire, this.deadline + this.allowance - this.pausedAt);
        }
        try {
            return await wait();
        } finally {
            if (--this.pauses === 0 && !this.signal.aborted) {
                const now = performance.now();
                const credit = Math.min(now - this.pausedAt, this.allowance);
                this.allowance -= credit;
                this.deadline += credit;
                clearTimeout(this.timer);
                this.timer = setTimeout(this.expire, this.deadline - now);
            }
        }
    }
}
