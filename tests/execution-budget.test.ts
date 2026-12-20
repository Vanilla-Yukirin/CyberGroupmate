import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ExecutionBudget } from "../src/sandbox/execution-budget.js";

function clock(t: TestContext) {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    return (ms: number) => {
        now += ms;
        t.mock.timers.tick(ms);
    };
}

it("credits overlapping typing waits only once and keeps the spent execution time", async t => {
    const tick = clock(t);
    let expired = 0;
    const budget = new ExecutionBudget(30_000, () => expired++);
    tick(5_000);
    const a = Promise.withResolvers<void>();
    const b = Promise.withResolvers<void>();
    const first = budget.duringTyping(() => a.promise);
    tick(5_000);
    const second = budget.duringTyping(() => b.promise);
    tick(5_000);
    a.resolve();
    await first;
    tick(5_000);
    b.resolve();
    await second;
    tick(24_999);
    assert.equal(expired, 0);
    tick(1);
    assert.equal(expired, 1);
    assert.throws(() => budget.check(), { name: "AbortError" });
});

it("bounds a stalled typing wait and never resurrects the timer after cancellation", async t => {
    const tick = clock(t);
    let expired = 0;
    const budget = new ExecutionBudget(30_000, () => expired++);
    const done = Promise.withResolvers<void>();
    const pending = budget.duringTyping(() => done.promise);
    tick(90_000);
    assert.equal(expired, 1);
    done.resolve();
    await pending;
    assert.throws(() => budget.check(), { name: "AbortError" });
    tick(100_000);
    assert.equal(expired, 1);
});

it("rejects dispatch after manual stop even if the wait resolves successfully", async () => {
    const budget = new ExecutionBudget(30_000, () => assert.fail("timeout after cancellation"));
    await budget.duringTyping(async () => budget.cancel());
    assert.throws(() => budget.check(), { name: "AbortError" });
});
