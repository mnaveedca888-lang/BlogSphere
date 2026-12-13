const crypto = require('crypto');
const {
  getCategories,
  jsonResponse,
  parseBody,
  sanitizeRichText,
  supabaseGet,
  supabaseRequest
} = require('./_supabase');

const SITE_URL = 'https://blogsphere.info';
const TEST_SLUG = 'rankyak-connection-test';

function secretMatches(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function normalizeSlug(value = '') {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

exports.handler = async event => {
  if (event.httpMethod !== 'POST') {
    return jsonResponse(405, { error: 'Method not allowed.' });
  }

  const expectedSecret = String(process.env.RANKYAK_WEBHOOK_SECRET || '').trim();
  if (!expectedSecret) {
    console.error('RankYak webhook: RANKYAK_WEBHOOK_SECRET is not configured.');
    return jsonResponse(500, { error: 'Webhook is not configured.' });
  }

  const headers = event.headers || {};
  const providedSecret = headers['x-rankyak-secret'] || headers['X-RankYak-Secret'] || '';
  if (!secretMatches(providedSecret, expectedSecret)) {
    return jsonResponse(401, { error: 'Invalid secret' });
  }

  let payload;
  try {
    payload = parseBody(event);
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON body.' });
  }

  if (payload.event === 'ping') {
    return jsonResponse(200, { ok: true });
  }

  const article = payload.article || {};
  const slug = normalizeSlug(article.slug || article.title || '');
  const title = String(article.title || '').trim();
  if (!slug || !title) {
    return jsonResponse(400, { error: 'Article slug and title are required.' });
  }

  // RankYak's connection-test sample must be answered without saving it.
  if (slug === TEST_SLUG) {
    return jsonResponse(200, { ok: true, url: `${SITE_URL}/${slug}/` });
  }

  try {
    const existingRows = await supabaseGet(
      `/rest/v1/posts?select=id,slug,status&slug=eq.${encodeURIComponent(slug)}`
    );
    const existing = Array.isArray(existingRows) ? existingRows[0] : null;

    // Never overwrite a live post from the webhook. Updates to a published
    // article go through Abdul's approval workflow instead.
    if (existing && existing.status === 'published') {
      return jsonResponse(200, { ok: true, url: `${SITE_URL}/${slug}/`, status: 'published' });
    }

    const categories = await getCategories();
    const business = categories.find(category => category.name === 'Business');
    const now = new Date().toISOString();
    const values = {
      title,
      slug,
      excerpt: String(article.excerpt || article.meta_description || ''),
      content: sanitizeRichText(article.html || ''),
      featured_image: String(article.header_image_url || ''),
      category: 'Business',
      category_id: business ? business.id : null,
      tags: [],
      author: 'Abdul Daim',
      // Always land as a draft: Abdul approves each article (facts + 3:2
      // images) before it goes live, even though RankYak automation is on.
      status: 'draft',
      meta_title: String(article.meta_title || title),
      meta_description: String(article.meta_description || article.excerpt || ''),
      published_at: null,
      updated_at: now
    };

    if (existing) {
      await supabaseRequest(`/rest/v1/posts?id=eq.${encodeURIComponent(existing.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify(values)
      });
    } else {
      await supabaseRequest('/rest/v1/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ ...values, created_at: now })
      });
    }

    return jsonResponse(200, { ok: true, url: `${SITE_URL}/${slug}/`, status: 'draft' });
  } catch (error) {
    console.error('RankYak webhook failed:', error.message || 'Unknown error');
    return jsonResponse(500, { error: 'Unable to save the article.' });
  }
};
