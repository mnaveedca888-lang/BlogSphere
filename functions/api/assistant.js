// BlogSphere Assistant — Cloudflare Pages Function (v2).
// POST /api/assistant { message, history }
// A short, site-grounded chat that proxies to Google Gemini (free tier).
// The API key lives in the GEMINI_API_KEY Cloudflare env var and is never
// exposed to the browser. Answers are grounded in TWO sources:
//   1. the site's own published articles (fetched from /api/public-data?lite=1)
//   2. Google Search, via Gemini's google_search grounding tool
// Rate-limited per IP; short replies keep free-tier usage small.
// Every failure returns JSON (with a stage marker for diagnosis) — the
// function never throws an uncaught exception to the edge.

const GEMINI_MODEL = 'gemini-2.0-flash';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const GEMINI_TIMEOUT_MS = 15000;
const POSTS_FETCH_TIMEOUT_MS = 8000;
const MAX_MESSAGE_LENGTH = 500;
const MAX_HISTORY_TURNS = 6;
const MAX_CONTEXT_POSTS = 6;
const MAX_SOURCES = 3;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 10; // requests per IP per 10-minute window
const GLOBAL_LIMIT_MAX = 200; // requests per isolate per window (quota guard)
const POSTS_CACHE_TTL_MS = 10 * 60 * 1000;

const STOPWORDS = new Set([
  'what', 'which', 'where', 'when', 'whom', 'whose', 'about', 'there',
  'their', 'theirs', 'these', 'those', 'this', 'that', 'with', 'from',
  'into', 'your', 'yours', 'have', 'been', 'does', 'done', 'should',
  'could', 'would', 'please', 'tell', 'know', 'want', 'need', 'like',
  'best', 'more', 'much', 'many', 'some', 'also', 'than', 'then', 'them',
  'they', 'will', 'just', 'very', 'really', 'article', 'articles', 'blog',
  'post', 'posts', 'website', 'site'
]);

let postsCache = { at: 0, posts: [] };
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

async function loadSitePosts(origin) {
  const now = Date.now();
  if (postsCache.posts.length && now - postsCache.at < POSTS_CACHE_TTL_MS) {
    return postsCache.posts;
  }
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), POSTS_FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(`${origin}/api/public-data?lite=1`, {
        headers: { Accept: 'application/json' },
        signal: controller.signal
      });
      if (!response.ok) return postsCache.posts;
      const data = await response.json();
      const posts = Array.isArray(data.posts) ? data.posts : [];
      const clean = posts
        .filter(post => post && post.slug && post.title)
        .map(post => ({
          title: text(post.title),
          slug: text(post.slug),
          excerpt: text(post.excerpt || '').slice(0, 220),
          category: text(post.category || '')
        }));
      if (clean.length) postsCache = { at: now, posts: clean };
      return postsCache.posts;
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    return postsCache.posts;
  }
}

function keywords(message) {
  return text(message)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(word => word.length >= 4 && !STOPWORDS.has(word));
}

function findRelevantPosts(posts, message) {
  const words = keywords(message);
  if (!words.length || !posts.length) return [];
  const scored = posts.map(post => {
    const haystack = `${post.title} ${post.excerpt} ${post.category}`.toLowerCase();
    let score = 0;
    for (const word of words) {
      if (haystack.includes(word)) score += word.length >= 6 ? 2 : 1;
    }
    return { post, score };
  });
  return scored
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CONTEXT_POSTS)
    .map(item => item.post);
}

function buildSystemInstruction(relevantPosts) {
  const context = relevantPosts.length
    ? relevantPosts
        .map(post => `- "${post.title}" (${post.category || 'BlogSphere'}): ${post.excerpt} — https://blogsphere.info/${post.slug}/`)
        .join('\n')
    : 'No closely matching BlogSphere article was found for this question.';
  return [
    'You are the BlogSphere Assistant, a friendly helper on the BlogSphere blog (blogsphere.info), a UK blog covering Technology, Business, Home Decor, Health & Fitness and Make Money Online.',
    'Answer in simple UK English. Keep answers short: 2 to 4 short paragraphs at most, then stop.',
    'You have two sources: the BlogSphere articles below, and Google Search results (used automatically for current or external information). Prefer the BlogSphere articles when one fits the question, and recommend it by name with its link.',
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

async function callGemini(apiKey, systemInstruction, history, message, useGrounding) {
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
    const response = await fetch(GEMINI_URL, {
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

async function askGemini(apiKey, systemInstruction, history, message) {
  try {
    return await callGemini(apiKey, systemInstruction, history, message, true);
  } catch (error) {
    // Grounding is not available for every key/model: fall back to a plain
    // ungrounded call instead of failing the whole chat.
    if (error && error.status === 429) throw error;
    if (error && error.name === 'AbortError') throw error;
    return callGemini(apiKey, systemInstruction, history, message, false);
  }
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

    stage = 'posts';
    const origin = new URL(request.url).origin;
    const posts = await loadSitePosts(origin);
    const relevant = findRelevantPosts(posts, message);

    stage = 'gemini';
    const { reply, grounding } = await askGemini(
      apiKey,
      buildSystemInstruction(relevant),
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
    if (error && error.status === 429) {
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
