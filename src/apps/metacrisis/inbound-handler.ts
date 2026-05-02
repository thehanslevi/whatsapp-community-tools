/**
 * Bridge-shaped inbound handler for the Metacrisis app.
 *
 * Counterpart to `./handler.ts` (which consumes the wwebjs `Message`/`Chat`
 * pair). This one consumes the transport-agnostic `InboundMessage`
 * envelope, so it works under both `WA_BACKEND=wwebjs` and
 * `WA_BACKEND=bridge`.
 *
 * Behavior parity vs. `createMetacrisisHandler`:
 *   - Group-only filter, scoped to the configured Metacrisis chat by name
 *     substring match (chat-name comes from `groupName` on the envelope).
 *   - Dedup via `store.isDuplicate(msg.id)`.
 *   - Sender-name resolution falls back through the override map first,
 *     then `fromName`, then the raw sender id. Under wwebjs the envelope's
 *     `raw.wwebjsMessage` exposes `getContact()` for the legacy lookup —
 *     we use that path opportunistically; under bridge we rely on
 *     `fromName` which the daemon resolves from `ZWAGROUPMEMBER` per
 *     spec §8.5.
 *   - URL extraction + categorization is identical (delegates to the
 *     existing `categorizeUrl` helper from the legacy handler).
 *   - Background `scrapeLinksMeta` invocation is preserved.
 */

import { config } from "../../config";
import type { InboundMessage, InboundMessageListener } from "../../whatsapp-backend";
import { categorizeUrl } from "./handler";
import { MetacrisisStore } from "./store";
import { scrapeLinksMeta } from "./summarizer";

const URL_REGEX = /https?:\/\/[^\s<>"')\]]+/gi;

const SENDER_NAME_OVERRIDES: Record<string, string> = config.senderNameOverrides;

export interface MetacrisisHandlerDiagnostics {
  lastCaptureTs: number;
  captureCount: number;
  chatNameTarget: string;
  lastSeenGroup: string | null;
}

export interface MetacrisisInboundListener extends InboundMessageListener {
  getDiagnostics: () => MetacrisisHandlerDiagnostics;
}

export function createMetacrisisInboundHandler(
  store: MetacrisisStore,
): MetacrisisInboundListener {
  const chatNameLower = config.metacrisisChatName.toLowerCase();

  // Diagnostics — preserved 1:1 from the legacy handler so the
  // /api/metacrisis/diagnostics endpoint reports the same fields.
  let lastCaptureTs = 0;
  let captureCount = 0;
  let lastSeenGroup: string | null = null;

  const handler = (async (msg: InboundMessage) => {
    if (!msg.isGroup) return;

    const groupName = msg.groupName ?? "";
    lastSeenGroup = groupName;
    if (groupName.toLowerCase().includes(chatNameLower)) {
      const wwebjsType = (msg.raw as any)?.wwebjsMessage?.type ?? "chat";
      console.log(
        `[metacrisis-inbound] SAW: type=${wwebjsType} hasBody=${!!msg.body} from=${msg.fromId}`,
      );
    }

    if (!groupName.toLowerCase().includes(chatNameLower)) return;
    if (store.isDuplicate(msg.id)) return;
    if (!msg.body || msg.body.trim() === "") return;

    // Sender name. Order of precedence (matches legacy handler):
    //   1. Manual override map keyed on raw sender id (handles unmappable
    //      @lid entries that getContact can't resolve).
    //   2. wwebjs `getContact()` lookup when running under wwebjs (the
    //      escape-hatch via `raw.wwebjsMessage`).
    //   3. Bridge-resolved `fromName` (spec §8.5: ZWAGROUPMEMBER's
    //      ZSENDERJID lookup).
    //   4. Empty string.
    let senderName: string = SENDER_NAME_OVERRIDES[msg.fromId] || "";
    if (!senderName) {
      const wwebjsMsg = (msg.raw as any)?.wwebjsMessage;
      if (wwebjsMsg && typeof wwebjsMsg.getContact === "function") {
        try {
          const contact = await wwebjsMsg.getContact();
          senderName = contact?.pushname || contact?.name || "";
        } catch {
          // ignore — fall through
        }
      }
    }
    if (!senderName) senderName = msg.fromName || "";

    store.saveMessage({
      id: msg.id,
      sender: msg.fromId,
      sender_name: senderName,
      body: msg.body,
      // Store column is seconds-precision (matches the wwebjs
      // `Message.timestamp` semantics).
      timestamp: Math.floor(msg.timestamp / 1000),
    });

    lastCaptureTs = Date.now();
    captureCount++;

    console.log(
      `[metacrisis-inbound] Captured #${captureCount}: ${senderName}: ${msg.body.slice(0, 80)}...`,
    );

    const urls = msg.body.match(URL_REGEX);
    if (urls) {
      for (const url of urls) {
        const category = categorizeUrl(url);
        store.saveLink({
          url,
          category,
          sender_name: senderName,
          message_id: msg.id,
          timestamp: Math.floor(msg.timestamp / 1000),
        });
        console.log(`[metacrisis-inbound] Link saved [${category}]: ${url}`);
      }
      scrapeLinksMeta(store).catch((err) =>
        console.error(
          "[metacrisis-inbound] Background scrape failed:",
          err?.message || err,
        ),
      );
    }
  }) as MetacrisisInboundListener;

  handler.getDiagnostics = (): MetacrisisHandlerDiagnostics => ({
    lastCaptureTs,
    captureCount,
    chatNameTarget: config.metacrisisChatName,
    lastSeenGroup,
  });

  return handler;
}
