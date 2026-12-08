// Where inquiries ("leads") from the chatbot go. Two optional channels; set up one or both:
//
//   1. Webhook: set the LEAD_WEBHOOK_URL secret (npx wrangler secret put LEAD_WEBHOOK_URL).
//      Each lead is POSTed as JSON. Works with Zapier, Make, n8n, a CRM's inbound webhook, a Google
//      Apps Script, or your own server.
//   2. Email through Cloudflare Email Routing: uncomment "send_email" in wrangler.jsonc and set the
//      LEAD_EMAIL_FROM and LEAD_EMAIL_TO variables. Your domain must use Email Routing, and the
//      LEAD_EMAIL_TO address must be a verified destination address there.
//
// With neither set up, the bot doesn't collect inquiries: it gives visitors your contact details instead.

import { inquiryEmailText } from './chat-core.js';
import { inquirySubject, rawEmail } from './email.js';

const WEBHOOK_TIMEOUT_MS = 10_000;

export function webhookEnabled(env) {
  return Boolean(env.LEAD_WEBHOOK_URL);
}

export function emailEnabled(env) {
  return Boolean(env.LEAD_EMAIL && env.LEAD_EMAIL_TO && env.LEAD_EMAIL_FROM);
}

export function leadsEnabled(env) {
  return webhookEnabled(env) || emailEnabled(env);
}

/** The JSON body POSTed to LEAD_WEBHOOK_URL. */
export function webhookPayload(business, inquiry, { page = '', origin = '', transcript = [], extra = {} } = {}) {
  return {
    source: 'website-chatbot',
    business: business.name,
    receivedAt: new Date().toISOString(),
    name: inquiry.name,
    email: inquiry.email,
    phone: inquiry.phone,
    topic: inquiry.topic,
    message: inquiry.message,
    page,
    origin,
    extra,
    transcript,
  };
}

async function postWebhook(env, payload, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
  try {
    const res = await fetchImpl(env.LEAD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`lead webhook answered ${res.status}`);
  } finally {
    clearTimeout(timer);
  }
}

async function sendEmail(env, business, inquiry, meta) {
  // Imported here so the module loads in Node tests; it only exists on Cloudflare Workers.
  const { EmailMessage } = await import('cloudflare:email');
  const raw = rawEmail({
    from: env.LEAD_EMAIL_FROM,
    fromName: `${business.name} chatbot`,
    to: env.LEAD_EMAIL_TO,
    replyTo: inquiry.email,
    subject: inquirySubject(inquiry),
    text: inquiryEmailText(business.name, inquiry, meta),
  });
  await env.LEAD_EMAIL.send(new EmailMessage(env.LEAD_EMAIL_FROM, env.LEAD_EMAIL_TO, raw));
}

/**
 * Builds sendInquiry for chat-core.js, or null when no channel is set up (inquiries off).
 * A lead counts as delivered when at least one channel took it; if every channel fails it throws, and
 * the bot apologises and gives the visitor your contact email.
 */
export function createLeadSender(env, business, { fetchImpl = fetch } = {}) {
  if (!leadsEnabled(env)) return null;
  return async function sendInquiry(inquiry, meta) {
    const jobs = [];
    if (webhookEnabled(env)) jobs.push(postWebhook(env, webhookPayload(business, inquiry, meta), fetchImpl));
    if (emailEnabled(env)) jobs.push(sendEmail(env, business, inquiry, meta));
    const results = await Promise.allSettled(jobs);
    for (const r of results) if (r.status === 'rejected') console.error('lead delivery failed', r.reason);
    if (!results.some((r) => r.status === 'fulfilled')) throw new Error('every lead channel failed');
  };
}
