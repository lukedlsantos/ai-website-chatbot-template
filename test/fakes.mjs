// A stand-in for the Gemini streaming API, so the providers can be tested without keys.
// It picks its behaviour from the visitor's last message:
//   "yes, send it"  -> a send_inquiry call       "badmail"  -> a call with an invalid email
//   "blocked"       -> a safety block            "cutoff"   -> a tool call cut off by max tokens
//   "ratelimit"     -> HTTP 429                  "boom"     -> the connection drops mid-request
//   "midboom"       -> drops after a few words   "twocalls" -> two calls in one reply
//   anything else   -> a short markdown answer
import http from 'node:http';

const INQUIRY = { name: 'Ana Reyes', email: 'ana@example.com', topic: 'New website', message: 'Bakery needs a site with online orders.', phone: '' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function listen(handler) {
  return new Promise((resolve) => {
    const requests = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {};
        requests.push({ url: req.url, headers: req.headers, body });
        handler(req, res, body).catch((err) => {
          console.error('fake failed', err);
          res.destroy();
        });
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

const tooMany = (res, payload) => {
  res.writeHead(429, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
};

// ---------- Gemini (POST /v1/models/{model}:streamGenerateContent?alt=sse) ----------
export function fakeGemini() {
  return listen(async (req, res, body) => {
    if (!/:streamGenerateContent/.test(req.url)) {
      res.writeHead(404);
      return res.end();
    }
    // Model names steer failures: "...-down" answers 503, "...-silent" never answers, "...-404" doesn't exist.
    const modelName = decodeURIComponent(req.url.match(/models\/([^:]+):/)?.[1] || '');
    if (/-down$/.test(modelName)) {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { code: 503, message: 'The model is overloaded.', status: 'UNAVAILABLE' } }));
    }
    if (/-404$/.test(modelName)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { code: 404, message: 'not found', status: 'NOT_FOUND' } }));
    }
    if (/-silent$/.test(modelName)) return; // hangs; the provider's first-chunk timer must move on
    const last = body.contents.at(-1);
    const text = last.parts.find((p) => p.text)?.text || '';
    const fnResp = last.parts.find((p) => p.functionResponse)?.functionResponse;
    if (/ratelimit/.test(text)) return tooMany(res, { error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED' } });
    if (/^boom/.test(text)) return res.destroy();

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const usage = { promptTokenCount: 3000, cachedContentTokenCount: 2800, candidatesTokenCount: 40 };
    const send = (parts, finishReason) =>
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, ...(finishReason ? { finishReason } : {}) }], usageMetadata: usage })}\r\n\r\n`);
    const say = async (t, finish = 'STOP') => {
      const words = t.match(/\S+\s*/g);
      for (let i = 0; i < words.length; i++) {
        send([{ text: words[i] }], i === words.length - 1 ? finish : undefined);
        await wait(2);
      }
    };

    if (fnResp) {
      const call = body.contents.at(-2).parts.find((p) => p.functionCall);
      await say(`Follow-up. result=${JSON.stringify(fnResp.response)} signature=${call?.thoughtSignature || 'none'}`);
    } else if (/yes,? send/i.test(text)) {
      send([{ text: 'Sending it now.' }]);
      send([{ functionCall: { id: 'call_1', name: 'send_inquiry', args: INQUIRY }, thoughtSignature: 'sig123' }], 'STOP');
    } else if (/twocalls/.test(text)) {
      send([
        { functionCall: { id: 'call_a', name: 'send_inquiry', args: INQUIRY }, thoughtSignature: 'sigA' },
        { functionCall: { id: 'call_b', name: 'send_inquiry', args: INQUIRY } },
      ], 'STOP');
    } else if (/badmail/.test(text)) {
      send([{ functionCall: { id: 'call_2', name: 'send_inquiry', args: { ...INQUIRY, email: 'not-an-email' } } }], 'STOP');
    } else if (/cutoff/.test(text)) {
      send([{ functionCall: { id: 'call_3', name: 'send_inquiry', args: INQUIRY } }], 'MAX_TOKENS');
    } else if (/blocked/.test(text)) {
      res.write(`data: ${JSON.stringify({ candidates: [{ finishReason: 'SAFETY' }] })}\r\n\r\n`);
    } else if (/midboom/.test(text)) {
      send([{ text: 'Half an ' }]);
      send([{ text: 'answer ' }]);
      await wait(5);
      return res.destroy();
    } else {
      send([{ text: 'secret reasoning', thought: true }]);
      await say(`Hello from Gemini${modelName.includes('backup') ? ' backup' : ''}. You said: "${text}". **Bold** and [a link](/about).`);
    }
    res.end();
  });
}
