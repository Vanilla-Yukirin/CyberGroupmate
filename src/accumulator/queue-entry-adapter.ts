import type { AttentionItem } from "./types.js";
import type { AttentionAccumulator } from "./attention-accumulator.js";
import type { GroupSubagent } from "../subagent/group-subagent.js";

/** Called just after Observer ingestion, outside active tasks and post-task forwarding. */
export function collectGroupMention(
    accumulator: AttentionAccumulator,
    sub: GroupSubagent,
    reason: string,
    mentions: unknown,
): boolean {
    const direct = reason === "@mention";
    if (!direct && (reason || !accumulator.hasPendingMention(sub.chatId))) return false;
    // OneBot also sets mentionsAgent for pokes and @all.
    if (direct && sub.chatId.startsWith("onebot:")
        && !(Array.isArray(mentions) && mentions.some(m => m?.isSelf === true))) return false;
    const message = sub.observer.getMessageSnapshot(1)[0];
    return !!message && accumulator.collectMention(sub.chatId, message, direct);
}

export function createDirectAddressItem(
    chatId: string,
    payload: unknown,
    enqueuedAt: number = Date.now(),
): Omit<AttentionItem, "layer"> {
    return {
        chatId,
        source: "DIRECT_ADDRESS",
        payload,
        enqueuedAt,
    };
}

export function createSchedulerItem(
    chatId: string,
    payload: unknown,
    enqueuedAt: number = Date.now(),
): Omit<AttentionItem, "layer"> {
    return {
        chatId,
        source: "SCHEDULER",
        payload,
        enqueuedAt,
    };
}
