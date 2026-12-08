// Run the fake Gemini API on a fixed port for manual checks: node test/serve-fake.mjs [port]
// Then: npx wrangler dev --var GEMINI_API_KEY:stand-in --var GEMINI_BASE_URL:http://127.0.0.1:8799
import http from 'node:http';
import { fakeGemini } from './fakes.mjs';
const [port = '8799'] = process.argv.slice(2);
const fake = await fakeGemini();
// Forward a fixed port to the fake's random one, logging each request line.
http.createServer((req, res) => {
  const upstream = http.request(fake.url + req.url, { method: req.method, headers: req.headers }, (up) => {
    res.writeHead(up.statusCode, up.headers);
    up.pipe(res);
  });
  upstream.on('error', () => res.destroy());
  req.pipe(upstream);
  console.log(`gemini ${req.method} ${req.url}`);
}).listen(Number(port), '127.0.0.1', () => console.log(`fake gemini on http://127.0.0.1:${port}`));
