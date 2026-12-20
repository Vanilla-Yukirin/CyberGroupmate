import { readMessageMentions } from "../core/message-provenance.js";

export interface OneBotReceipt {
    chatId: string;
    text: string;
    replyToMessageId?: string | number;
    messageSegments?: unknown[];
}

/** Only the platform response supplies the message ID and sender. */
export function oneBotSentEvent(receipt: OneBotReceipt, result: unknown) {
    const ack = result as { message_id?: string | number; mentions?: unknown; senderUserId?: string } | null;
    return {
        ...receipt,
        type: "system.agent_message_sent",
        scene: "onebot",
        messageId: ack?.message_id,
        mentions: readMessageMentions(ack?.mentions),
        senderUserId: ack?.senderUserId,
        timestamp: Date.now(),
    };
}
