// Plain-text lead emails for Cloudflare Email Routing (the Worker's send_email binding).
// No Cloudflare imports here, so the tests can run it in Node; src/leads.js wraps the result in an EmailMessage.

// RFC 2047, so names and topics with accents survive the header.
const encodeHeader = (text) => `=?UTF-8?B?${base64(text)}?=`;
function base64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** A raw RFC 5322 message: plain text, UTF-8, base64 body. */
export function rawEmail({ from, fromName, to, replyTo, subject, text }) {
  const body = base64(text).replace(/.{1,76}/g, '$&\r\n');
  const domain = String(from).split('@')[1] || 'localhost';
  return [
    `From: ${fromName ? `${encodeHeader(fromName)} ` : ''}<${from}>`,
    `To: <${to}>`,
    replyTo ? `Reply-To: <${replyTo}>` : null,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].filter((l) => l !== null).join('\r\n');
}

export const SUBJECT_MAX = 90; // keeps the encoded Subject line far below the 998-character mail limit

/** "Chatbot inquiry: <topic> from <name>", shortened to SUBJECT_MAX characters. */
export function inquirySubject({ topic, name }) {
  const s = `Chatbot inquiry: ${topic || 'new message'} from ${name || 'a visitor'}`.replace(/\s+/g, ' ').trim();
  const chars = [...s];
  return chars.length > SUBJECT_MAX ? `${chars.slice(0, SUBJECT_MAX - 1).join('')}…` : s;
}
