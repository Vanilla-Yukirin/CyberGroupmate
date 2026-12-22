import type { PlatformAdapter } from "../adapter/platform-adapter.js";
import type { MemoryStoreV2 } from "../memory-v2/index.js";
import type { MessageLogEntry } from "../memory-v2/types.js";

/** One read after a send timeout. The ledger deduplicates by (chat_id, message_id).
 * Do not synthesize a task receipt, interaction, or incoming event from history. */
export async function recoverOneBotHistory(
    adapter: Pick<PlatformAdapter, "handleCall">,
    memory: Pick<MemoryStoreV2, "storeMessageBatch">,
    chatId: string, selfId: string, startedAt: number, displayName: string,
    render: (message: unknown) => string,
): Promise<void> {
    const groupId = /^onebot:group:(\d+)$/.exec(chatId)?.[1];
    if (!groupId || !selfId) return;
    const result = await adapter.handleCall("onebot.callApi", [
        "get_group_msg_history", { group_id: Number(groupId), count: 50, reverse_order: false },
    ]) as { data?: unknown; messages?: unknown };
    const data = result?.data ?? result;
    const rows = Array.isArray(data) ? data : (data as { messages?: unknown })?.messages;
    if (!Array.isArray(rows)) throw new Error("Missing group history");

    const missing: MessageLogEntry[] = [];
    for (const row of rows) {
        // As in OneBotAdapter backfill, NapCat may omit group_id on a group-scoped history row.
        if (!row || (row.group_id != null && String(row.group_id) !== groupId)) continue;
        if (row.message_type && row.message_type !== "group") continue;
        if (String(row.user_id ?? row.sender?.user_id) !== selfId) continue;
        if (row.sender?.user_id != null && String(row.sender.user_id) !== selfId) continue;
        if (row.self_id != null && String(row.self_id) !== selfId) continue;
        if (!/^-?\d+$/.test(String(row.message_id)) || Number(row.message_id) === 0) continue;
        // NapCat timestamps have second precision.
        const time = Number(row.time);
        if (!Number.isSafeInteger(time) || time < Math.floor(startedAt / 1000) || time > Math.floor(Date.now() / 1000)) continue;
        const text = render(row.message ?? row.raw_message);
        if (!text) continue;
        missing.push({
            chatId, messageId: String(row.message_id), userId: "onebot:" + selfId,
            displayName, text, timestamp: new Date(time * 1000).toISOString(),
        });
    }
    if (missing.length) memory.storeMessageBatch(missing);
}
