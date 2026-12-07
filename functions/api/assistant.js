// BlogSphere Assistant — Cloudflare Pages Function (v3.1, date fix).
// v3.1: injects the server's current date/time (Asia/Karachi) into every
// prompt, and tells the model honestly whether the grounded (live-search)
// call succeeded — so a plain fallback no longer claims it can browse.
// POST /api/assistant { message, history, context }
// A short, site-grounded chat that proxies to Google Gemini (free tier).
// The API key lives in the GEMINI_API_KEY Cloudflare env var and is never
// exposed to the browser. Answers are grounded in TWO sources:
//   1. the site's own articles — the browser sends the most relevant ones
//      (it already loads the post list on every page), so this function
//      NEVER fetches the site's own API (a Pages Function must not call
//      its own origin's Function routes).
//   2. Google Search, via Gemini's google_search grounding tool.
// Models are tried in order: gemini-3.5-flash-lite first (fast, free tier
// with capacity on 6 Dec 2026), gemini-3.8-flash as fallback. Older models
// (2.0-flash, 2.5-flash) are retired by Google and answer 404.
// Rate-limited per IP; short replies keep free-tier usage small.
// Every failure returns JSON (with a stage marker for diagnosis) — the
// function never throws an uncaught exception to the edge.

const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const GEMINI_TIMEOUT_MS = 15000;
const MAX_MESSAGE_LENGTH = 500;
const MAX_HISTORY_TURNS = 6;
const MAX_CONTEXT_POSTS = 6;
const MAX_SOURCES = 3;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 10; // requests per IP per 10-minute window
const GLOBAL_LIMIT_MAX = 200; // requests per isolate per window (quota guard)

const rateLimits = new Map();
let globalBucket = { count: 0, resetAt: 0 };

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json'
    }
  });
}

function text(value) {
  return String(value || '').trim();
}

function clientIp(request) {
  const cfIp = request.headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim();
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return 'unknown';
}

function checkRateLimit(key, max) {
  const now = Date.now();
  const entry = rateLimits.get(key);
  if (!entry || now >= entry.resetAt) {
    rateLimits.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  if (entry.count >= max) return false;
  entry.count += 1;
  return true;
}

function checkGlobalLimit() {
  const now = Date.now();
  if (now >= globalBucket.resetAt) {
    globalBucket = { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS };
    return true;
  }
  if (globalBucket.count >= GLOBAL_LIMIT_MAX) return false;
  globalBucket.count += 1;
  return true;
}

function cleanContext(payload) {
  const context = [];
  if (!Array.isArray(payload.context)) return context;
  for (const item of payload.context.slice(0, MAX_CONTEXT_POSTS)) {
    if (!item || typeof item !== 'object') continue;
    const title = text(item.title).slice(0, 200);
    const slug = text(item.slug).slice(0, 200);
    if (!title || !slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) continue;
    context.push({
      title,
      slug,
      excerpt: text(item.excerpt || '').slice(0, 220),
      category: text(item.category || '').slice(0, 60)
    });
  }
  return context;
}

function buildSystemInstruction(relevantPosts, todayText, searchAvailable) {
  const context = relevantPosts.length
    ? relevantPosts
        .map(post => `- "${post.title}" (${post.category || 'BlogSphere'}): ${post.excerpt} — https://blogsphere.info/${post.slug}/`)
        .join('\n')
    : 'No closely matching BlogSphere article was found for this question.';
  return [
    'You are the BlogSphere Assistant, a friendly helper on the BlogSphere blog (blogsphere.info), a UK blog covering Technology, Business, Home Decor, Health & Fitness and Make Money Online.',
    `Today is ${todayText}. Use this date when the user asks what today is, what day it is, or about current events — do not say you do not know the date.`,
    searchAvailable
      ? 'Google Search results are available in this answer (used automatically for current or external information).'
      : 'Live web search is UNAVAILABLE for this answer, so do not claim you can browse the live web or check current events in real time. Answer from the BlogSphere articles and your general knowledge. If the user asks for very fresh news, say plainly that live search is unavailable right now and point them to the closest article. You also cannot access the user\'s personal calendar — say so plainly if asked.',
    'Answer in simple UK English. Keep answers short: 2 to 4 short paragraphs at most, then stop.',
    searchAvailable ? 'You have two sources: the BlogSphere articles below, and Google Search results (used automatically for current or external information). Prefer the BlogSphere articles when one fits the question, and recommend it by name with its link.' : 'Your sources are the BlogSphere articles below and your general knowledge. Prefer the BlogSphere articles when one fits the question, and recommend it by name with its link.',
    'When you use a Google Search result, say where the information comes from and do not present it as BlogSphere content.',
    'Never invent prices, dates, statistics, product details or facts. If you do not know something, say so plainly and suggest the closest article instead.',
    'Do not give personal medical, financial or legal advice. For health or money questions, give general information only and point to the relevant article or suggest speaking to a qualified professional.',
    'BlogSphere articles for context:',
    context
  ].join('\n');
}

function extractReply(data) {
  const candidate = data
    && Array.isArray(data.candidates)
    && data.candidates[0] ? data.candidates[0] : null;
  if (!candidate) return { reply: '', grounding: [] };
  const parts = candidate.content && Array.isArray(candidate.content.parts)
    ? candidate.content.parts : [];
  const reply = parts
    .map(part => (part && typeof part.text === 'string' ? part.text : ''))
    .join('')
    .trim();
  const chunks = candidate.groundingMetadata
    && Array.isArray(candidate.groundingMetadata.groundingChunks)
    ? candidate.groundingMetadata.groundingChunks : [];
  const grounding = chunks
    .map(chunk => (chunk && chunk.web ? chunk.web : null))
    .filter(web => web && typeof web.uri === 'string' && web.uri.startsWith('http'))
    .map(web => ({ title: text(web.title || web.uri), url: web.uri }));
  return { reply, grounding };
}

async function callGemini(apiKey, model, systemInstruction, history, message, useGrounding) {
  const contents = [];
  for (const turn of history) {
    contents.push({
      role: turn.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: turn.text }]
    });
  }
  contents.push({ role: 'user', parts: [{ text: message }] });

  const body = {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents,
    generationConfig: { temperature: 0.7, maxOutputTokens: 600 }
  };
  if (useGrounding) body.tools = [{ google_search: {} }];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  try {
    const response = await fetch(`${GEMINI_BASE_URL}/${model}:generateContent`, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });

    if (response.status === 429) {
      const error = new Error('Gemini quota reached.');
      error.status = 429;
      throw error;
    }
    if (response.status === 404) {
      // A retired model answers 404: retrying it is pointless, and the
      // stage message must say so instead of a generic failure.
      const error = new Error(`Gemini model ${model} is not available (HTTP 404).`);
      error.status = 404;
      throw error;
    }
    if (response.status === 503) {
      const error = new Error(`Gemini model ${model} is overloaded right now (HTTP 503).`);
      error.status = 503;
      throw error;
    }
    if (!response.ok) {
      const error = new Error(`Gemini API request failed with HTTP ${response.status}.`);
      error.status = response.status;
      throw error;
    }
    const data = await response.json();
    const { reply, grounding } = extractReply(data);
    if (!reply) throw new Error('Gemini returned an empty reply.');
    return { reply, grounding };
  } finally {
    clearTimeout(timeout);
  }
}

async function askGemini(apiKey, relevantPosts, todayText, history, message) {
  // Grounded attempts first on every model (the user asked for Google Search
  // alongside the site's own articles), then plain attempts. A grounded call
  // failing must NEVER kill the question: on 6 Dec 2026 the grounded calls
  // answered 429 while plain calls on the same models succeeded, so a
  // grounded failure just means "answer without a web search". Only a 429
  // from a PLAIN call means the project quota really is hit, and then the
  // chain stops at once. Retirement (404) and overload (503) are per model,
  // so the next model is worth trying. A timeout stops the chain.
  let lastError = null;
  for (const model of GEMINI_MODELS) {
    try {
      return await callGemini(apiKey, model, buildSystemInstruction(relevantPosts, todayText, true), history, message, true);
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      lastError = error;
    }
    try {
      return await callGemini(apiKey, model, buildSystemInstruction(relevantPosts, todayText, false), history, message, false);
    } catch (error) {
      if (error && error.name === 'AbortError') throw error;
      lastError = error;
      if (error && error.status === 429) throw error;
    }
  }
  throw lastError || new Error('Gemini request failed.');
}

export async function onRequest({ request, env }) {
  let stage = 'start';
  try {
    if (request.method !== 'POST') {
      return jsonResponse(405, { ok: false, message: 'Method not allowed.' });
    }

    stage = 'key';
    const apiKey = String(env.GEMINI_API_KEY || env.GOOGLE_API_KEY || '').trim();
    if (!apiKey) {
      return jsonResponse(503, {
        ok: false,
        configured: false,
        message: 'The BlogSphere assistant is being set up. Please check back soon.'
      });
    }

    stage = 'rate-limit';
    if (!checkRateLimit(`ip:${clientIp(request)}`, RATE_LIMIT_MAX)
      || !checkGlobalLimit()) {
      return jsonResponse(429, {
        ok: false,
        message: 'You have sent a lot of messages in a short time. Please wait a few minutes and try again.'
      });
    }

    stage = 'parse';
    let payload = {};
    try {
      const parsed = await request.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed;
      }
    } catch {
      payload = {};
    }

    const message = text(payload.message);
    if (!message || message.length > MAX_MESSAGE_LENGTH) {
      return jsonResponse(400, { ok: false, message: 'Please send a message of up to 500 characters.' });
    }

    const history = [];
    if (Array.isArray(payload.history)) {
      for (const turn of payload.history.slice(-MAX_HISTORY_TURNS * 2)) {
        if (!turn || typeof turn !== 'object') continue;
        const role = turn.role === 'assistant' ? 'assistant' : 'user';
        const turnText = text(turn.text).slice(0, 1000);
        if (turnText) history.push({ role, text: turnText });
      }
    }

    stage = 'context';
    const relevant = cleanContext(payload);

    stage = 'gemini';
    const todayText = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Karachi', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
    const { reply, grounding } = await askGemini(
      apiKey,
      relevant,
      todayText,
      history,
      message
    );

    stage = 'respond';
    const siteSources = relevant.slice(0, MAX_SOURCES).map(post => ({
      title: post.title,
      url: `https://blogsphere.info/${post.slug}/`
    }));
    const seen = new Set(siteSources.map(source => source.url));
    const sources = [...siteSources];
    for (const source of grounding) {
      if (sources.length >= MAX_SOURCES) break;
      if (seen.has(source.url)) continue;
      seen.add(source.url);
      sources.push(source);
    }
    return jsonResponse(200, { ok: true, reply, sources });
  } catch (error) {
    if (error && (error.status === 429 || error.status === 503)) {
      return jsonResponse(429, {
        ok: false,
        message: 'The assistant is busy right now. Please try again in a minute.'
      });
    }
    console.error(`BlogSphere assistant failed at stage ${stage}:`, error instanceof Error ? error.message : 'Unknown assistant error.');
    return jsonResponse(502, {
      ok: false,
      stage,
      message: 'The assistant could not answer right now. Please try again shortly.'
    });
  }
}
