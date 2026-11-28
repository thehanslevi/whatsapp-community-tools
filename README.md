# WhatsApp community tools

Built by [Hannah Levinson](https://hrlevinson.com). More at hrlevinson.com

Forked from [Benjamin Von Wong's whatsapp-community-tools](https://github.com/benvonwong-byte/whatsapp-community-tools). Ben wrote the extraction pipeline and the dashboards. This fork narrows his project to two apps and removes its ability to send messages.

Two things run off one linked WhatsApp session:

1. An events calendar. It reads your WhatsApp groups, pulls out anything that looks like an NYC event, verifies the date against the event's own page, and serves a browsable calendar at localhost:3000.
2. A friends tracker. It counts who you talk to and how often across private chats and small groups, and flags people you have gone quiet with.

Everything stays on your machine. The database is a SQLite file in the project directory.

## Receive-only

This build reads WhatsApp. It never sends anything as you. That is enforced in three places:

- `client.sendMessage` in `src/whatsapp.ts` throws before reaching the network. Every send path in whatsapp-web.js routes through that one method, including `chat.sendMessage` and message replies, so the block covers paths added later.
- The `/api/friends/send` and `/api/friends/send-imessage` routes return 403.
- The friends messaging portal is not wired to a sender.

`ALLOW_OUTBOUND_MESSAGES=false` in `.env` controls all three. Setting it to true re-arms real sending and logs a warning at startup.

## Setup

Node 24 is what this was tested on. Dependencies are already installed.

1. Get a Gemini API key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey). The free tier is enough to start.
2. Put it in `.env` as `GEMINI_API_KEY`. Add your own phone number as `SELF_PHONE`, digits only, no plus sign, so the friends tracker does not count you as one of your own contacts.
3. Start it:

```bash
npm run dev
```

4. Open http://localhost:3000 and scan the QR code from the terminal with WhatsApp on your phone. Settings, then Linked Devices, then Link a Device.

On first connect it backfills the last seven days of messages. After that it batches new messages every five minutes or every 50 messages, whichever comes first.

Log in with the token URL printed in `.env`, or set `ADMIN_PASSWORD` and use the login form with `ADMIN_EMAIL`.

## Trying it without WhatsApp

```bash
curl -X POST "http://localhost:3000/api/seed?token=$ADMIN_TOKEN"
```

Thirteen sample events, dated relative to today. Enough to see the calendar work before you link an account.

## How extraction works

`src/whatsapp.ts` buffers incoming messages and flushes them in batches. Each batch goes to `src/extractor.ts`, which prompts Gemini for structured event objects. If a message contains an Eventbrite, Luma, or Partiful link, `src/index.ts` fetches the page first and appends its text so the model reads the real listing instead of a one-line mention.

`src/verifier.ts` then checks each event's date against its page and deletes anything outside the NYC metro area. Online and Zoom events count as NYC.

Two filters drop a lot of messages, and both are deliberate:

- Events need a URL and a start time or they are rejected at save time. `[save] reject` lines in the logs show what was dropped.
- Groups with ten or fewer participants are skipped for event scanning. Add specific one-to-one chats with `ALLOWED_PRIVATE_CHATS`.

Categories live in `src/categories.ts`. Extraction rules live in `src/extractor.ts`. Those are the two files to edit when results are wrong.

## What this fork changed

- Removed the relationship tracker, the metacrisis summarizer, the conversation recorder, and the call recorder, along with their routes, schedulers, and dashboard links. The code is still in git history if you ever want it.
- Added the outbound kill switch described above.
- Replaced the hardcoded phone number in `src/config.ts` with an env variable.
- Made the site title and default tenant configurable instead of hardcoded to Ben's domains.
- Fixed `/api/seed`. Upstream, the quality gate added in `af5706d` rejects events without a URL, but the seed route passed `null`, so it reported seeding 13 events while saving none. Sample events now carry placeholder URLs and the response counts what persisted.

## Known issues

`npm run build` fails with 21 TypeScript errors. They come from upstream and exist on a clean checkout of Ben's main branch. None are in the files this fork touched. `npm run dev` runs through tsx, which strips types without checking them, so the app runs fine. `npm start` expects a build, so use `npm run dev`.

## Layout

```
src/index.ts       startup, batching, backfill, scheduled jobs
src/whatsapp.ts    WhatsApp client, message buffer, outbound guard
src/extractor.ts   Gemini prompt, event parsing
src/verifier.ts    date verification, NYC filter, dedup
src/store.ts       SQLite, events and quality gate
src/server.ts      HTTP API, auth, seed route
src/apps/friends/  friends tracker
public/            dashboards
```

## License

MIT, same as upstream.
