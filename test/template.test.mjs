// The template's own pieces: the prompt built from business.js, the origin check, lead delivery and the
// widget settings. (src/index.js imports cloudflare:email only inside the email path, so it loads in Node.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUSINESS } from '../business.js';
import { buildSystemPrompt, widgetSettings } from '../src/prompt.js';
import { createLeadSender, leadsEnabled, webhookPayload } from '../src/leads.js';
import { inquirySubject, rawEmail, SUBJECT_MAX } from '../src/email.js';
import worker, { originChecker } from '../src/index.js';

const INQUIRY = { name: 'Ana Reyes', email: 'ana@example.com', topic: 'Leaking tap', message: 'Kitchen tap drips.', phone: '' };

test('business.js has what the Worker needs', () => {
  assert.equal(typeof BUSINESS.name, 'string');
  assert.ok(BUSINESS.knowledge.trim().length > 50);
  assert.equal(typeof BUSINESS.widget, 'object');
});

test('the prompt holds the business facts and only offers inquiries when leads are on', () => {
  const on = buildSystemPrompt(BUSINESS, { inquiries: true });
  const off = buildSystemPrompt(BUSINESS, { inquiries: false });
  assert.ok(on.includes(BUSINESS.knowledge.trim()));
  assert.match(on, /send_inquiry/);
  assert.doesNotMatch(off, /send_inquiry/);
  assert.match(off, /can't send messages for visitors/);
  assert.match(on, new RegExp(`website of ${BUSINESS.name}`));
});

test('origin check: ALLOWED_ORIGINS plus the Worker itself, nothing else', () => {
  const ok = originChecker({ ALLOWED_ORIGINS: ' https://shop.example , https://www.shop.example/ ' });
  const req = new Request('https://bot.example.workers.dev/api/chat');
  assert.equal(ok('https://shop.example', req), true);
  assert.equal(ok('https://www.shop.example', req), true);
  assert.equal(ok('https://bot.example.workers.dev', req), true);
  assert.equal(ok('https://evil.example', req), false);
  assert.equal(originChecker({})('https://shop.example', req), false);
});

test('no lead channel -> no sender (inquiries off)', () => {
  assert.equal(leadsEnabled({}), false);
  assert.equal(createLeadSender({}, BUSINESS), null);
  assert.equal(createLeadSender({ LEAD_EMAIL_TO: 'a@example.com' }, BUSINESS), null, 'email needs the binding and both addresses');
});

test('webhook: posts the lead as JSON, and throws when the webhook fails', async () => {
  const calls = [];
  const okFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response('ok');
  };
  const send = createLeadSender({ LEAD_WEBHOOK_URL: 'https://hooks.example/lead' }, BUSINESS, { fetchImpl: okFetch });
  await send(INQUIRY, { page: '/contact', origin: 'https://shop.example', transcript: [{ role: 'user', content: 'hi' }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://hooks.example/lead');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.email, 'ana@example.com');
  assert.equal(body.business, BUSINESS.name);
  assert.equal(body.page, '/contact');

  const { error } = console;
  console.error = () => {};
  try {
    const bad = createLeadSender({ LEAD_WEBHOOK_URL: 'https://hooks.example/lead' }, BUSINESS, { fetchImpl: async () => new Response('no', { status: 500 }) });
    await assert.rejects(bad(INQUIRY, {}));
  } finally {
    console.error = error;
  }
  assert.equal(webhookPayload(BUSINESS, INQUIRY).source, 'website-chatbot');
});

test('email: subject is capped and headers are encoded', () => {
  const subject = inquirySubject({ topic: 'x'.repeat(200), name: 'Ana' });
  assert.ok([...subject].length <= SUBJECT_MAX);
  const raw = rawEmail({ from: 'bot@shop.example', fromName: 'Café bot', to: 'owner@shop.example', replyTo: 'ana@example.com', subject: 'Héllo', text: 'Body' });
  assert.match(raw, /^From: =\?UTF-8\?B\?[^?]+\?= <bot@shop\.example>\r\n/);
  assert.match(raw, /Reply-To: <ana@example\.com>/);
  assert.match(raw, /Message-ID: <[^@]+@shop\.example>/);
});

test('widget settings carry the endpoint, fallback email and theme', () => {
  const s = widgetSettings(BUSINESS, 'https://bot.example/api/chat');
  assert.equal(s.endpoint, 'https://bot.example/api/chat');
  assert.equal(s.fallbackEmail, BUSINESS.contactEmail);
  assert.equal(s.greeting, BUSINESS.widget.greeting);
  assert.deepEqual(s.theme, BUSINESS.widget.theme);
});

test('the Worker serves /widget.js with the settings in front, and other paths from public/', async () => {
  const env = {
    ASSETS: { fetch: async (req) => new Response(new URL(req.url).pathname === '/widget.js' ? '/* widget */' : 'asset') },
  };
  const res = await worker.fetch(new Request('https://bot.example/widget.js'), env);
  const js = await res.text();
  assert.match(res.headers.get('content-type'), /javascript/);
  assert.match(js, /^window\.SiteChat=Object\.assign\(\{"endpoint":"https:\/\/bot\.example\/api\/chat"/);
  assert.ok(js.endsWith('/* widget */'));
  assert.equal(await (await worker.fetch(new Request('https://bot.example/'), env)).text(), 'asset');
});

test('the Worker answers 503 on /api/chat when GEMINI_API_KEY is missing', async () => {
  const res = await worker.fetch(
    new Request('https://bot.example/api/chat', { method: 'POST', headers: { origin: 'https://bot.example' }, body: '{}' }),
    { ALLOWED_ORIGINS: '' },
  );
  assert.equal(res.status, 503);
});
