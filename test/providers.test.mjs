// The Gemini provider, through the real SDK, against a local stand-in for the Gemini API.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createChatHandler, SORRY, DECLINE } from '../src/chat-core.js';
import { geminiProvider } from '../src/provider-gemini.js';
import { fakeGemini } from './fakes.mjs';

const quiet = () => {
  const { log, error } = console;
  const logs = [];
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => logs.push(a.join(' '));
  return { logs, restore: () => Object.assign(console, { log, error }) };
};

async function chat(handler, text, ip) {
  const res = await handler(new Request('https://site.test/api/chat', {
    method: 'POST',
    headers: { origin: 'https://site.test', 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'assistant', content: 'Hi!' }, { role: 'user', content: text }], page: '/' }),
  }), { ip: ip || text });
  assert.equal(res.status, 200);
  const events = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(events.at(-1), { type: 'done' }, 'every stream ends with done');
  return { events, text: events.filter((e) => e.type === 'text').map((e) => e.text).join('') };
}

for (const [name, makeFake, makeProvider, extra] of [
  ['gemini', fakeGemini, geminiProvider, { signature: 'signature=sig123' }],
]) {
  describe(`${name} provider`, () => {
    let fake;
    let handler;
    const sent = [];
    let log;
    before(async () => {
      fake = await makeFake();
      handler = createChatHandler({
        provider: makeProvider({ apiKey: 'test-key', baseURL: fake.url }),
        systemPrompt: 'You are the test bot.',
        allowedOrigins: ['https://site.test'],
        sendInquiry: async (inquiry) => sent.push(inquiry),
      });
      log = quiet();
    });
    after(async () => {
      log.restore();
      await fake.close();
    });

    test('streams a plain answer and hides thinking', async () => {
      const { text, events } = await chat(handler, 'What do you build?');
      assert.match(text, new RegExp(`^Hello from Gemini\\. You said: "What do you build\\?"\\. \\*\\*Bold\\*\\* and \\[a link\\]\\(/about\\)\\.$`));
      assert.doesNotMatch(text, /secret reasoning/);
      assert.ok(events.filter((e) => e.type === 'text').length > 3, 'arrives in pieces');
    });

    test('sends the system prompt, the tool and the right model', async () => {
      const body = fake.requests.at(-1).body;
      assert.match(fake.requests.at(-1).url, /models\/gemini-3\.5-flash-lite:streamGenerateContent/);
      assert.equal(body.systemInstruction.parts[0].text, 'You are the test bot.');
      assert.deepEqual(body.tools[0].functionDeclarations.map((f) => f.name), ['send_inquiry']);
      assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'LOW');
      assert.equal(fake.requests.at(-1).headers['x-goog-api-key'], 'test-key');
    });

    test('inquiry round trip: sends it, keeps the model state, answers after', async () => {
      const before = sent.length;
      const { text, events } = await chat(handler, 'yes, send it');
      assert.equal(sent.length, before + 1);
      assert.equal(sent.at(-1).email, 'ana@example.com');
      assert.deepEqual(events.filter((e) => e.type === 'inquiry'), [{ type: 'inquiry', ok: true }]);
      assert.match(text, /^Sending it now\.\n\nFollow-up\. /);
      assert.match(text, /Sent\. The owner has the inquiry by email\./);
      assert.match(text, new RegExp(extra.signature), 'thought signature / thinking block sent back');
    });

    test('two calls in one reply -> one inquiry', async () => {
      const before = sent.length;
      const { text } = await chat(handler, 'twocalls');
      assert.equal(sent.length, before + 1);
      assert.match(text, /Follow-up\./);
    });

    test('invalid email goes back as an error, nothing sent', async () => {
      const before = sent.length;
      const { text } = await chat(handler, 'badmail');
      assert.equal(sent.length, before);
      assert.match(text, /email address does not look valid/);
    });

    test('a cut-off tool call is not run', async () => {
      const before = sent.length;
      const { events } = await chat(handler, 'cutoff');
      assert.equal(sent.length, before);
      assert.deepEqual(events, [{ type: 'error', message: SORRY }, { type: 'done' }]);
    });

    test('safety block -> polite decline', async () => {
      assert.equal((await chat(handler, 'blocked')).text, DECLINE);
    });

    test('HTTP 429 from the API -> sorry message, logged as rate limited', async () => {
      const { events } = await chat(handler, 'ratelimit');
      assert.deepEqual(events, [{ type: 'error', message: SORRY }, { type: 'done' }]);
      assert.ok(log.logs.some((l) => /rate limited/.test(l)), 'logs say rate limited');
    });

    test('connection dropped before answering -> sorry message', async () => {
      const { events } = await chat(handler, 'boom');
      assert.deepEqual(events, [{ type: 'error', message: SORRY }, { type: 'done' }]);
    });

    test('connection dropped mid-answer -> keeps the partial text and says it was cut off', async () => {
      const { text, events } = await chat(handler, 'midboom');
      assert.match(text, /^Half an answer/);
      assert.match(text, /The answer was cut off/);
      assert.equal(events.some((e) => e.type === 'error'), false);
    });
  });
}

test('gemini: a model that is down, missing or silent hands over to the next; a model that fails mid-answer does not', async () => {
  const fake = await fakeGemini();
  const log = quiet();
  try {
    const run = async (model, text = 'hello') => {
      const handler = createChatHandler({
        provider: geminiProvider({ apiKey: 'k', baseURL: fake.url, model, firstChunkMs: 300 }),
        systemPrompt: 's', allowedOrigins: ['https://site.test'], sendInquiry: async () => {},
      });
      return chat(handler, text, `${model}-${text}`);
    };
    assert.match((await run('gemini-a-down, gemini-backup')).text, /^Hello from Gemini backup\./);
    assert.match((await run('gemini-a-404,gemini-backup')).text, /^Hello from Gemini backup\./);
    const t = Date.now();
    assert.match((await run('gemini-a-silent,gemini-backup')).text, /^Hello from Gemini backup\./);
    assert.ok(Date.now() - t < 3000, 'moved on after the first-chunk timeout');
    // All models down -> the visitor gets the sorry message.
    assert.deepEqual((await run('gemini-a-down,gemini-b-down')).events, [{ type: 'error', message: SORRY }, { type: 'done' }]);
    // Already said something, then failed: no second model, the answer is marked as cut off.
    const mid = await run('gemini-main,gemini-backup', 'midboom');
    assert.match(mid.text, /^Half an answer/);
    assert.doesNotMatch(mid.text, /backup/);
    // A 400-type error (bad key, bad request) is not worth retrying on another model.
    assert.ok(log.logs.some((l) => /gemini gemini-a-down failed, trying the next model: 503/.test(l)));
  } finally {
    log.restore();
    await fake.close();
  }
});

test('missing key -> provider not configured -> 503', async () => {
  for (const make of [geminiProvider]) {
    const handler = createChatHandler({ provider: make({}), systemPrompt: 's', allowedOrigins: ['https://site.test'], sendInquiry: async () => {} });
    const res = await handler(new Request('https://site.test/api/chat', { method: 'POST', headers: { origin: 'https://site.test' }, body: '{}' }));
    assert.equal(res.status, 503);
  }
});

test('no sendInquiry -> the model gets no tool, and a stray tool call is not run', async () => {
  const fake = await fakeGemini();
  const log = quiet();
  try {
    const handler = createChatHandler({
      provider: geminiProvider({ apiKey: 'k', baseURL: fake.url }),
      systemPrompt: 's', allowedOrigins: ['https://site.test'], sendInquiry: null,
    });
    await chat(handler, 'hello', 'no-tool-1');
    assert.equal(fake.requests.at(-1).body.tools, undefined);
    const { events } = await chat(handler, 'yes, send it', 'no-tool-2');
    assert.equal(events.some((e) => e.type === 'inquiry'), false);
  } finally {
    log.restore();
    await fake.close();
  }
});
