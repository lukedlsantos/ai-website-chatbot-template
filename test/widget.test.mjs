// The chat widget in real headless Chrome, against a scripted /api/chat.
// Needs Google Chrome installed (CHROME_PATH overrides the default macOS location).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import puppeteer from 'puppeteer-core';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const WIDGET = fs.readFileSync(new URL('../public/widget.js', import.meta.url), 'utf8');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>widget test</title></head><body style="margin:0;font-family:sans-serif"><main style="height:2000px"><h1>Test page</h1></main>
<script>window.SiteChat={title:'Ask the test site',greeting:'Hi! Ask me anything.',suggestions:['What do you build?','How much is a site?'],
fallbackEmail:'owner@site.test',sentNote:'Sent to the owner.',delayMs:50,stallMs:1500,storageKey:'test-chat'};</script>
<script src="/widget.js"></script></body></html>`;

// What the scripted endpoint says, picked by the visitor's last message.
const ANSWER = [
  'Here is **bold** and a list:',
  '- [About](/about)',
  '- [External](https://example.com/page)',
  '',
  'Email owner@site.test or [write to owner@site.test](mailto:owner@site.test).',
  'Bad: <img src=x onerror="window.__xss=1"> [js](javascript:window.__xss=2) [proto](//evil.test/x) [bs](/\\evil.test/x) <script>window.__xss=3</script>',
  'Marker \u00000\u0000 stays plain.',
  'Spaced [Services page]( /services ) still links.',
  'Labelled [Pricing page](url: /pricing) links too.',
].join('\n');

function startServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/?page-launcher')) {
      // The page brings its own button (a custom button): no built-in launcher, styled from outside.
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(PAGE.replace("storageKey:'test-chat'", "storageKey:'test-chat-own',launcher:false")
        .replace('</head>', '<style>#site-chat{--sc-right:50px}#site-chat::part(head){background:rgb(1, 2, 3)}</style></head>')
        .replace('<h1>Test page</h1>', '<h1>Test page</h1><button id="opener">Chat</button>'));
    }
    if (req.url === '/' || req.url.startsWith('/?')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(PAGE);
    }
    if (req.url === '/widget.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end(WIDGET);
    }
    if (req.url !== '/api/chat') {
      res.writeHead(404);
      return res.end();
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const q = body.messages.at(-1).content;
      const line = (ev) => res.write(`${JSON.stringify(ev)}\n`);
      const stream = () => res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      if (q === 'slow') {
        res.writeHead(429, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: "You're sending messages quickly. Give it a minute and try again." }));
      }
      if (q === 'nokey') {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end('{"error":"chat is not configured"}');
      }
      if (q === 'crash') {
        res.writeHead(500, { 'content-type': 'text/html' });
        return res.end('<h1>Internal error</h1>');
      }
      if (q === 'html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<!doctype html><p>not the API</p>');
      }
      if (q === 'hang') return; // never answers; the widget's stall timer must give up
      stream();
      if (q === 'drop') {
        line({ type: 'text', text: 'Partial ans' });
        line({ type: 'text', text: 'wer here.' });
        await wait(50);
        return res.destroy();
      }
      if (q === 'apierror') {
        line({ type: 'error', message: "Sorry, I couldn't answer that just now. Please try again in a minute." });
        line({ type: 'done' });
        return res.end();
      }
      if (q === 'send') {
        line({ type: 'text', text: 'Sending it now.' });
        line({ type: 'inquiry', ok: true });
        line({ type: 'text', text: '\n\nDone, the owner will reply by email.' });
        line({ type: 'done' });
        return res.end();
      }
      // Default: stream the markdown answer in small pieces, split mid-line to test buffering.
      const payload = ANSWER.match(/[\s\S]{1,7}/g).map((t) => `${JSON.stringify({ type: 'text', text: t })}\n`).join('') + '{"type":"done"}\n';
      for (let i = 0; i < payload.length; i += 13) {
        res.write(payload.slice(i, i + 13));
        await wait(1);
      }
      res.end();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}/`, requests, close: () => server.close() })));
}

let server;
let browser;
before(async () => {
  server = await startServer();
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
});
after(async () => {
  await browser?.close();
  server?.close();
});

async function openPage({ width = 1280, height = 820, mobile = false } = {}) {
  const page = await browser.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    // Failed /api/chat calls are expected in the error tests; anything else is a problem.
    if (m.type() === 'error' && !/status of (429|500|503)|Failed to load resource/.test(m.text())) problems.push(`console: ${m.text()}`);
  });
  page.on('dialog', (d) => { problems.push(`dialog: ${d.message()}`); d.dismiss(); });
  await page.setViewport({ width, height, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 });
  await page.goto(server.url, { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelector('#site-chat')?.shadowRoot.querySelector('.launch.show'));
  return { page, problems };
}

const inShadow = (page, fn, ...args) => page.evaluate((src, ...a) => {
  const root = document.querySelector('#site-chat').shadowRoot;
  return new Function('root', 'args', src)(root, a);
}, fn, ...args);

async function openChat(page) {
  await inShadow(page, `root.querySelector('.launch').click()`);
  await page.waitForFunction(() => document.querySelector('#site-chat').shadowRoot.querySelector('.panel.open'));
}

async function sendText(page, text) {
  const before = await inShadow(page, `return root.querySelectorAll('.msg.bot').length`);
  await inShadow(page, `const t = root.querySelector('textarea'); t.focus(); t.value = args[0]; t.dispatchEvent(new Event('input'));`, text);
  await page.keyboard.press('Enter');
  await page.waitForFunction((n) => {
    const root = document.querySelector('#site-chat').shadowRoot;
    return root.querySelectorAll('.msg.bot').length > n && !root.querySelector('.dots') && !root.querySelector('.send').dataset.busy && root.querySelector('textarea').value === '';
  }, { timeout: 8000 }, before);
  // Wait for the request to finish (busy flag clears; send stays disabled while the box is empty).
  await page.waitForFunction(() => {
    const root = document.querySelector('#site-chat').shadowRoot;
    const t = root.querySelector('textarea');
    t.value = 'x';
    t.dispatchEvent(new Event('input'));
    const free = !root.querySelector('.send').disabled;
    t.value = '';
    t.dispatchEvent(new Event('input'));
    return free;
  }, { timeout: 8000 });
  return inShadow(page, `const b = root.querySelectorAll('.msg.bot'); return { html: b[b.length - 1].innerHTML, text: b[b.length - 1].textContent }`);
}

describe('chat widget', () => {
  test('loads quietly, opens, focuses the box, closes with Escape', async () => {
    const { page, problems } = await openPage();
    assert.equal(await inShadow(page, `return root.querySelector('.launch').getAttribute('aria-expanded')`), 'false');
    await openChat(page);
    await wait(120);
    assert.equal(await inShadow(page, `return root.activeElement && root.activeElement.tagName`), 'TEXTAREA');
    assert.equal(await inShadow(page, `return root.querySelector('.msg.bot').textContent`), 'Hi! Ask me anything.');
    assert.equal(await inShadow(page, `return root.querySelectorAll('.chip').length`), 2);
    assert.equal(await inShadow(page, `return root.querySelector('.send').disabled`), true, 'send is off while the box is empty');
    await page.keyboard.press('Escape');
    assert.equal(await inShadow(page, `return root.querySelector('.panel').classList.contains('open')`), false);
    assert.equal(await inShadow(page, `return root.activeElement && root.activeElement.className`), 'launch show');
    assert.deepEqual(problems, []);
    await page.close();
  });

  test('streams and renders markdown safely (no XSS, no protocol-relative links, no nested links)', async () => {
    const { page, problems } = await openPage();
    await openChat(page);
    const { html } = await sendText(page, 'hello');
    const check = await inShadow(page, `
      const b = [...root.querySelectorAll('.msg.bot')].pop();
      return {
        strong: b.querySelectorAll('strong').length,
        items: b.querySelectorAll('ul > li').length,
        about: b.querySelector('a[href="/about"]')?.getAttribute('target') ?? 'none',
        external: b.querySelector('a[href="https://example.com/page"]')?.getAttribute('rel'),
        mailto: b.querySelectorAll('a[href="mailto:owner@site.test"]').length,
        nested: b.querySelectorAll('a a').length,
        spaced: b.querySelector('a[href="/services"]')?.textContent,
        labelled: b.querySelector('a[href="/pricing"]')?.textContent,
        imgs: b.querySelectorAll('img, script').length,
        js: [...b.querySelectorAll('a')].some((a) => /^javascript:/i.test(a.getAttribute('href'))),
        proto: [...b.querySelectorAll('a')].some((a) => ['//', '/' + String.fromCharCode(92)].some((p) => a.getAttribute('href').startsWith(p))),
      };`);
    assert.equal(check.strong, 1);
    assert.equal(check.items, 2);
    assert.equal(check.about, 'none', 'same-site links open in the same tab');
    assert.equal(check.external, 'noopener');
    assert.equal(check.mailto, 2);
    assert.equal(check.nested, 0, 'no link inside a link');
    assert.equal(check.spaced, 'Services page', 'a link with spaces inside the brackets still works');
    assert.equal(check.labelled, 'Pricing page', 'a link with a copied "url:" label still works');
    assert.equal(check.imgs, 0, 'raw HTML is shown as text');
    assert.equal(check.js, false);
    assert.equal(check.proto, false);
    assert.match(html, /&lt;img/);
    assert.match(html, /Marker 0 stays plain\./, 'a stray link marker in the text is dropped, not swapped for a link');
    assert.equal(await page.evaluate(() => window.__xss), undefined);
    assert.deepEqual(problems, []);
    await page.close();
  });

  test('suggestion chips send and then hide; the request has no greeting and no notes', async () => {
    const { page, problems } = await openPage();
    await openChat(page);
    const count = server.requests.length;
    await inShadow(page, `root.querySelector('.chip').click()`);
    await page.waitForFunction(() => document.querySelector('#site-chat').shadowRoot.querySelectorAll('.msg.bot').length === 2 && !document.querySelector('#site-chat').shadowRoot.querySelector('.dots'));
    assert.equal(server.requests.length, count + 1);
    const body = server.requests.at(-1);
    assert.deepEqual(body.messages, [{ role: 'user', content: 'What do you build?' }]);
    assert.equal(body.page, '/');
    assert.equal(await inShadow(page, `return root.querySelector('.chips').style.display`), 'none');
    assert.deepEqual(problems, []);
    await page.close();
  });

  test('Enter sends once, Shift+Enter makes a new line, no double send while busy', async () => {
    const { page, problems } = await openPage();
    await openChat(page);
    const count = server.requests.length;
    await inShadow(page, `const t = root.querySelector('textarea'); t.focus();`);
    await page.keyboard.type('line one');
    await page.keyboard.down('Shift');
    await page.keyboard.press('Enter');
    await page.keyboard.up('Shift');
    await page.keyboard.type('line two');
    assert.equal(await inShadow(page, `return root.querySelector('textarea').value`), 'line one\nline two');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter'); // a second press while busy must do nothing
    await inShadow(page, `root.querySelector('form').requestSubmit()`);
    await page.waitForFunction(() => !document.querySelector('#site-chat').shadowRoot.querySelector('.dots'));
    await wait(200);
    assert.equal(server.requests.length, count + 1);
    assert.equal(server.requests.at(-1).messages.at(-1).content, 'line one\nline two');
    assert.equal(await inShadow(page, `return root.querySelector('.msg.user').textContent`), 'line one\nline two');
    assert.deepEqual(problems, []);
    await page.close();
  });

  test('inquiry shows the sent note before the answer', async () => {
    const { page, problems } = await openPage();
    await openChat(page);
    const { text } = await sendText(page, 'send');
    assert.match(text, /Sending it now\.\s*Done, the owner will reply by email\./);
    const note = await inShadow(page, `const n = root.querySelector('.sys.ok'); return n && { text: n.textContent, beforeAnswer: n.nextElementSibling.classList.contains('bot') }`);
    assert.deepEqual(note, { text: 'Sent to the owner.', beforeAnswer: true });
    assert.deepEqual(problems, []);
    await page.close();
  });

  test('error states never show raw errors and always free the box again', async () => {
    const { page, problems } = await openPage();
    await openChat(page);
    const cases = {
      slow: /^You're sending messages quickly\. Give it a minute and try again\. You can also email owner@site\.test\.$/,
      nokey: /^Sorry, I couldn't answer that just now\. You can also email owner@site\.test\.$/,
      crash: /^Sorry, I couldn't answer that just now\. You can also email owner@site\.test\.$/,
      html: /^Sorry, I couldn't answer that just now\. You can also email owner@site\.test\.$/,
      apierror: /^Sorry, I couldn't answer that just now\. Please try again in a minute\. You can also email owner@site\.test\.$/,
      drop: /^Partial answer here\.\s*\(The answer was cut off\. Please ask again\.\)$/,
      hang: /^Sorry, I couldn't answer that just now\. You can also email owner@site\.test\.$/,
    };
    for (const [q, expected] of Object.entries(cases)) {
      const { text } = await sendText(page, q);
      assert.match(text, expected, q);
      assert.doesNotMatch(text, /Failed to fetch|TypeError|AbortError|undefined|\{/, q);
    }
    // The chat still works afterwards.
    const { text } = await sendText(page, 'hello');
    assert.match(text, /Here is bold/);
    assert.deepEqual(problems, []);
    await page.close();
  });

  test('survives a reload (same tab), and "new chat" clears it', async () => {
    const { page, problems } = await openPage();
    await openChat(page);
    await sendText(page, 'hello');
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelector('#site-chat')?.shadowRoot.querySelector('.panel.open'));
    assert.equal(await inShadow(page, `return root.querySelectorAll('.msg.user').length`), 1, 'history restored');
    assert.equal(await inShadow(page, `return root.querySelector('.new').hidden`), false);
    await inShadow(page, `root.querySelector('.new').click()`);
    assert.equal(await inShadow(page, `return root.querySelectorAll('.msg').length`), 1, 'only the greeting is left');
    assert.equal(await inShadow(page, `return root.querySelectorAll('.chip').length`), 2, 'suggestions are back');
    assert.equal(await inShadow(page, `return root.querySelector('.new').hidden`), true);
    assert.deepEqual(problems, []);
    await page.close();
  });

  test('works when storage is blocked', async () => {
    const page = await browser.newPage();
    const problems = [];
    page.on('pageerror', (e) => problems.push(e.message));
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(window, 'sessionStorage', { get() { throw new Error('blocked'); } });
    });
    await page.goto(server.url, { waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelector('#site-chat')?.shadowRoot.querySelector('.launch.show'));
    await openChat(page);
    const { text } = await sendText(page, 'hello');
    assert.match(text, /Here is bold/);
    assert.deepEqual(problems, []);
    await page.close();
  });

  test('a long chat only sends the last 24 turns', async () => {
    const { page, problems } = await openPage();
    await page.evaluate(() => {
      const messages = [];
      for (let i = 0; i < 40; i++) messages.push({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` });
      sessionStorage.setItem('test-chat', JSON.stringify({ messages, open: true }));
    });
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelector('#site-chat')?.shadowRoot.querySelector('.panel.open'));
    await sendText(page, 'hello');
    const sent = server.requests.at(-1).messages;
    assert.equal(sent.length, 24);
    assert.equal(sent.at(-1).content, 'hello');
    assert.deepEqual(problems, []);
    await page.close();
  });

  test('a page can bring its own launcher: open/close API, state events, focus return, CSS parts and position', async () => {
    const page = await browser.newPage();
    const problems = [];
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    await page.setViewport({ width: 1280, height: 820 });
    await page.goto(new URL("/?page-launcher", server.url).href, { waitUntil: "load" });
    await page.waitForFunction(() => document.querySelector('#site-chat')?.shadowRoot);
    await page.evaluate(() => {
      window.__ev = [];
      addEventListener('sitechat:state', (e) => window.__ev.push(`${e.detail.open ? 'open' : 'closed'}${e.detail.busy ? '+busy' : ''}`));
      document.getElementById('opener').addEventListener('click', () => window.SiteChat.open());
    });
    await wait(300);
    assert.equal(await inShadow(page, `return getComputedStyle(root.querySelector('.launch')).display`), 'none', 'no built-in launcher');
    await page.focus('#opener');
    await page.keyboard.press('Enter');
    await wait(450);
    assert.equal(await page.evaluate(() => window.SiteChat.isOpen()), true);
    const look = await inShadow(page, `const p = root.querySelector('.panel'); return { right: getComputedStyle(p).right, head: getComputedStyle(root.querySelector('.head')).backgroundColor }`);
    assert.deepEqual(look, { right: '50px', head: 'rgb(1, 2, 3)' }, 'the page sets the position and styles the parts');
    await sendText(page, 'hello');
    await page.keyboard.press('Escape');
    await wait(100);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'opener', 'focus goes back to the page button');
    assert.deepEqual(await page.evaluate(() => window.__ev), ['open', 'open+busy', 'open', 'closed']);
    assert.deepEqual(problems, []);
    await page.close();
  });

  test('phone: round launcher, full-screen panel, no sideways scroll, 16px text box (no iOS zoom)', async () => {
    const { page, problems } = await openPage({ width: 390, height: 844, mobile: true });
    await wait(450); // let the launcher's entrance animation (scale .96 -> 1) finish
    const launch = await inShadow(page, `const r = root.querySelector('.launch').getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]`);
    assert.deepEqual(launch, [52, 52]);
    await openChat(page);
    await sendText(page, 'hello');
    await wait(450); // the panel's open animation
    const box = await inShadow(page, `const r = root.querySelector('.panel').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), font: getComputedStyle(root.querySelector('textarea')).fontSize }`);
    assert.deepEqual(box, { w: 390, h: 844, font: '16px' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(problems, []);
    await page.close();
  });
});
