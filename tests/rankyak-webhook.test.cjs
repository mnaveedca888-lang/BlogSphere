const assert = require('node:assert/strict');
const test = require('node:test');

const { handler } = require('../netlify/functions/api-rankyak-webhook');

const TEST_ENV = {
  SUPABASE_URL: 'https://supabase.example',
  SUPABASE_ANON_KEY: 'test-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  RANKYAK_WEBHOOK_SECRET: 'test-webhook-secret'
};

function event(body, secret = TEST_ENV.RANKYAK_WEBHOOK_SECRET, method = 'POST') {
  return {
    httpMethod: method,
    headers: { 'x-rankyak-secret': secret },
    body: JSON.stringify(body)
  };
}

async function withFetch(fetchMock, run) {
  const originalFetch = global.fetch;
  const originalEnv = Object.fromEntries(
    Object.keys(TEST_ENV).map(name => [name, process.env[name]])
  );
  Object.assign(process.env, TEST_ENV);
  global.fetch = fetchMock;
  try {
    await run();
  } finally {
    global.fetch = originalFetch;
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function supabaseMock(existingPosts, calls) {
  return async (input, options = {}) => {
    const url = new URL(String(input));
    const method = options.method || 'GET';
    calls.push({ pathname: url.pathname, method, body: options.body ? JSON.parse(options.body) : null });
    const json = (status, body) => new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' }
    });
    if (url.pathname === '/rest/v1/posts' && method === 'GET') return json(200, existingPosts);
    if (url.pathname === '/rest/v1/categories') return json(200, [{ id: 2, name: 'Business' }]);
    if (url.pathname === '/rest/v1/posts' && (method === 'POST' || method === 'PATCH')) {
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected mocked request: ${method} ${url.pathname}`);
  };
}

test('rejects non-POST and wrong secret, answers ping', async () => {
  assert.equal((await handler(event({}, 'x', 'GET'))).statusCode, 405);
  await withFetch(async () => { throw new Error('no fetch expected'); }, async () => {
    assert.equal((await handler(event({ event: 'ping' }, 'wrong'))).statusCode, 401);
    const ping = await handler(event({ event: 'ping' }));
    assert.equal(ping.statusCode, 200);
    assert.deepEqual(JSON.parse(ping.body), { ok: true });
  });
});

test('connection-test article is answered without saving', async () => {
  const calls = [];
  await withFetch(supabaseMock([], calls), async () => {
    const res = await handler(event({
      event: 'article.published',
      status: 'draft',
      article: { id: 0, slug: 'rankyak-connection-test', title: 'RankYak connection test', html: '<p>x</p>' }
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(calls.length, 0);
  });
});

test('new article is saved as a Business draft', async () => {
  const calls = [];
  await withFetch(supabaseMock([], calls), async () => {
    const res = await handler(event({
      event: 'article.published',
      status: 'published',
      article: {
        id: 123,
        slug: 'new-post',
        title: 'New Post',
        excerpt: 'Excerpt',
        meta_title: 'Meta title',
        meta_description: 'Meta description',
        html: '<p>Hi</p>',
        header_image_url: 'https://example.com/image.webp'
      }
    }));
    assert.equal(res.statusCode, 200);
    const insert = calls.find(call => call.method === 'POST');
    assert.equal(insert.body.status, 'draft');
    assert.equal(insert.body.category, 'Business');
    assert.equal(insert.body.category_id, 2);
    assert.equal(insert.body.author, 'Abdul Daim');
  });
});

test('published post is never overwritten by the webhook', async () => {
  const calls = [];
  const existing = [{ id: 293, slug: 'live-post', status: 'published' }];
  await withFetch(supabaseMock(existing, calls), async () => {
    const res = await handler(event({
      event: 'article.updated',
      status: 'published',
      article: { id: 1, slug: 'live-post', title: 'Changed', html: '<p>y</p>' }
    }));
    assert.equal(res.statusCode, 200);
    assert.equal(calls.filter(call => call.method !== 'GET').length, 0);
  });
});
