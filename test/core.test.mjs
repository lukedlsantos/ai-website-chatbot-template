// Engine tests that need no network: input checks, the HTTP contract and the tool loop.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateInquiry, toMessages, createChatHandler, runConversation, inquiryEmailText, memoryLimiter, SORRY, DECLINE, SENT,
} from '../src/chat-core.js';

const quiet = () => {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  return () => Object.assign(console, { log, error });
};

/** A provider driven by a script: one entry per model call. */
function scripted(rounds, { configured = true } = {}) {
  const seen = [];
  return {
    configured,
    label: 'scripted',
    seen,
    start: (messages) => messages.map((m) => ({ ...m })),
    async turn({ history, onText }) {
      seen.push(structuredClone(history));
      const r = rounds.shift();
      if (!r) throw new Error('script ran out');
      if (r.throw) throw r.throw;
      for (const t of r.text || []) onText(t);
      return { status: r.status || 'ok', calls: r.calls || [], reply: { role: 'assistant', content: r.text?.join('') || '' }, usage: {} };
    },
    addResults(history, reply, results) {
      history.push(reply, { role: 'user', content: results.map((x) => `${x.ok ? 'ok' : 'err'}:${x.content}`).join('|') });
    },
  };
}

const GOOD = { name: 'Ana', email: 'ana@example.com', topic: 'Website', message: 'Need a site', phone: '' };
const call = (args = GOOD, name = 'send_inquiry') => ({ id: 'c1', name, args });

async function collect(opts) {
  const events = [];
  await runConversation({ systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }], send: (e) => events.push(e), sendInquiry: async () => {}, ...opts });
  return events;
}
const textOf = (events) => events.filter((e) => e.type === 'text').map((e) => e.text).join('');

describe('validateInquiry', () => {
  test('accepts a full inquiry and trims it', () => {
    const r = validateInquiry({ name: '  Ana\nReyes ', email: ' ana@example.com ', topic: 'Site', message: 'Hello\nthere', phone: '' });
    assert.equal(r.ok, true);
    assert.equal(r.inquiry.name, 'Ana Reyes');
    assert.equal(r.inquiry.email, 'ana@example.com');
    assert.equal(r.inquiry.message, 'Hello\nthere');
  });
  test('rejects missing name, bad email, empty message', () => {
    assert.equal(validateInquiry({ ...GOOD, name: ' ' }).ok, false);
    for (const email of ['', 'ana', 'ana@', 'ana@example', 'a b@example.com', 'x@y.c', 'ana@example.com\r\nBcc: x@example.com', 'añá@example.com', 'ana@exa_mple.com', 'ana@-example.com']) {
      assert.equal(validateInquiry({ ...GOOD, email }).ok, false, email);
    }
    assert.equal(validateInquiry({ ...GOOD, message: '' }).ok, false);
  });
  test('survives junk input', () => {
    for (const junk of [null, undefined, 42, 'text', [], { name: { x: 1 } }]) assert.equal(validateInquiry(junk).ok, false);
  });
  test('strips control characters and caps lengths', () => {
    const r = validateInquiry({ ...GOOD, name: 'A\u0000na', message: 'x'.repeat(9000) });
    assert.equal(r.inquiry.name, 'Ana');
    assert.equal(r.inquiry.message.length, 4000);
  });
});

describe('toMessages', () => {
  test('drops the leading greeting and merges same-role turns', () => {
    const m = toMessages({ messages: [
      { role: 'assistant', content: 'Hi!' }, { role: 'user', content: 'a' }, { role: 'user', content: 'b' },
      { role: 'assistant', content: 'c' }, { role: 'note', content: 'sent' }, { role: 'user', content: 'd' },
    ] });
    assert.deepEqual(m, [{ role: 'user', content: 'a\n\nb' }, { role: 'assistant', content: 'c' }, { role: 'user', content: 'd' }]);
  });
  test('rejects bodies it cannot use', () => {
    for (const body of [null, {}, { messages: 'hi' }, { messages: [] }, { messages: [{ role: 'assistant', content: 'x' }] }, { messages: [{ role: 'user', content: '   ' }] }, { messages: [{ role: 'user', content: { x: 1 } }] }]) {
      assert.throws(() => toMessages(body), undefined, JSON.stringify(body));
    }
  });
  test('caps one visitor message at 1500 characters', () => {
    assert.equal(toMessages({ messages: [{ role: 'user', content: 'x'.repeat(5000) }] })[0].content.length, 1500);
  });
  test('a long chat drops its oldest turns instead of failing', () => {
    const messages = [];
    for (let i = 0; i < 30; i++) messages.push({ role: 'user', content: `q${i} ${'x'.repeat(1400)}` }, { role: 'assistant', content: `a${i} ${'y'.repeat(5000)}` });
    messages.push({ role: 'user', content: 'latest question' });
    const m = toMessages({ messages });
    assert.equal(m[0].role, 'user');
    assert.equal(m.at(-1).content, 'latest question');
    assert.ok(m.reduce((n, x) => n + x.content.length, 0) <= 24000);
  });
});

describe('memoryLimiter', () => {
  test('allows up to the limit per key', () => {
    const allow = memoryLimiter(2, 60_000);
    assert.deepEqual([allow('a'), allow('a'), allow('a'), allow('b')], [true, true, false, true]);
  });
  test('many new visitors do not reset an active visitor\'s count', () => {
    const allow = memoryLimiter(2, 60_000);
    assert.equal(allow('busy'), true);
    for (let i = 0; i < 3000; i++) allow(`ip${i}`);
    assert.equal(allow('busy'), true); // 2nd hit, and "busy" is now recently active
    for (let i = 3000; i < 7000; i++) allow(`ip${i}`); // pushes the map past 5000 twice
    assert.equal(allow('busy'), false, 'its two hits survived the pruning');
  });
});

describe('HTTP contract', () => {
  const make = (over = {}) => createChatHandler({
    provider: scripted([{ text: ['Hello'] }, { text: ['Again'] }]),
    systemPrompt: 'sys',
    allowedOrigins: ['https://site.test'],
    sendInquiry: async () => {},
    ...over,
  });
  const req = (init = {}) => new Request('https://site.test/api/chat', {
    method: 'POST',
    headers: { origin: 'https://site.test', 'content-type': 'application/json', ...(init.headers || {}) },
    body: init.body === undefined ? JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) : init.body,
    ...(init.method ? { method: init.method } : {}),
  });

  test('streams NDJSON for a good request', async () => {
    const res = await make()(req());
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /ndjson/);
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://site.test');
    const lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines, [{ type: 'text', text: 'Hello' }, { type: 'done' }]);
  });
  test('preflight: 204 for the site, 403 for others', async () => {
    const h = make();
    assert.equal((await h(new Request('https://site.test/api/chat', { method: 'OPTIONS', headers: { origin: 'https://site.test' } }))).status, 204);
    assert.equal((await h(new Request('https://site.test/api/chat', { method: 'OPTIONS', headers: { origin: 'https://evil.test' } }))).status, 403);
  });
  test('GET is 405', async () => {
    assert.equal((await make()(new Request('https://site.test/api/chat', { headers: { origin: 'https://site.test' } }))).status, 405);
  });
  test('other origins and missing origin are 403', async () => {
    const h = make();
    assert.equal((await h(req({ headers: { origin: 'https://evil.test' } }))).status, 403);
    const noOrigin = new Request('https://site.test/api/chat', { method: 'POST', body: '{}' });
    assert.equal((await h(noOrigin)).status, 403);
  });
  test('an origin check that throws counts as not allowed', async () => {
    const h = make({ allowedOrigins: () => { throw new Error('bad'); } });
    assert.equal((await h(req())).status, 403);
  });
  test('no API key is 503', async () => {
    assert.equal((await make({ provider: scripted([], { configured: false }) })(req())).status, 503);
  });
  test('oversized bodies are refused', async () => {
    const big = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(200_000) }] });
    assert.equal((await make()(req({ body: big }))).status, 413);
  });
  test('bad bodies are 400', async () => {
    const h = make();
    for (const body of ['not json', '{}', JSON.stringify({ messages: [] })]) assert.equal((await h(req({ body }))).status, 400, body);
  });
  test('rate limits: host limiter says no -> 429; host limiter crashing fails open', async () => {
    assert.equal((await make({ limit: async () => false })(req())).status, 429);
    const restore = quiet();
    try {
      assert.equal((await make({ limit: async () => { throw new Error('kv down'); } })(req())).status, 200);
    } finally {
      restore();
    }
  });
  test('memory limiter: the 31st answer in 10 minutes from one IP is 429', async () => {
    const provider = { ...scripted([]), turn: async ({ onText }) => (onText('ok'), { status: 'ok', calls: [], reply: {}, usage: {} }) };
    const h = make({ provider });
    const restore = quiet();
    try {
      for (let i = 0; i < 30; i++) assert.equal((await h(req(), { ip: '1.2.3.4' })).status, 200);
      assert.equal((await h(req(), { ip: '1.2.3.4' })).status, 429);
      assert.equal((await h(req(), { ip: '5.6.7.8' })).status, 200);
    } finally {
      restore();
    }
  });
});

describe('tool loop', () => {
  test('plain answer', async () => {
    const restore = quiet();
    try {
      const events = await collect({ provider: scripted([{ text: ['Hi ', 'there'] }]) });
      assert.equal(textOf(events), 'Hi there');
    } finally {
      restore();
    }
  });

  test('inquiry: sends it once, tells the browser, then answers on a new paragraph', async () => {
    const restore = quiet();
    const sent = [];
    try {
      const provider = scripted([{ text: ['Sending.'], calls: [call()] }, { text: ['Done!'] }]);
      const events = await collect({ provider, sendInquiry: async (i, meta) => sent.push({ i, meta }), page: '/about', origin: 'https://site.test' });
      assert.equal(sent.length, 1);
      assert.equal(sent[0].i.email, 'ana@example.com');
      assert.equal(sent[0].meta.page, '/about');
      assert.equal(sent[0].meta.origin, 'https://site.test');
      assert.deepEqual(events.find((e) => e.type === 'inquiry'), { type: 'inquiry', ok: true });
      assert.equal(textOf(events), 'Sending.\n\nDone!');
      assert.match(provider.seen[1].at(-1).content, /^ok:Sent/);
    } finally {
      restore();
    }
  });

  test('invalid inquiry goes back to the model as an error and nothing is sent', async () => {
    const restore = quiet();
    let sent = 0;
    try {
      const provider = scripted([{ calls: [call({ ...GOOD, email: 'nope' })] }, { text: ['What is your email?'] }]);
      const events = await collect({ provider, sendInquiry: async () => sent++ });
      assert.equal(sent, 0);
      assert.match(provider.seen[1].at(-1).content, /^err:That email address/);
      assert.equal(textOf(events), 'What is your email?');
      assert.equal(events.some((e) => e.type === 'inquiry'), false);
    } finally {
      restore();
    }
  });

  test('two calls in one reply send only one inquiry', async () => {
    const restore = quiet();
    let sent = 0;
    try {
      const provider = scripted([{ calls: [call(), { ...call(), id: 'c2' }] }, { text: ['Sent.'] }]);
      await collect({ provider, sendInquiry: async () => sent++ });
      assert.equal(sent, 1);
      assert.match(provider.seen[1].at(-1).content, /ok:Sent.*\|err:Already sent/);
    } finally {
      restore();
    }
  });

  test('delivery failure is reported, and the model is told to apologise', async () => {
    const restore = quiet();
    try {
      const provider = scripted([{ calls: [call()] }, { text: ['Sorry, email us.'] }]);
      const events = await collect({ provider, sendInquiry: async () => { throw new Error('smtp down'); } });
      assert.deepEqual(events.find((e) => e.type === 'inquiry'), { type: 'inquiry', ok: false });
      assert.match(provider.seen[1].at(-1).content, /^err:Delivery failed/);
    } finally {
      restore();
    }
  });

  test('inquiry limit per visitor', async () => {
    const restore = quiet();
    try {
      const provider = scripted([{ calls: [call()] }, { text: ['Please email instead.'] }]);
      await collect({ provider, inquiriesPerIp: () => false });
      assert.match(provider.seen[1].at(-1).content, /^err:Too many inquiries/);
    } finally {
      restore();
    }
  });

  test('unknown tool names are refused', async () => {
    const restore = quiet();
    try {
      const provider = scripted([{ calls: [call(GOOD, 'delete_everything')] }, { text: ['ok'] }]);
      await collect({ provider });
      assert.match(provider.seen[1].at(-1).content, /^err:Unknown tool/);
    } finally {
      restore();
    }
  });

  test('a cut-off tool call is never run', async () => {
    const restore = quiet();
    let sent = 0;
    try {
      const events = await collect({ provider: scripted([{ status: 'cut', calls: [call()] }]), sendInquiry: async () => sent++ });
      assert.equal(sent, 0);
      assert.deepEqual(events, [{ type: 'error', message: SORRY }]);
    } finally {
      restore();
    }
  });

  test('blocked answer -> polite decline', async () => {
    const restore = quiet();
    try {
      assert.equal(textOf(await collect({ provider: scripted([{ status: 'blocked' }]) })), DECLINE);
    } finally {
      restore();
    }
  });

  test('empty answer -> sorry message', async () => {
    const restore = quiet();
    try {
      assert.deepEqual(await collect({ provider: scripted([{}]) }), [{ type: 'error', message: SORRY }]);
    } finally {
      restore();
    }
  });

  test('API error before any text -> sorry; after some text -> a cut-off note', async () => {
    const restore = quiet();
    try {
      assert.deepEqual(await collect({ provider: scripted([{ throw: new Error('500') }]) }), [{ type: 'error', message: SORRY }]);
      const provider = scripted([{ text: ['Part one.'], calls: [call({ ...GOOD, email: 'bad' })] }, { throw: new Error('500') }]);
      const events = await collect({ provider });
      assert.match(textOf(events), /^Part one\.\n\n\(The answer was cut off/);
    } finally {
      restore();
    }
  });

  test('inquiry sent, then the model goes quiet or fails -> the visitor still hears it was sent', async () => {
    const restore = quiet();
    try {
      assert.equal(textOf(await collect({ provider: scripted([{ calls: [call()] }, {}]) })), SENT);
      assert.equal(textOf(await collect({ provider: scripted([{ calls: [call()] }, { throw: new Error('500') }]) })), SENT);
      assert.equal(textOf(await collect({ provider: scripted([{ text: ['Sending.'], calls: [call()] }, {}]) })), `Sending.\n\n${SENT}`);
    } finally {
      restore();
    }
  });

  test('a tool call on the last round is not run (the model could not answer after it)', async () => {
    const restore = quiet();
    let sent = 0;
    try {
      const bad = { calls: [call({ ...GOOD, email: 'x' })] };
      const provider = scripted([bad, bad, { text: ['ok, sending'], calls: [call()] }]);
      const events = await collect({ provider, sendInquiry: async () => sent++ });
      assert.equal(sent, 0);
      assert.equal(textOf(events), 'ok, sending');
    } finally {
      restore();
    }
  });

  test('visitor leaves (abort) -> no inquiry, no more events', async () => {
    const restore = quiet();
    let sent = 0;
    try {
      const ctrl = new AbortController();
      const provider = scripted([{ calls: [call()] }, { text: ['after'] }]);
      const orig = provider.turn;
      provider.turn = async (args) => { const r = await orig(args); ctrl.abort(); return r; };
      const events = await collect({ provider, sendInquiry: async () => sent++, signal: ctrl.signal });
      assert.equal(sent, 0);
      assert.deepEqual(events, []);
    } finally {
      restore();
    }
  });

  test('a model that keeps calling tools stops after 3 rounds', async () => {
    const restore = quiet();
    let sent = 0;
    try {
      const bad = { calls: [call({ ...GOOD, email: 'x' })] };
      const provider = scripted([bad, bad, bad, { text: ['never reached'] }]);
      const events = await collect({ provider, sendInquiry: async () => sent++ });
      assert.equal(provider.seen.length, 3);
      assert.equal(sent, 0);
      assert.deepEqual(events.at(-1), { type: 'error', message: SORRY });
    } finally {
      restore();
    }
  });
});

describe('inquiryEmailText', () => {
  test('lists the fields and the plain-text chat', () => {
    const text = inquiryEmailText('site.test', { ...GOOD, phone: '+1 555 0100' }, {
      page: '/about',
      transcript: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'assistant', content: [{ type: 'tool_use' }] }],
    });
    assert.match(text, /Name: {2}Ana/);
    assert.match(text, /Phone: \+1 555 0100/);
    assert.match(text, /Page: {2}\/about/);
    assert.match(text, /Visitor: hi\nBot: hello\n/);
    assert.doesNotMatch(text, /tool_use/);
  });
});
