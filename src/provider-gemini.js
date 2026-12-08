// Gemini provider for chat-core.js. Needs a Gemini API key from Google AI Studio (the free tier works).

// The web build of the SDK: plain fetch, no Google Cloud auth library. It runs on Workers and Node 22+ and
// bundles cleanly.
import { GoogleGenAI, ApiError, ThinkingLevel } from '@google/genai/web';

// Tried in order: if one model errors or stays silent before answering, the next one takes over.
// Each model has its own free-tier quota, so a backup covers the moment the first is busy.
// Override with the CHAT_MODEL variable (a comma-separated list). Gemini 2.5 models reject thinkingLevel.
export const GEMINI_DEFAULT_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.1-flash-lite'];
const FIRST_CHUNK_MS = 10_000; // give up on a model that hasn't started answering by then

// Worth trying the next model: overloaded, rate limited, timed out, or the model isn't available to this key.
const tryNext = (err) => !(err instanceof ApiError) || [404, 408, 429, 500, 502, 503, 504].includes(err.status);

// Gemini stops with one of these when its filters block an answer.
const BLOCKED = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION', 'LANGUAGE']);

/**
 *   apiKey        Gemini API key
 *   model         optional model id, or a comma-separated list tried in order; defaults to GEMINI_DEFAULT_MODELS
 *   baseURL       optional API base URL (only for tests against a stand-in server)
 *   firstChunkMs  optional, how long a model may stay silent before the next one is tried (tests shorten it)
 */
export function geminiProvider({ apiKey, model, baseURL, firstChunkMs = FIRST_CHUNK_MS } = {}) {
  const models = model ? String(model).split(',').map((m) => m.trim()).filter(Boolean) : GEMINI_DEFAULT_MODELS;
  const client = new GoogleGenAI({
    apiKey: apiKey || 'missing',
    // No SDK retries: the next model in the list is the retry, so a visitor never waits through back-offs.
    httpOptions: { ...(baseURL ? { baseUrl: baseURL } : {}), timeout: 30_000, retryOptions: { attempts: 1 } },
  });

  // One call to one model. Throws if the model fails; `spoke` tells the caller whether text already reached the visitor.
  async function attempt(modelId, { history, systemPrompt, tool, onText, signal }, state) {
    const ctrl = new AbortController();
    const stopIfVisitorLeft = () => ctrl.abort();
    signal?.addEventListener('abort', stopIfVisitorLeft);
    const silent = setTimeout(() => ctrl.abort(), firstChunkMs);
    try {
      const stream = await client.models.generateContentStream({
        model: modelId,
        contents: history,
        config: {
          systemInstruction: systemPrompt,
          ...(tool ? { tools: [{ functionDeclarations: [{ name: tool.name, description: tool.description, parametersJsonSchema: tool.schema }] }] } : {}),
          // Chat answers don't need deep thinking; a low level keeps replies quick.
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          maxOutputTokens: 4096,
          abortSignal: ctrl.signal,
        },
      });

      const parts = []; // everything the model said, thought signatures included, sent back as-is
      const calls = [];
      let finish = '';
      let blocked = false;
      let usage = {};
      for await (const chunk of stream) {
        clearTimeout(silent); // it has started answering
        if (chunk.promptFeedback?.blockReason) blocked = true;
        if (chunk.usageMetadata) usage = chunk.usageMetadata;
        const candidate = chunk.candidates?.[0];
        if (candidate?.finishReason) finish = candidate.finishReason;
        for (const part of candidate?.content?.parts || []) {
          parts.push(part);
          if (part.functionCall) {
            calls.push({ id: part.functionCall.id, name: part.functionCall.name, args: part.functionCall.args || {} });
          } else if (part.text && !part.thought) {
            state.spoke = true;
            onText(part.text);
          }
        }
      }

      let status = 'ok';
      if (blocked || BLOCKED.has(finish)) status = 'blocked';
      else if (finish === 'MAX_TOKENS' || finish === 'MALFORMED_FUNCTION_CALL') status = 'cut';
      return {
        status,
        calls,
        reply: { role: 'model', parts },
        usage: { model: modelId, input: usage.promptTokenCount, cached: usage.cachedContentTokenCount, output: usage.candidatesTokenCount },
      };
    } finally {
      clearTimeout(silent);
      signal?.removeEventListener('abort', stopIfVisitorLeft);
    }
  }

  return {
    configured: Boolean(apiKey),
    label: `gemini ${models.join('>')}`,

    start(messages) {
      // Gemini calls the bot's side "model".
      return messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
    },

    async turn(args) {
      let lastError;
      for (const modelId of models) {
        const state = { spoke: false };
        try {
          return await attempt(modelId, args, state);
        } catch (err) {
          // Stop if the visitor left, the visitor already saw part of this answer, or the error won't change.
          if (args.signal?.aborted || state.spoke || !tryNext(err)) throw err;
          console.error(`gemini ${modelId} failed, trying the next model: ${err instanceof ApiError ? err.status : err?.name || err}`);
          lastError = err;
        }
      }
      throw lastError;
    },

    addResults(history, reply, results) {
      history.push(reply);
      history.push({
        role: 'user',
        parts: results.map(({ call, ok, content }) => ({
          functionResponse: { ...(call.id ? { id: call.id } : {}), name: call.name, response: ok ? { output: content } : { error: content } },
        })),
      });
    },

    describeError(err) {
      if (err instanceof ApiError) {
        if (err.status === 402) return 'billing (402): the Google project has prepaid billing with no credits left. Top up in AI Studio, or use a key from a project without billing (free tier)';
        if (err.status === 429) return 'rate limited (429): free-tier quota used up, or too many requests';
        if (err.status === 400 || err.status === 403) return `rejected (${err.status}), check the API key and model: ${err.message}`;
        return `API error ${err.status}: ${err.message}`;
      }
      return String(err?.stack || err);
    },
  };
}
