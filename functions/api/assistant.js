// DIAGNOSTIC ONLY — minimal Gemini probe for the BlogSphere Assistant.
// Replaces the full assistant temporarily to isolate the 502:
// does the Gemini fetch itself work from this Pages Function?
// Deployed 6 Dec 2026 ~15:56 PKT. Restore assistant-v3.js afterwards.

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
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
    let payload = {};
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === 'object') payload = parsed;
    } catch {
      payload = {};
    }
    const message = String(payload.message || '').trim();
    if (!message) {
      return json(400, { ok: false, message: 'Please send a message.' });
    }
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent', {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: message }] }],
        generationConfig: { maxOutputTokens: 200 }
      })
    });
    const data = await res.json().catch(() => ({}));
    const text = (data
      && Array.isArray(data.candidates)
      && data.candidates[0]
      && data.candidates[0].content
      && Array.isArray(data.candidates[0].content.parts))
      ? data.candidates[0].content.parts.map(part => (part && part.text) || '').join('')
      : '';
    return json(200, {
      ok: true,
      geminiStatus: res.status,
      reply: text || '(empty reply)',
      raw: JSON.stringify(data).slice(0, 600)
    });
  } catch (error) {
    return json(502, {
      ok: false,
      stage: 'minimal-catch',
      error: error instanceof Error ? error.message : String(error)
    });
  }
}
