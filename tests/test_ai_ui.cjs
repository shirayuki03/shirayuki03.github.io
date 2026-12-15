// Exercise the actual AI UI handlers using a small DOM, without Google or AWS.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const app = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
const ui = app.slice(app.indexOf('function appendAiMessage('), app.indexOf('function sendExtensionInput('));
class Node {
  constructor() { this.value = ''; this.textContent = ''; this.dataset = {}; this.children = []; this.listeners = {}; this.hidden = false; this.disabled = false; this.checked = true; }
  addEventListener(type, callback) { this.listeners[type] = callback; }
  append(...children) { this.children.push(...children); }
  focus() {}
  get lastElementChild() { return this.children.at(-1); }
  set innerHTML(_) { throw Error('AI content must not be interpreted as HTML'); }
  trigger(type) { return this.listeners[type]?.({ preventDefault() {}, key: '' }); }
}
function setup(savedStorage = new Map()) {
  const nodes = new Map();
  const node = selector => { if (!nodes.has(selector)) nodes.set(selector, new Node()); return nodes.get(selector); };
  const storage = new Map();
  const authState = { signedIn: true, ready: true };
  const calls = [];
  const auth = { signedIn: () => authState.signedIn, canAsk: () => authState.signedIn && authState.ready,
    ask: async (...args) => { calls.push(args); return { answer: '<img src=x onerror=alert(1)>', stop_reason: 'end_turn' }; },
    testConnection: async () => 'connected', login: async () => {}, logout: async () => {} };
  const context = vm.createContext({ document: { querySelector: node, querySelectorAll: () => [], createElement: () => new Node() },
    window: { ClambonAuth: auth, ClambonLearning: { saveEditor() {} } },
    sessionStorage: { setItem: (key, value) => storage.set(key, value), getItem: key => storage.get(key) ?? null, removeItem: key => storage.delete(key) },
    localStorage: { setItem: (key, value) => savedStorage.set(key, value), getItem: key => savedStorage.get(key) ?? null },
    msg: key => key, Date });
  vm.runInContext(`const aiForm = document.querySelector('#aiForm'), aiQuestion = document.querySelector('#aiQuestion'),
    aiSendButton = document.querySelector('#aiSendButton'), aiMessages = document.querySelector('#aiMessages'),
    aiStatus = document.querySelector('#aiStatus'), editor = document.querySelector('#codeEditor');
    let aiReplyPending = false, aiReplyStatus = '', aiAuthReady = true, aiAuthBusy = false, aiAuthEmail = 'test@example.com',
    aiAuthError = '', aiConnectionMessage = ''; const aiDraftKey = 'draft', projectNameStorageKey = 'project-name';\n${ui}`, context);
  return { node, auth, authState, calls, storage, run: code => vm.runInContext(code, context) };
}
test('signed-out users cannot submit, even by invoking the form handler', async () => {
  const env = setup();
  env.node('#aiQuestion').value = 'Explain';
  env.authState.signedIn = false;
  env.run('renderAiAuth()');
  assert.equal(env.node('#aiSendButton').disabled, true);
  assert.equal(env.node('#aiConnectionButton').disabled, true);
  assert.equal(env.node('#aiLoginButton').hidden, false);
  await env.node('#aiForm').trigger('submit');
  assert.equal(env.calls.length, 0);
});
test('pending request blocks duplicate sends, logout and test; answer is plain text', async () => {
  const env = setup();
  let finish;
  env.auth.ask = async (...args) => { env.calls.push(args); return new Promise(resolve => { finish = resolve; }); };
  env.node('#aiQuestion').value = 'Explain';
  env.node('#codeEditor').value = 'print(5)';
  const first = env.node('#aiForm').trigger('submit');
  assert.equal(env.node('#aiQuestion').disabled, true);
  assert.equal(env.node('#aiLogoutButton').disabled, true);
  assert.equal(env.node('#aiConnectionButton').disabled, true);
  await env.node('#aiForm').trigger('submit');
  assert.equal(env.calls.length, 1);
  finish({ answer: '<script>literal text</script>', stop_reason: 'end_turn' });
  await first;
  const message = env.node('#aiMessages').lastElementChild;
  assert.equal(message.children[1].textContent, '<script>literal text</script>');
  assert.equal(env.node('#aiQuestion').value, '');
  assert.equal(env.node('#aiQuestion').disabled, false);
});
test('failed send keeps question and error available for language rendering; no automatic retry', async () => {
  const env = setup();
  env.auth.ask = async (...args) => { env.calls.push(args); throw Object.assign(Error(), { code: 'throttled' }); };
  env.node('#aiQuestion').value = 'Keep this draft';
  await env.node('#aiForm').trigger('submit');
  assert.equal(env.node('#aiQuestion').value, 'Keep this draft');
  assert.equal(env.node('#aiStatus').textContent, 'ai.throttledError');
  env.run('renderAiReplyStatus()');
  assert.equal(env.node('#aiStatus').textContent, 'ai.throttledError');
  assert.equal(env.calls.length, 1);
});
test('oversized code never reaches the API and unchecked attachment sends null', async () => {
  const env = setup();
  env.node('#aiQuestion').value = 'Explain';
  env.node('#codeEditor').value = 'x'.repeat(20001);
  await env.node('#aiForm').trigger('submit');
  assert.equal(env.calls.length, 0);
  assert.equal(env.node('#aiStatus').textContent, 'ai.inputError');
  env.node('#aiAttachCode').checked = false;
  await env.node('#aiForm').trigger('submit');
  assert.equal(env.calls[0][1], null);
});
test('expired session removes stale readiness and disables send', () => {
  const env = setup();
  env.run("aiConnectionMessage = 'ai.ready'");
  env.authState.signedIn = false;
  env.run('renderAiAuth()');
  assert.equal(env.node('#aiConnectionStatus').textContent, '');
  assert.equal(env.node('#aiSendButton').disabled, true);
});
test('login round trip restores project name, code, question and attachment', () => {
  const env = setup();
  env.node('#projectName').value = 'My project';
  env.node('#codeEditor').value = 'print(123)';
  env.node('#aiQuestion').value = 'My question';
  env.node('#aiAttachCode').checked = false;
  env.run('saveAiLoginDraft()');
  env.node('#projectName').value = '';
  env.node('#codeEditor').value = '';
  env.node('#aiQuestion').value = '';
  env.node('#aiAttachCode').checked = true;
  env.run('restoreAiLoginDraft()');
  assert.equal(env.node('#projectName').value, 'My project');
  assert.equal(env.node('#codeEditor').value, 'print(123)');
  assert.equal(env.node('#aiQuestion').value, 'My question');
  assert.equal(env.node('#aiAttachCode').checked, false);
  assert.equal(env.storage.has('draft'), false);
});
test('length-limited answers show an explanation instead of silently ending', async () => {
  const env = setup();
  env.auth.ask = async () => ({ answer: 'Partial answer', stop_reason: 'max_tokens' });
  env.node('#aiQuestion').value = 'Explain';
  await env.node('#aiForm').trigger('submit');
  assert.equal(env.node('#aiStatus').textContent, 'ai.answerLimited');
});

test('a fresh page restores project name even without an OAuth draft', () => {
  const saved = new Map();
  const before = setup(saved);
  before.node('#projectName').value = 'My renamed project';
  before.node('#projectName').trigger('input');
  const after = setup(saved);
  after.node('#projectName').value = 'Default project';
  after.run('restoreProjectName(); restoreAiLoginDraft()');
  assert.equal(after.node('#projectName').value, 'My renamed project');
});

test('logout and subsequent login restore the name across separate page instances', async () => {
  const saved = new Map();
  const before = setup(saved);
  before.node('#projectName').value = 'Before logout';
  await before.node('#aiLogoutButton').trigger('click');
  const afterLogout = setup(saved);
  // OAuth scratch storage is intentionally absent: name must have an independent fallback.
  afterLogout.node('#projectName').value = 'Default project';
  afterLogout.run('restoreProjectName(); restoreAiLoginDraft()');
  assert.equal(afterLogout.node('#projectName').value, 'Before logout');
  await afterLogout.node('#aiLoginButton').trigger('click');
  const afterLogin = setup(saved);
  afterLogin.run('restoreProjectName()');
  assert.equal(afterLogin.node('#projectName').value, 'Before logout');
});

test('expired OAuth draft does not erase a saved project name', () => {
  const saved = new Map([['project-name', JSON.stringify('Keep this name')]]);
  const env = setup(saved);
  env.storage.set('draft', JSON.stringify({ projectName: 'Old name', savedAt: Date.now() - 610000 }));
  env.run('restoreProjectName(); restoreAiLoginDraft()');
  assert.equal(env.node('#projectName').value, 'Keep this name');
});

for (const [scope, message] of [['daily_user_limit', 'ai.dailyUserLimit'], ['daily_global_limit', 'ai.dailyGlobalLimit']]) {
  test(`${scope} preserves the draft, explains the limit and disables further sends`, async () => {
    const env = setup();
    env.auth.ask = async () => {
      env.auth.quotaStatus = () => ({ scope, resetAt: Date.now() + 60000 });
      env.auth.canAsk = () => false;
      throw Object.assign(Error(), { code: scope });
    };
    env.node('#aiQuestion').value = 'Keep my question';
    await env.node('#aiForm').trigger('submit');
    assert.equal(env.node('#aiQuestion').value, 'Keep my question');
    assert.equal(env.node('#aiStatus').textContent, message);
    assert.equal(env.node('#aiConnectionStatus').textContent, message);
    assert.equal(env.node('#aiSendButton').disabled, true);
  });
}
