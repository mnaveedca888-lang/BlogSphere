const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildPages, publicFiles } = require('../scripts/build-pages');
const { categoryPaginationEntries, articleLastmod, ARTICLE_LASTMOD_OVERRIDES, STATIC_LASTMOD_OVERRIDES } = require('../scripts/generate-sitemap');
const adapter = require('../functions/api/adapter.cjs');

// Static generation (23 Nov 2026) needs post data; the test fixture keeps
// the suite offline and deterministic. The build throws on a failed fetch,
// so tests must not depend on the live API.
process.env.BLOGSPHERE_CONTENT_JSON = path.resolve(__dirname, 'fixtures', 'public-data.json');

test('build publishes only the allowlisted site and Pages metadata', async () => {
  await buildPages();
  const output = path.resolve(__dirname, '..', 'dist');
  const files = fs.readdirSync(output).sort();
  const expected = [
    ...publicFiles,
    '_headers',
    '_redirects',
    '_routes.json',
    'slugs.json',
    'index.html',
    // Static article pages (fixture slugs) and category/static directories.
    'test-tech-post',
    'test-business-post',
    'test-guide-france',
    'Technology',
    'Business',
    'Home-Decor',
    'Make-Money-Online',
    'Health-Fitness',
    'about',
    'contact',
    'privacy-policy',
    'terms-and-conditions',
    'disclaimer',
    'editorial-policy',
    'author',
    'Health-Tools'
  ].sort();
  assert.deepEqual(files, expected);

  for (const blocked of ['server.js', 'netlify', 'functions', 'package.json', 'package-lock.json', '.env.example', '.dev.vars.example', 'phase1-supabase']) {
    assert.equal(fs.existsSync(path.join(output, blocked)), false, `${blocked} must not be published`);
  }
  assert.equal(
    fs.readFileSync(path.join(output, 'deployment-config.js'), 'utf8'),
    "window.BLOGSPHERE_API_PLATFORM = 'cloudflare';\n"
  );
});

test('static generation renders article pages with full meta and content', async () => {
  await buildPages();
  const output = path.resolve(__dirname, '..', 'dist');

  const business = fs.readFileSync(path.join(output, 'test-business-post', 'index.html'), 'utf8');
  // Title truncated to 60 chars at a word boundary, with no site suffix.
  const title = business.match(/<title>([^<]*)<\/title>/)[1];
  assert.ok(title.length <= 60, `title too long: ${title}`);
  // Self-referencing canonical and og:url, never the homepage.
  assert.ok(business.includes('<link rel="canonical" href="https://blogsphere.info/test-business-post/" />'));
  assert.ok(business.includes('<meta property="og:url" content="https://blogsphere.info/test-business-post/" />'));
  // Full body text is in the raw HTML, with Article JSON-LD.
  assert.ok(business.includes('The business post body starts here'));
  assert.ok(business.includes('"@type": "Article"'));
  assert.match(business, /\/script\.js\?v=[a-f0-9]{12}/);
  assert.equal(business.includes('/script.js?v=20261123'), false);
  // The over-long stored meta description is derived from the body instead.
  assert.equal(business.includes('deliberately far too long'), false);
  // The body's leading H1 is dropped; the page has exactly one H1 (the title).
  assert.equal((business.match(/<h1/g) || []).length, 1);

  // Internal /article?id= links are rewritten to the clean form.
  const tech = fs.readFileSync(path.join(output, 'test-tech-post', 'index.html'), 'utf8');
  assert.ok(tech.includes('href="/test-business-post/"'));
  assert.equal(tech.includes('/article?id='), false);

  // French content gets lang="fr".
  const french = fs.readFileSync(path.join(output, 'test-guide-france', 'index.html'), 'utf8');
  assert.ok(french.includes('<html lang="fr">'));

  // slugs.json lists every published slug, sorted.
  const slugs = JSON.parse(fs.readFileSync(path.join(output, 'slugs.json'), 'utf8'));
  assert.deepEqual(slugs, ['test-business-post', 'test-guide-france', 'test-tech-post']);

  // Homepage carries rendered cards, real links and the real post count.
  const home = fs.readFileSync(path.join(output, 'index.html'), 'utf8');
  assert.ok(home.includes('<strong id="hero-stat-articles">3</strong>'));
  assert.ok(home.includes('href="/test-tech-post/"'));
  assert.ok(home.includes('href="/test-business-post/"'));
  assert.ok(home.includes('href="/test-guide-france/"'));

  // Category pages carry their posts.
  const techCategory = fs.readFileSync(path.join(output, 'Technology', 'index.html'), 'utf8');
  assert.ok(techCategory.includes('href="/test-tech-post/"'));
  const businessCategory = fs.readFileSync(path.join(output, 'Business', 'index.html'), 'utf8');
  assert.ok(businessCategory.includes('href="/test-business-post/"'));
});

test('static article hydration preserves generated article content', () => {
  const script = fs.readFileSync(path.resolve(__dirname, '..', 'script.js'), 'utf8');
  assert.ok(script.includes('const hasStaticArticleContent'));
  assert.ok(script.includes('if (!hasStaticArticleContent) {'));
  assert.ok(script.includes('if (contentNode) contentNode.innerHTML = buildArticleContent(post);'));
  assert.ok(script.indexOf('if (!hasStaticArticleContent) {') < script.indexOf('if (contentNode) contentNode.innerHTML = buildArticleContent(post);'));
});

test('sitemap freshness overrides reflect genuine 1 Dec 2026 updates', () => {
  assert.equal(articleLastmod({ slug: 'jensen-huang-affair-nvidia-investigation', updated_at: '2026-11-11T00:00:00.000Z' }), '2026-12-01');
  assert.equal(ARTICLE_LASTMOD_OVERRIDES['jensen-huang-affair-nvidia-investigation'], '2026-12-01');
  assert.equal(STATIC_LASTMOD_OVERRIDES['/about'], '2026-12-01');
  assert.equal(STATIC_LASTMOD_OVERRIDES['/privacy-policy'], '2026-12-01');
  assert.equal(STATIC_LASTMOD_OVERRIDES['/disclaimer'], '2026-12-01');
});

test('category pages generate static 15-article pages and pagination sitemap URLs', async () => {
  const output = path.resolve(__dirname, '..', 'dist');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blogsphere-category-pagination-'));
  const fixturePath = path.join(tempDir, 'posts.json');
  const originalContentPath = process.env.BLOGSPHERE_CONTENT_JSON;
  const categoryCounts = {
    Technology: 31,
    Business: 16,
    'Home Decor': 16,
    'Make Money Online': 14,
    'Health & Fitness': 15
  };
  const posts = [];
  let id = 1000;

  for (const [category, count] of Object.entries(categoryCounts)) {
    for (let index = 1; index <= count; index += 1) {
      const timestamp = new Date(Date.UTC(2026, 10, 23, 0, 0, index)).toISOString();
      const slugCategory = category.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      posts.push({
        id: id++,
        slug: `${slugCategory}-pagination-${index}`,
        title: `${category} Pagination Article ${index}`,
        category,
        status: 'published',
        published_at: timestamp,
        created_at: timestamp,
        updated_at: timestamp,
        thumb: 'https://images.pexels.com/photos/123/test.jpeg',
        summary: `A test summary for ${category} pagination article ${index}.`,
        excerpt: `A test summary for ${category} pagination article ${index}.`,
        readTime: '5 min read',
        author: 'Admin',
        content: `<p>Test body for ${category} pagination article ${index}.</p>`
      });
    }
  }

  try {
    fs.writeFileSync(fixturePath, JSON.stringify({ posts }));
    process.env.BLOGSPHERE_CONTENT_JSON = fixturePath;
    await buildPages();

    const readPage = (...parts) => fs.readFileSync(path.join(output, ...parts), 'utf8');
    const articleCount = (html) => (html.match(/<a class="tech-article"/g) || []).length;
    const techPage1 = readPage('Technology', 'index.html');
    const techPage2 = readPage('Technology', 'page', '2', 'index.html');
    const techPage3 = readPage('Technology', 'page', '3', 'index.html');
    const homeDecorPage2 = readPage('Home-Decor', 'page', '2', 'index.html');

    assert.equal(articleCount(techPage1), 15);
    assert.equal(articleCount(techPage2), 15);
    assert.equal(articleCount(techPage3), 1);
    assert.match(techPage1, /<a class="page-number pagination-next" href="\/Technology\/page\/2\/"/);
    assert.match(techPage1, /<a class="page-number pagination-previous disabled" href="\/Technology\/"/);
    assert.match(techPage2, /<link rel="canonical" href="https:\/\/blogsphere\.info\/Technology\/page\/2\/" \/>/);
    assert.match(techPage2, /<a class="page-number pagination-previous" href="\/Technology\/"/);
    assert.match(techPage2, /<a class="page-number pagination-next" href="\/Technology\/page\/3\/"/);
    assert.match(techPage3, /<a class="page-number pagination-next disabled" href="\/Technology\/page\/3\/"/);

    assert.equal(articleCount(readPage('Home-Decor', 'index.html')), 15);
    assert.equal(articleCount(homeDecorPage2), 1);
    assert.match(homeDecorPage2, /<link rel="canonical" href="https:\/\/blogsphere\.info\/Home-Decor\/page\/2\/" \/>/);
    assert.match(homeDecorPage2, /<a class="page-number pagination-previous" href="\/Home-Decor\/"/);
    assert.match(homeDecorPage2, /<a class="page-number pagination-next disabled" href="\/Home-Decor\/page\/2\/"/);

    for (const category of ['Make-Money-Online', 'Health-Fitness']) {
      const categoryPage = readPage(category, 'index.html');
      assert.equal(articleCount(categoryPage), category === 'Make-Money-Online' ? 14 : 15);
      assert.equal(categoryPage.includes('<nav class="pagination"'), false);
      assert.equal(fs.existsSync(path.join(output, category, 'page', '2', 'index.html')), false);
    }

    const newestByCategory = Object.fromEntries(
      Object.entries(categoryCounts).map(([category]) => [`/${category.replaceAll(' ', '-')}`, '2026-11-23'])
    );
    const sitemapEntries = categoryPaginationEntries(posts, newestByCategory).join('\n');
    assert.ok(sitemapEntries.includes('<loc>https://blogsphere.info/Technology/page/2/</loc>'));
    assert.ok(sitemapEntries.includes('<loc>https://blogsphere.info/Technology/page/3/</loc>'));
    assert.ok(sitemapEntries.includes('<loc>https://blogsphere.info/Home-Decor/page/2/</loc>'));
    assert.equal(sitemapEntries.includes('/Make-Money-Online/page/2/'), false);
    assert.equal(sitemapEntries.includes('/Health-Fitness/page/2/'), false);
  } finally {
    if (originalContentPath === undefined) delete process.env.BLOGSPHERE_CONTENT_JSON;
    else process.env.BLOGSPHERE_CONTENT_JSON = originalContentPath;
    fs.rmSync(tempDir, { recursive: true, force: true });
    await buildPages();
  }
});

test('preview builds prevent indexing while the master build keeps production SEO files', async () => {
  const output = path.resolve(__dirname, '..', 'dist');
  const sourceRobots = fs.readFileSync(path.resolve(__dirname, '..', 'robots.txt'), 'utf8').replace(/\r\n/g, '\n');
  const sourceSitemap = fs.readFileSync(path.resolve(__dirname, '..', 'sitemap.xml'), 'utf8');
  const originalPages = process.env.CF_PAGES;
  const originalBranch = process.env.CF_PAGES_BRANCH;

  try {
    process.env.CF_PAGES = '1';
    process.env.CF_PAGES_BRANCH = 'master';
    await buildPages();
    assert.equal(fs.readFileSync(path.join(output, 'robots.txt'), 'utf8').replace(/\r\n/g, '\n'), sourceRobots);
    assert.equal(fs.readFileSync(path.join(output, '_headers'), 'utf8').includes('X-Robots-Tag: noindex'), false);

    process.env.CF_PAGES_BRANCH = 'cloudflare-migration';
    await buildPages();
    assert.equal(fs.readFileSync(path.join(output, 'robots.txt'), 'utf8'), 'User-agent: *\nDisallow: /\n');
    assert.equal(fs.readFileSync(path.join(output, 'sitemap.xml'), 'utf8'), sourceSitemap);
    assert.equal(fs.readFileSync(path.join(output, '_headers'), 'utf8').includes('X-Robots-Tag: noindex, nofollow'), true);
  } finally {
    if (originalPages === undefined) delete process.env.CF_PAGES;
    else process.env.CF_PAGES = originalPages;
    if (originalBranch === undefined) delete process.env.CF_PAGES_BRANCH;
    else process.env.CF_PAGES_BRANCH = originalBranch;
    await buildPages();
  }
});

test('all Netlify handlers are mapped to Pages API paths', () => {
  assert.deepEqual(Object.keys(adapter.handlers).sort(), [
    '/api/admin/categories',
    '/api/admin/comments',
    '/api/admin/login',
    '/api/admin/logout',
    '/api/admin/password-change',
    '/api/admin/password-recovery',
    '/api/admin/password-recovery-request',
    '/api/admin/password-recovery-update',
    '/api/admin/posts',
    '/api/admin/session',
    '/api/admin/upload',
    '/api/admin/users',
    '/api/categories',
    '/api/comments',
    '/api/contact',
    '/api/health',
    '/api/posts',
    '/api/public-data',
    '/api/session'
  ]);
});

test('Pages requests are translated into the Netlify event shape', async () => {
  const request = new Request('https://blogsphere.pages.dev/api/comments?post_id=12', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: 'sample=value',
      'CF-Connecting-IP': '198.51.100.10',
      'X-Nf-Client-Connection-Ip': '203.0.113.99'
    },
    body: '{"body":"hello"}'
  });
  const event = await adapter.toNetlifyEvent(request);
  assert.equal(event.httpMethod, 'POST');
  assert.equal(event.path, '/api/comments');
  assert.equal(event.queryStringParameters.post_id, '12');
  assert.equal(event.headers.cookie, 'sample=value');
  assert.equal(event.headers['x-nf-client-connection-ip'], '198.51.100.10');
  assert.equal(event.body, '{"body":"hello"}');
  assert.equal(event.isBase64Encoded, false);
});

test('Pages adapter removes spoofable Netlify IP headers when Cloudflare IP is absent', async () => {
  const event = await adapter.toNetlifyEvent(new Request('https://blogsphere.pages.dev/api/comments', {
    headers: {
      'X-Nf-Client-Connection-Ip': '203.0.113.99',
      'X-Forwarded-For': '203.0.113.99'
    }
  }));
  assert.equal(event.headers['x-nf-client-connection-ip'], undefined);
  assert.equal(event.headers['x-forwarded-for'], '203.0.113.99');
});

test('comment rate limiting ignores X-Forwarded-For and uses only trusted normalized IPs', () => {
  const comments = require('../netlify/functions/api-comments');
  assert.equal(comments.requestIp({
    headers: {
      'x-nf-client-connection-ip': '198.51.100.10',
      'x-forwarded-for': '203.0.113.99'
    }
  }), '198.51.100.10');
  assert.equal(comments.requestIp({ headers: { 'x-forwarded-for': '203.0.113.99' } }), '');
});

test('Pages response adapter preserves status and cookie headers', () => {
  const response = adapter.toResponse({
    statusCode: 201,
    headers: { 'Content-Type': 'application/json', 'Set-Cookie': 'session=opaque; HttpOnly; Secure' },
    body: '{"ok":true}'
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(response.headers.get('set-cookie'), 'session=opaque; HttpOnly; Secure');
});

test('health and unknown API routes return the expected response', async () => {
  const health = await adapter.dispatch(new Request('https://blogsphere.pages.dev/api/health'));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const unknown = await adapter.dispatch(new Request('https://blogsphere.pages.dev/api/not-a-route'));
  assert.equal(unknown.status, 404);
});

test('JSON request bodies reach existing handlers when read-only mode is explicitly disabled', async () => {
  const response = await adapter.dispatch(new Request('https://blogsphere.pages.dev/api/contact', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  }), { BLOGSPHERE_READ_ONLY: 'false' });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    ok: false,
    message: 'Name, email, subject, and message are required.'
  });
});

test('Cloudflare defaults to blocking every non-GET API method on all registered routes', async () => {
  for (const route of Object.keys(adapter.handlers)) {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const response = await adapter.dispatch(new Request(`https://blogsphere.pages.dev${route}`, { method }));
      assert.equal(response.status, 403, `${method} ${route} should be blocked by default`);
      assert.equal(response.headers.get('cache-control'), 'no-store');
    }
  }

  const unknownPost = await adapter.dispatch(new Request('https://blogsphere.pages.dev/api/not-a-route', { method: 'POST' }));
  assert.equal(unknownPost.status, 403);
});

test('Cloudflare read-only mode leaves public and logged-out session GETs available', async () => {
  const session = await adapter.dispatch(new Request('https://blogsphere.pages.dev/api/session'));
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { user: null });

  const adminSession = await adapter.dispatch(new Request('https://blogsphere.pages.dev/api/admin/session'));
  assert.equal(adminSession.status, 200);
  assert.deepEqual(await adminSession.json(), { user: null });
});

test('Supabase-backed GET APIs fail with a non-cacheable 503 when credentials are absent', async () => {
  for (const route of [
    '/api/categories',
    '/api/posts',
    '/api/public-data',
    '/api/comments?post_id=1',
    '/api/admin/categories',
    '/api/admin/comments',
    '/api/admin/posts',
    '/api/admin/users'
  ]) {
    const response = await adapter.dispatch(new Request(`https://blogsphere.pages.dev${route}`));
    assert.equal(response.status, 503, `${route} should fail closed without Supabase credentials`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      error: 'API is unavailable in this static-only preview.'
    });
  }
});

test('public category reads use the anon key without requiring the service-role key', async () => {
  const originalFetch = global.fetch;
  const originalUrl = process.env.SUPABASE_URL;
  const originalAnonKey = process.env.SUPABASE_ANON_KEY;
  const originalServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const calls = [];

  process.env.SUPABASE_URL = 'https://supabase.example';
  process.env.SUPABASE_ANON_KEY = 'test-anon-key';
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), headers: options.headers });
    return new Response(JSON.stringify([{
      id: 1,
      name: 'Technology',
      slug: 'technology',
      description: null,
      created_at: '2026-01-01T00:00:00Z'
    }]), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const response = await adapter.dispatch(
      new Request('https://blogsphere.pages.dev/api/categories'),
      {
        SUPABASE_URL: process.env.SUPABASE_URL,
        SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY
      }
    );
    assert.equal(response.status, 200);
    assert.equal((await response.json())[0].name, 'Technology');
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/rest\/v1\/categories\?select=\*&order=name.asc/);
    assert.equal(calls[0].headers.apikey, 'test-anon-key');
    assert.equal(calls[0].headers.Authorization, 'Bearer test-anon-key');
  } finally {
    global.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalUrl;
    if (originalAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = originalAnonKey;
    if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
  }
});

test('public post APIs use only the anon key', async () => {
  const originalFetch = global.fetch;
  const originalUrl = process.env.SUPABASE_URL;
  const originalAnonKey = process.env.SUPABASE_ANON_KEY;
  const originalServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const calls = [];

  process.env.SUPABASE_URL = 'https://supabase.example';
  process.env.SUPABASE_ANON_KEY = 'test-anon-key';
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), headers: options.headers });
    const body = String(url).includes('/rest/v1/categories')
      ? [{ id: 2, name: 'Technology', slug: 'technology', description: null, created_at: '2026-01-01T00:00:00Z' }]
      : [{
        id: 1,
        title: 'Public article',
        slug: 'public-article',
        category_id: 2,
        status: 'published',
        published_at: '2026-01-01T00:00:00Z',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z'
      }];
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  try {
    for (const route of ['/api/posts', '/api/public-data']) {
      const response = await adapter.dispatch(
        new Request(`https://blogsphere.pages.dev${route}`),
        {
          SUPABASE_URL: process.env.SUPABASE_URL,
          SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY
        }
      );
      assert.equal(response.status, 200, route);
      assert.ok(calls.every(call => call.headers.apikey === 'test-anon-key'));
      assert.ok(calls.every(call => call.headers.Authorization === 'Bearer test-anon-key'));
    }
    assert.equal(calls.length, 4);
    assert.equal(
      calls.filter(call => call.url.includes('/rest/v1/posts?')).length,
      2
    );
    assert.ok(calls.filter(call => call.url.includes('/rest/v1/posts?')).every(call =>
      call.url.includes('/rest/v1/posts?select=id,slug,title,category_id,category,published_at,created_at,featured_image,excerpt,tags,author,status,meta_title,meta_description,updated_at,content&status=eq.published&deleted_at=is.null&order=published_at.desc.nullslast,created_at.desc.nullslast,id.desc')
    ));
  } finally {
    global.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalUrl;
    if (originalAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = originalAnonKey;
    if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
  }
});

test('admin database APIs still require the service-role binding', async () => {
  const response = await adapter.dispatch(
    new Request('https://blogsphere.pages.dev/api/admin/users'),
    {
      BLOGSPHERE_READ_ONLY: 'false',
      SUPABASE_URL: 'https://supabase.example',
      SUPABASE_ANON_KEY: 'test-anon-key'
    }
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: 'API is unavailable in this static-only preview.'
  });
});

test('public comment reads use anon for post validation and service role for approved comments only', async () => {
  const originalFetch = global.fetch;
  const originalUrl = process.env.SUPABASE_URL;
  const originalAnonKey = process.env.SUPABASE_ANON_KEY;
  const originalServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const calls = [];

  process.env.SUPABASE_URL = 'https://supabase.example';
  process.env.SUPABASE_ANON_KEY = 'test-anon-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), headers: options.headers });
    const body = String(url).includes('/rest/v1/posts') ? [{ id: 1 }] : [
      {
        id: 1,
        post_id: 1,
        status: 'approved',
        name: 'Approved visitor',
        body: 'Public comment',
        reply: null,
        reply_at: null,
        created_at: '2026-11-14T10:00:00.000Z',
        email: 'private@example.com',
        rate_limit_hash: 'private-rate-limit-value'
      },
      {
        id: 2,
        post_id: 1,
        status: 'pending',
        name: 'Pending visitor',
        body: 'Pending comment',
        reply: null,
        reply_at: null,
        created_at: '2026-11-14T10:01:00.000Z'
      },
      {
        id: 3,
        post_id: 1,
        status: 'rejected',
        name: 'Rejected visitor',
        body: 'Rejected comment',
        reply: null,
        reply_at: null,
        created_at: '2026-11-14T10:02:00.000Z'
      },
      {
        id: 4,
        post_id: 99,
        status: 'approved',
        name: 'Other-post visitor',
        body: 'Comment for another post',
        reply: null,
        reply_at: null,
        created_at: '2026-11-14T10:03:00.000Z'
      }
    ];
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  try {
    const response = await adapter.dispatch(
      new Request('https://blogsphere.pages.dev/api/comments?post_id=1'),
      {
        SUPABASE_URL: process.env.SUPABASE_URL,
        SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
        SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY
      }
    );
    assert.equal(response.status, 200);
    const comments = await response.json();
    assert.deepEqual(comments, [{
      id: 1,
      name: 'Approved visitor',
      body: 'Public comment',
      reply: null,
      reply_at: null,
      created_at: '2026-11-14T10:00:00.000Z'
    }]);
    assert.equal(JSON.stringify(comments).includes('private@example.com'), false);
    assert.equal(JSON.stringify(comments).includes('private-rate-limit-value'), false);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers.apikey, 'test-anon-key');
    assert.equal(calls[0].headers.Authorization, 'Bearer test-anon-key');
    assert.match(calls[0].url, /\/rest\/v1\/posts\?/);
    assert.match(calls[0].url, /status=eq\.published&deleted_at=is\.null&limit=1/);
    assert.equal(calls[1].headers.apikey, 'test-service-role-key');
    assert.equal(calls[1].headers.Authorization, 'Bearer test-service-role-key');
    assert.match(calls[1].url, /\/rest\/v1\/comments\?/);
    assert.match(calls[1].url, /post_id=eq\.1/);
    assert.match(calls[1].url, /status=eq\.approved&order=created_at\.asc/);
    const commentsUrl = new URL(calls[1].url);
    assert.equal(commentsUrl.searchParams.get('select'), 'id,post_id,status,name,body,reply,reply_at,created_at');
  } finally {
    global.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalUrl;
    if (originalAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = originalAnonKey;
    if (originalServiceRoleKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalServiceRoleKey;
  }
});

test('handlers reject unsupported methods when read-only mode is explicitly disabled', async () => {
  const testBindings = {
    BLOGSPHERE_READ_ONLY: 'false',
    SUPABASE_URL: 'https://unused.invalid',
    SUPABASE_ANON_KEY: 'test-anon-placeholder',
    SUPABASE_SERVICE_ROLE_KEY: 'test-service-placeholder'
  };
  for (const route of Object.keys(adapter.handlers)) {
    const response = await adapter.dispatch(
      new Request(`https://blogsphere.pages.dev${route}`, { method: 'OPTIONS' }),
      testBindings
    );
    assert.equal(response.status, 405, `${route} should reject OPTIONS`);
  }
});
