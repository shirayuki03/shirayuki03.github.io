const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { webcrypto, createHash } = require('node:crypto');
const source = fs.readFileSync(require('node:path').join(__dirname, '../clambon-auth.js'), 'utf8');
const pendingKey = 'clambon.oauth.pending.v1';
const sessionKey = 'clambon.oauth.session.v1';
function setup(href = 'https://clambon.net/playground.html', initial = {}) {
  const storage = new Map(Object.entries(initial));
  const calls = [];
  const replies = [];
  const clock = { now: Date.now() };
  class TestDate extends Date { static now() { return clock.now; } }
  const location = { href, assign(value) { this.assigned = value; } };
  const history = { replaceState(_, __, path) { this.path = path; } };
  const window = { location, history };
  const context = { window, URL, URLSearchParams, TextEncoder, Uint8Array, AbortController, Date: TestDate,
    crypto: webcrypto, btoa: value => Buffer.from(value, 'binary').toString('base64'), setTimeout, clearTimeout,
    sessionStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    async fetch(url, options) {
      calls.push({ url, options });
      const next = replies.shift();
      if (!next) throw Error('Unexpected network request');
      return { ok: next.status >= 200 && next.status < 300, status: next.status, json: async () => next.body };
    }
  };
  vm.runInNewContext(source, context);
  return { auth: window.ClambonAuth, storage, calls, replies, location, history, clock };
}
async function callbackSetup() {
  const env = setup();
  await env.auth.login();
  const pending = JSON.parse(env.storage.get(pendingKey));
  const result = setup(`https://clambon.net/playground.html?code=test-code&state=${pending.state}`, Object.fromEntries(env.storage));
  result.replies.push({ status: 200, body: { access_token: 'test-access-token', token_type: 'Bearer', expires_in: 3600,
    id_token: 'unused-id-token', refresh_token: 'unused-refresh-token' } },
    { status: 200, body: { sub: 'test-sub', email: 'tester@example.com' } });
  return { ...result, pending };
}
test('Google login uses S256 PKCE and unpredictable per-request state, no client secret', async () => {
  const env = setup();
  await env.auth.login();
  const url = new URL(env.location.assigned);
  const pending = JSON.parse(env.storage.get(pendingKey));
  assert.equal(url.pathname, '/oauth2/authorize');
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(pending.verifier).digest('base64url'));
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('identity_provider'), 'Google');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://clambon.net/playground.html');
  assert.equal(url.searchParams.get('client_secret'), null);
  assert.equal(url.searchParams.get('state'), pending.state);
  await env.auth.login();
  assert.notEqual(JSON.parse(env.storage.get(pendingKey)).state, pending.state);
});
test('missing, mismatched, and expired state fail without any token request; callback is removed', async () => {
  const cases = [null, { state: 'other', createdAt: Date.now() }, { state: 'expected', createdAt: Date.now() - 610000 }];
  for (const pending of cases) {
    const env = setup('https://clambon.net/playground.html?code=secret-code&state=expected#editor',
      pending ? { [pendingKey]: JSON.stringify(pending) } : {});
    const result = await env.auth.initialize();
    assert.equal(result.error, 'state');
    assert.equal(env.calls.length, 0);
    assert.equal(env.history.path, '/playground.html#editor');
    assert.equal(env.storage.has(pendingKey), false);
  }
});
test('code is consumed once, userInfo verifies profile, only access token is stored', async () => {
  const env = await callbackSetup();
  const result = await env.auth.initialize();
  assert.equal(result.signedIn, true);
  assert.equal(result.email, 'tester@example.com');
  assert.equal(env.calls.length, 2);
  const body = new URLSearchParams(env.calls[0].options.body);
  assert.equal(body.get('code_verifier'), env.pending.verifier);
  assert.equal(body.get('code'), 'test-code');
  assert.equal(body.get('client_secret'), null);
  assert.equal(env.calls[1].options.headers.Authorization, 'Bearer test-access-token');
  const stored = env.storage.get(sessionKey);
  assert.equal(stored.includes('unused-id-token'), false);
  assert.equal(stored.includes('unused-refresh-token'), false);
  assert.equal(env.storage.has(pendingKey), false);
  const again = await env.auth.initialize();
  assert.equal(again.signedIn, false);
  assert.equal(env.calls.length, 2);
});
test('profile failure never creates a signed-in session', async () => {
  const env = await callbackSetup();
  env.replies[1] = { status: 401 };
  assert.equal((await env.auth.initialize()).signedIn, false);
  assert.equal(env.storage.has(sessionKey), false);
});
test('connection test sends only empty JSON and access token; throttling is handled', async () => {
  const env = await callbackSetup();
  await env.auth.initialize();
  env.replies.push({ status: 200, body: { answer: 'fixed response', is_sample: true } });
  assert.equal(await env.auth.testConnection(), 'fixed response');
  const request = env.calls.at(-1);
  assert.equal(request.options.body, '{}');
  assert.equal(request.options.headers.Authorization, 'Bearer test-access-token');
  assert.equal(request.options.credentials, 'omit');
  assert.equal(request.options.referrerPolicy, 'no-referrer');
  env.replies.push({ status: 429 });
  await assert.rejects(env.auth.testConnection(), { code: 'throttled' });
  env.replies.push({ status: 401 });
  await assert.rejects(env.auth.testConnection(), { code: 'session' });
  assert.equal(env.auth.signedIn(), false);
});
test('invalid and expired saved sessions make no requests; logout clears tokens', async () => {
  for (const data of [{}, { accessToken: 'expired', expiresAt: Date.now() - 1 }]) {
    const env = setup(undefined, { [sessionKey]: JSON.stringify(data) });
    assert.equal((await env.auth.initialize()).signedIn, false);
    assert.equal(env.calls.length, 0);
  }
  const env = await callbackSetup();
  await env.auth.initialize();
  env.auth.logout();
  assert.equal(env.storage.has(sessionKey), false);
  assert.equal(new URL(env.location.assigned).searchParams.get('logout_uri'), 'https://clambon.net/playground.html');
});
test('unregistered site origins cannot start login', async () => {
  const env = setup('https://example.org/playground.html');
  await assert.rejects(env.auth.login(), { code: 'origin' });
  assert.equal(env.location.assigned, undefined);
});
test('AI questions require a successful enabled handshake and enforce input limits', async () => {
  const env = await callbackSetup();
  await env.auth.initialize();
  await assert.rejects(env.auth.ask('Explain', null), { code: 'session' });
  assert.equal(env.calls.length, 2);
  env.replies.push({ status: 200, body: { answer: 'connected', is_sample: true, ai_enabled: true } });
  await env.auth.testConnection();
  assert.equal(env.auth.canAsk(), true);
  await assert.rejects(env.auth.ask('x', 'x'.repeat(20001)), { code: 'input' });
  assert.equal(env.calls.length, 3);
  env.replies.push({ status: 200, body: { answer: '<script>text only</script>', is_sample: false, model_id: 'amazon.nova-lite-v1:0' } });
  const result = await env.auth.ask('Explain', 'print(5)');
  assert.equal(result.answer, '<script>text only</script>');
  assert.deepEqual(JSON.parse(env.calls.at(-1).options.body), { question: 'Explain', code: 'print(5)' });
  env.auth.logout();
  assert.equal(env.auth.canAsk(), false);
});
test('disabled API turns off AI; timeouts are not retried', async () => {
  const env = await callbackSetup();
  await env.auth.initialize();
  env.replies.push({ status: 200, body: { answer: 'connected', is_sample: true, ai_enabled: true } });
  await env.auth.testConnection();
  env.replies.push({ status: 504 });
  const before = env.calls.length;
  await assert.rejects(env.auth.ask('Explain', null), { code: 'timeout' });
  assert.equal(env.calls.length, before + 1);
  env.replies.push({ status: 503 });
  await assert.rejects(env.auth.ask('Explain', null), { code: 'disabled' });
  assert.equal(env.auth.canAsk(), false);
});
test('a failed connection recheck revokes previous AI readiness', async () => {
  const env = await callbackSetup();
  await env.auth.initialize();
  env.replies.push({ status: 200, body: { answer: 'connected', is_sample: true, ai_enabled: true } });
  await env.auth.testConnection();
  assert.equal(env.auth.canAsk(), true);
  env.replies.push({ status: 403 });
  await assert.rejects(env.auth.testConnection(), { code: 'forbidden' });
  assert.equal(env.auth.canAsk(), false);
  const before = env.calls.length;
  await assert.rejects(env.auth.ask('Explain', null), { code: 'session' });
  assert.equal(env.calls.length, before);
});

for (const scope of ['daily_user_limit', 'daily_global_limit']) {
  test(`${scope} blocks sends through rechecks and expires at the server reset time`, async () => {
    const env = await callbackSetup();
    await env.auth.initialize();
    const connected = { status: 200, body: { answer: 'connected', is_sample: true, ai_enabled: true } };
    env.replies.push(connected);
    await env.auth.testConnection();
    const resetAt = env.clock.now + 60000;
    env.replies.push({ status: 429, body: { error: scope, reset_at: new Date(resetAt).toISOString() } });
    await assert.rejects(env.auth.ask('Explain', null), { code: scope });
    assert.equal(env.auth.canAsk(), false);
    assert.equal(env.auth.quotaStatus().scope, scope);
    const before = env.calls.length;
    await assert.rejects(env.auth.ask('Explain', null));
    assert.equal(env.calls.length, before);
    env.replies.push(connected);
    await env.auth.testConnection();
    assert.equal(env.auth.canAsk(), false);
    env.clock.now = resetAt;
    assert.equal(env.auth.quotaStatus(), null);
    assert.equal(env.auth.canAsk(), true);
  });
}
