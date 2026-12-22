import type { MemoryStoreV2 } from "./memory-v2.js";

export interface PersonRecallOptions {
    chatId: string;
    userId: string;
    after?: string | number;
    before?: string | number;
    maxChars?: number;
}

function cutoff(value: number | string): string {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) throw new Error("expected an ISO timestamp or epoch milliseconds");
    return date.toISOString();
}

/** Sample the speaker's own words. Do not promote inferred traits or cross-chat facts to quotations. */
export function recallPerson(memory: Pick<MemoryStoreV2, "queryPersonRecall">, options: PersonRecallOptions) {
    const { chatId, userId, maxChars = 6000 } = options;
    if (!chatId || !userId) throw new Error("chatId and userId are required");
    const after = cutoff(options.after ?? 0);
    const before = cutoff(options.before ?? Date.now());
    if (after >= before) throw new Error("after must precede before");
    if (!Number.isInteger(maxChars) || maxChars < 256 || maxChars > 6000) {
        throw new Error("maxChars must be between 256 and 6000");
    }
    const rows = memory.queryPersonRecall(chatId, userId, after, before);
    type Sample = Omit<typeof rows[number], "month" | "count" | "clipped" | "hasMedia"> & { clipped: boolean; hasMedia: boolean };
    const months: Array<{ month: string; count: number; samples: Sample[]; sampled: boolean }> = [];
    for (const { month, count, clipped, hasMedia, ...sample } of rows) {
        if (months.at(-1)?.month !== month) months.push({ month, count, samples: [], sampled: false });
        const group = months.at(-1)!;
        group.samples.push({ ...sample, clipped: !!clipped, hasMedia: !!hasMedia });
        group.sampled = group.samples.length < count;
    }

    const result = { chatId, userId, after, before, months, coverageIncomplete: false, truncated: false };
    // Reserve space for a representative quote per active month before adding more in any one month.
    const fits = () => JSON.stringify(result).length <= maxChars;
    if (!fits()) {
        result.truncated = true;
        const candidates = months.splice(0);
        for (let round = 0; round < 4; round++) {
            for (const group of candidates) {
                if (!group.samples[round]) continue;
                let kept = months.find(m => m.month === group.month);
                if (!kept) {
                    if (round > 0) continue;
                    kept = { ...group, samples: [] };
                    months.push(kept);
                }
                kept.samples.push(group.samples[round]);
                kept.sampled = kept.samples.length < kept.count;
                if (!fits()) {
                    kept.samples.pop();
                    kept.sampled = true;
                    if (!kept.samples.length) months.pop();
                }
            }
        }
        result.coverageIncomplete = months.length < candidates.length;
        if (!fits() || (rows.length && !months.length)) throw new Error("maxChars too small for a recall sample");
    }
    return result;
}
