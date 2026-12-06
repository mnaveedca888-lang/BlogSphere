// DIAGNOSTIC — grounding probe for the BlogSphere Assistant.
// Calls BOTH models with the google_search grounding tool and reports the
// exact status + raw error/reply for each, so we know whether grounding is
// unsupported, overloaded, or working. Deployed 6 Dec 2026 ~16:25 PKT.
// Restore assistant-v3.js afterwards.

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

async function probe(apiKey, model) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'What is the latest news about GTA 6?' }] }],
        generationConfig: { maxOutputTokens: 200 },
        tools: [{ google_search: {} }]
      }),
      signal: controller.signal
    });
    const data = await res.json().catch(() => ({}));
    const candidate = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
    const parts = candidate && candidate.content && Array.isArray(candidate.content.parts)
      ? candidate.content.parts : [];
    const reply = parts.map(part => (part && part.text) || '').join('').slice(0, 300);
    const chunks = candidate && candidate.groundingMetadata
      && Array.isArray(candidate.groundingMetadata.groundingChunks)
      ? candidate.groundingMetadata.groundingChunks.length : 0;
    return { model, status: res.status, reply: reply || '(no text)', groundingChunks: chunks, raw: JSON.stringify(data).slice(0, 700) };
  } catch (error) {
    return { model, status: 'error', reply: '', groundingChunks: 0, raw: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timeout);
  }
}

export async function onRequest({ request, env }) {
  try {
    if (request.method !== 'POST') {
      return json(405, { ok: false, message: 'Method not allowed.' });
    }
    const apiKey = String(env.GEMINI_API_KEY || env.GOOGLE_API_KEY || '').trim();
    if (!apiKey) {
      return json(503, { ok: false, configured: false, message: 'Setup pending.' });
    }
    const results = [];
    results.push(await probe(apiKey, 'gemini-3.5-flash-lite'));
    results.push(await probe(apiKey, 'gemini-3.8-flash'));
    return json(200, { ok: true, probes: results });
  } catch (error) {
    return json(502, { ok: false, stage: 'grounding-probe', error: error instanceof Error ? error.message : String(error) });
  }
}
