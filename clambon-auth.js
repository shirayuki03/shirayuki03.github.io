/* Public OAuth client: no client secret or AWS credentials belong in this file. */
window.ClambonAuth = (() => {
  "use strict";
  const config = Object.freeze({
    clientId: "63239cncb69bm2s0rm3iq8jba4",
    domain: "https://ap-northeast-10bckfticr.auth.ap-northeast-1.amazoncognito.com",
    apiUrl: "https://6p4dgkcc9g.execute-api.ap-northeast-1.amazonaws.com/ask"
  });
  const pendingKey = "clambon.oauth.pending.v1";
  const sessionKey = "clambon.oauth.session.v1";
  let session = null;
  let aiReady = false;
  let dailyQuota = null;
  const failure = code => Object.assign(new Error(code), { code });
  const redirectUri = () => {
    const url = new URL(window.location.href);
    const local = ["localhost", "127.0.0.1"].includes(url.hostname);
    if (!(url.origin === "https://clambon.net" || local) || url.pathname !== "/playground.html") {
      throw failure("origin");
    }
    return `${url.origin}/playground.html`;
  };
  const base64url = bytes => btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
  const read = key => JSON.parse(sessionStorage.getItem(key) || "null");
  async function request(url, options = {}, timeout = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try { return await fetch(url, { ...options, signal: controller.signal, credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" }); }
    finally { clearTimeout(timer); }
  }
  function clear() {
    session = null;
    aiReady = false;
    dailyQuota = null;
    try { sessionStorage.removeItem(sessionKey); } catch (_) { /* Storage may be blocked. */ }
  }
  function signedIn() {
    if (!session || !Number.isFinite(session.expiresAt) || session.expiresAt <= Date.now() + 30000 ||
        typeof session.accessToken !== "string" || !session.accessToken) return false;
    return true;
  }
  async function profile(token) {
    const response = await request(`${config.domain}/oauth2/userInfo`, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) throw failure("session");
    const user = await response.json();
    if (typeof user.sub !== "string" || !user.sub) throw failure("session");
    return { email: typeof user.email === "string" ? user.email : "" };
  }
  async function initialize() {
    const url = new URL(window.location.href);
    const params = url.searchParams;
    const callback = params.has("code") || params.has("error");
    try {
      if (callback) {
        // Remove one-time credentials before other page requests or error messages.
        const code = params.get("code");
        const state = params.get("state");
        const oauthError = params.has("error");
        for (const name of ["code", "state", "error", "error_description", "error_uri"]) params.delete(name);
        window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
        clear();
        const pending = read(pendingKey);
        sessionStorage.removeItem(pendingKey);
        if (!pending || !state || state !== pending.state || !Number.isFinite(pending.createdAt) ||
            Date.now() - pending.createdAt > 600000 || pending.createdAt > Date.now() ||
            pending.redirectUri !== redirectUri() || typeof pending.verifier !== "string" ||
            !/^[A-Za-z0-9_-]{43}$/.test(pending.verifier)) throw failure("state");
        if (oauthError) throw failure("cancelled");
        if (!code || code.length > 8192) throw failure("session");
        const response = await request(`${config.domain}/oauth2/token`, {
          method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "authorization_code", client_id: config.clientId,
            code, redirect_uri: pending.redirectUri, code_verifier: pending.verifier }).toString()
        });
        if (!response.ok) throw failure("session");
        const tokens = await response.json();
        if (tokens.token_type?.toLowerCase() !== "bearer" || typeof tokens.access_token !== "string" ||
            !tokens.access_token || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 30) throw failure("session");
        const expiresAt = Date.now() + Math.min(tokens.expires_in, 86400) * 1000;
        const user = await profile(tokens.access_token);
        // ID and refresh tokens are deliberately unused; userInfo supplies the display profile.
        session = { accessToken: tokens.access_token, expiresAt, ...user };
        sessionStorage.setItem(sessionKey, JSON.stringify(session));
      } else {
        session = read(sessionKey);
        if (!signedIn() || typeof session.accessToken !== "string") clear();
        else Object.assign(session, await profile(session.accessToken));
      }
      return { signedIn: signedIn(), email: session?.email || "" };
    } catch (error) {
      clear();
      return { signedIn: false, email: "", error: error.code || "network" };
    }
  }
  async function login() {
    const callback = redirectUri();
    const verifier = random();
    const state = random();
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    sessionStorage.setItem(pendingKey, JSON.stringify({ verifier, state, redirectUri: callback, createdAt: Date.now() }));
    const url = new URL(`${config.domain}/oauth2/authorize`);
    url.search = new URLSearchParams({ client_id: config.clientId, response_type: "code", scope: "openid email",
      redirect_uri: callback, identity_provider: "Google", state, code_challenge: base64url(new Uint8Array(digest)), code_challenge_method: "S256" });
    window.location.assign(url.href);
  }
  function logout() {
    const callback = redirectUri();
    clear();
    sessionStorage.removeItem(pendingKey);
    const url = new URL(`${config.domain}/logout`);
    url.search = new URLSearchParams({ client_id: config.clientId, logout_uri: callback });
    window.location.assign(url.href);
  }
  async function testConnection() {
    aiReady = false;
    if (!signedIn()) { clear(); throw failure("session"); }
    // Only a fixed connectivity test. Never send the editor or question at this stage.
    const response = await request(config.apiUrl, { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.accessToken}` }, body: "{}" });
    if (response.status === 401) { clear(); throw failure("session"); }
    if (response.status === 403) throw failure("forbidden");
    if (response.status === 429) throw failure("throttled");
    if (!response.ok) throw failure("api");
    const result = await response.json();
    if (result.is_sample !== true || typeof result.answer !== "string" || result.answer.length > 4000) throw failure("api");
    aiReady = result.ai_enabled === true;
    return result.answer;
  }
  const quotaStatus = () => dailyQuota && dailyQuota.resetAt > Date.now() ? { ...dailyQuota } : null;
  const canAsk = () => signedIn() && aiReady && !quotaStatus();
  async function ask(question, code) {
    if (!canAsk()) throw failure("session");
    if (typeof question !== "string" || !question.trim() || question.length > 4000 ||
        (code !== null && (typeof code !== "string" || code.length > 20000))) throw failure("input");
    const response = await request(config.apiUrl, { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.accessToken}` },
      body: JSON.stringify({ question: question.trim(), code: code || "" }) }, 29000);
    if (response.status === 401) { clear(); throw failure("session"); }
    if (response.status === 403) { aiReady = false; throw failure("forbidden"); }
    if (response.status === 429) {
      let problem;
      try { problem = await response.json(); } catch (_) { /* A gateway throttle may have no JSON body. */ }
      if (["daily_user_limit", "daily_global_limit"].includes(problem?.error)) {
        const resetAt = Date.parse(problem.reset_at);
        dailyQuota = { scope: problem.error, resetAt: Number.isFinite(resetAt) && resetAt > Date.now()
          && resetAt < Date.now() + 172800000 ? resetAt : Date.now() + 60000 };
        throw failure(problem.error);
      }
      throw failure("throttled");
    }
    if (response.status === 503) { aiReady = false; throw failure("disabled"); }
    if (response.status === 504) throw failure("timeout");
    if (!response.ok) throw failure("api");
    const result = await response.json();
    if (result.is_sample !== false || result.model_id !== "amazon.nova-lite-v1:0" ||
        typeof result.answer !== "string" || !result.answer.trim() || result.answer.length > 20000) throw failure("api");
    return result;
  }
  return Object.freeze({ initialize, login, logout, testConnection, signedIn, canAsk, ask, quotaStatus });
})();
