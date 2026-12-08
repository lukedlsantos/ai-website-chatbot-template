// The chatbot engine: an HTTP handler plus the tool loop, independent of the AI provider.
//
// It takes the visitor's chat as plain text, asks the AI provider (provider-gemini.js), and streams the
// answer back as newline-delimited JSON events:
//   {"type":"text","text":"..."}      a piece of the answer
//   {"type":"inquiry","ok":true}      the bot handed an inquiry to the owner (ok:false if delivery failed)
//   {"type":"error","message":"..."}  something went wrong; the message is safe to show
//   {"type":"done"}                   end of the answer
// Only web-standard APIs (Request, Response, ReadableStream), so it runs on Cloudflare Workers, Node 22+
// and other serverless hosts.
//
// A provider is an object with:
//   configured                     false when its API key is missing (the endpoint answers 503)
//   label                          for logs, e.g. "gemini gemini-3.5-flash-lite"
//   start(messages)                plain turns -> the provider's own history array
//   turn({ history, systemPrompt, tool, onText, signal })
//                                  one model call (tool is null when inquiries are off); streams text
//                                  through onText and resolves to
//                                  { status: 'ok'|'blocked'|'cut', calls: [{ id, name, args }], reply, usage }
//   addResults(history, reply, results)
//                                  appends the model's reply and the tool results ([{ call, ok, content }])
//   describeError(err)             a short log line for a thrown error

const MAX_MESSAGES = 24; // visitor + bot turns kept per request
const MAX_USER_CHARS = 1500; // one visitor message
const MAX_BOT_CHARS = 6000; // one bot message sent back by the browser
const MAX_TOTAL_CHARS = 24000; // the whole transcript; older turns are dropped past this
const MAX_TOOL_ROUNDS = 3;
const MAX_BODY_BYTES = 100_000; // the browser never sends more than ~40 KB

// Plain wording for the visitor when something breaks. Never leak API details.
export const SORRY = "Sorry, I couldn't answer that just now. Please try again in a minute.";
export const DECLINE = "I can't help with that one. Ask me about the work, services or how to get in touch.";
export const SENT = "Done, your message has been sent. You'll get a reply by email.";

/** The one tool the bot has. Providers translate this into their own format. */
export const INQUIRY_TOOL = {
  name: 'send_inquiry',
  description:
    "Send the visitor's inquiry to the site owner by email. Call it only after the visitor has given their name, a valid email address and what they need, and has said yes to sending it. Call it once per inquiry.",
  schema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: "The visitor's name." },
      email: { type: 'string', description: "The visitor's email address, exactly as they typed it." },
      topic: { type: 'string', description: 'A few words naming what they want, e.g. "New website" or "n8n automation".' },
      message: {
        type: 'string',
        description: 'What they need, in their own words where possible, plus any details from the chat (budget, timeline, links, company).',
      },
      phone: { type: 'string', description: 'Phone or WhatsApp number if they gave one, otherwise an empty string.' },
    },
    required: ['name', 'email', 'topic', 'message', 'phone'],
  },
};

// ASCII only: the address goes into a raw Reply-To header.
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
// Slicing can split an emoji in two; toWellFormed() repairs the lone half, which the APIs would reject.
const wellFormed = (s) => (typeof s.toWellFormed === 'function' ? s.toWellFormed() : s);
const clean = (value, max) => wellFormed(String(value ?? '').replace(CONTROL_RE, '').trim().slice(0, max));
const oneLine = (value, max) => clean(value, max).replace(/[\r\n]+/g, ' ');

/**
 * Small page context the widget may send with each chat (its `extra` option), e.g. a campaign tag:
 * up to 8 short string values, passed to sendInquiry as meta.extra. The host validates what it uses.
 */
export function cleanExtra(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [key, value] of Object.entries(input).slice(0, 8)) {
    if (/^[a-z][a-z0-9_]{0,31}$/i.test(key) && typeof value === 'string') out[key] = oneLine(value, 200);
  }
  return out;
}

/** Checks and normalises an inquiry from the model. Returns { ok, inquiry } or { ok:false, error }. */
export function validateInquiry(input) {
  const inquiry = {
    name: oneLine(input?.name, 120),
    email: oneLine(input?.email, 200),
    topic: oneLine(input?.topic, 120),
    message: clean(input?.message, 4000),
    phone: oneLine(input?.phone, 40),
  };
  if (!inquiry.name) return { ok: false, error: 'The name is missing. Ask the visitor for it.' };
  if (!EMAIL_RE.test(inquiry.email)) return { ok: false, error: 'That email address does not look valid. Ask the visitor to check it.' };
  if (!inquiry.message) return { ok: false, error: 'The message is empty. Ask the visitor what they need.' };
  return { ok: true, inquiry };
}

/**
 * The browser's transcript -> plain { role: 'user'|'assistant', content } turns, oldest first.
 * Same-role neighbours are merged, the client-side greeting is dropped, and when the chat is long the
 * oldest turns are dropped so the request stays small. Throws a short Error when the body is unusable.
 */
export function toMessages(body) {
  const raw = Array.isArray(body?.messages) ? body.messages.slice(-MAX_MESSAGES) : null;
  if (!raw || raw.length === 0) throw new Error('no messages');

  const messages = [];
  for (const m of raw) {
    const role = m?.role === 'assistant' ? 'assistant' : m?.role === 'user' ? 'user' : null;
    if (!role || typeof m.content !== 'string') continue;
    const text = clean(m.content, role === 'user' ? MAX_USER_CHARS : MAX_BOT_CHARS);
    if (!text) continue;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content += `\n\n${text}`;
    else messages.push({ role, content: text });
  }
  if (!messages.length || messages[messages.length - 1].role !== 'user') throw new Error('last message must be the visitor');

  let total = messages.reduce((n, m) => n + m.content.length, 0);
  while (messages.length > 1 && (total > MAX_TOTAL_CHARS || messages[0].role !== 'user')) {
    total -= messages.shift().content.length;
  }
  if (total > MAX_TOTAL_CHARS) messages[0].content = wellFormed(messages[0].content.slice(-MAX_TOTAL_CHARS));
  return messages;
}

/** A small per-instance limiter. Hosts with a real limiter (Cloudflare) pass their own on top. */
export function memoryLimiter(limit, windowMs) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) return false;
    recent.push(now);
    hits.delete(key);
    hits.set(key, recent); // re-inserted, so the Map stays ordered oldest-active first
    if (hits.size > 5000) {
      // Drop the least recently active visitors only (never wipe everyone's count).
      for (const k of hits.keys()) {
        if (hits.size <= 4000) break;
        hits.delete(k);
      }
    }
    return true;
  };
}

const json = (status, data, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

/**
 * Builds the request handler.
 *   provider       from provider-gemini.js
 *   systemPrompt   who the bot is and everything it may say (keep it byte-stable so it can be cached)
 *   sendInquiry    async (inquiry, { page, ip, origin, transcript, extra }) => void; throws if delivery failed.
 *                  Leave it out (null) to turn inquiries off: the model then gets no send_inquiry tool.
 *   allowedOrigins exact origins allowed to call it, or (origin, request) => boolean
 *   limit          optional async (ip) => boolean from the host; false means slow down
 */
export function createChatHandler({ provider, systemPrompt, sendInquiry, allowedOrigins, limit }) {
  const perIp = memoryLimiter(30, 10 * 60_000); // 30 answers per 10 minutes per visitor
  const inquiriesPerIp = memoryLimiter(3, 60 * 60_000); // 3 inquiries an hour per visitor

  return async function handle(request, { ip = 'unknown', page = '' } = {}) {
    const origin = request.headers.get('origin') || '';
    let allowed = false;
    try {
      allowed = Boolean(origin) &&
        (typeof allowedOrigins === 'function' ? Boolean(allowedOrigins(origin, request)) : allowedOrigins.includes(origin));
    } catch {
      allowed = false;
    }
    const cors = allowed ? { 'access-control-allow-origin': origin, vary: 'origin' } : { vary: 'origin' };

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: allowed ? 204 : 403,
        headers: { ...cors, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400' },
      });
    }
    if (request.method !== 'POST') return json(405, { error: 'POST only' }, { allow: 'POST, OPTIONS' });
    if (!allowed) return json(403, { error: 'origin not allowed' }, cors);
    if (!provider?.configured) return json(503, { error: 'chat is not configured' }, cors);

    if (Number(request.headers.get('content-length') || 0) > MAX_BODY_BYTES) return json(413, { error: 'too large' }, cors);
    let raw;
    try {
      raw = await request.text();
    } catch {
      return json(400, { error: 'bad request' }, cors);
    }
    if (raw.length > MAX_BODY_BYTES) return json(413, { error: 'too large' }, cors);
    let messages;
    let extra = {};
    try {
      const body = JSON.parse(raw);
      messages = toMessages(body);
      page = clean(body?.page, 200) || page;
      extra = cleanExtra(body?.extra);
    } catch {
      return json(400, { error: 'bad request' }, cors);
    }

    let underLimit = perIp(ip);
    if (underLimit && limit) {
      try {
        underLimit = await limit(ip);
      } catch (err) {
        console.error('host rate limiter failed', err); // fail open: the memory limiter still applies
      }
    }
    if (!underLimit) {
      return json(429, { error: "You're sending messages quickly. Give it a minute and try again." }, cors);
    }

    const encoder = new TextEncoder();
    const abort = new AbortController(); // the browser leaving stops the model call and any pending inquiry
    const stream = new ReadableStream({
      async start(controller) {
        let closed = false;
        const send = (event) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
          } catch {
            closed = true; // the visitor left; finish quietly
            abort.abort();
          }
        };

        await runConversation({ provider, systemPrompt, messages, send, sendInquiry, inquiriesPerIp, ip, page, origin, extra, signal: abort.signal });

        send({ type: 'done' });
        if (!closed) {
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      },
      cancel() {
        abort.abort();
      },
    });

    return new Response(stream, {
      headers: {
        ...cors,
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  };
}

/** The tool loop: ask the model, run send_inquiry if it asks, ask again with the result. Never throws. */
export async function runConversation({ provider, systemPrompt, messages, send, sendInquiry, inquiriesPerIp, ip = 'unknown', page = '', origin = '', extra = {}, signal }) {
  let wroteText = false;
  let inquirySent = false;
  let wroteAfterSend = false;
  const allowInquiry = inquiriesPerIp || (() => true);

  try {
    const history = provider.start(messages);
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      // After a tool call, start the follow-up answer on a new paragraph.
      let separated = round === 0 || !wroteText;
      const onText = (delta) => {
        if (!delta) return;
        if (!separated && delta.trim()) {
          send({ type: 'text', text: '\n\n' });
          separated = true;
        }
        wroteText = true;
        if (inquirySent) wroteAfterSend = true;
        send({ type: 'text', text: delta });
      };

      const result = await provider.turn({ history, systemPrompt, tool: sendInquiry ? INQUIRY_TOOL : null, onText, signal });
      if (signal?.aborted) return; // the visitor left
      const u = result.usage || {};
      console.log(`chat ${u.model || provider.label} round=${round} status=${result.status} calls=${result.calls.length} in=${u.input ?? '?'} cached=${u.cached ?? 0} out=${u.output ?? '?'}`);

      if (result.status === 'blocked') {
        if (!wroteText) send({ type: 'text', text: DECLINE });
        break;
      }
      const lastRound = round === MAX_TOOL_ROUNDS - 1;
      if (result.status === 'cut' || result.calls.length === 0 || lastRound) {
        // Text-only answers end here. Never run a half-written call ('cut'), and never run a call on the
        // last round, where the model couldn't answer afterwards.
        if (inquirySent && !wroteAfterSend) onText(SENT); // the model went quiet after sending
        else if (!wroteText) send({ type: 'error', message: SORRY });
        break;
      }

      const results = [];
      for (const call of result.calls) {
        const reply = (ok, content) => results.push({ call, ok, content });
        if (call.name !== INQUIRY_TOOL.name || !sendInquiry) {
          reply(false, 'Unknown tool.');
          continue;
        }
        if (inquirySent) {
          reply(false, 'Already sent in this turn. Do not send it again.');
          continue;
        }
        const checked = validateInquiry(call.args);
        if (!checked.ok) {
          reply(false, checked.error);
          continue;
        }
        if (!allowInquiry(ip)) {
          reply(false, 'Too many inquiries from this visitor in the last hour. Ask them to use the email address on the site instead.');
          continue;
        }
        if (signal?.aborted) return;
        try {
          await sendInquiry(checked.inquiry, { page, ip, origin, transcript: messages, extra });
          inquirySent = true;
          send({ type: 'inquiry', ok: true });
          reply(true, 'Sent. The owner has the inquiry by email.');
        } catch (err) {
          console.error('inquiry delivery failed', err);
          send({ type: 'inquiry', ok: false });
          reply(false, 'Delivery failed. Apologise and give the visitor the email address on the site so they can write directly.');
        }
      }
      provider.addResults(history, result.reply, results);
    }
  } catch (err) {
    if (signal?.aborted) return;
    console.error(`chat failed (${provider.label}): ${provider.describeError ? provider.describeError(err) : err}`);
    if (inquirySent && !wroteAfterSend) onTextSafe(send, wroteText, SENT);
    else if (!wroteText) send({ type: 'error', message: SORRY });
    else send({ type: 'text', text: '\n\n(The answer was cut off. Please ask again.)' });
  }
}

function onTextSafe(send, wroteText, text) {
  send({ type: 'text', text: wroteText ? `\n\n${text}` : text });
}

/** Plain-text body for an inquiry email or webhook. */
export function inquiryEmailText(site, inquiry, { page = '', transcript = [] } = {}) {
  const lines = [
    `New inquiry from the ${site} chatbot`,
    '',
    `Name:  ${inquiry.name}`,
    `Email: ${inquiry.email}`,
    inquiry.phone ? `Phone: ${inquiry.phone}` : null,
    `Topic: ${inquiry.topic || '(none)'}`,
    page ? `Page:  ${page}` : null,
    '',
    inquiry.message,
    '',
    '--- Chat so far (as sent by the visitor\'s browser) ---',
    ...transcript
      .filter((m) => typeof m.content === 'string')
      .map((m) => `${m.role === 'user' ? 'Visitor' : 'Bot'}: ${m.content}`),
    '',
    'Reply to this email to answer them directly.',
  ];
  return lines.filter((l) => l !== null).join('\n');
}
