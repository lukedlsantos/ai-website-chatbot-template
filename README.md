# AI website chatbot template

A free AI chat assistant for a small-business website. Visitors click a chat button and ask questions. The bot answers from the facts you give it: your services, prices, hours and area. When someone wants a quote or a call back, it can collect their name, email and what they need, and send that to you.

Free, from [snoozey](https://snoozeyai.com). Want it set up for you? [Book a call](https://snoozeyai.com).

- **Runs on Cloudflare Workers**, on Cloudflare's free plan for most small sites.
- **Uses Google Gemini** for the answers. A free Gemini API key works to start.
- **One `<script>` tag** adds it to any website: WordPress, Wix, Squarespace, Shopify, Webflow or plain HTML.
- **Only says what you wrote.** It's told not to invent prices, dates or promises, and to stay on topic.
- **Built-in limits**: a per-visitor rate limit, size caps, and only your own websites can use it.

## What you need

- A free [Cloudflare account](https://dash.cloudflare.com/sign-up).
- A Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey).
- [Node.js](https://nodejs.org) 22 or newer on the computer you set it up from.
- Access to your website's HTML, or a place to paste a script tag (most site builders have a "custom code" or "footer code" setting).

## Setup in 5 steps

**1. Get the code**

Click **Use this template** on GitHub (or clone the repo), then install:

```bash
git clone https://github.com/<you>/<your-copy>.git my-chatbot
cd my-chatbot
npm install
```

**2. Describe your business**

Open **`business.js`**. It's the only file you need to change. Replace the example ("Acme Plumbing") with your own name, contact email, services, prices you're happy to share, opening hours, area and common questions. The bot only knows what's written there.

Then open `wrangler.jsonc` and set `ALLOWED_ORIGINS` to your website's address, for example:

```jsonc
"ALLOWED_ORIGINS": "https://example.com,https://www.example.com",
```

**3. Add your Gemini key**

```bash
npx wrangler login
npx wrangler secret put GEMINI_API_KEY
```

Paste the key when asked. If Wrangler asks whether to create the Worker, say yes. The key is stored by Cloudflare as a secret and never goes in your code.

**4. Deploy**

```bash
npx wrangler deploy
```

Wrangler prints your chatbot's address, something like `https://website-chatbot.<your-subdomain>.workers.dev`. Open it in a browser: you'll see a test page with the chat button. Try a few questions.

**5. Put it on your website**

Paste this line just before `</body>` on every page (or in your site builder's footer code setting), using your own Worker address:

```html
<script src="https://website-chatbot.<your-subdomain>.workers.dev/widget.js" defer></script>
```

That's it. The chat button appears in the bottom-right corner.

Whenever you edit `business.js` or `wrangler.jsonc`, run `npx wrangler deploy` again.

## Getting inquiries (optional)

By default the bot answers questions and gives visitors your contact details. To let it **collect inquiries** for you, turn on one or both of these:

**A webhook** (the easiest). Works with Zapier, Make, n8n, most CRMs, a Google Sheet via Apps Script, or your own server:

```bash
npx wrangler secret put LEAD_WEBHOOK_URL
```

Each inquiry is sent as JSON:

```json
{
  "source": "website-chatbot",
  "business": "Acme Plumbing",
  "receivedAt": "2026-01-01T09:00:00.000Z",
  "name": "Ana Reyes",
  "email": "ana@example.com",
  "phone": "",
  "topic": "Leaking tap",
  "message": "Kitchen tap drips. Free Tuesday morning.",
  "page": "/contact",
  "origin": "https://example.com",
  "extra": {},
  "transcript": [{ "role": "user", "content": "..." }]
}
```

**Email through Cloudflare Email Routing.** This needs your domain on Cloudflare with [Email Routing](https://developers.cloudflare.com/email-routing/) turned on, and the inbox you send to added as a verified destination address. Then in `wrangler.jsonc`:

1. Uncomment the `"send_email"` line.
2. Set `LEAD_EMAIL_FROM` (an address on your domain, for example `chatbot@example.com`) and `LEAD_EMAIL_TO` (your inbox).
3. Run `npx wrangler deploy`.

You'll get a plain email with the visitor's details and the chat so far. Hit reply to answer them.

Once either is on, the bot asks for the visitor's name, email and what they need, reads it back, and sends it only after they say yes. If sending fails, it apologises and gives them your `contactEmail`.

## Change the look and wording

Everything is in the `widget` section of `business.js`:

| Setting | What it changes |
|---|---|
| `title`, `subtitle` | The chat window's header |
| `launcherLabel` | The button text (on phones the button shows an icon) |
| `greeting` | The first message visitors see |
| `suggestions` | Quick-question buttons shown before the first message (use `[]` for none) |
| `placeholder` | The grey text in the message box |
| `note` | The small line under the message box |
| `sentNote` | What visitors see after an inquiry is sent |
| `theme` | Colours, font and corner radius (see below) |

Theme colours accept any CSS colour: `accent` (send button), `launcher` and `launcherFg` (the chat button), `userBubble`/`userFg`, `botBubble`/`botFg`, `panel` (window background), `fg` (text), `muted`, `line` (borders), `chip`/`chipFg` (suggestion buttons), `dot` (the small status dot), plus `font`, `radius`, `bubbleRadius` and `shadow`.

A single page can also override settings before the script tag:

```html
<script>window.SiteChat = { greeting: 'Hi! Questions about this product?' };</script>
<script src="https://website-chatbot.<your-subdomain>.workers.dev/widget.js" defer></script>
```

**Your own "Chat with us" button.** Add `launcher: false` to hide the built-in button, then call `window.SiteChat.open()` from your own link or button. `SiteChat.close()`, `SiteChat.toggle()` and `SiteChat.isOpen()` also work.

To change how the bot behaves (tone, language, what to avoid), add lines to `rules` in `business.js`. The general rules are in `src/prompt.js`.

## Try it on your computer first (optional)

```bash
cp .dev.vars.example .dev.vars   # then paste your Gemini key into .dev.vars
npm run dev
```

Open http://localhost:8787 and use the chat. `.dev.vars` is never committed.

## How it works

```
your website ──<script src=".../widget.js">──► Cloudflare Worker ──► Google Gemini
     ▲                                            │
     └──────── answer, streamed word by word ─────┘
                                                  └──► your webhook / email (only when a visitor asks to be contacted)
```

| File | What it is |
|---|---|
| `business.js` | **Your business facts and the chat's look. Edit this.** |
| `wrangler.jsonc` | Cloudflare settings: allowed websites, rate limit, optional email |
| `src/index.js` | The Worker: `/api/chat`, `/widget.js` and the demo page |
| `src/prompt.js` | Turns `business.js` into the bot's instructions |
| `src/chat-core.js` | The chat engine: checks, limits, streaming, the inquiry tool |
| `src/provider-gemini.js` | Talks to Gemini, with backup models if one is busy |
| `src/leads.js`, `src/email.js` | Sends inquiries to your webhook or email |
| `public/widget.js` | The chat window (no dependencies, works on any site) |
| `public/index.html` | The test page at your Worker's address |

**Limits built in:** 10 messages a minute and 30 answers per 10 minutes per visitor, 3 inquiries an hour per visitor, 1,500 characters per message, and long chats drop their oldest turns. Only pages on `ALLOWED_ORIGINS` (and the Worker's own test page) can use the chat.

**Models:** it tries `gemini-3.5-flash-lite` first and falls back to other Gemini models if one is busy or slow. Set `CHAT_MODEL` in `wrangler.jsonc` to choose your own (a comma-separated list, tried in order).

**Costs:** Cloudflare Workers' free plan covers 100,000 requests a day. Gemini's free tier has daily and per-minute limits; for a busy site, turn on billing in Google AI Studio. Check both providers' current pricing.

**Privacy:** visitors' messages are sent to Google Gemini to produce answers. Inquiries go only to the webhook or inbox you set. Mention the chat in your privacy policy.

## Tests

```bash
npm test             # the engine, the Gemini provider (against a fake API) and the template pieces
npm run test:widget  # the chat window in headless Chrome (needs Google Chrome; set CHROME_PATH if it isn't in the default place)
```

## Not included

- **Spam checks (Cloudflare Turnstile).** Turnstile protects forms, and wiring it into a chat window needs changes to the widget, so it's left out. The rate limits and the yes-before-sending step keep the inquiry tool from being abused.
- **Other AI providers.** `src/chat-core.js` doesn't depend on Gemini, so another provider can be added as a new `provider-*.js` with the same shape as `provider-gemini.js`.

## Licence

MIT. See [LICENSE](LICENSE). Use it, change it and ship it for your own business or your clients.
