/**
 * Bridge-shaped inbound handler for the Relationship app.
 *
 * Counterpart to `./handler.ts` (which consumes the wwebjs `Message`/`Chat`
 * pair). This one consumes the transport-agnostic `InboundMessage`
 * envelope, so it works under both `WA_BACKEND=wwebjs` and
 * `WA_BACKEND=bridge`.
 *
 * Behavior parity vs. `createRelationshipHandler`:
 *   - Same target-chat filtering (`config.relationshipChatId` first, then
 *     name fallback).
 *   - Same speaker resolution (self when message originates from the
 *     bridge's connected account, partner otherwise).
 *   - Same dedup via `store.isDuplicate`.
 *   - Voice notes: under wwebjs, the envelope's `raw.wwebjsMessage` carries
 *     the original `Message` so we can call `downloadMedia()`. Under
 *     bridge, `media[0].path` is a local filesystem path we read directly
 *     and stream into the Groq Whisper API.
 *   - Text + media-without-text behave the same as the legacy handler.
 */

import fs from "fs/promises";
import { config } from "../../config";
import type { InboundMessage, InboundMessageListener } from "../../whatsapp-backend";
import { transcribeVoiceNote } from "../../utils/transcription";
import { RelationshipStore } from "./store";

/**
 * Read media into a base64 string suitable for `transcribeVoiceNote`. The
 * existing transcription util already accepts base64; we synthesize that
 * format from whichever transport actually provides the bytes:
 *
 *   - bridge: `media[0].path` is a local file the daemon resolved.
 *   - wwebjs: `raw.wwebjsMessage.downloadMedia()` returns
 *     `{ data: base64, mimetype }` directly.
 */
async function loadMediaAsBase64(
  msg: InboundMessage,
): Promise<{ data: string; mimetype: string } | null> {
  const media = msg.media;
  if (Array.isArray(media) && media.length > 0) {
    const ref = media[0] as {
      path: string | null;
      mediaMissing?: boolean;
      mimetype?: string;
      url?: string | null;
    };
    if (ref.path && !ref.mediaMissing) {
      try {
        const bytes = await fs.readFile(ref.path);
        return {
          data: bytes.toString("base64"),
          // Bridge MediaRef doesn't expose mimetype today — fall back to
          // ogg/opus, matching WhatsApp's voice-note encoding. Whisper
          // detects the actual format from the bytes.
          mimetype: ref.mimetype || "audio/ogg",
        };
      } catch (err: any) {
        console.error(
          `[relationship-inbound] Failed to read media at ${ref.path}:`,
          err?.message || err,
        );
        return null;
      }
    }
  }

  // wwebjs escape hatch: the synth'd envelope's `raw.wwebjsMessage` is the
  // original `Message` object. Calling `downloadMedia()` on it returns the
  // base64 we need without round-tripping through the bridge's filesystem.
  const wwebjsMsg = (msg.raw as any)?.wwebjsMessage;
  if (wwebjsMsg && typeof wwebjsMsg.downloadMedia === "function") {
    try {
      const dl = await wwebjsMsg.downloadMedia();
      if (dl && dl.data) {
        return { data: dl.data, mimetype: dl.mimetype || "audio/ogg" };
      }
    } catch (err: any) {
      console.error(
        "[relationship-inbound] wwebjs downloadMedia failed:",
        err?.message || err,
      );
    }
  }
  return null;
}

/**
 * Best-effort detection of voice notes (`ptt` = push-to-talk) and other
 * media types in the bridge envelope. The wwebjs Message exposes `.type`
 * directly; the bridge's MediaRef does not — but voice notes always have
 * a non-null `media[0]`, so we route any media-only message through the
 * voice transcription path when the wwebjs hint says it's a `ptt`.
 *
 * For pure-text messages we fall back to the body branch unconditionally.
 */
function getMessageType(msg: InboundMessage): string {
  const wwebjsType = (msg.raw as any)?.wwebjsMessage?.type;
  if (typeof wwebjsType === "string") return wwebjsType;
  // Bridge envelope: infer from media presence + lack of body.
  if (msg.media && Array.isArray(msg.media) && msg.media.length > 0) {
    return "media";
  }
  return msg.body ? "chat" : "unknown";
}

/**
 * Was this message authored by us (the WhatsApp account the daemon is
 * paired to)? wwebjs exposes `.fromMe`; the bridge daemon strips outbound
 * before the inbound stream so envelopes arriving here are always from the
 * partner — but during shadow mode the wwebjs path still feeds us, so we
 * check `raw.wwebjsMessage.fromMe` first.
 */
function isFromSelf(msg: InboundMessage): boolean {
  const w = (msg.raw as any)?.wwebjsMessage;
  if (w && typeof w.fromMe === "boolean") return w.fromMe;
  // Bridge mode: the daemon filters out ZISFROMME=1 rows (per spec §6.1),
  // so anything we see here is from the partner.
  return false;
}

export function createRelationshipInboundHandler(
  store: RelationshipStore,
): InboundMessageListener {
  const targetChatId = config.relationshipChatId;
  const chatNameLower = config.relationshipChatName.toLowerCase();

  return async (msg: InboundMessage) => {
    const chatId = msg.chatId;

    // Primary filter: exact chat ID match (most reliable).
    if (targetChatId) {
      if (chatId !== targetChatId) return;
    } else {
      // Fallback: name-based matching. The bridge envelope only carries
      // `groupName` + `fromName`; for 1:1 chats the chat "name" surface in
      // wwebjs maps closest to `fromName`. Use the wwebjs-side `chat.name`
      // if available, else `fromName`.
      if (chatId.endsWith("@g.us") || chatId.includes("@broadcast")) return;
      if (msg.isGroup) return;
      const wwebjsChatName = (msg.raw as any)?.wwebjsChat?.name as
        | string
        | undefined;
      const candidate = (wwebjsChatName || msg.fromName || "").toLowerCase();
      if (!candidate.includes(chatNameLower)) return;
    }

    // Skip duplicates.
    if (store.isDuplicate(msg.id)) return;

    const speaker = isFromSelf(msg) ? "self" : "partner";
    const msgType = getMessageType(msg);

    // Voice notes (ptt = push-to-talk).
    const wwebjsHasMedia = (msg.raw as any)?.wwebjsMessage?.hasMedia === true;
    const hasMedia =
      wwebjsHasMedia ||
      (Array.isArray(msg.media) && msg.media.length > 0);

    if (hasMedia && msgType === "ptt") {
      try {
        const media = await loadMediaAsBase64(msg);
        if (media) {
          const transcript = await transcribeVoiceNote(
            media.data,
            media.mimetype,
          );
          store.saveMessage({
            id: msg.id,
            speaker,
            body: "",
            transcript,
            timestamp: Math.floor(msg.timestamp / 1000),
            type: "voice",
          });
          console.log(
            `[relationship-inbound] Voice from ${speaker}: "${transcript.slice(0, 60)}..."`,
          );
          return;
        }
      } catch (err: any) {
        console.error(
          "[relationship-inbound] Voice note failed:",
          err?.message || err,
        );
      }
      store.saveMessage({
        id: msg.id,
        speaker,
        body: "[voice note - transcription failed]",
        transcript: "",
        timestamp: Math.floor(msg.timestamp / 1000),
        type: "voice",
      });
      return;
    }

    // Text messages (including captions on media).
    if (msg.body && msg.body.trim() !== "") {
      store.saveMessage({
        id: msg.id,
        speaker,
        body: msg.body,
        transcript: "",
        timestamp: Math.floor(msg.timestamp / 1000),
        type: "text",
      });
      console.log(
        `[relationship-inbound] Text from ${speaker}: ${msg.body.slice(0, 60)}...`,
      );
      return;
    }

    // Media without text.
    if (
      hasMedia ||
      msgType === "sticker" ||
      msgType === "image" ||
      msgType === "video" ||
      msgType === "document"
    ) {
      const label = msgType === "sticker" ? "[sticker]" : `[${msgType}]`;
      store.saveMessage({
        id: msg.id,
        speaker,
        body: label,
        transcript: "",
        timestamp: Math.floor(msg.timestamp / 1000),
        type: "media",
      });
      console.log(`[relationship-inbound] Media (${msgType}) from ${speaker}`);
    }
  };
}
