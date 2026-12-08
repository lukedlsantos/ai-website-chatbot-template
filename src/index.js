// The chatbot Worker. It answers three things:
//   POST /api/chat   the chat itself (streams the answer back to the widget)
//   GET  /widget.js  the chat widget, with your settings from business.js built in
//   anything else    files in public/ (index.html is a demo page to try the bot)
//
// Secrets (npx wrangler secret put <NAME>; for local dev put them in .dev.vars):
//   GEMINI_API_KEY     required: a Gemini API key from https://aistudio.google.com/apikey
//   LEAD_WEBHOOK_URL   optional: where inquiries are POSTed as JSON (see src/leads.js)
// Variables (wrangler.jsonc "vars"):
//   ALLOWED_ORIGINS    the sites allowed to use the chat, comma-separated, e.g. https://example.com,https://www.example.com
//   CHAT_MODEL         optional: Gemini model id, or a comma-separated list tried in order
//   LEAD_EMAIL_FROM, LEAD_EMAIL_TO   optional: email inquiries through Cloudflare Email Routing (see src/leads.js)
// Bindings (wrangler.jsonc): CHAT_LIMITER (rate limit per visitor), LEAD_EMAIL (optional, send_email).

import { createChatHandler } from './chat-core.js';
import { geminiProvider } from './provider-gemini.js';
import { buildSystemPrompt, widgetSettings } from './prompt.js';
import { createLeadSender } from './leads.js';
import { BUSINESS } from '../business.js';

/** The visitor's page must be on ALLOWED_ORIGINS, or on this Worker itself (the demo page). */
export function originChecker(env) {
  const list = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return (origin, request) => origin === new URL(request.url).origin || list.includes(origin);
}

let handler;
function getHandler(env) {
  if (handler) return handler;
  const sendInquiry = createLeadSender(env, BUSINESS);
  handler = createChatHandler({
    provider: geminiProvider({ apiKey: env.GEMINI_API_KEY, model: env.CHAT_MODEL, baseURL: env.GEMINI_BASE_URL }),
    systemPrompt: buildSystemPrompt(BUSINESS, { inquiries: Boolean(sendInquiry) }),
    allowedOrigins: originChecker(env),
    // Cloudflare's rate limit binding: 10 messages a minute per visitor IP (wrangler.jsonc), on top of
    // chat-core's own 30 answers per 10 minutes and 3 inquiries per hour.
    limit: async (ip) => (env.CHAT_LIMITER ? (await env.CHAT_LIMITER.limit({ key: ip })).success : true),
    sendInquiry,
  });
  return handler;
}

async function serveWidget(request, env) {
  const url = new URL(request.url);
  const file = await env.ASSETS.fetch(new Request(new URL('/widget.js', url), request));
  if (!file.ok) return file;
  const settings = widgetSettings(BUSINESS, `${url.origin}/api/chat`);
  // The page's own window.SiteChat settings (if any) win over business.js.
  const head = `window.SiteChat=Object.assign(${JSON.stringify(settings).replace(/</g, '\\u003c')},window.SiteChat||{});\n`;
  return new Response(head + (await file.text()), {
    headers: {
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'public, max-age=300',
      'access-control-allow-origin': '*',
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/chat') {
      return getHandler(env)(request, { ip: request.headers.get('cf-connecting-ip') || 'unknown' });
    }
    if (url.pathname === '/widget.js' && request.method === 'GET') return serveWidget(request, env);
    return env.ASSETS.fetch(request);
  },
};
