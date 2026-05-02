/**
 * Bridge-shaped inbound handler for the Friends/Network app.
 *
 * Counterpart to `./handler.ts` (which consumes the wwebjs `Message`/`Chat`
 * pair). This one consumes the transport-agnostic `InboundMessage`
 * envelope, so it works under both `WA_BACKEND=wwebjs` and
 * `WA_BACKEND=bridge`.
 *
 * Behavior parity vs. `createFriendsHandler`:
 *   - 1:1 chat filter (no groups, broadcasts, status messages).
 *   - Skip the relationship chat (substring match against
 *     `config.relationshipChatName`).
 *   - @lid → @c.us migration: when the chat id is an @lid, attempt to
 *     resolve to a phone number via the wwebjs escape hatch
 *     (`raw.wwebjsMessage.getContact()` + `chat.getContact()`). Under
 *     bridge mode the daemon already resolves the canonical sender JID
 *     per spec §8.5, but the bridge currently emits the raw chat JID
 *     (which may still be `@lid`). For the bridge path we fall back to
 *     using the chat id as-is — the operator can revisit if the friends
 *     dashboard shows duplicate contact rows after cutover.
 *     // TODO(post-cutover): bridge-side @lid → @c.us migration. The
 *     // daemon has all the data (`ZWACHATSESSION` row already mapped) —
 *     // we just need the public envelope to expose the resolved phone.
 *   - Auto-register chat + monitoring check.
 *   - Voice notes (ptt) transcribed via the existing helper, reading
 *     bytes from `media[0].path` (bridge) or `raw.wwebjsMessage.
 *     downloadMedia()` (wwebjs).
 */

import fs from "fs/promises";
import { config } from "../../config";
import type { InboundMessage, InboundMessageListener } from "../../whatsapp-backend";
import { transcribeVoiceNote } from "../../utils/transcription";
import { FriendsStore } from "./store";

async function loadMediaAsBase64(
  msg: InboundMessage,
): Promise<{ data: string; mimetype: string } | null> {
  const media = msg.media;
  if (Array.isArray(media) && media.length > 0) {
    const ref = media[0] as {
      path: string | null;
      mediaMissing?: boolean;
      mimetype?: string;
    };
    if (ref.path && !ref.mediaMissing) {
      try {
        const bytes = await fs.readFile(ref.path);
        return {
          data: bytes.toString("base64"),
          mimetype: ref.mimetype || "audio/ogg",
        };
      } catch (err: any) {
        console.error(
          `[friends-inbound] Failed to read media at ${ref.path}:`,
          err?.message || err,
        );
        return null;
      }
    }
  }
  const wwebjsMsg = (msg.raw as any)?.wwebjsMessage;
  if (wwebjsMsg && typeof wwebjsMsg.downloadMedia === "function") {
    try {
      const dl = await wwebjsMsg.downloadMedia();
      if (dl && dl.data) {
        return { data: dl.data, mimetype: dl.mimetype || "audio/ogg" };
      }
    } catch (err: any) {
      console.error(
        "[friends-inbound] wwebjs downloadMedia failed:",
        err?.message || err,
      );
    }
  }
  return null;
}

function getMessageType(msg: InboundMessage): string {
  const wwebjsType = (msg.raw as any)?.wwebjsMessage?.type;
  if (typeof wwebjsType === "string") return wwebjsType;
  if (msg.media && Array.isArray(msg.media) && msg.media.length > 0) {
    return "media";
  }
  return msg.body ? "text" : "unknown";
}

function isFromSelf(msg: InboundMessage): boolean {
  const w = (msg.raw as any)?.wwebjsMessage;
  if (w && typeof w.fromMe === "boolean") return w.fromMe;
  // Bridge mode strips outbound (ZISFROMME=1) before emit.
  return false;
}

function hasMedia(msg: InboundMessage): boolean {
  const w = (msg.raw as any)?.wwebjsMessage;
  if (w && typeof w.hasMedia === "boolean") return w.hasMedia;
  return Array.isArray(msg.media) && msg.media.length > 0;
}

export function createFriendsInboundHandler(
  store: FriendsStore,
): InboundMessageListener {
  const relationshipNameLower = config.relationshipChatName.toLowerCase();

  return async (msg: InboundMessage) => {
    // 1. Filter: 1:1 chats only.
    const rawChatId = msg.chatId;
    if (rawChatId.endsWith("@g.us")) return;
    if (rawChatId.includes("@broadcast")) return;
    if (msg.isGroup) return;
    if (rawChatId === "status@broadcast") return;
    const isPrivate = true;
    const participantCount = 1;

    // 2. Skip the relationship chat. We match on the chat-name surface
    //    that's available — wwebjs `chat.name` if present, else the
    //    bridge envelope's `fromName`.
    const wwebjsChatName = (msg.raw as any)?.wwebjsChat?.name as
      | string
      | undefined;
    const chatName = wwebjsChatName || msg.fromName || "";
    if (
      isPrivate &&
      relationshipNameLower &&
      chatName &&
      chatName.toLowerCase().includes(relationshipNameLower)
    ) {
      return;
    }

    // 3. Skip system messages.
    const bodyEmpty = !msg.body || msg.body.trim() === "";
    if (bodyEmpty && !hasMedia(msg)) return;

    // 4. @lid → @c.us migration (wwebjs path only; see TODO above).
    let chatId = rawChatId;
    if (rawChatId.endsWith("@lid")) {
      const wwebjsChat = (msg.raw as any)?.wwebjsChat;
      if (wwebjsChat && typeof wwebjsChat.getContact === "function") {
        try {
          const contact = await wwebjsChat.getContact();
          const phone =
            (contact as any)?.number || (contact as any)?.id?.user;
          if (phone && /^\d{7,15}$/.test(phone) && phone !== config.selfPhone) {
            const cusId = `${phone}@c.us`;
            const existing = store.findContactByPhone(phone);
            if (existing) {
              chatId = existing.id;
            } else {
              store.upsertContact(
                cusId,
                contact?.name || contact?.pushname || chatName || "",
                Math.floor(msg.timestamp / 1000),
              );
              store.setPhoneNormalized(cusId, phone);
              chatId = cusId;
            }
            console.log(
              `[friends-inbound] @lid resolved: ${rawChatId} → ${chatId}`,
            );
          } else if (phone === config.selfPhone) {
            console.log(
              `[friends-inbound] @lid resolution returned self (${phone}), skipping.`,
            );
            return;
          }
        } catch (err: any) {
          console.log(
            `[friends-inbound] @lid resolution failed for ${rawChatId}: ${err?.message || err}`,
          );
        }
      }
      // Bridge path: no wwebjs object available — keep `chatId = rawChatId`
      // and let the operator's downstream tooling de-dupe. See the TODO at
      // the top of this file.
    }

    // 5. Auto-register and check monitoring.
    store.upsertChat(chatId, chatName || "", false, participantCount);
    if (!store.getChatMonitored(chatId)) return;

    // 6. Skip duplicates.
    if (store.isDuplicate(msg.id)) return;

    // 7. Sender resolution.
    const fromMe = isFromSelf(msg);
    let senderId: string;
    let senderName: string = "";

    if (fromMe) {
      senderId = "self";
      senderName = "Me";
    } else {
      senderId = chatId;
      senderName = chatName || "";
      const wwebjsMsg = (msg.raw as any)?.wwebjsMessage;
      if (wwebjsMsg && typeof wwebjsMsg.getContact === "function") {
        try {
          const contact = await wwebjsMsg.getContact();
          senderName = contact?.name || contact?.pushname || chatName || "";
        } catch {}
      } else if (msg.fromName) {
        senderName = msg.fromName;
      }
    }

    if (senderId !== "self") {
      store.upsertContact(
        senderId,
        senderName,
        Math.floor(msg.timestamp / 1000),
      );
    }

    // 8. Save metadata + body.
    const messageType = getMessageType(msg);
    const charCount = msg.body ? msg.body.length : 0;

    store.saveMessage({
      id: msg.id,
      chat_id: chatId,
      sender_id: senderId,
      sender_name: senderName,
      timestamp: Math.floor(msg.timestamp / 1000),
      is_from_me: fromMe,
      message_type: messageType,
      char_count: charCount,
      body: msg.body || "",
    });

    // 9. Voice note transcription.
    if (hasMedia(msg) && messageType === "ptt") {
      const contactForVoice = senderId === "self" ? chatId : senderId;
      if (!store.isVoiceNoteDuplicate(msg.id)) {
        try {
          const media = await loadMediaAsBase64(msg);
          let transcript = "";
          if (media) {
            transcript = await transcribeVoiceNote(
              media.data,
              media.mimetype,
            );
          }
          store.saveVoiceNote({
            id: msg.id,
            contact_id: contactForVoice,
            chat_id: chatId,
            transcript: transcript || "[transcription failed]",
            duration_estimate: 30,
            timestamp: Math.floor(msg.timestamp / 1000),
            is_from_me: fromMe,
          });
          if (transcript) {
            console.log(
              `[friends-inbound] Voice from ${senderName}: "${transcript.slice(0, 60)}..."`,
            );
          }
        } catch (err: any) {
          console.log(
            `[friends-inbound] Voice transcription failed: ${err?.message || err}`,
          );
          store.saveVoiceNote({
            id: msg.id,
            contact_id: contactForVoice,
            chat_id: chatId,
            transcript: "[transcription failed]",
            duration_estimate: 30,
            timestamp: Math.floor(msg.timestamp / 1000),
            is_from_me: fromMe,
          });
        }
      }
    }
  };
}
