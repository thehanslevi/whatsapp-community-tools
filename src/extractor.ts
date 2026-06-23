import { config } from "./config";
import { categories, getCategorySummary } from "./categories";
import { BufferedMessage } from "./whatsapp";
import { generateContentWithFallback, GeminiContent } from "./gemini-client";

export interface ExtractedEvent {
  name: string;
  date: string; // ISO date: YYYY-MM-DD
  startTime: string | null; // HH:MM in 24h format
  endTime: string | null;
  endDate: string | null; // For multi-day events: YYYY-MM-DD
  location: string | null;
  description: string;
  url: string | null;
  category: string; // category id from categories.ts
  sourceMessageId: string;
  sourceChatName: string;
  sourceText: string; // raw message text that triggered this event
}

function buildPrompt(messages: BufferedMessage[]): string {
  const today = new Date().toISOString().split("T")[0];

  const messageBlock = messages
    .map(
      (m) =>
        `[${new Date(m.timestamp * 1000).toISOString()}] (Group: ${m.chatName}) ${m.body}`
    )
    .join("\n---\n");

  return `You are an event extraction assistant. Analyze the following WhatsApp group chat messages and extract any NYC-based events mentioned.

Today's date is ${today}.

CATEGORIES (use the id field):
${getCategorySummary()}

RULES:
0. REQUIRED FIELDS: only extract events that have ALL of (a) a specific date,
   (b) a specific start time, and (c) a usable registration/info URL. Events
   missing any of these get silently dropped server-side, so emitting them
   wastes API quota — don't bother. If a message describes an event without
   a link, skip it; if it has no specific time ("sometime this weekend"),
   skip it.
1. Only extract events that have a specific date/time or are clearly upcoming.
2. LOCATION FILTER: Only include events that are EITHER:
   a. Physically located in or around the NYC metro area (Manhattan, Brooklyn, Queens, Bronx, Staten Island, nearby NJ/CT), OR
   b. Online/virtual events (Zoom, Google Meet, livestream, webinar, etc.)
   SKIP any physical events located outside the NYC area (e.g. events in LA, San Francisco, Chicago, Austin, etc.)
3. For online/virtual events (Zoom links, webinars, livestreams), use the "online" category regardless of topic. Set location to "Online" or include the platform (e.g. "Zoom", "Google Meet").
4. FILTER OUT events that are purely: nightlife, parties, club nights, concerts, entertainment, hedonistic gatherings, or anything without a learning/growth/community purpose.
5. For relative dates like "this Saturday" or "next Friday", resolve them to actual dates based on today (${today}).
6. Only set the url field if a message is SPECIFICALLY promoting/announcing an event and provides a link to register or get details for THAT event. Do NOT use a URL if the message is merely sharing content as "relevant" or interesting — e.g. "check this out", "felt this was relevant", "great article". The URL must be the direct link to the specific event being extracted.
7. Some messages include "[Event page content from <url>]:" followed by fetched page text from the linked URL. Use this page content as the PRIMARY source for event name, date, time, location, and description. The NYC location filter still applies — skip if the event is not in the NYC metro area.
7b. If inline images are provided (event flyers, posters), extract event details from them too. Images take precedence over sparse text.
7c. DATE INTEGRITY: when the source text mentions both a day-of-the-week ("Tuesday") and a calendar date ("June 12th"), verify they match. A page or message can have a typo on one or the other. Compute the day-of-week for the candidate date using the current year, and prefer the value (day OR date) that the other source (e.g., the WhatsApp message vs the page content) corroborates. If they're irreconcilable, prefer the value from the WhatsApp message (the host who posted it typically knows the correct date).
8. If you cannot determine a specific time, set startTime and endTime to null.
9. For multi-day events, set endDate to the last day.
10. Write a brief description summarizing what the event is about.

MESSAGES:
${messageBlock}

Respond with ONLY a JSON array of extracted events. If no events are found, respond with an empty array [].
Each event object must have exactly these fields:
{
  "name": "Event Name",
  "date": "YYYY-MM-DD",
  "startTime": "HH:MM" or null,
  "endTime": "HH:MM" or null,
  "endDate": "YYYY-MM-DD" or null,
  "location": "Venue name, address" or null,
  "description": "Brief description",
  "url": "https://..." or null,
  "category": "category_id"
}

Valid category IDs: ${categories.map((c) => c.id).join(", ")}

JSON array:`;
}

// Gemini calls flow through gemini-client.ts which handles primary→fallback
// routing on 429 and retry-with-backoff for the (rare) both-rate-limited case.


export async function extractEvents(
  messages: BufferedMessage[]
): Promise<ExtractedEvent[]> {
  if (messages.length === 0) return [];

  // Group messages by source chat. The bridge time-batches messages from ALL
  // active groups together (see whatsapp-bridge-backend onFlush). If we send a
  // mixed-group batch to Gemini and then tag all extracted events with
  // messages[0].chatName, events get attributed to the wrong group whenever
  // the announcing message wasn't the first in the batch — silently corrupts
  // 20%+ of events in observed traffic. Split by chatName so each Gemini call
  // sees a homogeneous group, and sourceChatName attribution is unambiguous.
  const byChat = new Map<string, BufferedMessage[]>();
  for (const msg of messages) {
    const key = msg.chatName;
    let bucket = byChat.get(key);
    if (!bucket) {
      bucket = [];
      byChat.set(key, bucket);
    }
    bucket.push(msg);
  }

  if (byChat.size === 1) {
    return extractEventsFromSingleGroup(messages);
  }

  const all: ExtractedEvent[] = [];
  for (const groupMsgs of byChat.values()) {
    const events = await extractEventsFromSingleGroup(groupMsgs);
    all.push(...events);
  }
  return all;
}

async function extractEventsFromSingleGroup(
  messages: BufferedMessage[]
): Promise<ExtractedEvent[]> {
  if (messages.length === 0) return [];

  const promptText = buildPrompt(messages);

  // Collect images from all messages in the batch
  const allImages = messages.flatMap((m) => m.images ?? []);

  let content: GeminiContent;
  if (allImages.length > 0) {
    // Multimodal: text prompt + inline images
    content = [
      { text: promptText },
      ...allImages.map((img) => ({
        inlineData: { mimeType: img.mimeType, data: img.base64 },
      })),
      { text: "Extract events from the above messages and any event flyer images shown. JSON array:" },
    ];
    console.log(`[extractor] Including ${allImages.length} image(s) in extraction prompt`);
  }
  else {
    content = promptText;
  }

  try {
    const result = await generateContentWithFallback(content);
    const text = result.response.text();

    // Extract JSON from the response (handle markdown code blocks)
    let jsonStr = text.trim();
    if (jsonStr.startsWith("```")) {
      jsonStr = jsonStr.replace(/^```(?:json)?\n?/, "").replace(/\n?```$/, "");
    }

    const parsed = JSON.parse(jsonStr);

    if (!Array.isArray(parsed)) {
      console.warn("[extractor] LLM returned non-array response, skipping");
      return [];
    }

    // All messages in this sub-batch share the same chatName by construction
    // (caller groups by chatName before invoking us), so sourceChatName is
    // unambiguous regardless of which message produced each event.
    const sourceText = messages.map((m) => m.body).join("\n---\n");
    const events: ExtractedEvent[] = parsed.map((event: any) => ({
      name: event.name || "Untitled Event",
      date: event.date,
      startTime: event.startTime || null,
      endTime: event.endTime || null,
      endDate: event.endDate || null,
      location: event.location || null,
      description: event.description || "",
      url: event.url || null,
      category: event.category || "learning",
      sourceMessageId: messages[0].id,
      sourceChatName: messages[0].chatName,
      sourceText,
    }));

    // Validate categories
    const validIds = new Set(categories.map((c) => c.id));
    for (const event of events) {
      if (!validIds.has(event.category)) {
        event.category = "learning"; // fallback
      }
    }

    return events;
  } catch (err) {
    console.error("[extractor] Error calling Gemini API:", err);
    throw err; // Re-throw so callers know extraction failed (vs. legitimately 0 events)
  }
}
