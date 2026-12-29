// @bun
// src/errors.ts
class PluginError extends Error {
  code;
  status;
  retryAfter;
  signIn;
  category;
  blockers;
  details;
  constructor(code, status = 500, message = code, options = {}) {
    super(message);
    this.name = "PluginError";
    this.code = code;
    this.status = status;
    this.retryAfter = options.retryAfter;
    this.signIn = options.signIn;
    this.category = options.category;
    this.blockers = options.blockers;
    this.details = options.details;
  }
}
function failure(code, status = 500, message, options) {
  return new PluginError(code, status, message ?? code, options);
}
function isPluginError(value) {
  return value instanceof PluginError;
}

// src/config.ts
var PROVIDER_ID = "omnigravity";
var PROVIDER_NAME = "OmniGravity";
var PROVIDER_NPM = "@ai-sdk/openai-compatible";
var PROVIDER_API = "https://omnigravity.invalid/v1";
var UPSTREAM_USER_AGENT = "antigravity/hub/2.23.0 linux/amd64 OmniGravity";
var ANTIGRAVITY_CALLER_ALIASES = [
  "antigravity",
  "agy",
  "antigravity-cli",
  "antigravity-desktop",
  "antigravity-app",
  "agy-cli",
  "agy-desktop",
  "agy-app",
  "antigravity-client"
];
function isAntigravityCallerName(value) {
  const normalized = value.trim().toLowerCase();
  return ANTIGRAVITY_CALLER_ALIASES.includes(normalized);
}
function isClaudeModelName(value) {
  const normalized = value.trim().toLowerCase();
  const modelId = normalized.slice(normalized.lastIndexOf("/") + 1);
  return modelId.startsWith("claude-");
}
function parseAllowedCallers(raw) {
  const allowed = new Set;
  if (!raw)
    return allowed;
  for (const item of raw.split(/[,\s]+/)) {
    const value = item.trim().toLowerCase();
    if (!value)
      continue;
    if (isAntigravityCallerName(value)) {
      for (const alias of ANTIGRAVITY_CALLER_ALIASES)
        allowed.add(alias);
      continue;
    }
    allowed.add(value);
  }
  return allowed;
}
var FIXED_ENDPOINTS = {
  auth: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  userInfo: "https://www.googleapis.com/oauth2/v2/userinfo",
  control: "https://cloudcode-pa.googleapis.com",
  inference: "https://daily-cloudcode-pa.googleapis.com"
};
function buildProviderConfigEntry(options = {}) {
  return {
    name: PROVIDER_NAME,
    npm: PROVIDER_NPM,
    api: PROVIDER_API,
    website: "https://github.com/yetone/magpie",
    models: { ...options.models ?? {} }
  };
}
var VALID_MODES = new Set(["queue", "balanced"]);
var VALID_TIERS = new Set(["ultra-20x", "ultra-5x", "pro", "free"]);
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validatePositiveNumber(value, name) {
  if (value === undefined)
    return;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw failure("configuration_unavailable", 500, `\u914D\u7F6E\u4E0D\u53EF\u7528\uFF1A${name} \u65E0\u6548 (configuration unavailable)`);
  }
  return value;
}
function normalizePluginSettings(raw) {
  if (raw === undefined || raw === null)
    return {};
  if (!isPlainObject(raw)) {
    throw failure("configuration_unavailable", 500, "\u914D\u7F6E\u4E0D\u53EF\u7528\uFF1A\u8BBE\u7F6E\u5FC5\u987B\u662F\u5BF9\u8C61 (configuration unavailable)");
  }
  const settings = {};
  if (raw.routing !== undefined) {
    if (!isPlainObject(raw.routing)) {
      throw failure("configuration_unavailable", 500, "\u914D\u7F6E\u4E0D\u53EF\u7528\uFF1A\u8DEF\u7531\u8BBE\u7F6E\u65E0\u6548 (configuration unavailable)");
    }
    const routing = raw.routing;
    if (routing.mode !== undefined && (typeof routing.mode !== "string" || !VALID_MODES.has(routing.mode))) {
      throw failure("configuration_unavailable", 500, "\u914D\u7F6E\u4E0D\u53EF\u7528\uFF1A\u65E0\u6548\u8C03\u5EA6\u6A21\u5F0F (configuration unavailable)");
    }
    if (routing.preferredTier !== undefined && (typeof routing.preferredTier !== "string" || !VALID_TIERS.has(routing.preferredTier))) {
      throw failure("configuration_unavailable", 500, "\u914D\u7F6E\u4E0D\u53EF\u7528\uFF1A\u65E0\u6548\u5957\u9910\u504F\u597D (configuration unavailable)");
    }
    if (routing.fixedAccount !== undefined && (typeof routing.fixedAccount !== "string" || routing.fixedAccount.length === 0)) {
      throw failure("configuration_unavailable", 500, "\u914D\u7F6E\u4E0D\u53EF\u7528\uFF1A\u56FA\u5B9A\u8D26\u53F7\u65E0\u6548 (configuration unavailable)");
    }
    if (routing.autoSwitch !== undefined && typeof routing.autoSwitch !== "boolean") {
      throw failure("configuration_unavailable", 500, "\u914D\u7F6E\u4E0D\u53EF\u7528\uFF1A\u81EA\u52A8\u5207\u6362\u8BBE\u7F6E\u65E0\u6548 (configuration unavailable)");
    }
    settings.routing = { ...routing };
  }
  if (raw.allowQuotaAutoRead !== undefined) {
    if (typeof raw.allowQuotaAutoRead !== "boolean") {
      throw failure("configuration_unavailable", 500, "\u914D\u7F6E\u4E0D\u53EF\u7528\uFF1A\u989D\u5EA6\u81EA\u52A8\u8BFB\u53D6\u8BBE\u7F6E\u65E0\u6548 (configuration unavailable)");
    }
    settings.allowQuotaAutoRead = raw.allowQuotaAutoRead;
  }
  const requestTimeoutMs = validatePositiveNumber(raw.requestTimeoutMs, "requestTimeoutMs");
  const catalogTimeoutMs = validatePositiveNumber(raw.catalogTimeoutMs, "catalogTimeoutMs");
  const quotaTimeoutMs = validatePositiveNumber(raw.quotaTimeoutMs, "quotaTimeoutMs");
  const oauthTimeoutMs = validatePositiveNumber(raw.oauthTimeoutMs, "oauthTimeoutMs");
  if (requestTimeoutMs !== undefined)
    settings.requestTimeoutMs = requestTimeoutMs;
  if (catalogTimeoutMs !== undefined)
    settings.catalogTimeoutMs = catalogTimeoutMs;
  if (quotaTimeoutMs !== undefined)
    settings.quotaTimeoutMs = quotaTimeoutMs;
  if (oauthTimeoutMs !== undefined)
    settings.oauthTimeoutMs = oauthTimeoutMs;
  return settings;
}

// src/runtime.ts
import { randomBytes as nodeRandomBytes } from "crypto";
var noopLogger = {
  debug: () => {
    return;
  },
  info: () => {
    return;
  },
  warn: () => {
    return;
  },
  error: () => {
    return;
  }
};
function abortableSleep(ms, signal) {
  if (signal?.aborted)
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function trustedEndpoint(value, name) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`invalid fixed endpoint ${name}`);
  }
  if (parsed.protocol !== "https:")
    throw new Error(`endpoint ${name} must be https`);
  return value.replace(/\/+$/, "");
}
function resolveRuntime(overrides = {}) {
  const endpoints = {
    auth: trustedEndpoint(overrides.endpoints?.auth ?? FIXED_ENDPOINTS.auth, "auth"),
    token: trustedEndpoint(overrides.endpoints?.token ?? FIXED_ENDPOINTS.token, "token"),
    userInfo: trustedEndpoint(overrides.endpoints?.userInfo ?? FIXED_ENDPOINTS.userInfo, "userInfo"),
    control: trustedEndpoint(overrides.endpoints?.control ?? FIXED_ENDPOINTS.control, "control"),
    inference: trustedEndpoint(overrides.endpoints?.inference ?? FIXED_ENDPOINTS.inference, "inference")
  };
  const settings = normalizePluginSettings(overrides.settings ?? {});
  const oauthTimeoutMs = overrides.oauthTimeoutMs ?? settings.oauthTimeoutMs ?? 5 * 60 * 1000;
  return {
    now: overrides.now ?? (() => Date.now()),
    sleep: overrides.sleep ?? abortableSleep,
    transport: overrides.transport ?? ((input, init) => fetch(input, init)),
    secretStore: overrides.secretStore,
    oauthApp: overrides.oauthApp ?? null,
    oauthTimeoutMs,
    endpoints,
    settings,
    loopback: overrides.loopback,
    randomBytes: overrides.randomBytes ?? ((size) => new Uint8Array(nodeRandomBytes(size))),
    logger: overrides.logger ?? noopLogger,
    host: overrides.host,
    docker: overrides.docker,
    antigravityCompat: overrides.antigravityCompat === true
  };
}

// src/auth/credentials.ts
function requireStore(store) {
  if (!store) {
    throw failure("credential_store_unavailable", 503, "\u51ED\u636E\u5B58\u50A8\u4E0D\u53EF\u7528\uFF1A\u7F3A\u5C11\u53D7\u4FDD\u62A4\u7684 secret store (credential store unavailable)");
  }
  return store;
}
function requireProtected(store) {
  if (!store.isProtected) {
    throw failure("credential_store_unprotected", 503, "\u51ED\u636E\u5B58\u50A8\u672A\u53D7\u4FDD\u62A4\uFF1A\u62D2\u7EDD\u660E\u6587\u4FDD\u5B58 (secret store plaintext not protected)");
  }
}
function bound(value) {
  return [value.authVersion, value.subject, value.project, value.accessToken, value.refreshToken].every((v) => typeof v === "string" && v.trim().length > 0) && Number.isFinite(value.expiresAt) && value.expiresAt > 0;
}
function createCredentialVault(store) {
  return {
    async save(ref, secret, expectedAuthVersion) {
      const target = requireStore(store);
      requireProtected(target);
      if (!ref)
        throw failure("credential_store_invalid", 500, "\u51ED\u636E\u5F15\u7528\u65E0\u6548 credential reference invalid");
      const value = {
        ...secret,
        ...expectedAuthVersion ? { authVersion: expectedAuthVersion } : {}
      };
      try {
        if (!bound(value) || !await target.compareExchange(ref, null, value))
          throw new Error("invalid or occupied");
      } catch (error) {
        if (error instanceof Error && /read-only|readonly|refus/i.test(error.message)) {
          throw failure("credential_store_readonly", 503, "\u51ED\u636E\u5B58\u50A8\u53EA\u8BFB\u6216\u88AB\u62D2\u7EDD\u5199\u5165 (secret store readonly write refused)");
        }
        throw failure("credential_store_write_failed", 503, "\u51ED\u636E\u5B58\u50A8\u5199\u5165\u5931\u8D25 (secret store unavailable/write failed)");
      }
    },
    async load(ref) {
      const target = requireStore(store);
      requireProtected(target);
      if (!ref)
        throw failure("credential_store_invalid", 500, "\u51ED\u636E\u5F15\u7528\u65E0\u6548 credential reference invalid");
      try {
        return await target.get(ref);
      } catch {
        throw failure("credential_store_unavailable", 503, "\u51ED\u636E\u5B58\u50A8\u4E0D\u53EF\u7528 (secret store unavailable/credential read failed)");
      }
    },
    async remove(ref) {
      const target = requireStore(store);
      requireProtected(target);
      try {
        const current = await target.get(ref);
        if (current && !await target.compareExchange(ref, current, null))
          throw new Error("changed");
      } catch {
        throw failure("credential_store_unavailable", 503, "\u51ED\u636E\u5B58\u50A8\u4E0D\u53EF\u7528 (secret store delete failed)");
      }
    },
    async updateIfVersion(ref, expectedAuthVersion, secret, original) {
      const target = requireStore(store);
      requireProtected(target);
      try {
        const current = original ?? await target.get(ref);
        if (!current || !bound(current) || current.authVersion !== expectedAuthVersion)
          return false;
        const next = { ...current, ...secret };
        if (!bound(next) || next.subject !== current.subject || next.project !== current.project || next.authVersion !== current.authVersion)
          return false;
        return await target.compareExchange(ref, current, next);
      } catch {
        throw failure("credential_store_write_failed", 503, "\u51ED\u636E\u6761\u4EF6\u66F4\u65B0\u5931\u8D25");
      }
    },
    async exists(ref) {
      const target = requireStore(store);
      requireProtected(target);
      try {
        return await target.get(ref) !== null;
      } catch {
        throw failure("credential_store_unavailable", 503, "\u51ED\u636E\u5B58\u50A8\u4E0D\u53EF\u7528 (secret store unavailable)");
      }
    }
  };
}

// src/auth/envelope.ts
import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
class CredentialEnvelope {
  #key;
  constructor(key) {
    if (key.length !== 32)
      throw failure("invalid_key", 503, "\u51ED\u636E\u4FDD\u62A4\u5BC6\u94A5\u65E0\u6548");
    this.#key = Buffer.from(key);
  }
  get isProtected() {
    return true;
  }
  async seal(ref, value) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(Buffer.from(`omnigravity:v1:${ref}`));
    const revision = `og-${randomBytes(16).toString("hex")}`;
    const body = cipher.update(JSON.stringify({ ...value, revision }));
    const envelope = Buffer.concat([nonce, body, cipher.final(), cipher.getAuthTag()]).toString("base64url");
    if (envelope.length > 65536)
      throw failure("invalid_secret", 503, "\u51ED\u636E\u8FC7\u5927");
    return { refresh: revision, revision, envelope };
  }
  open(ref, envelope) {
    try {
      if (typeof envelope !== "string" || envelope.length > 65536 || !/^[\w-]+$/.test(envelope))
        throw Error();
      const data = Buffer.from(envelope, "base64url");
      if (data.toString("base64url") !== envelope)
        throw Error();
      const cipher = createDecipheriv("aes-256-gcm", this.#key, data.subarray(0, 12));
      cipher.setAAD(Buffer.from(`omnigravity:v1:${ref}`));
      cipher.setAuthTag(data.subarray(-16));
      return JSON.parse(Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString());
    } catch {
      throw failure("invalid_credential", 401, "\u51ED\u636E\u5C01\u5957\u65E0\u6548\u6216\u5BC6\u94A5\u4E0D\u5339\u914D");
    }
  }
}

// src/auth/permissions.ts
var REQUIRED_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile"
];

// src/host/imported.ts
import { randomBytes as randomBytes2 } from "crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { isAbsolute, join, relative } from "path";
function waitForFileImport(timeoutMs) {
  const stop = new AbortController;
  return {
    method: "auto",
    url: "",
    instructions: "\u65E0\u9700\u6253\u5F00\u5176\u4ED6\u7F51\u9875\u3002\u8BF7\u70B9\u51FB\u300C\u6539\u4E3A\u4ECE\u6587\u4EF6\u5BFC\u5165\u2026\u300D\uFF0C\u9009\u62E9\u6216\u7C98\u8D34 OmniProxy \u5BFC\u51FA\u7684 Google \u8D26\u53F7 JSON\u3002",
    cancel: () => stop.abort(),
    async callback(_code, options) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([stop.signal, timeout, ...options?.signal ? [options.signal] : []]);
      if (!signal.aborted) {
        await new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return timeout.aborted ? { type: "failed", code: "import_timeout", error: "\u7B49\u5F85\u5BFC\u5165\u8D85\u65F6\uFF0C\u8BF7\u91CD\u8BD5\u5E76\u9009\u62E9\u300C\u6539\u4E3A\u4ECE\u6587\u4EF6\u5BFC\u5165\u2026\u300D\u3002" } : { type: "failed", code: "cancelled", cancelled: true, error: "\u5DF2\u53D6\u6D88\u7B49\u5F85\u5BFC\u5165" };
    }
  };
}
function nativeKey(input) {
  const { directory, project } = input;
  if (typeof directory !== "string" || !isAbsolute(directory) || input.worktree !== directory || !project || typeof project !== "object" || !("id" in project) || project.id !== "magpie" || relative(process.cwd(), directory) !== "")
    return;
  const parent = join(directory, "omnigravity-private");
  const file = join(parent, "key");
  let created = false;
  try {
    mkdirSync(parent, { mode: 448 });
    created = true;
  } catch (error) {
    if (error.code !== "EEXIST")
      throw error;
  }
  const stat = lstatSync(parent);
  if (!stat.isDirectory() || stat.isSymbolicLink() || process.platform !== "win32" && (stat.uid !== process.getuid?.() || stat.mode & 63))
    return;
  if (created)
    writeFileSync(file, randomBytes2(32), { mode: 384, flag: "wx" });
  return file;
}
function importedRuntime(input) {
  if (typeof input.magpie?.account !== "function" || typeof input.client?.auth?.lock !== "function" || typeof input.magpie?.options !== "function" || typeof input.client?.auth?.set !== "function")
    return;
  const mode = process.env.OMNIGRAVITY_MODE;
  const configured = process.env.OMNIGRAVITY_KEY_FILE ?? process.env.OMNIGRAVITY_OFFLINE_KEY_FILE;
  if (mode !== "imported" && (mode !== undefined || configured !== undefined))
    return;
  try {
    const file = mode === "imported" ? configured?.trim() : nativeKey(input);
    if (!file || !isAbsolute(file))
      return;
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size !== 32 || process.platform !== "win32" && stat.mode & 63)
      return;
    return {
      secretStore: new CredentialEnvelope(readFileSync(file)),
      antigravityCompat: true
    };
  } catch {
    return;
  }
}

// src/host/sessions.ts
import { randomUUID } from "crypto";
var HEADER = "x-omnigravity-ticket";

class HostSessions {
  loaders = new WeakSet;
  tickets = new Map;
  register(loader) {
    this.loaders.add(loader);
  }
  headers = ({ sessionID, provider }, out) => {
    const loader = provider?.options?.fetch;
    if (typeof loader !== "function" || !this.loaders.has(loader))
      return;
    out.headers[HEADER] = "";
    if (typeof sessionID !== "string" || !sessionID.trim() || sessionID.length > 512)
      return;
    if (/^magpie-[0-9a-f]{24}$/i.test(sessionID))
      return;
    const now = Date.now();
    for (const [id, item] of this.tickets)
      if (item.until <= now)
        this.tickets.delete(id);
    if (this.tickets.size >= 1024)
      return;
    const ticket = randomUUID();
    this.tickets.set(ticket, { loader, session: sessionID, until: now + 30000 });
    out.headers[HEADER] = ticket;
  };
  take(loader, headers) {
    const key = new Headers(headers).get(HEADER) ?? "";
    const item = this.tickets.get(key);
    this.tickets.delete(key);
    return item && item.loader === loader && item.until > Date.now() ? item.session : "";
  }
}

// src/auth/oauth.ts
var MAX_AUTH_SESSION_MS = 15 * 60 * 1000;
function planForTier(tier) {
  const normalized = (tier ?? "").trim().toLowerCase();
  if (normalized === "g1-ultra-tier" || normalized === "ultra-20x" || normalized === "ultra 20x")
    return "Ultra 20x";
  if (normalized === "g1-ultra-lite-tier" || normalized === "g1-ultra-5x-tier" || normalized === "ultra-5x" || normalized === "ultra 5x")
    return "Ultra 5x";
  if (normalized === "g1-pro-tier" || normalized === "pro")
    return "Pro";
  if (normalized === "g1-free-tier" || normalized === "free-tier" || normalized === "free")
    return "Free";
  return tier && tier.trim().length > 0 ? tier.trim() : "Unknown";
}
async function safeJson(response) {
  const reader = response.body?.getReader();
  if (!reader)
    return null;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error("timeout")), 15000);
  });
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "", bytes = 0;
    for (;; ) {
      const part = await Promise.race([reader.read(), timeout]);
      if (part.done)
        break;
      bytes += part.value.byteLength;
      if (bytes > 1024 * 1024)
        return null;
      text += decoder.decode(part.value, { stream: true });
    }
    const value = JSON.parse(text + decoder.decode());
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {
      return;
    });
  }
}
async function refreshOAuthToken(input) {
  const { runtime } = input;
  if (!input.refreshToken) {
    throw failure("sign_in_expired", 401, "\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u6388\u6743 sign-in expired (missing refresh token)", {
      signIn: "expired"
    });
  }
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: input.refreshToken,
    client_id: input.clientId
  });
  if (input.clientSecret)
    form.set("client_secret", input.clientSecret);
  let response;
  try {
    response = await runtime.transport(runtime.endpoints.token, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json"
      },
      body: form.toString(),
      signal: input.signal,
      redirect: "manual"
    });
  } catch {
    throw failure("credential_temporarily_unavailable", 503, "\u5237\u65B0\u4E34\u65F6\u5931\u8D25 refresh temporarily unavailable", {
      category: "auth"
    });
  }
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    const body = await safeJson(response);
    const errorCode = typeof body?.error === "string" ? body.error : "";
    if (errorCode === "invalid_grant" || errorCode === "unauthorized_client" || errorCode === "access_denied" || response.status === 401 || response.status === 403) {
      throw failure("sign_in_expired", 401, "\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u6388\u6743 sign-in expired (invalid_grant)", {
        signIn: "expired"
      });
    }
    throw failure("credential_temporarily_unavailable", 503, "\u5237\u65B0\u4E34\u65F6\u5931\u8D25 refresh temporarily unavailable", {
      category: "auth"
    });
  }
  if (!response.ok) {
    throw failure("credential_temporarily_unavailable", 503, "\u5237\u65B0\u4E34\u65F6\u5931\u8D25 refresh temporarily unavailable", {
      category: "auth"
    });
  }
  const body = await safeJson(response);
  if (!body) {
    throw failure("credential_refresh_failed", 502, "\u5237\u65B0\u54CD\u5E94\u65E0\u6548 invalid refresh response", { category: "auth" });
  }
  const refreshScopes = typeof body.scope === "string" && body.scope.trim().length > 0 ? body.scope.split(/\s+/).filter(Boolean) : [];
  const missingRefreshScopes = REQUIRED_SCOPES.filter((scope) => !refreshScopes.includes(scope));
  if (missingRefreshScopes.length > 0) {
    throw failure("scope_mismatch", 403, `\u5237\u65B0\u540E\u6743\u9650 scope \u4E0D\u8DB3 (permission): ${missingRefreshScopes.join(" ")}`, { signIn: "expired" });
  }
  const accessToken = typeof body.access_token === "string" ? body.access_token : "";
  if (!accessToken) {
    throw failure("credential_refresh_failed", 502, "\u5237\u65B0\u54CD\u5E94\u65E0\u6548 invalid refresh response", { category: "auth" });
  }
  const expiresIn = body.expires_in;
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw failure("invalid_expiry", 502, "\u6709\u6548\u671F\u975E\u6CD5 invalid expiry", { category: "auth" });
  }
  const expiresAt = runtime.now() + expiresIn * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= 1000000000000) {
    throw failure("invalid_expiry", 502, "\u6709\u6548\u671F\u975E\u6CD5 invalid expiry", { category: "auth" });
  }
  const refreshToken = typeof body.refresh_token === "string" && body.refresh_token.length > 0 ? body.refresh_token : undefined;
  return {
    accessToken,
    ...refreshToken ? { refreshToken } : {},
    expiresAt
  };
}

// src/auth/import.ts
var IMPORT_FORMAT = "omnigravity-import";
var IMPORT_VERSION = 1;
var MAX_IMPORT_ACCOUNTS = 100;
var MAX_JSON_BYTES = 1024 * 1024;
var CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
function isAccountEmail(value) {
  return typeof value === "string" && value.length <= 320 && !CONTROL_CHARS.test(value) && /^[^\s@]+@[^\s@]+$/.test(value);
}
function isPlainObject2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function pick(raw, names) {
  for (const name of names) {
    if (raw[name] !== undefined && raw[name] !== null)
      return raw[name];
  }
  return;
}
function invalidField(label) {
  throw failure("invalid_import", 400, `\u5BFC\u5165\u5B57\u6BB5\u65E0\u6548 invalid import field: ${label}`);
}
function requiredString(raw, names, label, max) {
  const value = pick(raw, names);
  if (typeof value !== "string")
    invalidField(label);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max || CONTROL_CHARS.test(trimmed))
    invalidField(label);
  return trimmed;
}
function optionalString(raw, names, label, max) {
  const value = pick(raw, names);
  if (value === undefined)
    return "";
  if (typeof value !== "string")
    invalidField(label);
  const trimmed = value.trim();
  if (trimmed.length > max || CONTROL_CHARS.test(trimmed))
    invalidField(label);
  return trimmed;
}
function parseExpiresAt(raw) {
  const value = pick(raw, ["expiresAt", "expires_at", "expires"]);
  let ms = Number.NaN;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    ms = value < 1000000000000 ? value * 1000 : value;
  } else if (typeof value === "string" && value.trim().length > 0 && value.length <= 64) {
    ms = Date.parse(value.trim());
  }
  if (!Number.isFinite(ms) || ms <= 0)
    invalidField("expiresAt");
  return ms;
}
function parseImportedCredential(raw) {
  const clientId = requiredString(raw, ["clientId", "client_id"], "clientId", 512);
  const clientSecret = requiredString(raw, ["clientSecret", "client_secret"], "clientSecret", 512);
  const accessToken = requiredString(raw, ["accessToken", "access_token"], "accessToken", 16384);
  const refreshToken = requiredString(raw, ["refreshToken", "refresh_token"], "refreshToken", 16384);
  const expiresAt = parseExpiresAt(raw);
  const subject = requiredString(raw, ["subject"], "subject", 256);
  const email = requiredString(raw, ["email"], "email", 320);
  if (!email.includes("@"))
    invalidField("email");
  const project = requiredString(raw, ["project"], "project", 256);
  const plan = optionalString(raw, ["plan"], "plan", 80);
  const tier = optionalString(raw, ["tier"], "tier", 80);
  return { clientId, clientSecret, accessToken, refreshToken, expiresAt, subject, email, project, plan, tier };
}
function parseImportEntries(text) {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_JSON_BYTES) {
    throw failure("invalid_import", 400, "\u5BFC\u5165\u5185\u5BB9\u5FC5\u987B\u662F\u5355\u4E2A\u4E0D\u8D85\u8FC7 1 MiB \u7684 JSON \u6587\u4EF6");
  }
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw failure("invalid_import", 400, "\u5BFC\u5165\u6587\u4EF6\u4E0D\u662F\u5408\u6CD5 JSON invalid import JSON");
  }
  let list;
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (isPlainObject2(parsed) && Array.isArray(parsed.accounts)) {
    if (parsed.format !== undefined && parsed.format !== IMPORT_FORMAT) {
      throw failure("invalid_import", 400, "\u4E0D\u652F\u6301\u7684\u5BFC\u5165\u683C\u5F0F unsupported import format");
    }
    if (parsed.version !== undefined && parsed.version !== IMPORT_VERSION) {
      throw failure("invalid_import", 400, "\u4E0D\u652F\u6301\u7684\u5BFC\u5165\u7248\u672C unsupported import version");
    }
    list = parsed.accounts;
  } else if (isPlainObject2(parsed) && isPlainObject2(parsed.account)) {
    list = [parsed.account];
  } else if (isPlainObject2(parsed)) {
    list = [parsed];
  } else {
    throw failure("invalid_import", 400, "\u5BFC\u5165\u6587\u4EF6\u683C\u5F0F\u65E0\u6548 invalid import file");
  }
  if (list.length === 0)
    throw failure("invalid_import", 400, "\u5BFC\u5165\u6587\u4EF6\u6CA1\u6709\u8D26\u53F7 no accounts in import file");
  if (list.length > MAX_IMPORT_ACCOUNTS) {
    throw failure("invalid_import", 400, "\u4E00\u6B21\u5BFC\u5165\u7684\u8D26\u53F7\u8FC7\u591A too many accounts in import file");
  }
  return list.map((entry, index) => {
    if (!isPlainObject2(entry)) {
      throw failure("invalid_import", 400, `\u7B2C ${index + 1} \u4E2A\u8D26\u53F7\u683C\u5F0F\u65E0\u6548 invalid account entry`);
    }
    return entry;
  });
}
function importFailure(error) {
  if (isPluginError(error)) {
    return {
      type: "failed",
      error: error.message,
      code: error.code,
      ...error.blockers ? { blockers: error.blockers } : {},
      ...error.category === "cancelled" ? { cancelled: true } : {}
    };
  }
  if (error instanceof Error && (error.name === "AbortError" || /abort|cancel/i.test(error.message))) {
    return { type: "failed", error: "\u5BFC\u5165\u5DF2\u53D6\u6D88 (cancelled)", code: "cancelled", cancelled: true };
  }
  return { type: "failed", error: "\u5BFC\u5165\u5931\u8D25 import failed", code: "import_failed" };
}
async function readJsonObject(response) {
  const reader = response.body?.getReader();
  if (!reader)
    return null;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let bytes = 0;
    for (;; ) {
      const part = await reader.read();
      if (part.done)
        break;
      bytes += part.value.byteLength;
      if (bytes > MAX_JSON_BYTES) {
        await reader.cancel().catch(() => {
          return;
        });
        return null;
      }
      text += decoder.decode(part.value, { stream: true });
    }
    const value = JSON.parse(text + decoder.decode());
    return isPlainObject2(value) ? value : null;
  } catch {
    return null;
  } finally {
    reader.cancel().catch(() => {
      return;
    });
  }
}
function deadline(signal, timeoutMs) {
  const controller = new AbortController;
  const onAbort = () => controller.abort(signal?.reason);
  if (signal?.aborted)
    controller.abort(signal.reason);
  else
    signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException("The operation timed out", "TimeoutError")), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };
}
function projectFromBody(body) {
  const raw = body.cloudaicompanionProject;
  if (typeof raw === "string")
    return raw.trim();
  if (isPlainObject2(raw) && typeof raw.id === "string")
    return raw.id.trim();
  return "";
}
function tierFromBody(body) {
  const paid = isPlainObject2(body.paidTier) && typeof body.paidTier.id === "string" ? body.paidTier.id.trim() : "";
  if (paid)
    return paid;
  const current = isPlainObject2(body.currentTier) && typeof body.currentTier.id === "string" ? body.currentTier.id.trim() : "";
  return current;
}
function defaultTierFromBody(body) {
  const allowed = Array.isArray(body.allowedTiers) ? body.allowedTiers : [];
  for (const item of allowed) {
    if (isPlainObject2(item) && item.isDefault === true && typeof item.id === "string" && item.id.trim().length > 0) {
      return item.id.trim();
    }
  }
  for (const item of allowed) {
    if (isPlainObject2(item) && typeof item.id === "string" && item.id.trim().length > 0)
      return item.id.trim();
  }
  return "";
}
async function onboardProject(runtime, accessToken, body, signal) {
  const tier = defaultTierFromBody(body);
  if (!tier || tier.length > 80)
    return "";
  for (let attempt = 0;attempt < 5; attempt += 1) {
    if (signal?.aborted)
      return "";
    const scope = deadline(signal, 30000);
    let project = "";
    let done = false;
    try {
      const response = await runtime.transport(`${runtime.endpoints.inference}/v1internal:onboardUser`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          accept: "application/json",
          "user-agent": UPSTREAM_USER_AGENT,
          "x-goog-api-client": "gl-node/22.21.1"
        },
        body: JSON.stringify({
          tier_id: tier,
          metadata: { ide_type: "ANTIGRAVITY", ide_version: "2.23.0", ide_name: "antigravity" }
        }),
        signal: scope.signal,
        redirect: "manual"
      });
      if (!response.ok) {
        response.body?.cancel().catch(() => {
          return;
        });
        return "";
      }
      const payload = await readJsonObject(response);
      const inner = isPlainObject2(payload?.response) ? payload.response : payload;
      project = inner ? projectFromBody(inner) : "";
      done = payload?.done === true;
    } catch {
      return "";
    } finally {
      scope.cleanup();
    }
    if (done)
      return project;
    if (attempt < 4) {
      try {
        await runtime.sleep(1000, signal);
      } catch {
        return "";
      }
    }
  }
  return "";
}
async function importAuthorization(input) {
  const { runtime } = input;
  if (input.signal?.aborted) {
    return { type: "failed", error: "\u5BFC\u5165\u5DF2\u53D6\u6D88 (cancelled)", code: "cancelled", cancelled: true };
  }
  let entry;
  try {
    entry = parseImportedCredential(input.raw);
  } catch (error) {
    return importFailure(error);
  }
  try {
    let accessToken = entry.accessToken;
    let refreshToken = entry.refreshToken;
    let expiresAt = entry.expiresAt;
    if (expiresAt <= runtime.now() + 60000) {
      const scope = deadline(input.signal, 30000);
      try {
        const token = await refreshOAuthToken({
          runtime,
          refreshToken,
          clientId: entry.clientId,
          clientSecret: entry.clientSecret,
          signal: scope.signal
        });
        accessToken = token.accessToken;
        refreshToken = token.refreshToken ?? refreshToken;
        expiresAt = token.expiresAt;
      } finally {
        scope.cleanup();
      }
    }
    if (input.signal?.aborted) {
      return { type: "failed", error: "\u5BFC\u5165\u5DF2\u53D6\u6D88 (cancelled)", code: "cancelled", cancelled: true };
    }
    const identityScope = deadline(input.signal, 30000);
    let identity;
    try {
      let response;
      try {
        response = await runtime.transport(runtime.endpoints.userInfo, {
          method: "GET",
          headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
          signal: identityScope.signal,
          redirect: "manual"
        });
      } catch {
        return { type: "failed", error: "\u8EAB\u4EFD\u9A8C\u8BC1\u5931\u8D25 identity verification failed (network)", code: "identity_unavailable" };
      }
      if (!response.ok) {
        response.body?.cancel().catch(() => {
          return;
        });
        return { type: "failed", error: "\u8EAB\u4EFD\u9A8C\u8BC1\u5931\u8D25 identity verification failed", code: "identity_unavailable" };
      }
      identity = await readJsonObject(response);
    } finally {
      identityScope.cleanup();
    }
    const subject = typeof identity?.id === "string" ? identity.id.trim() : "";
    const email = typeof identity?.email === "string" ? identity.email.trim() : "";
    if (!subject || subject.length > 256 || CONTROL_CHARS.test(subject) || !isAccountEmail(email)) {
      return { type: "failed", error: "\u8EAB\u4EFD\u4FE1\u606F\u4E0D\u5B8C\u6574 identity subject/email missing", code: "invalid_identity" };
    }
    if (identity?.verified_email !== true) {
      return { type: "failed", error: "\u90AE\u7BB1\u672A\u9A8C\u8BC1 email not verified", code: "email_not_verified" };
    }
    if (subject !== entry.subject) {
      return {
        type: "failed",
        error: "\u5BFC\u5165\u51ED\u636E\u4E3B\u4F53\u4E0E\u4EE4\u724C\u8EAB\u4EFD\u4E0D\u4E00\u81F4 credential subject mismatch",
        code: "subject_changed"
      };
    }
    const projectScope = deadline(input.signal, 30000);
    let projectBody;
    try {
      let response;
      try {
        response = await runtime.transport(`${runtime.endpoints.control}/v1internal:loadCodeAssist`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
            accept: "application/json",
            "user-agent": UPSTREAM_USER_AGENT
          },
          body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
          signal: projectScope.signal,
          redirect: "manual"
        });
      } catch {
        return { type: "failed", error: "\u9879\u76EE\u4E0D\u53EF\u7528\u6216\u65E0\u8BBF\u95EE\u6743\u9650 project unavailable (network)", code: "project_unavailable" };
      }
      if (!response.ok) {
        response.body?.cancel().catch(() => {
          return;
        });
        return { type: "failed", error: "\u9879\u76EE\u4E0D\u53EF\u7528\u6216\u65E0\u8BBF\u95EE\u6743\u9650 project unavailable/access denied", code: "project_unavailable" };
      }
      projectBody = await readJsonObject(response);
    } finally {
      projectScope.cleanup();
    }
    let project = projectBody ? projectFromBody(projectBody) : "";
    if (!project && projectBody) {
      project = await onboardProject(runtime, accessToken, projectBody, input.signal);
    }
    if (!project || project.length > 256) {
      return {
        type: "failed",
        error: "\u9879\u76EE\u4E0D\u53EF\u7528\u6216\u65E0\u8BBF\u95EE\u6743\u9650 project unavailable (no accessible project)",
        code: "project_unavailable"
      };
    }
    const tierId = projectBody ? tierFromBody(projectBody) : "";
    const tier = tierId.length > 0 && tierId.length <= 80 ? tierId : entry.tier;
    const plan = planForTier(tier);
    const authVersion = Buffer.from(runtime.randomBytes(16)).toString("hex");
    const credentialRef = `og-cred-${Buffer.from(runtime.randomBytes(16)).toString("hex")}`;
    if (input.signal?.aborted) {
      return { type: "failed", error: "\u5BFC\u5165\u5DF2\u53D6\u6D88 (cancelled)", code: "cancelled", cancelled: true };
    }
    const scopes = [...REQUIRED_SCOPES];
    const record = {
      credentialRef,
      expires: expiresAt,
      subject,
      email,
      project,
      plan,
      tier,
      authVersion,
      scopes,
      uid: subject
    };
    const store = runtime.secretStore;
    if (!(store instanceof CredentialEnvelope) || !store.isProtected) {
      return { type: "failed", code: "credential_store_unavailable", error: "\u7F3A\u5C11\u53D7\u4FDD\u62A4\u51ED\u636E\u5B58\u50A8 protected store" };
    }
    const secret = {
      accessToken,
      refreshToken,
      expiresAt,
      subject,
      project,
      authVersion,
      email,
      plan,
      tier,
      clientId: entry.clientId,
      clientSecret: entry.clientSecret
    };
    const sealed = await store.seal(credentialRef, secret).catch(() => {
      throw failure("credential_store_write_failed", 503, "\u51ED\u636E\u5C01\u88C5\u5931\u8D25 credential store unavailable");
    });
    if (input.signal?.aborted) {
      return { type: "failed", error: "\u5BFC\u5165\u5DF2\u53D6\u6D88 (cancelled)", code: "cancelled", cancelled: true };
    }
    return { type: "success", ...record, ...sealed };
  } catch (error) {
    return importFailure(error);
  }
}

// src/models/naming.ts
var HELIUM_SPELLINGS = {
  "gemini-helium": "gemini-4-helium",
  "gemini-4-helium": "gemini-helium"
};
function publicModelId(id) {
  return id.replace(/^gemini-helium(?=$|-(?:low|medium|high|xhigh)$)/, "gemini-4-helium");
}
var DEFAULT_EFFORT_ORDER = ["high", "medium", "low", "minimal", "xhigh", "ultra"];
var KNOWN_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultra"
]);
function modelFamily(model) {
  if (model.startsWith("claude-"))
    return "claude";
  if (model.startsWith("gpt-oss-"))
    return "gpt-oss";
  if (model.startsWith("gemini-"))
    return "gemini";
  return "other";
}
function parseModelId(model) {
  const tieredIndex = model.indexOf("-tiered");
  if (tieredIndex > 0) {
    const after = model.slice(tieredIndex + "-tiered".length);
    if (after === "") {
      return { base: model.slice(0, tieredIndex), tiered: true };
    }
    if (after.startsWith("-")) {
      const effort = after.slice(1);
      if (effort.length > 0) {
        return { base: model.slice(0, tieredIndex), tiered: true, effort };
      }
    }
  }
  const lastDash = model.lastIndexOf("-");
  if (lastDash > 0) {
    const suffix = model.slice(lastDash + 1);
    if (KNOWN_EFFORTS.has(suffix)) {
      return { base: model.slice(0, lastDash), tiered: false, effort: suffix };
    }
  }
  return { base: model, tiered: false };
}
function spellingsFor(base) {
  const alternate = HELIUM_SPELLINGS[base];
  return alternate ? [base, alternate] : [base];
}
function layerSuffix(tiered) {
  return tiered ? "-tiered" : "";
}
function unavailable(model) {
  throw failure("model_unavailable", 404, `\u6A21\u578B\u4E0D\u53EF\u7528 model unavailable: ${model}`);
}
function routableEntry(catalog, id) {
  if (!catalog || !catalog.routable)
    return;
  if (!Object.prototype.hasOwnProperty.call(catalog.routable, id))
    return;
  return catalog.routable[id];
}
function selectableIds(catalog) {
  const set = new Set;
  if (Array.isArray(catalog.published)) {
    for (const entry of catalog.published) {
      if (entry?.selected && typeof entry.id === "string")
        set.add(entry.id);
    }
  }
  return set;
}
function selectableEntry(catalog, id, selectable) {
  if (!selectable.has(id))
    return;
  return routableEntry(catalog, id);
}
function unsupportedEffort(model, effort) {
  throw failure("unsupported_effort", 400, `\u4E0D\u652F\u6301\u7684\u6863\u4F4D unsupported effort: ${effort} (model ${model})`);
}
function familyExistsInLayer(catalog, variants, tiered, selectable) {
  for (const id of Object.keys(catalog.routable)) {
    if (!selectable.has(id))
      continue;
    const parsed = parseModelId(id);
    if (parsed.tiered !== tiered)
      continue;
    if (variants.includes(parsed.base))
      return true;
  }
  return false;
}
function resolveModelForAccount(catalog, request) {
  if (!catalog)
    unavailable(request?.model ?? "");
  const model = request?.model;
  if (typeof model !== "string" || model.length === 0)
    unavailable(String(model ?? ""));
  const exactEntry = routableEntry(catalog, model);
  if (exactEntry) {
    return {
      requestedModel: model,
      upstreamModel: model,
      exact: true,
      family: exactEntry.family ?? modelFamily(model),
      tiered: /-tiered(?:-|$)/.test(model)
    };
  }
  const parsed = parseModelId(model);
  const variants = spellingsFor(parsed.base);
  const tiered = parsed.tiered;
  const suffix = layerSuffix(tiered);
  const selectable = selectableIds(catalog);
  const explicitEffort = request.effort ?? request.bodyEffort;
  if (explicitEffort !== undefined && !KNOWN_EFFORTS.has(explicitEffort)) {
    unsupportedEffort(model, explicitEffort);
  }
  const effectiveEffort = parsed.effort ?? explicitEffort;
  if (effectiveEffort !== undefined) {
    if (!KNOWN_EFFORTS.has(effectiveEffort)) {
      unsupportedEffort(model, effectiveEffort);
    }
    for (const variant of variants) {
      const candidate = `${variant}${suffix}-${effectiveEffort}`;
      const entry = selectableEntry(catalog, candidate, selectable);
      if (entry) {
        return {
          requestedModel: model,
          upstreamModel: candidate,
          exact: false,
          family: entry.family ?? modelFamily(candidate),
          effort: effectiveEffort,
          tiered
        };
      }
    }
    if (explicitEffort !== undefined && familyExistsInLayer(catalog, variants, tiered, selectable)) {
      unsupportedEffort(model, effectiveEffort);
    }
    unavailable(model);
  }
  for (const variant of variants) {
    const bareCandidate = `${variant}${suffix}`;
    const bareEntry = routableEntry(catalog, bareCandidate);
    if (!selectable.has(bareCandidate) && !bareEntry?.reasoningLevels)
      continue;
    if (bareEntry) {
      return {
        requestedModel: model,
        upstreamModel: bareCandidate,
        exact: false,
        family: bareEntry.family ?? modelFamily(bareCandidate),
        tiered
      };
    }
  }
  for (const effort of DEFAULT_EFFORT_ORDER) {
    for (const variant of variants) {
      const candidate = `${variant}${suffix}-${effort}`;
      const entry = selectableEntry(catalog, candidate, selectable);
      if (entry) {
        return {
          requestedModel: model,
          upstreamModel: candidate,
          exact: false,
          family: entry.family ?? modelFamily(candidate),
          effort,
          tiered
        };
      }
    }
  }
  unavailable(model);
}

// src/models/catalog.ts
var MODEL_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
var MAX_MODELS = 1000;
var MAX_SORTS = 32;
var MAX_GROUPS = 64;
var MAX_IDS_PER_GROUP = 1000;
var DEFAULT_CONTEXT_TOKENS = 512000;
var ANTIGRAVITY_EFFORT_GROUPS = {
  "gemini-4-neon": ["low", "medium", "high", "xhigh"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
  "gemini-4-helium": ["low", "medium", "high", "xhigh"],
  "gemini-4-carbon": ["low", "medium", "high"],
  "gemini-4-argon": ["low", "medium", "high"],
  "gemini-3.8-flash": ["low", "medium", "high"]
};
var ORCHESTRATOR_NAMES = new Map([
  ["gemini-pro-orchestrator", "Orchestrator"],
  ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)"],
  ["gemini-pro-orchestrator-carbon", "Orchestrator (Carbon)"],
  ["gemini-pro-orchestrator-argon", "Orchestrator (Argon)"],
  ["gemini-pro-orchestrator-g1-pro", "Orchestrator (Argon \xB7 G1 Pro)"]
]);
function invalid(message) {
  throw failure("invalid_response", 502, `\u6A21\u578B\u76EE\u5F55\u65E0\u6548 invalid catalog: ${message}`);
}
function isPlainObject3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isValidModelId(id) {
  return MODEL_ID_PATTERN.test(id);
}
function isChatModel(id, entry) {
  if (entry.isInternal !== undefined && entry.isInternal !== false || entry.disabled !== undefined && entry.disabled !== false)
    return false;
  if (id.includes("embedding") || id.includes("tts") || id.includes("-image"))
    return false;
  if (/(^|[-_])(unknown|alien|completion|complete)([-_]|$)/i.test(id))
    return false;
  if (id === "chat_completion" || id === "tab_complete")
    return false;
  return true;
}
function groupedGeminiEffortLevels(id, visible) {
  const baseId = Object.keys(ANTIGRAVITY_EFFORT_GROUPS).find((candidate) => id === candidate || ANTIGRAVITY_EFFORT_GROUPS[candidate].some((level) => id === `${candidate}-${level}`));
  if (!baseId)
    return;
  const levels = ANTIGRAVITY_EFFORT_GROUPS[baseId];
  const availableLevels = levels.filter((level) => visible.has(`${baseId}-${level}`));
  return availableLevels.length >= 2 ? availableLevels : undefined;
}
function groupedDisplayName(id, name) {
  const suffix = name.match(/\s*\((low|medium|high|xhigh)\)$/i);
  if (!suffix || !id.endsWith(`-${suffix[1].toLowerCase()}`))
    return name;
  return name.slice(0, suffix.index).trim() || name;
}
function familyOf(id) {
  if (id.startsWith("claude-"))
    return "claude";
  if (id.startsWith("gpt-oss-"))
    return "gpt-oss";
  if (id.startsWith("gemini-"))
    return "gemini";
  return "other";
}
function parseAvailableModels(raw, options = {}) {
  if (!isPlainObject3(raw))
    invalid("response is not an object");
  if (!isPlainObject3(raw.models))
    invalid("models table missing");
  const models = raw.models;
  const modelIds = Object.keys(models);
  if (modelIds.length > MAX_MODELS)
    invalid("too many models");
  const entries = Object.create(null);
  for (const id of modelIds) {
    if (!isValidModelId(id))
      invalid(`invalid model id`);
    const value = models[id];
    if (!isPlainObject3(value))
      invalid(`model entry is not an object`);
    entries[id] = value;
  }
  const selectedOrder = [];
  const selectedSet = new Set;
  if (raw.agentModelSorts !== undefined) {
    if (!Array.isArray(raw.agentModelSorts))
      invalid("agentModelSorts is not an array");
    if (raw.agentModelSorts.length > MAX_SORTS)
      invalid("too many agentModelSorts");
    for (const sort of raw.agentModelSorts) {
      if (!isPlainObject3(sort))
        invalid("sort entry is not an object");
      if (!Array.isArray(sort.groups))
        invalid("sort groups missing");
      if (sort.groups.length > MAX_GROUPS)
        invalid("too many groups in sort");
      for (const group of sort.groups) {
        if (!isPlainObject3(group))
          invalid("group is not an object");
        if (!Array.isArray(group.modelIds))
          invalid("group modelIds missing");
        if (group.modelIds.length > MAX_IDS_PER_GROUP)
          invalid("too many ids in group");
        for (const rawId of group.modelIds) {
          if (typeof rawId !== "string" || !isValidModelId(rawId))
            invalid("invalid selector model id");
          if (!Object.prototype.hasOwnProperty.call(entries, rawId))
            invalid(`dangling selector reference`);
          if (!selectedSet.has(rawId)) {
            selectedSet.add(rawId);
            selectedOrder.push(rawId);
          }
        }
      }
    }
  }
  const routable = Object.create(null);
  const visible = new Set(selectedOrder.filter((id) => isChatModel(id, entries[id])).map(publicModelId));
  const publishedOrder = [...selectedOrder];
  for (const id of modelIds) {
    const entry = entries[id];
    const family = familyOf(id);
    const selected = selectedSet.has(id);
    if (!isChatModel(id, entry))
      continue;
    if (!selected && family !== "gemini")
      continue;
    const rawName = typeof entry.displayName === "string" ? entry.displayName.trim() : "";
    const role = ORCHESTRATOR_NAMES.get(id);
    const name = rawName && rawName !== id ? rawName : role ?? id;
    const reasoningLevels = selected ? groupedGeminiEffortLevels(publicModelId(id), visible) : undefined;
    routable[id] = {
      id,
      name,
      family,
      ...family === "gemini" || family === "claude" ? {
        contextWindow: DEFAULT_CONTEXT_TOKENS,
        limit: { context: DEFAULT_CONTEXT_TOKENS, output: 0 }
      } : {},
      ...reasoningLevels ? { reasoning: true, reasoningLevels } : {}
    };
    if (role && !selected)
      publishedOrder.push(id);
  }
  const published = [];
  for (const id of publishedOrder) {
    const model = routable[id];
    if (!model)
      continue;
    if (Object.hasOwn(ANTIGRAVITY_EFFORT_GROUPS, publicModelId(id)) && model.reasoningLevels)
      continue;
    const selected = selectedSet.has(id);
    published.push({ id, name: model.name, family: model.family, selected });
  }
  return {
    accountId: options.accountId ?? "",
    authVersion: options.authVersion ?? "",
    project: options.project ?? "",
    fetchedAt: options.now ?? Date.now(),
    stale: false,
    published,
    routable
  };
}
function isTimeoutError(error) {
  if (error instanceof Error) {
    if (error.name === "TimeoutError")
      return true;
    if (/timed?\s*out/i.test(error.message))
      return true;
  }
  return false;
}

class CatalogStore {
  catalogs = new Map;
  constructor(initial) {
    for (const catalog of initial ?? []) {
      this.catalogs.set(catalog.accountId, catalog);
    }
  }
  async refresh(account, fetchRaw, options = {}) {
    const existing = this.get(account.id, account.authVersion);
    if (!options.force && existing && existing.project === account.project && !existing.stale) {
      return existing;
    }
    let raw;
    try {
      raw = await fetchRaw();
    } catch (error) {
      if (isTimeoutError(error)) {
        this.markStale(account.id);
        throw failure("catalog_timeout", 504, "\u6A21\u578B\u76EE\u5F55\u8BF7\u6C42\u8D85\u65F6 catalog timeout");
      }
      if (isPluginError(error)) {
        throw error;
      }
      throw failure("catalog_unavailable", 502, "\u6A21\u578B\u76EE\u5F55\u4E0D\u53EF\u7528 catalog unavailable");
    }
    const parsed = parseAvailableModels(raw, {
      accountId: account.id,
      authVersion: account.authVersion,
      project: account.project,
      now: options.now ?? Date.now()
    });
    this.catalogs.set(account.id, parsed);
    return parsed;
  }
  get(accountId, authVersion) {
    const catalog = this.catalogs.get(accountId);
    if (!catalog)
      return;
    if (authVersion !== undefined && catalog.authVersion !== authVersion)
      return;
    return catalog;
  }
  invalidate(accountId) {
    this.catalogs.delete(accountId);
  }
  markStale(accountId) {
    const existing = this.catalogs.get(accountId);
    if (existing) {
      this.catalogs.set(accountId, { ...existing, stale: true });
    }
  }
  publishForAccount(accountId, authVersion) {
    const catalog = this.get(accountId, authVersion);
    if (!catalog) {
      throw failure("catalog_unavailable", 404, "\u6A21\u578B\u76EE\u5F55\u4E0D\u53EF\u7528 catalog unavailable");
    }
    const models = Object.create(null);
    for (const published of catalog.published) {
      const entry = Object.prototype.hasOwnProperty.call(catalog.routable, published.id) ? catalog.routable[published.id] : undefined;
      const id = publicModelId(published.id);
      if (id !== published.id && models[id])
        continue;
      const name = entry?.name ?? published.name;
      models[id] = {
        id,
        name: name === published.id ? id : entry?.reasoningLevels ? groupedDisplayName(id, name) : name,
        ...entry?.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {},
        ...entry?.limit !== undefined ? { limit: entry.limit } : {},
        ...entry?.reasoning !== undefined ? { reasoning: entry.reasoning } : {},
        ...entry?.reasoningLevels ? { reasoningLevels: [...entry.reasoningLevels] } : {}
      };
    }
    return models;
  }
}

// src/routing/retry_after.ts
var MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
var MAX_QUOTA_WINDOW_MS = 8 * 24 * 60 * 60 * 1000;
function parseRetryAfter(value, now, maxMs = MAX_RETRY_AFTER_MS) {
  if (value === null || value === undefined)
    return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0)
      return null;
    const ms = value * 1000;
    if (!Number.isFinite(ms) || ms > maxMs)
      return null;
    return ms;
  }
  if (typeof value !== "string")
    return null;
  const trimmed = value.trim();
  if (trimmed.length === 0)
    return null;
  if (/^-/.test(trimmed))
    return null;
  if (/^\d+$/.test(trimmed)) {
    if (trimmed.length > 15)
      return null;
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds))
      return null;
    const ms = seconds * 1000;
    if (!Number.isFinite(ms) || ms > maxMs)
      return null;
    return ms;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate))
    return null;
  const delta = parsedDate - now;
  if (delta <= 0 || delta > maxMs)
    return null;
  return delta;
}

// src/quota/quota.ts
var MAX_GROUPS2 = 16;
var MAX_BUCKETS_PER_GROUP = 32;
var MAX_TOTAL_BUCKETS = 256;
var CONTROL_CHARS2 = /[\u0000-\u001F\u007F]/;
function invalid2(message) {
  throw failure("invalid_response", 502, `\u989D\u5EA6\u54CD\u5E94\u65E0\u6548 invalid quota response: ${message}`);
}
function isPlainObject4(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validText(value) {
  return typeof value === "string" && value.length > 0 && !CONTROL_CHARS2.test(value);
}
function optionalText(value) {
  if (value === undefined || value === null)
    return;
  if (typeof value !== "string" || CONTROL_CHARS2.test(value))
    invalid2("invalid text field");
  return value;
}
var RFC3339_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
function parseResetTime(value) {
  if (value === undefined || value === null)
    return;
  if (typeof value !== "string" || value.length === 0 || CONTROL_CHARS2.test(value))
    invalid2("invalid reset time");
  const match = RFC3339_PATTERN.exec(value);
  if (!match)
    invalid2("invalid reset time");
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    invalid2("invalid reset time");
  }
  if (match[9]) {
    const offsetHour = Number(match[10]);
    const offsetMinute = Number(match[11]);
    if (offsetHour > 23 || offsetMinute > 59)
      invalid2("invalid reset time");
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms))
    invalid2("invalid reset time");
  return new Date(ms).toISOString();
}
function parseQuotaSummary(raw, options = {}) {
  if (options.now !== undefined && (typeof options.now !== "number" || !Number.isFinite(options.now))) {
    invalid2("invalid now");
  }
  if (!isPlainObject4(raw))
    invalid2("response is not an object");
  if (!Array.isArray(raw.groups))
    invalid2("groups missing");
  if (raw.groups.length > MAX_GROUPS2)
    invalid2("too many groups");
  const groupNames = new Set;
  const bucketIds = new Set;
  let totalBuckets = 0;
  const groups = [];
  for (const rawGroup of raw.groups) {
    if (!isPlainObject4(rawGroup))
      invalid2("group is not an object");
    if (!validText(rawGroup.displayName))
      invalid2("invalid group displayName");
    const name = rawGroup.displayName;
    if (groupNames.has(name))
      invalid2("duplicate group name");
    groupNames.add(name);
    const description = optionalText(rawGroup.description);
    if (rawGroup.buckets !== undefined && !Array.isArray(rawGroup.buckets))
      invalid2("buckets is not an array");
    const rawBuckets = rawGroup.buckets ?? [];
    if (rawBuckets.length > MAX_BUCKETS_PER_GROUP)
      invalid2("too many buckets in group");
    totalBuckets += rawBuckets.length;
    if (totalBuckets > MAX_TOTAL_BUCKETS)
      invalid2("too many total buckets");
    const buckets = [];
    for (const rawBucket of rawBuckets) {
      if (!isPlainObject4(rawBucket))
        invalid2("bucket is not an object");
      if (!validText(rawBucket.bucketId))
        invalid2("invalid bucketId");
      const id = rawBucket.bucketId;
      if (bucketIds.has(id))
        invalid2("duplicate bucketId");
      bucketIds.add(id);
      const bucketName = rawBucket.displayName === undefined ? id : optionalText(rawBucket.displayName);
      if (bucketName !== undefined && bucketName.length === 0)
        invalid2("empty bucket displayName");
      const windowName = rawBucket.window === undefined ? "" : optionalText(rawBucket.window) ?? "";
      let remainingFraction;
      let remainingPercent;
      if (rawBucket.remainingFraction !== undefined && rawBucket.remainingFraction !== null) {
        const fraction = rawBucket.remainingFraction;
        if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
          invalid2("remainingFraction out of range");
        }
        remainingFraction = fraction;
        remainingPercent = fraction * 100;
      } else {
        remainingFraction = undefined;
        remainingPercent = undefined;
      }
      const resetsAt = parseResetTime(rawBucket.resetTime ?? rawBucket.resetsAt);
      const bucket = {
        id,
        name: bucketName ?? id,
        window: windowName,
        remainingFraction,
        remainingPercent,
        ...resetsAt !== undefined ? { resetsAt } : {}
      };
      buckets.push(bucket);
    }
    groups.push({
      name,
      ...description !== undefined ? { description } : {},
      buckets
    });
  }
  return {
    accountId: options.accountId ?? "",
    authVersion: options.authVersion ?? "",
    fetchedAt: options.now ?? Date.now(),
    stale: false,
    groups
  };
}
function groupForModel(model, groups) {
  if (typeof model !== "string" || model.length === 0)
    return "";
  const lower = model.toLowerCase();
  if (lower.includes("argon")) {
    const argonGroup = groups.find((group) => /argon/i.test(group.name));
    return argonGroup ? argonGroup.name : "";
  }
  if (lower.startsWith("claude-") || lower.startsWith("gpt-oss-")) {
    const group = groups.find((candidate) => /claude|gpt/i.test(candidate.name));
    return group ? group.name : "";
  }
  if (lower.startsWith("gemini-")) {
    const group = groups.find((candidate) => /gemini/i.test(candidate.name) && !/argon/i.test(candidate.name));
    return group ? group.name : "";
  }
  return "";
}
function trustedResetAt(bucket, now) {
  if (!bucket.resetsAt)
    return null;
  const resetMs = Date.parse(bucket.resetsAt);
  if (!Number.isFinite(resetMs))
    return null;
  if (resetMs <= now)
    return null;
  if (resetMs - now > MAX_QUOTA_WINDOW_MS)
    return null;
  return resetMs;
}
function exhaustedUntil(snapshot, model, now) {
  if (!snapshot)
    return { blocked: false, until: null };
  const groupName = groupForModel(model, snapshot.groups);
  if (!groupName)
    return { blocked: false, until: null };
  const group = snapshot.groups.find((candidate) => candidate.name === groupName);
  if (!group)
    return { blocked: false, until: null };
  let latest = null;
  for (const bucket of group.buckets) {
    if (bucket.remainingFraction !== 0)
      continue;
    const resetMs = trustedResetAt(bucket, now);
    if (resetMs === null)
      continue;
    if (latest === null || resetMs > latest)
      latest = resetMs;
  }
  return latest === null ? { blocked: false, until: null } : { blocked: true, until: latest };
}
function windowPeriod(bucket) {
  const name = bucket.name.trim().replace(/\s+/g, " ");
  if (/^(?:5h|(?:5|five)[ -]?hours?)(?: limit remaining)?$/i.test(name))
    return "5h";
  if (/^(?:7d|7 days?|week(?:ly)?)(?: limit remaining)?$/i.test(name))
    return "7d";
  if (bucket.name === bucket.id) {
    if (/^5h$/i.test(bucket.window))
      return "5h";
    if (/^(?:weekly|7d)$/i.test(bucket.window))
      return "7d";
  }
  return name;
}
function windowGroup(name) {
  return name.replace(/^Gemini Models$/i, "Gemini").replace(/^Claude (?:and|&) GPT Models$/i, "Claude/GPT");
}
function toUsageResult(snapshot, context) {
  const windows = [];
  const distinctGroups = new Set(snapshot.groups.map((group) => windowGroup(group.name))).size === snapshot.groups.length;
  for (const group of snapshot.groups) {
    const groupModels = context.modelsByGroup?.[group.name];
    if (group.buckets.length === 0) {
      if (group.description) {
        windows.push({
          name: group.name,
          used: null,
          aside: true,
          description: group.description,
          display: group.description,
          ...groupModels ? { models: [...groupModels] } : {}
        });
      }
      continue;
    }
    const label = distinctGroups ? windowGroup(group.name) : group.name;
    const rows = group.buckets.map((bucket) => ({ bucket, period: windowPeriod(bucket) }));
    const distinctPeriods = new Set(rows.map((row) => row.period)).size === rows.length;
    const rank = (period) => period === "5h" ? 0 : period === "7d" ? 1 : 2;
    rows.sort((a, b) => rank(a.period) - rank(b.period));
    for (const { bucket, period } of rows) {
      const hasFraction = typeof bucket.remainingFraction === "number";
      let used = null;
      let aside = !groupModels?.length || !hasFraction;
      if (hasFraction) {
        const fraction = bucket.remainingFraction;
        used = fraction === 0 ? 100 : Math.min(99.99999999999999, (1 - fraction) * 100);
        if (fraction === 0) {
          if (!groupModels || groupModels.length === 0)
            aside = true;
          if (trustedResetAt(bucket, context.now) === null)
            aside = true;
        }
      }
      const window = {
        name: `${label} \xB7 ${distinctPeriods ? period : bucket.name}`,
        used,
        ...bucket.resetsAt ? { resetsAt: bucket.resetsAt } : {},
        ...aside ? { aside: true } : {},
        ...groupModels ? { models: [...groupModels] } : {}
      };
      if (group.description && !/^\s*models within this group\s*:/i.test(group.description)) {
        window.display = group.description;
      }
      windows.push(window);
    }
  }
  return {
    kind: "subscription",
    ...context.plan !== undefined ? { plan: context.plan } : {},
    ...context.user !== undefined ? { user: context.user } : {},
    windows
  };
}
function isValidSnapshot(snapshot) {
  return Boolean(snapshot && typeof snapshot.accountId === "string" && typeof snapshot.authVersion === "string" && typeof snapshot.fetchedAt === "number" && Number.isFinite(snapshot.fetchedAt) && Array.isArray(snapshot.groups));
}

class QuotaStore {
  snapshots = new Map;
  constructor(initial) {
    for (const snapshot of initial ?? []) {
      if (isValidSnapshot(snapshot))
        this.snapshots.set(snapshot.accountId, snapshot);
    }
  }
  record(snapshot) {
    if (!isValidSnapshot(snapshot))
      return;
    this.snapshots.set(snapshot.accountId, snapshot);
  }
  get(accountId, authVersion) {
    const snapshot = this.snapshots.get(accountId);
    if (!isValidSnapshot(snapshot))
      return;
    if (authVersion !== undefined && snapshot.authVersion !== authVersion)
      return;
    return snapshot;
  }
  async refresh(account, fetchRaw, options = {}) {
    const existing = this.get(account.id, account.authVersion);
    const allowAuto = options.allowAuto ?? true;
    if (!allowAuto) {
      if (existing)
        return existing;
      throw failure("quota_auto_read_not_allowed", 403, "\u672A\u5141\u8BB8\u81EA\u52A8\u8BFB\u53D6\u989D\u5EA6 quota auto read not permitted");
    }
    const now = options.now ?? Date.now();
    let raw;
    try {
      raw = await fetchRaw();
    } catch (error) {
      if (existing) {
        this.snapshots.set(account.id, { ...existing, stale: true });
      }
      if (isPluginError(error))
        throw error;
      throw failure("quota_unavailable", 503, "\u989D\u5EA6\u67E5\u8BE2\u5931\u8D25 quota unavailable");
    }
    const parsed = parseQuotaSummary(raw, {
      now,
      accountId: account.id,
      authVersion: account.authVersion
    });
    this.snapshots.set(account.id, parsed);
    return parsed;
  }
  invalidate(accountId) {
    this.snapshots.delete(accountId);
  }
  blockedUntil(accountId, authVersion, model, now) {
    const snapshot = this.get(accountId, authVersion);
    if (!snapshot)
      return { blocked: false, until: null };
    return exhaustedUntil(snapshot, model, now);
  }
}

// src/routing/cooldown.ts
function keyOf(accountId, model) {
  return `${accountId}|${publicModelId(model)}`;
}

class CooldownStore {
  entries = new Map;
  constructor(initial) {
    for (const entry of initial ?? []) {
      this.set(entry);
    }
  }
  set(entry) {
    const key = keyOf(entry.accountId, entry.model);
    const existing = this.entries.get(key);
    if (existing && existing.authVersion === entry.authVersion && existing.until > entry.until) {
      return;
    }
    this.entries.set(key, { ...entry });
  }
  wait(accountId, authVersion, model, now) {
    const entry = this.entries.get(keyOf(accountId, model));
    if (!entry)
      return 0;
    if (entry.authVersion !== authVersion)
      return 0;
    if (entry.until <= now)
      return 0;
    return entry.until - now;
  }
  clear(accountId) {
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.accountId === accountId)
        this.entries.delete(key);
    }
  }
  snapshot() {
    return Array.from(this.entries.values()).map((entry) => ({ ...entry }));
  }
  get(accountId, model) {
    const entry = this.entries.get(keyOf(accountId, model));
    return entry ? { ...entry } : undefined;
  }
}

// src/host/contract.ts
function blocker(code, capability, detail) {
  return { code, capability, detail, blocking: true };
}
function inspectHostCompatibility(capabilities) {
  const blockers = [];
  const checked = ["providerEnabled", "hooks", "quotaQuery", "routing"];
  if (!capabilities || capabilities.providerEnabled !== true) {
    blockers.push(blocker("provider_disabled", "provider", "\u5BBF\u4E3B\u5DF2\u7981\u7528\u8BE5 Provider\uFF0C\u65E0\u6CD5\u6CE8\u518C\u6216\u8C03\u7528 OmniGravity"));
  }
  const hooks = capabilities?.hooks ?? {};
  if (hooks.config !== true) {
    blockers.push(blocker("config_hook_missing", "config", "\u76EE\u6807\u5BBF\u4E3B\u7F3A\u5C11 config \u94A9\u5B50\uFF0C\u65E0\u6CD5\u6CE8\u518C Provider \u914D\u7F6E"));
  }
  if (hooks.authMethods !== true) {
    blockers.push(blocker("auth_methods_missing", "auth.methods", "\u76EE\u6807\u5BBF\u4E3B\u7F3A\u5C11 OAuth auth.methods \u94A9\u5B50\uFF0C\u65E0\u6CD5\u53D1\u8D77\u767B\u5F55"));
  }
  if (hooks.authRefresh !== true) {
    blockers.push(blocker("auth_refresh_missing", "auth.refresh", "\u76EE\u6807\u5BBF\u4E3B\u7F3A\u5C11 authRefresh \u94A9\u5B50\uFF0C\u65E0\u6CD5\u5237\u65B0 OAuth \u51ED\u636E"));
  }
  if (hooks.authUsage !== true) {
    blockers.push(blocker("auth_usage_missing", "auth.usage", "\u76EE\u6807\u5BBF\u4E3B\u7F3A\u5C11 authUsage \u94A9\u5B50\uFF0C\u65E0\u6CD5\u5C55\u793A\u5206\u7EC4\u989D\u5EA6"));
  }
  if (hooks.authLoader !== true) {
    blockers.push(blocker("auth_loader_missing", "auth.loader", "\u76EE\u6807\u5BBF\u4E3B\u7F3A\u5C11 authLoader \u94A9\u5B50\uFF0C\u65E0\u6CD5\u63D0\u4F9B\u63A8\u7406 fetch"));
  }
  if (hooks.providerModels !== true) {
    blockers.push(blocker("provider_models_missing", "provider.models", "\u76EE\u6807\u5BBF\u4E3B\u7F3A\u5C11 providerModels \u94A9\u5B50\uFF0C\u65E0\u6CD5\u53D1\u5E03\u8D26\u53F7\u7EA7\u6A21\u578B\u76EE\u5F55"));
  }
  if (hooks.loopbackPaste !== true) {
    blockers.push(blocker("loopback_paste_missing", "loopbackPaste", "\u76EE\u6807\u5BBF\u4E3B\u7F3A\u5C11 loopbackPaste \u56DE\u586B\u80FD\u529B\uFF0C\u65E0\u5934 Docker \u6388\u6743\u65E0\u6CD5\u56DE\u4F20\u56DE\u8C03\u5730\u5740"));
  }
  if (capabilities?.quotaQuery === "forbidden") {
    blockers.push(blocker("quota_query_forbidden", "quota", "\u5BBF\u4E3B\u7981\u6B62\u989D\u5EA6\u67E5\u8BE2\uFF0C\u65E0\u6CD5\u5B8C\u6210\u989D\u5EA6\u5C55\u793A\u4E0E\u8017\u5C3D\u9884\u7B5B"));
  }
  const routing = capabilities?.routing;
  const routingMissing = [];
  if (!routing) {
    routingMissing.push("routing");
  } else {
    if (routing.queue !== true)
      routingMissing.push("queue");
    if (routing.balanced !== true)
      routingMissing.push("balanced");
    if (routing.preferredTier !== true)
      routingMissing.push("preferredTier");
    if (routing.fixedAccount !== true)
      routingMissing.push("fixedAccount");
    if (routing.retryClassification !== true)
      routingMissing.push("retryClassification");
    if (typeof routing.maxAttempts !== "number" || routing.maxAttempts !== 3)
      routingMissing.push("maxAttempts=3");
  }
  if (routingMissing.length > 0) {
    blockers.push(blocker("routing_unsupported", "routing", `\u76EE\u6807\u5BBF\u4E3B\u8DEF\u7531\u80FD\u529B\u4E0D\u8DB3\uFF0C\u65E0\u6CD5\u8868\u8FBE\u5FC5\u9700\u7EA6\u675F\uFF1A${routingMissing.join(", ")}`));
  }
  return { compatible: blockers.length === 0, blockers, checked };
}

// src/inference/tools.ts
import { createHash } from "crypto";
var MAX_SIGNATURES = 256;
var MAX_SIGNATURE_BYTES = 32 * 1024;
var MAX_ARGS_BYTES = 128 * 1024;
var MAX_CACHE_BYTES = 512 * 1024;
function canonicalize(value) {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  const record = value;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(",")}}`;
}
function safeParseArgs(argumentsText) {
  try {
    return JSON.parse(argumentsText);
  } catch {
    return;
  }
}
function entryKey(accountKey, model, conversationKey, id) {
  return JSON.stringify([accountKey, model, conversationKey, id]);
}
function messageForKey(message) {
  if (!message || typeof message !== "object" || Array.isArray(message))
    return message;
  const record = message;
  const keys = ["role", "content", "tool_call_id", "tool_calls"];
  const out = {};
  for (const key of keys) {
    if (record[key] !== undefined)
      out[key] = record[key];
  }
  return out;
}
function conversationKeyForMessages(messages, beforeIndex = messages.length) {
  if (!Array.isArray(messages))
    return "";
  const slice = messages.slice(0, Math.max(0, Math.min(beforeIndex, messages.length))).map(messageForKey);
  return canonicalize(slice);
}
function signatureConversationKey(sessionKey, messages, beforeIndex = messages.length) {
  if (!sessionKey)
    return "";
  return createHash("sha256").update(JSON.stringify([sessionKey, conversationKeyForMessages(messages, beforeIndex)])).digest("hex");
}

class SignatureStore {
  entries = new Map;
  latestNow;
  totalBytes = 0;
  constructor(initial) {
    for (const seed of initial ?? []) {
      this.remember(seed.accountKey, seed.model, [{ ...seed, arguments: JSON.stringify(seed.args) }], seed);
    }
    this.evict();
  }
  deleteKey(key) {
    const existing = this.entries.get(key);
    if (!existing)
      return;
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
  }
  evict() {
    while (this.entries.size > MAX_SIGNATURES || this.totalBytes > MAX_CACHE_BYTES) {
      const oldest = this.entries.keys().next();
      if (oldest.done)
        break;
      this.deleteKey(oldest.value);
    }
  }
  remember(accountKey, model, calls, options = {}) {
    if (options.now !== undefined) {
      for (const [key, item] of this.entries)
        if (item.expiresAt !== undefined && item.expiresAt <= options.now)
          this.deleteKey(key);
    }
    if (!options.conversationKey || !Number.isFinite(options.expiresAt))
      return;
    for (const call of calls) {
      if (!call || typeof call.signature !== "string" || call.signature.length === 0)
        continue;
      if (Buffer.byteLength(call.signature) > MAX_SIGNATURE_BYTES)
        continue;
      if (!call.id || !call.name)
        continue;
      const args = call.args !== undefined ? call.args : safeParseArgs(call.arguments);
      const serializedArgs = canonicalize(args ?? {});
      if (Buffer.byteLength(serializedArgs) > MAX_ARGS_BYTES)
        continue;
      const key = entryKey(accountKey, model, options.conversationKey, call.id);
      this.deleteKey(key);
      const bytes = Buffer.byteLength(key) + Buffer.byteLength(call.signature) + Buffer.byteLength(serializedArgs) + Buffer.byteLength(call.name);
      if (bytes > MAX_CACHE_BYTES)
        continue;
      this.entries.set(key, {
        accountKey,
        model,
        id: call.id,
        name: call.name,
        args: args ?? {},
        signature: call.signature,
        ...options.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {},
        ...options.conversationKey !== undefined ? { conversationKey: options.conversationKey } : {},
        bytes
      });
      this.totalBytes += bytes;
      this.evict();
    }
  }
  noteNow(now) {
    if (now === undefined)
      return;
    this.latestNow = this.latestNow === undefined ? now : Math.max(this.latestNow, now);
  }
  resolve(accountKey, model, call, now, conversationKey) {
    this.noteNow(now);
    if (!conversationKey)
      return;
    const entry = this.entries.get(entryKey(accountKey, model, conversationKey, call.id));
    if (!entry)
      return;
    if (entry.name !== call.name)
      return;
    if (entry.expiresAt !== undefined) {
      const reference = now ?? Date.now();
      if (entry.expiresAt <= reference)
        return;
    }
    const callArgs = call.args !== undefined ? call.args : safeParseArgs(call.arguments);
    if (callArgs === undefined)
      return;
    if (canonicalize(entry.args) !== canonicalize(callArgs))
      return;
    return entry.signature;
  }
  invalidateAccount(accountId) {
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.accountKey === accountId || entry.accountKey.startsWith(`${accountId}@`) || entry.accountKey.startsWith(`${accountId}:`) || entry.accountKey.startsWith(`${accountId}|`)) {
        this.deleteKey(key);
      }
    }
  }
  invalidateAll() {
    this.entries.clear();
    this.totalBytes = 0;
  }
  snapshot() {
    if (this.latestNow !== undefined) {
      for (const [key, entry] of Array.from(this.entries.entries())) {
        if (entry.expiresAt !== undefined && entry.expiresAt <= this.latestNow) {
          this.deleteKey(key);
        }
      }
    }
    return Array.from(this.entries.values()).map((entry) => ({
      id: entry.id,
      name: entry.name,
      ...entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}
    }));
  }
}

// src/inference/request.ts
import { createHash as createHash2, randomBytes as randomBytes3 } from "crypto";
var ALLOWED_ROLES = new Set(["system", "developer", "user", "assistant", "tool"]);
var ALLOWED_REQUEST_KEYS = new Set([
  "model",
  "messages",
  "tools",
  "tool_choice",
  "stream",
  "stream_options",
  "temperature",
  "top_p",
  "max_tokens",
  "max_completion_tokens",
  "stop",
  "n",
  "user",
  "parallel_tool_calls",
  "reasoning_effort",
  "project"
]);
var SKIP_SIGNATURE = "skip_thought_signature_validator";
var INTERRUPTED_TOOL_NOTE = "[The result of this tool call is unavailable: the turn was interrupted.]";
var CONTINUED_PROMPT = "[Continuing from previous AI thoughts...]";
var MODEL_LAST_PROMPT = "Continue.";
var MAX_REPAIRED_MESSAGES = 2000;
var COMPAT_CONVERSATION_KEY = "antigravity";
function isPlainObject5(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function badRequest(message, code = "invalid_request") {
  throw failure(code, 400, message);
}
function validateContentBlocks(content, role) {
  if (content === undefined || content === null) {
    if (role !== "assistant")
      badRequest("\u6D88\u606F\u5185\u5BB9\u7F3A\u5931 invalid message content");
    return;
  }
  if (typeof content === "string")
    return;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isPlainObject5(block))
        badRequest("\u5185\u5BB9\u5757\u65E0\u6548 invalid content block");
      if (block.type !== "text") {
        badRequest("\u4E0D\u652F\u6301\u7684\u5185\u5BB9\u5757 unsupported content block", "unsupported_content");
      }
      if (typeof block.text !== "string")
        badRequest("\u6587\u672C\u5185\u5BB9\u5757\u65E0\u6548 invalid text block");
    }
    return;
  }
  badRequest("\u6D88\u606F\u5185\u5BB9\u7C7B\u578B\u65E0\u6548 invalid message content type");
}
var JSON_SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
function validateSchemaType(type) {
  if (typeof type === "string") {
    if (!JSON_SCHEMA_TYPES.has(type))
      badRequest("schema type \u65E0\u6548 invalid schema", "invalid_tool");
    return;
  }
  if (Array.isArray(type)) {
    if (type.length === 0 || type.some((item) => typeof item !== "string" || !JSON_SCHEMA_TYPES.has(item))) {
      badRequest("schema type \u65E0\u6548 invalid schema", "invalid_tool");
    }
    return;
  }
  badRequest("schema type \u65E0\u6548 invalid schema", "invalid_tool");
}
function validateSchema(schema) {
  if (!isPlainObject5(schema))
    badRequest("\u5DE5\u5177\u53C2\u6570 schema \u65E0\u6548 invalid tool schema", "invalid_tool");
  if (schema.type !== undefined)
    validateSchemaType(schema.type);
  if (schema.properties !== undefined) {
    if (!isPlainObject5(schema.properties))
      badRequest("schema properties \u65E0\u6548 invalid schema", "invalid_tool");
    for (const property of Object.values(schema.properties))
      validateSchema(property);
  }
  if (schema.items !== undefined)
    validateSchema(schema.items);
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((item) => typeof item !== "string")) {
      badRequest("schema required \u65E0\u6548 invalid schema", "invalid_tool");
    }
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean" && !isPlainObject5(schema.additionalProperties)) {
    badRequest("schema additionalProperties \u65E0\u6548 invalid schema", "invalid_tool");
  }
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) {
    badRequest("schema enum \u65E0\u6548 invalid schema", "invalid_tool");
  }
}
function validateTool(tool) {
  if (!isPlainObject5(tool))
    badRequest("\u5DE5\u5177\u5B9A\u4E49\u65E0\u6548 invalid tool definition", "invalid_tool");
  if (tool.type !== "function")
    badRequest("\u4EC5\u652F\u6301 function \u5DE5\u5177 invalid tool type", "invalid_tool");
  const fn = tool.function;
  if (!isPlainObject5(fn))
    badRequest("\u5DE5\u5177\u51FD\u6570\u5B9A\u4E49\u65E0\u6548 invalid tool function", "invalid_tool");
  if (typeof fn.name !== "string" || fn.name.length === 0) {
    badRequest("\u5DE5\u5177\u540D\u79F0\u65E0\u6548 invalid tool name", "invalid_tool");
  }
  if (fn.description !== undefined && typeof fn.description !== "string") {
    badRequest("\u5DE5\u5177\u63CF\u8FF0\u65E0\u6548 invalid tool description", "invalid_tool");
  }
  if (fn.strict !== undefined && typeof fn.strict !== "boolean") {
    badRequest("\u5DE5\u5177 strict \u53C2\u6570\u65E0\u6548 invalid tool strict", "invalid_tool");
  }
  if (fn.parameters !== undefined) {
    if (!isPlainObject5(fn.parameters)) {
      badRequest("\u5DE5\u5177\u53C2\u6570 schema \u5FC5\u987B\u662F\u5BF9\u8C61 invalid tool schema", "invalid_tool");
    }
    if (fn.parameters.type !== undefined && fn.parameters.type !== "object") {
      badRequest("\u5DE5\u5177\u53C2\u6570 schema \u5FC5\u987B\u662F object \u7C7B\u578B invalid tool schema", "invalid_tool");
    }
    validateSchema(fn.parameters);
  }
}
function validateStop(stop) {
  const check = (value) => {
    if (typeof value !== "string" || value.length === 0 || value.length > 256) {
      badRequest("stop \u53C2\u6570\u65E0\u6548 invalid stop");
    }
  };
  if (typeof stop === "string") {
    check(stop);
    return;
  }
  if (Array.isArray(stop)) {
    if (stop.length === 0 || stop.length > 5)
      badRequest("stop \u6570\u91CF\u65E0\u6548 invalid stop count");
    for (const item of stop)
      check(item);
    return;
  }
  badRequest("stop \u53C2\u6570\u65E0\u6548 invalid stop");
}
function validateChatRequest(request) {
  if (!isPlainObject5(request))
    badRequest("\u8BF7\u6C42\u5FC5\u987B\u662F\u5BF9\u8C61 invalid request");
  if (typeof request.model !== "string" || request.model.length === 0)
    badRequest("\u7F3A\u5C11\u6A21\u578B model");
  if (!Array.isArray(request.messages))
    badRequest("\u7F3A\u5C11\u6D88\u606F messages");
  if (request.messages.length === 0)
    badRequest("\u6D88\u606F\u5217\u8868\u4E3A\u7A7A empty messages");
  if (request.messages.length > 1000)
    badRequest("\u6D88\u606F\u6570\u91CF\u8D85\u8FC7\u4E0A\u9650 too many messages");
  if (request.stream !== undefined && typeof request.stream !== "boolean")
    badRequest("stream \u53C2\u6570\u65E0\u6548 invalid stream");
  for (const rawMessage of request.messages) {
    if (!isPlainObject5(rawMessage))
      badRequest("\u6D88\u606F\u683C\u5F0F\u65E0\u6548 invalid message");
    const role = rawMessage.role;
    if (typeof role !== "string" || !ALLOWED_ROLES.has(role))
      badRequest("\u89D2\u8272\u975E\u6CD5 invalid role");
    validateContentBlocks(rawMessage.content, role);
    if (role === "tool") {
      if (typeof rawMessage.tool_call_id !== "string" || rawMessage.tool_call_id.length === 0) {
        badRequest("\u5DE5\u5177\u7ED3\u679C\u7F3A\u5C11 tool_call_id");
      }
    }
    if (rawMessage.tool_calls !== undefined) {
      if (!Array.isArray(rawMessage.tool_calls))
        badRequest("tool_calls \u683C\u5F0F\u65E0\u6548 invalid tool_calls");
      for (const rawCall of rawMessage.tool_calls) {
        if (!isPlainObject5(rawCall))
          badRequest("\u5DE5\u5177\u8C03\u7528\u65E0\u6548 invalid tool call");
        if (rawCall.type !== undefined && rawCall.type !== "function") {
          badRequest("\u5DE5\u5177\u8C03\u7528\u7C7B\u578B\u65E0\u6548 invalid tool call", "invalid_tool");
        }
        const fn = rawCall.function;
        if (!isPlainObject5(fn))
          badRequest("\u5DE5\u5177\u8C03\u7528\u51FD\u6570\u65E0\u6548 invalid tool call", "invalid_tool");
        if (typeof fn.name !== "string" || fn.name.length === 0) {
          badRequest("\u5DE5\u5177\u8C03\u7528\u540D\u79F0\u65E0\u6548 invalid tool call", "invalid_tool");
        }
        if (typeof fn.arguments !== "string") {
          badRequest("\u5DE5\u5177\u8C03\u7528\u53C2\u6570\u5FC5\u987B\u662F\u5B57\u7B26\u4E32 invalid tool call", "invalid_tool");
        }
      }
    }
  }
  if (request.tools !== undefined) {
    if (!Array.isArray(request.tools))
      badRequest("tools \u683C\u5F0F\u65E0\u6548 invalid tools", "invalid_tool");
    if (request.tools.length > 128)
      badRequest("\u5DE5\u5177\u6570\u91CF\u8D85\u8FC7\u4E0A\u9650 too many tools");
    const names = new Set;
    for (const tool of request.tools) {
      validateTool(tool);
      const name = tool.function.name;
      if (names.has(name))
        badRequest("\u5DE5\u5177\u540D\u79F0\u91CD\u590D duplicate tool name", "invalid_tool");
      names.add(name);
    }
  }
  if (request.tool_choice !== undefined) {
    const choice = request.tool_choice;
    if (typeof choice === "string") {
      if (!["auto", "none", "required"].includes(choice)) {
        badRequest("tool_choice \u65E0\u6548 invalid tool_choice", "invalid_tool");
      }
    } else if (isPlainObject5(choice)) {
      if (choice.type !== "function")
        badRequest("tool_choice \u7C7B\u578B\u65E0\u6548 invalid tool_choice", "invalid_tool");
      const fn = choice.function;
      if (!isPlainObject5(fn) || typeof fn.name !== "string" || fn.name.length === 0) {
        badRequest("tool_choice \u51FD\u6570\u65E0\u6548 invalid tool_choice", "invalid_tool");
      }
    } else {
      badRequest("tool_choice \u683C\u5F0F\u65E0\u6548 invalid tool_choice", "invalid_tool");
    }
    if (!Array.isArray(request.tools) || request.tools.length === 0) {
      badRequest("tool_choice \u9700\u8981\u5DF2\u58F0\u660E\u5DE5\u5177 invalid tool_choice", "invalid_tool");
    }
  }
  const record = request;
  for (const key of Object.keys(record)) {
    if (record[key] !== undefined && !ALLOWED_REQUEST_KEYS.has(key)) {
      badRequest(`\u4E0D\u652F\u6301\u7684\u53C2\u6570 unsupported parameter: ${key}`, "unsupported_parameter");
    }
  }
  if (record.n !== undefined && record.n !== null && record.n !== 1) {
    badRequest("\u4E0D\u652F\u6301\u7684\u53C2\u6570 unsupported parameter: n", "unsupported_parameter");
  }
  if (record.parallel_tool_calls !== undefined && record.parallel_tool_calls !== null && record.parallel_tool_calls !== true) {
    badRequest("\u4E0D\u652F\u6301\u7684\u53C2\u6570 unsupported_content: parallel_tool_calls", "unsupported_content");
  }
  if (record.stream_options !== undefined) {
    const options = record.stream_options;
    if (record.stream !== true || !isPlainObject5(options) || options.include_usage !== true || Object.keys(options).length !== 1) {
      badRequest("stream_options \u53C2\u6570\u65E0\u6548 invalid stream_options");
    }
  }
  if (record.temperature !== undefined) {
    const value = record.temperature;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 2) {
      badRequest("temperature \u8D85\u51FA\u8303\u56F4 invalid temperature");
    }
  }
  if (record.top_p !== undefined && record.top_p !== null) {
    const value = record.top_p;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      badRequest("top_p \u8D85\u51FA\u8303\u56F4 invalid top_p");
    }
  }
  for (const key of ["max_tokens", "max_completion_tokens"]) {
    const value = record[key];
    if (value !== undefined && value !== null && (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > 1e6)) {
      badRequest(`${key} \u8D85\u51FA\u8303\u56F4 invalid ${key}`);
    }
  }
  if (typeof record.max_tokens === "number" && typeof record.max_completion_tokens === "number" && record.max_tokens !== record.max_completion_tokens) {
    badRequest("max_tokens \u4E0E max_completion_tokens \u51B2\u7A81 invalid token limit");
  }
  if (record.stop !== undefined)
    validateStop(record.stop);
  if (record.reasoning_effort !== undefined && record.reasoning_effort !== null && typeof record.reasoning_effort !== "string") {
    badRequest("reasoning_effort \u65E0\u6548 invalid reasoning_effort");
  }
}
function contentText(content) {
  if (typeof content === "string")
    return content;
  if (Array.isArray(content)) {
    return content.map((block) => isPlainObject5(block) && typeof block.text === "string" ? block.text : "").join("");
  }
  return "";
}
function parseArguments(argumentsText) {
  let parsed;
  try {
    parsed = JSON.parse(argumentsText.length > 0 ? argumentsText : "{}");
  } catch {
    badRequest("\u5DE5\u5177\u8C03\u7528\u53C2\u6570\u4E0D\u662F\u5408\u6CD5 JSON invalid tool arguments", "invalid_tool");
  }
  if (!isPlainObject5(parsed))
    badRequest("\u5DE5\u5177\u8C03\u7528\u53C2\u6570\u5FC5\u987B\u662F\u5BF9\u8C61 invalid tool arguments", "invalid_tool");
  return parsed;
}
function inlineSignature(call) {
  if (!isPlainObject5(call))
    return;
  const extra = call.extra_content;
  if (!isPlainObject5(extra))
    return;
  const google = extra.google;
  if (!isPlainObject5(google))
    return;
  const signature = google.thought_signature;
  return typeof signature === "string" && signature.length > 0 ? signature : undefined;
}
function sessionIdFor(firstUser) {
  if (firstUser.length === 0) {
    return `-${(randomBytes3(8).readBigUInt64BE(0) & 0x7fffffffffffffffn).toString()}`;
  }
  const digest = createHash2("sha256").update(firstUser).digest();
  return `-${(digest.readBigUInt64BE(0) & 0x7fffffffffffffffn).toString()}`;
}
function modelFamilyOf(model) {
  const name = model.toLowerCase();
  if (name.startsWith("gemini-"))
    return "gemini";
  if (name.startsWith("claude-"))
    return "claude";
  if (name.startsWith("gpt-oss"))
    return "gpt-oss";
  return "other";
}
function generationOf(model) {
  const name = model.toLowerCase();
  if (/^gemini-helium(?:-|$)/.test(name))
    return 4;
  const index = name.indexOf("gemini-");
  if (index < 0)
    return 0;
  const rest = name.slice(index + "gemini-".length);
  let end = 0;
  while (end < rest.length) {
    const code = rest.charCodeAt(end);
    if (code < 48 || code > 57)
      break;
    end += 1;
  }
  if (end === 0)
    return 0;
  return Number(rest.slice(0, end));
}
function effortSuffixOf(model) {
  const lower = model.toLowerCase();
  const tieredIndex = lower.indexOf("-tiered");
  if (tieredIndex > 0) {
    const after = lower.slice(tieredIndex + "-tiered".length);
    if (after.startsWith("-") && KNOWN_EFFORTS.has(after.slice(1)))
      return after.slice(1);
    const before = lower.slice(0, tieredIndex);
    const last = before.lastIndexOf("-");
    if (last > 0 && KNOWN_EFFORTS.has(before.slice(last + 1)))
      return before.slice(last + 1);
    return;
  }
  const last = lower.lastIndexOf("-");
  if (last > 0 && KNOWN_EFFORTS.has(lower.slice(last + 1)))
    return lower.slice(last + 1);
  return;
}
var THINKING_BUDGETS = {
  low: 4096,
  medium: 1e4,
  high: 24000,
  xhigh: 32000,
  max: 32000
};
var DEFAULT_THINKING_BUDGET = 1e4;
function budgetOf(effort) {
  return THINKING_BUDGETS[effort.trim().toLowerCase()] ?? DEFAULT_THINKING_BUDGET;
}
function levelOf(effort, model) {
  const name = model.toLowerCase();
  switch (effort.trim().toLowerCase()) {
    case "minimal":
    case "none":
    case "low":
      return "low";
    case "medium":
      return name.includes("flash") || generationOf(model) > 3 ? "medium" : "high";
    case "xhigh":
      return "xhigh";
    default:
      return "high";
  }
}
function thinkingOptions(effort, model, family, maxTokens) {
  const level = effort.trim().toLowerCase();
  if (family === "gpt-oss")
    return;
  if (family === "claude" && !model.toLowerCase().includes("thinking"))
    return;
  if (level.length === 0 && family !== "claude")
    return;
  const config = { includeThoughts: true };
  if (generationOf(model) >= 3 || model.toLowerCase().startsWith("gemini-pro-agent")) {
    if (level.length > 0)
      config.thinkingLevel = levelOf(level, model);
    return config;
  }
  let budget = budgetOf(level);
  if (family === "claude" && maxTokens > 0 && budget >= maxTokens) {
    budget = maxTokens - 1;
    if (budget < 1024)
      return;
  }
  config.thinkingBudget = budget;
  return config;
}
function repairMessages(messages) {
  const answered = new Set;
  const declared = new Set;
  const out = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      for (const call of toolCalls) {
        const id = typeof call?.id === "string" ? call.id : "";
        if (id.length > 0) {
          declared.add(id);
          answered.delete(id);
        }
      }
    } else if (message.role === "tool") {
      const id = typeof message.tool_call_id === "string" ? message.tool_call_id : "";
      if (!declared.has(id))
        badRequest("\u5DE5\u5177\u7ED3\u679C\u7F3A\u5C11\u5BF9\u5E94\u8C03\u7528 invalid orphan tool result");
      if (answered.has(id))
        continue;
      answered.add(id);
    }
    out.push(message);
  }
  for (const message of messages) {
    if (message.role !== "assistant")
      continue;
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    for (const call of toolCalls) {
      const id = typeof call?.id === "string" ? call.id : "";
      if (id.length === 0 || answered.has(id))
        continue;
      out.push({ role: "tool", tool_call_id: id, content: INTERRUPTED_TOOL_NOTE });
      answered.add(id);
    }
  }
  let first = -1;
  let last = -1;
  for (let index = 0;index < out.length; index += 1) {
    const role = out[index].role;
    if (role === "system" || role === "developer")
      continue;
    if (first < 0)
      first = index;
    last = index;
  }
  if (first < 0)
    badRequest("\u7F3A\u5C11\u6D88\u606F invalid request");
  if (out[first].role === "assistant") {
    out.unshift({ role: "user", content: CONTINUED_PROMPT });
    last += 1;
  }
  const lastMessage = out[last];
  if (lastMessage?.role === "assistant" && !(Array.isArray(lastMessage.tool_calls) && lastMessage.tool_calls.length > 0)) {
    out.push({ role: "user", content: MODEL_LAST_PROMPT });
  }
  if (out.length > MAX_REPAIRED_MESSAGES)
    badRequest("\u6D88\u606F\u6570\u91CF\u8D85\u8FC7\u4E0A\u9650 too many messages");
  return out;
}
function hasResponsePart(parts) {
  return parts.some((part) => part.functionResponse !== undefined);
}
function mergeTurns(contents) {
  const out = [];
  for (const content of contents) {
    const previous = out[out.length - 1];
    if (previous && previous.role === content.role && !hasResponsePart(previous.parts) && !hasResponsePart(content.parts)) {
      previous.parts.push(...content.parts);
    } else {
      out.push(content);
    }
  }
  contents.length = 0;
  contents.push(...out);
}
function buildGenerateRequest(input) {
  const request = input.request;
  validateChatRequest(request);
  if (typeof input.upstreamModel !== "string" || input.upstreamModel.length === 0)
    badRequest("\u7F3A\u5C11\u4E0A\u6E38\u6A21\u578B invalid model");
  if (typeof input.project !== "string" || input.project.length === 0)
    badRequest("\u7F3A\u5C11\u9879\u76EE invalid project");
  const compat = input.antigravityCompat === true;
  const family = modelFamilyOf(input.upstreamModel);
  const messages = compat ? repairMessages(request.messages) : request.messages;
  const tools = Array.isArray(request.tools) ? request.tools : [];
  const toolNames = new Set(tools.map((tool) => tool.function.name));
  const declarations = tools.map((tool) => {
    if (tool.function.strict === true) {
      badRequest("\u4E0D\u652F\u6301\u7684\u53C2\u6570 unsupported_content: strict", "unsupported_content");
    }
    if (tool.function.name.length > 128)
      badRequest("\u5DE5\u5177\u540D\u79F0\u8FC7\u957F invalid tool name", "invalid_tool");
    if (tool.function.description !== undefined && tool.function.description.length > 65536) {
      badRequest("\u5DE5\u5177\u63CF\u8FF0\u8FC7\u957F invalid tool description", "invalid_tool");
    }
    const declaration = { name: tool.function.name };
    if (tool.function.description !== undefined)
      declaration.description = tool.function.description;
    const parameters = tool.function.parameters ?? { type: "object", properties: {} };
    if (family === "gemini")
      declaration.parametersJsonSchema = parameters;
    else
      declaration.parameters = parameters;
    return declaration;
  });
  let toolConfig;
  if (request.tool_choice !== undefined) {
    const choice = request.tool_choice;
    if (choice === "auto") {
      toolConfig = { functionCallingConfig: { mode: family === "claude" ? "VALIDATED" : "AUTO" } };
    } else if (choice === "none") {
      toolConfig = { functionCallingConfig: { mode: "NONE" } };
    } else if (choice === "required") {
      toolConfig = { functionCallingConfig: { mode: "ANY" } };
    } else if (isPlainObject5(choice)) {
      const fn = choice.function;
      const name = fn.name;
      if (!toolNames.has(name))
        badRequest("tool_choice \u5F15\u7528\u4E86\u672A\u58F0\u660E\u7684\u51FD\u6570 invalid tool choice", "invalid_tool");
      toolConfig = { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [name] } };
    }
  }
  const systemParts = [];
  const contents = [];
  const calls = new Map;
  const answered = new Set;
  let toolGroupIndex = null;
  let firstUserText = "";
  const now = input.now ?? Date.now();
  for (let messageIndex = 0;messageIndex < messages.length; messageIndex += 1) {
    const message = messages[messageIndex];
    if (message.role === "system" || message.role === "developer") {
      const text = contentText(message.content);
      if (text.length > 0)
        systemParts.push(text);
      toolGroupIndex = null;
      continue;
    }
    if (message.role === "user") {
      const text = contentText(message.content);
      if (firstUserText.length === 0)
        firstUserText = text;
      if (compat && text.length === 0)
        badRequest("\u6D88\u606F\u5185\u5BB9\u4E3A\u7A7A invalid message content", "unsupported_content");
      contents.push({ role: "user", parts: [{ text }] });
      toolGroupIndex = null;
      continue;
    }
    if (message.role === "assistant") {
      const parts = [];
      const text = contentText(message.content);
      if (text.length > 0)
        parts.push({ text });
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const conversationKey = compat ? COMPAT_CONVERSATION_KEY : signatureConversationKey(input.sessionKey, messages, messageIndex);
      for (const rawCall of toolCalls) {
        const id = rawCall.id;
        if (typeof id !== "string" || id.length === 0)
          badRequest("\u5DE5\u5177\u8C03\u7528\u7F3A\u5C11 ID invalid tool call id", "invalid_tool");
        if (calls.has(id))
          badRequest("\u5DE5\u5177\u8C03\u7528 ID \u91CD\u590D invalid duplicate tool call id", "invalid_tool");
        const name = rawCall.function.name;
        const argumentsText = rawCall.function.arguments;
        const args = parseArguments(argumentsText);
        calls.set(id, { name, args });
        const inline = inlineSignature(rawCall);
        let signature;
        if (compat) {
          signature = inline;
          if (signature === undefined && input.signatures) {
            signature = input.signatures.resolve(input.accountKey ?? "", input.upstreamModel, { id, name, arguments: argumentsText, args }, now, conversationKey);
          }
        } else if (input.signatures) {
          if (!input.sessionKey)
            badRequest("\u7F3A\u5C11\u53EF\u4FE1\u4F1A\u8BDD invalid tool signature session");
          signature = input.signatures.resolve(input.accountKey ?? "", input.upstreamModel, { id, name, arguments: argumentsText, args }, now, conversationKey);
          if (signature === undefined) {
            badRequest("\u5DE5\u5177\u8C03\u7528\u7B7E\u540D\u65E0\u6CD5\u5B89\u5168\u7EED\u63A5 invalid tool signature continuation");
          }
          if (inline !== undefined && inline !== signature) {
            badRequest("\u5DE5\u5177\u8C03\u7528\u7B7E\u540D\u51B2\u7A81 invalid tool signature conflict");
          }
        } else {
          signature = inline;
        }
        const part = {
          functionCall: { id, name, args }
        };
        if (signature !== undefined)
          part.thoughtSignature = signature;
        parts.push(part);
      }
      if (compat) {
        const callParts = parts.filter((part) => part.functionCall !== undefined);
        const signed = parts.some((part) => typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0);
        if (callParts.length > 0 && !signed) {
          for (const part of callParts)
            part.thoughtSignature = SKIP_SIGNATURE;
        }
      }
      if (parts.length > 0) {
        contents.push({ role: "model", parts });
      } else if (compat) {
        badRequest("\u6D88\u606F\u5185\u5BB9\u4E3A\u7A7A invalid message content", "unsupported_content");
      }
      toolGroupIndex = null;
      continue;
    }
    if (message.role === "tool") {
      const id = message.tool_call_id;
      const call = calls.get(id);
      if (!call)
        badRequest("\u5DE5\u5177\u7ED3\u679C\u7F3A\u5C11\u5BF9\u5E94\u8C03\u7528 invalid orphan tool result");
      if (answered.has(id)) {
        if (compat)
          continue;
        badRequest("\u5DE5\u5177\u7ED3\u679C\u91CD\u590D invalid duplicate tool result");
      }
      answered.add(id);
      const text = contentText(message.content);
      const part = {
        functionResponse: {
          id,
          name: call.name,
          response: { result: text }
        }
      };
      if (compat) {
        contents.push({ role: "user", parts: [part] });
      } else if (toolGroupIndex !== null) {
        contents[toolGroupIndex].parts.push(part);
      } else {
        contents.push({ role: "user", parts: [part] });
        toolGroupIndex = contents.length - 1;
      }
      continue;
    }
  }
  if (compat) {
    if (contents.length === 0)
      badRequest("\u7F3A\u5C11\u6D88\u606F invalid request");
    mergeTurns(contents);
  }
  const generationConfig = {};
  if (typeof request.temperature === "number")
    generationConfig.temperature = request.temperature;
  if (typeof request.top_p === "number")
    generationConfig.topP = request.top_p;
  const maxTokens = typeof request.max_completion_tokens === "number" ? request.max_completion_tokens : typeof request.max_tokens === "number" ? request.max_tokens : 0;
  if (maxTokens > 0 && family === "claude")
    generationConfig.maxOutputTokens = maxTokens;
  if (request.stop !== undefined) {
    generationConfig.stopSequences = Array.isArray(request.stop) ? [...request.stop] : [request.stop];
  }
  const variant = effortSuffixOf(input.upstreamModel);
  const explicit = typeof request.reasoning_effort === "string" ? request.reasoning_effort.trim() : "";
  const useVariantOnly = compat && family === "gemini" && generationOf(input.upstreamModel) === 4 && variant && !explicit && !tools.length && !calls.size;
  const effortLevel = useVariantOnly ? "" : variant ?? input.effort ?? explicit;
  const thinking = thinkingOptions(effortLevel, input.upstreamModel, family, maxTokens);
  if (thinking) {
    generationConfig.thinkingConfig = thinking;
    if (typeof thinking.thinkingBudget === "number" && family === "claude" && generationConfig.maxOutputTokens === undefined) {
      generationConfig.maxOutputTokens = thinking.thinkingBudget + 32000;
    }
  }
  const systemText = systemParts.join(`
`);
  const native = { contents };
  if (systemText.length > 0)
    native.systemInstruction = { parts: [{ text: systemText }] };
  if (tools.length > 0)
    native.tools = [{ functionDeclarations: declarations }];
  if (toolConfig)
    native.toolConfig = toolConfig;
  if (Object.keys(generationConfig).length > 0)
    native.generationConfig = generationConfig;
  native.sessionId = sessionIdFor(firstUserText);
  const envelope = {
    model: input.upstreamModel,
    project: input.project,
    userAgent: "antigravity",
    requestType: "agent",
    requestId: `agent-${randomBytes3(16).toString("hex")}`,
    request: native
  };
  const endpoint = `${FIXED_ENDPOINTS.inference}/v1internal:${input.stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
  return {
    endpoint,
    body: JSON.stringify(envelope),
    envelope,
    ...systemText.length > 0 ? { systemText } : {}
  };
}

// src/inference/response.ts
var MAX_COUNT = 1000000000000;
var DEFAULT_MAX_TEXT_BYTES = 16 * 1024 * 1024;
var DEFAULT_MAX_CALLS = 128;
var generatedIdCounter = 0;
function invalid3(message) {
  throw failure("invalid_upstream_response", 502, `\u4E0A\u6E38\u54CD\u5E94\u65E0\u6548 invalid upstream response: ${message}`);
}
function isPlainObject6(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function nextId(prefix = "chatcmpl") {
  generatedIdCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${generatedIdCounter}`;
}
function byteLength(text) {
  return new TextEncoder().encode(text).length;
}
function validateCount(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_COUNT) {
    invalid3(`invalid ${name} count`);
  }
  return value;
}
function chatUsage(input, output, thinking, total, cached) {
  const prompt = validateCount(input, "prompt");
  const candidate = validateCount(output, "output");
  const thought = validateCount(thinking, "thinking");
  const totalTokens = validateCount(total, "total");
  const completion = candidate + thought;
  if (completion > MAX_COUNT)
    invalid3("completion count too large");
  const usage = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: totalTokens
  };
  if (cached !== null && cached !== undefined) {
    const cachedTokens = validateCount(cached, "cached");
    if (cachedTokens <= prompt) {
      usage.prompt_tokens_details = { cached_tokens: cachedTokens };
    }
  }
  return usage;
}
function mapUsageMetadata(meta) {
  if (meta === undefined || meta === null)
    return;
  if (!isPlainObject6(meta))
    invalid3("usageMetadata is not an object");
  const read = (key) => {
    const value = meta[key];
    if (value === undefined || value === null)
      return 0;
    if (typeof value !== "number")
      invalid3(`invalid usage field ${key}`);
    return value;
  };
  const prompt = read("promptTokenCount");
  const candidates = read("candidatesTokenCount");
  const thoughts = read("thoughtsTokenCount");
  const rawTotal = meta.totalTokenCount;
  const total = rawTotal === undefined || rawTotal === null ? prompt + candidates + thoughts : read("totalTokenCount");
  const cachedRaw = meta.cachedContentTokenCount;
  const cached = cachedRaw === undefined || cachedRaw === null ? undefined : cachedRaw;
  if (cached !== undefined && typeof cached !== "number")
    invalid3("invalid cachedContentTokenCount");
  return chatUsage(prompt, candidates, thoughts, total, cached);
}
function mapFinishReason(raw, hasToolCalls, model, family) {
  if (typeof raw !== "string" || raw.length === 0)
    invalid3("missing finishReason");
  switch (raw) {
    case "STOP":
      return hasToolCalls ? "tool_calls" : "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content_filter";
    case "OTHER": {
      const isClaude = family === "claude" || model.startsWith("claude-");
      if (isClaude && hasToolCalls)
        return "tool_calls";
      invalid3("OTHER finishReason not accepted");
      break;
    }
    default:
      invalid3("unknown finishReason");
  }
  invalid3("unknown finishReason");
}
function assignCallId(state, rawId) {
  if (typeof rawId === "string" && rawId.length > 0 && !state.seenIds.has(rawId))
    return rawId;
  let candidate;
  do {
    state.callCounter += 1;
    candidate = `call_auto_${state.callCounter}`;
  } while (state.seenIds.has(candidate));
  return candidate;
}
function processPart(state, part, delta) {
  if (!isPlainObject6(part))
    invalid3("part is not an object");
  if (part.inlineData !== undefined || part.fileData !== undefined || part.executableCode !== undefined || part.codeExecutionResult !== undefined) {
    invalid3("unsupported output content");
  }
  if (part.functionCall !== undefined) {
    const rawCall = part.functionCall;
    if (!isPlainObject6(rawCall))
      invalid3("functionCall is not an object");
    const name = rawCall.name;
    if (typeof name !== "string" || name.length === 0)
      invalid3("functionCall name missing");
    const rawArgs = rawCall.args;
    if (rawArgs !== undefined && rawArgs !== null && !isPlainObject6(rawArgs))
      invalid3("functionCall args is not an object");
    const args = isPlainObject6(rawArgs) ? rawArgs : {};
    if (state.calls.length + 1 > state.maxCalls)
      invalid3("too many tool calls");
    const id = state.privateTools ? `call_${crypto.randomUUID()}` : assignCallId(state, rawCall.id);
    const signature = typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0 ? part.thoughtSignature : state.pendingSignature;
    if (signature !== undefined)
      state.pendingSignature = undefined;
    const call = {
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(args) }
    };
    if (!state.privateTools && signature !== undefined) {
      call.extra_content = { google: { thought_signature: signature } };
    }
    const info = {
      id,
      name,
      arguments: JSON.stringify(args),
      args,
      ...signature !== undefined ? { signature } : {}
    };
    state.seenIds.add(id);
    const built = { call, info, index: state.calls.length };
    state.calls.push(built);
    delta.calls.push(built);
    return;
  }
  if (typeof part.text === "string") {
    if (part.thought === true)
      return;
    const text = part.text;
    if (text.length > 0) {
      state.text += text;
      state.textBytes += byteLength(text);
      if (state.textBytes > state.maxTextBytes)
        invalid3("cumulative text too large");
      delta.text += text;
    }
    return;
  }
  if (typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0) {
    state.pendingSignature = part.thoughtSignature;
    return;
  }
  invalid3("unsupported part content");
}
function finalizePendingSignature(state) {
  if (!state.pendingSignature)
    return;
  for (let index = state.calls.length - 1;index >= 0; index -= 1) {
    const built = state.calls[index];
    if (built.info.signature === undefined) {
      built.info.signature = state.pendingSignature;
      if (!state.privateTools)
        built.call.extra_content = { google: { thought_signature: state.pendingSignature } };
      break;
    }
  }
  state.pendingSignature = undefined;
}
function extractInner(raw) {
  if (!isPlainObject6(raw))
    invalid3("response is not an object");
  if (raw.error !== undefined)
    invalid3("embedded error");
  const inner = raw.response !== undefined ? raw.response : raw;
  if (!isPlainObject6(inner))
    invalid3("response payload is not an object");
  if (inner.error !== undefined)
    invalid3("embedded error");
  return inner;
}
function parseGenerateResponse(raw, options) {
  const inner = extractInner(raw);
  const candidates = inner.candidates;
  if (!Array.isArray(candidates))
    invalid3("candidates missing");
  if (candidates.length !== 1)
    invalid3("expected exactly one candidate");
  const candidate = candidates[0];
  if (!isPlainObject6(candidate))
    invalid3("candidate is not an object");
  const content = candidate.content;
  if (content !== undefined && !isPlainObject6(content))
    invalid3("candidate content is not an object");
  const parts = isPlainObject6(content) ? content.parts : undefined;
  if (parts !== undefined && !Array.isArray(parts))
    invalid3("candidate parts is not an array");
  const state = {
    text: "",
    textBytes: 0,
    maxTextBytes: DEFAULT_MAX_TEXT_BYTES,
    maxCalls: DEFAULT_MAX_CALLS,
    calls: [],
    seenIds: new Set,
    privateTools: options.privateTools,
    callCounter: 0,
    model: options.model
  };
  const delta = { text: "", calls: [] };
  for (const part of parts ?? []) {
    processPart(state, part, delta);
  }
  finalizePendingSignature(state);
  const hasCalls = state.calls.length > 0;
  const finishReason = mapFinishReason(candidate.finishReason, hasCalls, options.model, options.family);
  const usage = mapUsageMetadata(inner.usageMetadata);
  const responseId = typeof inner.responseId === "string" && inner.responseId.length > 0 ? inner.responseId : nextId();
  const now = options.now ?? Date.now();
  const toolCalls = state.calls.map((item) => item.call);
  const response = {
    id: responseId,
    object: "chat.completion",
    created: Math.floor(now / 1000),
    model: options.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: hasCalls ? state.text.length > 0 ? state.text : null : state.text,
          ...hasCalls ? { tool_calls: toolCalls } : {}
        },
        finish_reason: finishReason
      }
    ],
    ...usage ? { usage } : {}
  };
  if (options.onToolCalls && state.calls.length > 0) {
    options.onToolCalls(state.calls.map((item) => item.info));
  }
  return response;
}
function createResponseAssembler(options) {
  const now = options.now ?? (() => Date.now());
  const id = options.id ?? nextId();
  const created = Math.floor(now() / 1000);
  const state = {
    text: "",
    textBytes: 0,
    maxTextBytes: options.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES,
    maxCalls: options.maxCalls ?? DEFAULT_MAX_CALLS,
    calls: [],
    seenIds: new Set,
    privateTools: options.privateTools,
    callCounter: 0,
    model: options.model
  };
  let responseId;
  let finishRaw;
  let finishMapped;
  let finishEmitted = false;
  let usage;
  let emittedAny = false;
  return {
    accept(data) {
      const inner = extractInner(data);
      if (typeof inner.responseId === "string" && inner.responseId.length > 0 && responseId === undefined) {
        responseId = inner.responseId;
      }
      let deltaText = "";
      const newCalls = [];
      let hasFinishInFrame = false;
      if (inner.candidates !== undefined) {
        if (!Array.isArray(inner.candidates))
          invalid3("candidates is not an array");
        if (inner.candidates.length > 1)
          invalid3("expected exactly one candidate");
        if (inner.candidates.length === 1) {
          const candidate = inner.candidates[0];
          if (!isPlainObject6(candidate))
            invalid3("candidate is not an object");
          const content = candidate.content;
          if (content !== undefined && !isPlainObject6(content))
            invalid3("candidate content is not an object");
          const parts = isPlainObject6(content) ? content.parts : undefined;
          if (parts !== undefined && !Array.isArray(parts))
            invalid3("candidate parts is not an array");
          const delta = { text: "", calls: [] };
          for (const part of parts ?? []) {
            processPart(state, part, delta);
          }
          deltaText = delta.text;
          newCalls.push(...delta.calls);
          if (candidate.finishReason !== undefined) {
            finalizePendingSignature(state);
            finishRaw = String(candidate.finishReason);
            finishMapped = mapFinishReason(finishRaw, state.calls.length > 0, options.model, options.family);
            hasFinishInFrame = true;
          }
        }
      }
      let usageInFrame = false;
      if (inner.usageMetadata !== undefined) {
        usage = mapUsageMetadata(inner.usageMetadata);
        usageInFrame = true;
      }
      if (newCalls.length > 0 && options.onToolCalls) {}
      const hasDelta = deltaText.length > 0 || newCalls.length > 0;
      const shouldEmitFinish = hasFinishInFrame && !finishEmitted;
      if (shouldEmitFinish)
        finishEmitted = true;
      if (!hasDelta && !shouldEmitFinish && !usageInFrame)
        return null;
      const delta = {};
      if (!emittedAny)
        delta.role = "assistant";
      if (deltaText.length > 0)
        delta.content = deltaText;
      if (newCalls.length > 0) {
        delta.tool_calls = newCalls.map((item) => ({ ...item.call, index: item.index }));
      }
      emittedAny = true;
      const choice = {
        index: 0,
        delta,
        ...shouldEmitFinish ? { finish_reason: finishMapped ?? null } : {}
      };
      const chunk = {
        id,
        object: "chat.completion.chunk",
        created,
        model: options.model,
        choices: [choice]
      };
      if (usageInFrame && usage)
        chunk.usage = usage;
      return chunk;
    },
    finish() {
      if (finishRaw === undefined || finishMapped === undefined)
        invalid3("missing finishReason at EOF");
      if (state.calls.length > 0 && options.onToolCalls) {
        options.onToolCalls(state.calls.map((item) => item.info));
      }
      const hasCalls = state.calls.length > 0;
      return {
        id: responseId ?? id,
        object: "chat.completion",
        created,
        model: options.model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: hasCalls ? state.text.length > 0 ? state.text : null : state.text,
              ...hasCalls ? { tool_calls: state.calls.map((item) => item.call) } : {}
            },
            finish_reason: finishMapped
          }
        ],
        ...usage ? { usage } : {}
      };
    }
  };
}

// src/inference/stream.ts
var DEFAULT_MAX_LINE_BYTES = 2 * 1024 * 1024;
var MAX_JSON_BYTES2 = 8 * 1024 * 1024;
var MAX_PREFLIGHT_BYTES = 16 * 1024;
function invalidUpstream(message) {
  throw failure("invalid_upstream_response", 502, `\u4E0A\u6E38\u54CD\u5E94\u65E0\u6548 invalid upstream response: ${message}`);
}
function contentTypeOf(response) {
  return (response.headers.get("content-type") ?? "").toLowerCase();
}
function byteLength2(text) {
  return new TextEncoder().encode(text).length;
}

class SseProcessor {
  done = false;
  decoder = new TextDecoder("utf-8", { fatal: true });
  buffer = "";
  lineBytes = 0;
  skipLF = false;
  prefixBytes = 0;
  delivered = false;
  pendingData = [];
  pendingBytes = 0;
  assembler;
  maxLineBytes;
  constructor(options, maxLineBytes) {
    this.maxLineBytes = maxLineBytes;
    this.assembler = createResponseAssembler({
      model: options.model,
      family: options.family,
      now: options.now ?? (() => Date.now()),
      maxTextBytes: options.maxTextBytes,
      maxCalls: options.maxCalls,
      privateTools: options.privateTools,
      onToolCalls: options.onToolCalls
    });
  }
  get doneSeen() {
    return this.done;
  }
  processPayload(payload) {
    if (!payload.trim())
      return null;
    if (payload === "[DONE]") {
      this.done = true;
      return null;
    }
    let data;
    try {
      data = JSON.parse(payload);
    } catch {
      invalidUpstream("invalid SSE JSON");
    }
    const chunk = this.assembler.accept(data);
    return chunk ? JSON.stringify(chunk) : null;
  }
  processLine(line) {
    if (line.endsWith("\r"))
      line = line.slice(0, -1);
    if (byteLength2(line) + 1 > this.maxLineBytes)
      invalidUpstream("SSE line too large");
    if (line === "") {
      if (this.pendingData.length === 0)
        return null;
      const payload = this.pendingData.join(`
`);
      this.pendingData = [];
      this.pendingBytes = 0;
      return this.processPayload(payload);
    }
    if (line.startsWith(":"))
      return null;
    if (line.startsWith("data:")) {
      let value = line.slice(5);
      if (value.startsWith(" "))
        value = value.slice(1);
      this.pendingBytes += byteLength2(value) + 1;
      if (this.pendingBytes > this.maxLineBytes)
        invalidUpstream("SSE event too large");
      this.pendingData.push(value);
      return null;
    }
    return null;
  }
  *pushBytes(chunk) {
    let start = 0;
    for (let i = 0;i <= chunk.length && !this.done; i++) {
      const byte = chunk[i];
      if (i < chunk.length && this.skipLF) {
        this.skipLF = false;
        if (byte === 10) {
          start = i + 1;
          continue;
        }
      }
      if (i < chunk.length && byte !== 10 && byte !== 13)
        continue;
      this.lineBytes += i - start;
      if (this.lineBytes + 1 > this.maxLineBytes)
        invalidUpstream("SSE line too large");
      this.buffer += this.decoder.decode(chunk.subarray(start, i), { stream: i === chunk.length });
      if (i === chunk.length) {
        if (!this.delivered && this.lineBytes > 5 && !this.buffer.startsWith("data:") && this.prefixBytes + this.lineBytes > MAX_PREFLIGHT_BYTES)
          invalidUpstream("SSE prefix too large");
        break;
      }
      this.skipLF = byte === 13;
      start = i + 1;
      const data = this.buffer.startsWith("data:");
      const pending = this.pendingBytes;
      const result = this.processLine(this.buffer);
      if (!this.delivered && !result && !data) {
        this.prefixBytes += this.lineBytes + 1 + (this.buffer === "" ? pending : 0);
        if (this.prefixBytes > MAX_PREFLIGHT_BYTES)
          invalidUpstream("SSE prefix too large");
      }
      this.buffer = "";
      this.lineBytes = 0;
      if (result) {
        this.delivered = true;
        yield result;
      }
    }
  }
  end() {
    const outputs = [];
    if (!this.done) {
      const tail = this.decoder.decode();
      if (tail.length > 0)
        this.buffer += tail;
      if (this.buffer.length > 0) {
        const result = this.processLine(this.buffer);
        this.buffer = "";
        if (result)
          outputs.push(result);
      }
      if (!this.done && this.pendingData.length > 0) {
        const payload = this.pendingData.join(`
`);
        this.pendingData = [];
        this.pendingBytes = 0;
        const result = this.processPayload(payload);
        if (result)
          outputs.push(result);
      }
    }
    const finalResponse = this.assembler.finish();
    if (!finalResponse)
      invalidUpstream("empty final response");
    outputs.push("[DONE]");
    return outputs;
  }
}
async function transformUpstreamJsonToChat(upstream, options) {
  if (!contentTypeOf(upstream).includes("application/json")) {
    invalidUpstream("unexpected media type");
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    invalidUpstream("unexpected status");
  }
  if (!upstream.body)
    invalidUpstream("empty body");
  if (options.signal?.aborted)
    throw new DOMException("The operation was aborted", "AbortError");
  const reader = upstream.body.getReader();
  let timedOut = false;
  let rejectDeadline;
  const deadline = new Promise((_, reject) => {
    rejectDeadline = reject;
  });
  deadline.catch(() => {
    return;
  });
  let timer;
  const onAbort = () => rejectDeadline?.(new DOMException("The operation was aborted", "AbortError"));
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      rejectDeadline?.(new DOMException("The operation timed out", "TimeoutError"));
    }, options.timeoutMs);
  }
  try {
    const chunks = [];
    let total = 0;
    for (;; ) {
      const { value, done } = await Promise.race([reader.read(), deadline]);
      if (done)
        break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_JSON_BYTES2) {
          await reader.cancel().catch(() => {
            return;
          });
          invalidUpstream("response too large");
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
    } catch {
      invalidUpstream("invalid utf-8");
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      invalidUpstream("invalid json");
    }
    const parsed = parseGenerateResponse(raw, {
      model: options.model,
      family: options.family,
      now: options.now ? options.now() : Date.now(),
      privateTools: options.privateTools,
      onToolCalls: options.onToolCalls
    });
    return new Response(JSON.stringify(parsed), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" }
    });
  } catch (error) {
    if (timedOut) {
      await reader.cancel().catch(() => {
        return;
      });
      throw failure("upstream_timeout", 504, "\u4E0A\u6E38\u54CD\u5E94\u8D85\u65F6 upstream response timed out", { category: "upstream" });
    }
    if (options.signal?.aborted) {
      await reader.cancel().catch(() => {
        return;
      });
      throw new DOMException("The operation was aborted", "AbortError");
    }
    throw error;
  } finally {
    if (timer !== undefined)
      clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
async function preflightUpstreamSse(upstream, options) {
  if (!contentTypeOf(upstream).includes("text/event-stream")) {
    return {
      error: {
        status: 502,
        code: "invalid_upstream_response",
        message: "\u4E0A\u6E38\u54CD\u5E94\u65E0\u6548 invalid upstream response: unexpected media type"
      }
    };
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    return {
      error: {
        status: 502,
        code: "invalid_upstream_response",
        message: "\u4E0A\u6E38\u54CD\u5E94\u65E0\u6548 invalid upstream response: unexpected status"
      }
    };
  }
  if (!upstream.body) {
    return {
      error: {
        status: 502,
        code: "invalid_upstream_response",
        message: "\u4E0A\u6E38\u54CD\u5E94\u65E0\u6548 invalid upstream response: empty stream"
      }
    };
  }
  const transformed = transformUpstreamToChatSse(upstream, options);
  const reader = transformed.body.getReader();
  try {
    const first = await reader.read();
    if (first.done)
      invalidUpstream("empty stream");
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(first.value);
      },
      async pull(controller) {
        const result = await reader.read();
        if (result.done)
          controller.close();
        else
          controller.enqueue(result.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      }
    }, { highWaterMark: 0 });
    return { response: new Response(stream, { headers: transformed.headers }) };
  } catch (error) {
    if (isPluginError(error))
      return { error };
    return { error: { status: 502, code: "upstream_stream_error", message: "\u4E0A\u6E38\u6D41\u8BFB\u53D6\u5931\u8D25" } };
  }
}
function transformUpstreamToChatSse(upstream, options) {
  if (!contentTypeOf(upstream).includes("text/event-stream")) {
    invalidUpstream("unexpected media type");
  }
  if (upstream.status < 200 || upstream.status >= 300) {
    invalidUpstream("unexpected status");
  }
  if (!upstream.body) {
    return new Response(JSON.stringify({ error: { code: "invalid_upstream_response", message: "\u4E0A\u6E38\u54CD\u5E94\u65E0\u6548 invalid upstream response" } }), { status: 502, headers: { "content-type": "application/json; charset=utf-8" } });
  }
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const processor = new SseProcessor(options, maxLineBytes);
  const reader = upstream.body.getReader();
  const encoder = new TextEncoder;
  let timer;
  let abortListener;
  let closed = false;
  let pending;
  const stream = new ReadableStream({
    start(controller) {
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (abortListener && options.signal) {
          options.signal.removeEventListener("abort", abortListener);
          abortListener = undefined;
        }
      };
      const fail = (error) => {
        if (closed)
          return;
        closed = true;
        cleanup();
        try {
          controller.error(error);
        } catch {}
        reader.cancel(error).catch(() => {
          return;
        });
      };
      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          fail(failure("upstream_timeout", 504, "\u4E0A\u6E38\u6D41\u8D85\u65F6 upstream stream timed out", { category: "upstream" }));
        }, options.timeoutMs);
      }
      if (options.signal) {
        abortListener = () => {
          fail(failure("cancelled", 499, "\u8BF7\u6C42\u5DF2\u53D6\u6D88 request cancelled", { category: "cancelled" }));
        };
        if (options.signal.aborted) {
          queueMicrotask(abortListener);
        } else {
          options.signal.addEventListener("abort", abortListener, { once: true });
        }
      }
    },
    async pull(controller) {
      if (closed)
        return;
      try {
        for (;; ) {
          const next = pending?.next();
          if (next && !next.done) {
            controller.enqueue(encoder.encode(`data: ${next.value}

`));
            return;
          }
          pending = undefined;
          const { value, done } = processor.doneSeen ? { done: true, value: undefined } : await reader.read();
          if (closed)
            return;
          if (done) {
            if (processor.doneSeen)
              reader.cancel().catch(() => {
                return;
              });
            const outputs = processor.end();
            for (const output of outputs)
              controller.enqueue(encoder.encode(`data: ${output}

`));
            closed = true;
            if (timer !== undefined)
              clearTimeout(timer);
            if (abortListener && options.signal)
              options.signal.removeEventListener("abort", abortListener);
            controller.close();
            return;
          }
          if (value)
            pending = processor.pushBytes(value);
        }
      } catch (error) {
        if (closed)
          return;
        closed = true;
        if (timer !== undefined)
          clearTimeout(timer);
        if (abortListener && options.signal)
          options.signal.removeEventListener("abort", abortListener);
        const safeError = isPluginError(error) ? error : failure("upstream_stream_error", 502, "\u4E0A\u6E38\u6D41\u8BFB\u53D6\u5931\u8D25 upstream stream failed", { category: "upstream" });
        try {
          controller.error(safeError);
        } catch {}
        reader.cancel(safeError).catch(() => {
          return;
        });
      }
    },
    cancel(reason) {
      closed = true;
      if (timer !== undefined)
        clearTimeout(timer);
      if (abortListener && options.signal)
        options.signal.removeEventListener("abort", abortListener);
      return reader.cancel(reason).catch(() => {
        return;
      });
    }
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache"
    }
  });
}

// src/index.ts
var DEFAULT_CATALOG_TIMEOUT_MS = 15000;
var DEFAULT_QUOTA_TIMEOUT_MS = 15000;
var DEFAULT_REQUEST_TIMEOUT_MS = 120000;
var GEMINI_RELAY_OPTION = "geminiRelay";
var SIGNATURE_TTL_MS = 60 * 60 * 1000;
var MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
function authAccountId(auth) {
  return typeof auth.accountId === "string" && auth.accountId || typeof auth.subject === "string" && auth.subject || "";
}
function authVersionOf(auth) {
  return typeof auth.authVersion === "string" && auth.authVersion.length > 0 ? auth.authVersion : "v1";
}
function accountKeyOf(auth) {
  return `${authAccountId(auth)}@${authVersionOf(auth)}`;
}
function projectOf(auth) {
  return typeof auth.project === "string" ? auth.project : "";
}
async function checkHostAuthCurrent(client, auth) {
  const lock = client?.auth?.lock;
  if (typeof lock !== "function")
    return "unknown";
  let stored;
  try {
    stored = await lock({ path: { id: PROVIDER_ID } }, (value) => value ?? null);
  } catch {
    return "unknown";
  }
  if (!stored || typeof stored !== "object")
    return "missing";
  const current = stored;
  if (current.subject !== auth.subject || current.project !== auth.project || current.accountId !== auth.accountId || current.uid !== auth.uid || current.email !== auth.email || current.revision !== auth.revision || current.envelope !== auth.envelope || current.refresh !== auth.refresh || current.expires !== auth.expires || current.authVersion !== auth.authVersion || current.credentialRef !== auth.credentialRef) {
    return "changed";
  }
  return "ok";
}
function errorResponse(status, code, message, headers = {}) {
  return new Response(JSON.stringify({ error: { message, code, type: code } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers }
  });
}
function toPluginFailure(error) {
  if (isPluginError(error))
    return error;
  if (error instanceof Error && error.name === "AbortError") {
    return failure("cancelled", 499, "\u8BF7\u6C42\u5DF2\u53D6\u6D88 request cancelled", { category: "cancelled" });
  }
  return failure("internal_error", 500, "\u5185\u90E8\u9519\u8BEF internal error");
}
function isAbortError(error) {
  return error instanceof Error && error.name === "AbortError";
}
function callerAgentOf(headers) {
  try {
    const raw = new Headers(headers).get("x-magpie-caller-agent");
    if (!raw)
      return "";
    let value = raw;
    try {
      value = decodeURIComponent(raw);
    } catch {}
    return value.trim().toLowerCase();
  } catch {
    return "";
  }
}
function isTimeoutError2(error) {
  return error instanceof Error && error.name === "TimeoutError";
}
function createDeadline(ms, external) {
  const controller = new AbortController;
  let timedOut = false;
  let rejectDeadline;
  const promise = new Promise((_, reject) => {
    rejectDeadline = reject;
  });
  promise.catch(() => {
    return;
  });
  let timer;
  if (ms > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectDeadline?.(new DOMException("The operation timed out", "TimeoutError"));
    }, ms);
  }
  const onAbort = () => {
    controller.abort();
    rejectDeadline?.(new DOMException("The operation was aborted", "AbortError"));
  };
  if (external) {
    if (external.aborted)
      onAbort();
    else
      external.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    promise,
    timedOut: () => timedOut,
    cleanup: () => {
      if (timer !== undefined)
        clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    }
  };
}
async function transportWithDeadline(runtime, url, init, timeoutMs, externalSignal) {
  const deadline = createDeadline(timeoutMs, externalSignal);
  try {
    return await Promise.race([runtime.transport(url, { ...init, signal: deadline.signal, redirect: "manual" }), deadline.promise]);
  } catch (error) {
    if (deadline.timedOut()) {
      throw failure("upstream_timeout", 504, "\u4E0A\u6E38\u8BF7\u6C42\u8D85\u65F6 upstream request timed out", { category: "upstream" });
    }
    if (externalSignal?.aborted)
      throw new DOMException("The operation was aborted", "AbortError");
    throw error;
  } finally {
    deadline.cleanup();
  }
}
async function fetchJsonWithDeadline(runtime, url, init, timeoutMs, externalSignal) {
  if (externalSignal?.aborted)
    throw new DOMException("The operation was aborted", "AbortError");
  const deadline = createDeadline(timeoutMs, externalSignal);
  let reader;
  try {
    const response = await Promise.race([
      runtime.transport(url, { ...init, signal: deadline.signal, redirect: "manual" }),
      deadline.promise
    ]);
    if (!response.ok) {
      response.body?.cancel().catch(() => {
        return;
      });
      return { ok: false, status: response.status };
    }
    if (!response.body) {
      throw failure("invalid_response", 502, "\u54CD\u5E94\u65E0\u6548 invalid response");
    }
    reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;; ) {
      const { value, done } = await Promise.race([reader.read(), deadline.promise]);
      if (done)
        break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {
            return;
          });
          throw failure("invalid_response", 502, "\u54CD\u5E94\u8FC7\u5927 response too large");
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
    } catch {
      throw failure("invalid_response", 502, "\u54CD\u5E94\u65E0\u6548 invalid response");
    }
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw failure("invalid_response", 502, "\u54CD\u5E94\u65E0\u6548 invalid response");
    }
    return { ok: true, status: response.status, json };
  } catch (error) {
    if (deadline.timedOut()) {
      await reader?.cancel().catch(() => {
        return;
      });
      throw new DOMException("The operation timed out", "TimeoutError");
    }
    if (externalSignal?.aborted) {
      await reader?.cancel().catch(() => {
        return;
      });
      throw new DOMException("The operation was aborted", "AbortError");
    }
    throw error;
  } finally {
    deadline.cleanup();
  }
}
var MAX_ERROR_BODY_BYTES = 64 * 1024;
async function readBoundedErrorBody(upstream, timeoutMs, signal) {
  const reader = upstream.body?.getReader();
  if (!reader)
    return { text: "", complete: false, timedOut: false };
  const deadline = createDeadline(timeoutMs, signal);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let total = 0, text = "", complete = false;
  try {
    while (!signal?.aborted) {
      const { done, value } = await Promise.race([reader.read(), deadline.promise]);
      if (done) {
        text += decoder.decode();
        complete = !signal?.aborted;
        break;
      }
      if ((total += value.byteLength) > MAX_ERROR_BODY_BYTES)
        break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {} finally {
    deadline.cleanup();
    if (!complete)
      reader.cancel().catch(() => {
        return;
      });
  }
  return { text, complete, timedOut: deadline.timedOut() };
}
function isAccountLimit(text) {
  try {
    const { error } = JSON.parse(text);
    return typeof error?.message === "string" && /^You have exhausted your capacity(?: on this model)?\. (?:Your )?quota will reset after (?:\d+(?:[hms]| hours?| minutes?| seconds?)\s*)+\.?$/i.test(error.message) && !/permission|denied|project|shared|policy|safety|forbidden|organization|billing/i.test(text);
  } catch {
    return false;
  }
}
function invalidRequestHint(text) {
  try {
    const error = JSON.parse(text)?.error;
    if (typeof error?.message === "string" && /^User location is not supported for the API\b/i.test(error.message)) {
      return "\u5F53\u524D\u5730\u533A\u4E0D\u652F\u6301\u6B64 Google API\uFF0C\u8BF7\u6838\u5BF9\u7F51\u7EDC\u51FA\u53E3\u548C\u8D26\u53F7\u5730\u533A";
    }
    const fields = [];
    if (typeof error?.message === "string")
      fields.push(error.message);
    if (Array.isArray(error?.details)) {
      for (const detail of error.details) {
        if (!Array.isArray(detail?.fieldViolations))
          continue;
        for (const item of detail.fieldViolations) {
          if (typeof item?.field === "string")
            fields.push(item.field);
        }
      }
    }
    const reason = fields.join(" ");
    if (/thinking[ _]?(?:config|budget|level)|include[ _]?thoughts/i.test(reason))
      return "\u601D\u8003\u53C2\u6570 thinkingConfig";
    if (/thought[ _]?signature/i.test(reason))
      return "\u5DE5\u5177\u7B7E\u540D thoughtSignature";
    if (/function[ _]?declarations?|tool[ _]?config/i.test(reason))
      return "\u5DE5\u5177\u5B9A\u4E49 tools";
    if (/\bcontents(?:\.|\[|\b)/i.test(reason))
      return "\u6D88\u606F\u683C\u5F0F contents";
    if (/\b(?:invalid|unsupported|unknown) model\b|\bmodel (?:is )?(?:invalid|not supported|not found)\b/i.test(reason) || fields.some((field) => field === "model" || field === "request.model"))
      return "\u6A21\u578B\u53C2\u6570 model";
  } catch {}
  return "";
}
async function buildUpstreamErrorResponse(upstream, now, timeoutMs, signal) {
  const status = upstream.status;
  if (status >= 300 && status < 400) {
    try {
      upstream.body?.cancel().catch(() => {
        return;
      });
    } catch {}
    return errorResponse(502, "invalid_upstream_response", "\u4E0A\u6E38\u91CD\u5B9A\u5411\u88AB\u62D2\u7EDD upstream redirect rejected");
  }
  const body = await readBoundedErrorBody(upstream, timeoutMs, signal);
  if (signal?.aborted)
    throw new DOMException("Aborted", "AbortError");
  if (body.timedOut && status !== 429) {
    return errorResponse(504, "upstream_timeout", "\u4E0A\u6E38\u54CD\u5E94\u8D85\u65F6 upstream response timed out");
  }
  const text = body.text;
  let code = "upstream_error";
  let message = "\u4E0A\u6E38\u9519\u8BEF upstream error";
  const retryMs = status === 429 ? parseRetryAfter(upstream.headers.get("retry-after"), now) : null;
  const retryAfter = retryMs === null ? undefined : String(Math.max(1, Math.ceil(retryMs / 1000)));
  const policyText = /policy|safety|prohibited|blocklist|recitation|spii/i.test(text);
  if (policyText) {
    code = "policy_rejected";
    message = "\u4E0A\u6E38\u7B56\u7565\u62D2\u7EDD policy rejected";
  } else if (status === 429) {
    if (/shared project|project quota|quota exceeded for quota metric|project_rate/i.test(text)) {
      code = "project_rate_limited";
      message = "\u9879\u76EE\u7EA7\u5171\u4EAB\u9650\u6D41 project rate limited";
    } else if (body.complete && isAccountLimit(text)) {
      code = "account_rate_limited";
      message = "\u4E0A\u6E38\u8D26\u53F7\u9650\u6D41 upstream account rate limited";
    } else {
      code = "upstream_rate_limited";
      message = "\u4E0A\u6E38\u9650\u6D41 upstream rate limited";
    }
  } else if (status === 400) {
    code = "invalid_request";
    const hint = body.complete ? invalidRequestHint(text) : "";
    message = hint ? `\u4E0A\u6E38\u62D2\u7EDD\u8BF7\u6C42\uFF1A${hint}\uFF08400\uFF09` : "\u4E0A\u6E38\u62D2\u7EDD\u8BF7\u6C42 invalid request";
  } else if (status === 401) {
    code = "authentication_failed";
    message = "\u4E0A\u6E38\u8BA4\u8BC1\u5931\u8D25 authentication failed";
  } else if (status === 403) {
    code = "permission_denied";
    message = "\u4E0A\u6E38\u6743\u9650\u4E0D\u8DB3 permission denied";
  } else if (status === 404) {
    code = "model_unavailable";
    message = "\u4E0A\u6E38\u6A21\u578B\u4E0D\u53EF\u7528 model unavailable";
  } else if (status >= 500) {
    code = "upstream_unavailable";
    message = "\u4E0A\u6E38\u670D\u52A1\u4E0D\u53EF\u7528 upstream unavailable";
  }
  return errorResponse(status >= 400 ? status : 502, code, message, retryAfter ? { "retry-after": retryAfter } : {});
}
var OmniGravityPlugin = async (input = {}, options) => {
  const offline = false;
  const imported = !input.runtime && !offline && importedRuntime(input);
  const runtime = resolveRuntime(input.runtime ?? (offline || imported || {}));
  const allowedCallers = parseAllowedCallers(process.env.OMNIGRAVITY_ALLOWED_CALLERS);
  const port = process.env.OMNIGRAVITY_GEMINI_RELAY_PORT;
  const geminiRelay = port && /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535 ? `http://127.0.0.1:${port}` : undefined;
  const sessions = new HostSessions;
  let configError;
  let settings = {};
  try {
    settings = normalizePluginSettings(options ?? {});
  } catch (error) {
    configError = isPluginError(error) ? error : failure("configuration_unavailable", 500, "\u914D\u7F6E\u4E0D\u53EF\u7528 configuration unavailable");
  }
  if (settings.oauthTimeoutMs !== undefined)
    runtime.oauthTimeoutMs = settings.oauthTimeoutMs;
  const capabilities = input.runtime?.host;
  const compatibility = (offline || imported) && !settings.routing ? {
    compatible: true,
    blockers: [],
    checked: [imported ? "imported-mode" : "offline-only", "account", "auth.lock", "envelope"]
  } : capabilities ? inspectHostCompatibility(capabilities) : {
    compatible: false,
    blockers: [
      {
        code: "host_capabilities_unavailable",
        capability: "capability/routing/credential/oauth/store",
        detail: "\u771F\u5B9E\u5BBF\u4E3B\u672A\u58F0\u660E routing\u3001quota\u3001credential\u3001oauth \u4E0E\u53D7\u4FDD\u62A4\u5B58\u50A8\u80FD\u529B\uFF0C\u65E0\u6CD5\u9A8C\u8BC1\u517C\u5BB9\u6027 (host capabilities unavailable)",
        blocking: true
      }
    ],
    checked: ["capabilities"]
  };
  let hostBlockerError;
  if (!compatibility.compatible) {
    hostBlockerError = failure("host_incompatible", 501, `\u5BBF\u4E3B\u4E0D\u517C\u5BB9 host incompatible blocked: capability/routing/credential/oauth/store ${compatibility.blockers.map((item) => item.code).join(", ")}`, { blockers: compatibility.blockers.map((item) => `${item.code}:${item.capability}`) });
  }
  const store = runtime.secretStore;
  const vault = createCredentialVault(store && "compareExchange" in store ? store : undefined);
  const readSecret = (auth) => auth.envelope !== undefined && store instanceof CredentialEnvelope && store.isProtected ? store.open(auth.credentialRef, auth.envelope) : vault.load(auth.credentialRef);
  const catalogs = new CatalogStore;
  const quotas = new QuotaStore;
  const cooldowns = new CooldownStore;
  const signatures = new SignatureStore;
  const invalidated = new Set;
  const invalidatedRefs = new Set;
  const accountMeta = new Map;
  const subjectGenerations = new Map;
  const refreshInFlight = new Map;
  let activeSession;
  const checkReady = () => {
    if (configError)
      throw configError;
    if (hostBlockerError)
      throw hostBlockerError;
  };
  const ensureAppAuthorized = () => {
    if (imported)
      return;
    const app = runtime.oauthApp;
    if (!app || app.approved !== true || app.internalApiPermitted !== true) {
      throw failure("authorization_blocked", 403, "\u7F3A\u5C11\u4E91\u7AEF\u5E94\u7528\u6388\u6743\u8BB8\u53EF\uFF1A\u5C1A\u672A\u786E\u8BA4\u72EC\u7ACB OAuth \u5E94\u7528\u4E0E\u5185\u90E8\u63A5\u53E3\u8BB8\u53EF (cloud app authorization permission)", {
        blockers: [
          "oauth_app_not_approved: \u7F3A\u5C11\u83B7\u51C6\u7684\u72EC\u7ACB OAuth \u5E94\u7528\u8BB8\u53EF (cloud app approval)",
          "internal_api_not_permitted: \u7F3A\u5C11\u5185\u90E8\u63A5\u53E3\u8BB8\u53EF (internal API permission)"
        ]
      });
    }
    const scopes = app.scopes && app.scopes.length > 0 ? app.scopes : REQUIRED_SCOPES;
    const missing = REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope));
    if (missing.length > 0) {
      throw failure("authorization_blocked", 403, `\u7F3A\u5C11\u6240\u9700\u6743\u9650 scope/cloud-platform (permission): ${missing.join(" ")}`, { blockers: missing.map((scope) => `scope_missing:${scope}`) });
    }
  };
  const validateAuthRecord = (auth) => {
    if (!auth || typeof auth !== "object") {
      throw failure("invalid_auth", 401, "\u767B\u5F55\u4FE1\u606F\u65E0\u6548 invalid auth record");
    }
    if (typeof auth.subject !== "string" || auth.subject.trim().length === 0) {
      throw failure("invalid_auth", 401, "\u767B\u5F55\u4FE1\u606F\u65E0\u6548 invalid auth record (subject)");
    }
    if (typeof auth.project !== "string" || auth.project.trim().length === 0) {
      throw failure("invalid_auth", 401, "\u767B\u5F55\u4FE1\u606F\u65E0\u6548 invalid auth record (project)");
    }
    if (typeof auth.credentialRef !== "string" || auth.credentialRef.length === 0) {
      throw failure("invalid_auth", 401, "\u767B\u5F55\u4FE1\u606F\u65E0\u6548 invalid auth record (credentialRef)");
    }
    if (typeof auth.authVersion !== "string" || auth.authVersion.length === 0) {
      throw failure("invalid_auth", 401, "\u767B\u5F55\u4FE1\u606F\u65E0\u6548 invalid auth record (authVersion)");
    }
    const scopes = Array.isArray(auth.scopes) ? auth.scopes : [];
    const missing = REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope));
    if (missing.length > 0) {
      throw failure("scope_mismatch", 403, `\u7F3A\u5C11\u6240\u9700\u6743\u9650 scope/cloud-platform (permission): ${missing.join(" ")}`);
    }
    if (typeof auth.expires !== "number" || !Number.isFinite(auth.expires)) {
      throw failure("invalid_auth", 401, "\u767B\u5F55\u4FE1\u606F\u65E0\u6548 invalid auth record (expires)");
    }
  };
  const invalidateAccountState = (accountId) => {
    catalogs.invalidate(accountId);
    quotas.invalidate(accountId);
    cooldowns.clear(accountId);
    signatures.invalidateAccount(accountId);
  };
  const isInvalidated = (auth) => {
    const id = authAccountId(auth);
    const version = authVersionOf(auth);
    if (invalidated.has(`${id}|${version}`))
      return true;
    if (typeof auth.credentialRef === "string" && invalidatedRefs.has(auth.credentialRef))
      return true;
    return false;
  };
  const markInvalidated = (auth) => {
    const id = authAccountId(auth);
    const version = authVersionOf(auth);
    invalidated.add(`${id}|${version}`);
    if (typeof auth.credentialRef === "string")
      invalidatedRefs.add(auth.credentialRef);
  };
  const noteAuth = (auth) => {
    const accountId = authAccountId(auth);
    const authVersion = authVersionOf(auth);
    const credentialRef = typeof auth.credentialRef === "string" ? auth.credentialRef : "";
    const subject = typeof auth.subject === "string" ? auth.subject : "";
    const meta = accountMeta.get(accountId);
    if (meta && (meta.authVersion !== authVersion || meta.credentialRef !== credentialRef)) {
      invalidateAccountState(accountId);
    }
    accountMeta.set(accountId, { authVersion, credentialRef });
    if (subject) {
      const previous = subjectGenerations.get(subject);
      if (!previous || previous.authVersion !== authVersion || previous.credentialRef !== credentialRef) {
        subjectGenerations.set(subject, { accountId, authVersion, credentialRef });
      }
    }
    return { accountId, authVersion, subject };
  };
  const validateSecretForAuth = (secret, auth, checkExpiry) => {
    const version = authVersionOf(auth);
    const emailLabel = auth.accountId === undefined && auth.uid === auth.subject && isAccountEmail(secret.email) && secret.email === auth.email;
    if (auth.envelope !== undefined && (secret.revision !== auth.revision || auth.refresh !== auth.revision || !auth.revision || secret.expiresAt !== auth.expires || auth.uid !== undefined && auth.uid !== auth.subject || auth.accountId !== auth.subject && !emailLabel)) {
      throw failure("auth_binding_mismatch", 401, "\u51ED\u636E\u4E0E\u5BBF\u4E3B\u4FEE\u8BA2\u53F7\u4E0D\u5339\u914D");
    }
    if (typeof secret.subject !== "string" || secret.subject.length === 0 || secret.subject !== auth.subject) {
      throw failure("auth_identity_mismatch", 401, "\u51ED\u636E\u4E3B\u4F53\u4E0E\u767B\u5F55\u8EAB\u4EFD\u4E0D\u4E00\u81F4 credential subject mismatch", {
        category: "auth"
      });
    }
    if (typeof secret.authVersion !== "string" || secret.authVersion.length === 0 || secret.authVersion !== version) {
      throw failure("auth_version_mismatch", 401, "\u51ED\u636E\u7248\u672C\u4E0E\u767B\u5F55\u6388\u6743\u4E0D\u4E00\u81F4 credential version mismatch", {
        category: "auth"
      });
    }
    if (typeof secret.project !== "string" || secret.project.length === 0 || secret.project !== auth.project) {
      throw failure("auth_project_mismatch", 401, "\u51ED\u636E\u9879\u76EE\u4E0E\u767B\u5F55\u9879\u76EE\u4E0D\u4E00\u81F4 credential project mismatch", {
        category: "auth"
      });
    }
    if (checkExpiry) {
      if (typeof secret.expiresAt !== "number" || !Number.isFinite(secret.expiresAt) || secret.expiresAt <= runtime.now()) {
        throw failure("sign_in_expired", 401, "\u51ED\u636E\u5DF2\u8FC7\u671F expired credential\uFF1B\u8BF7\u91CD\u65B0\u6388\u6743", { signIn: "expired" });
      }
    }
  };
  const requireSecret = async (auth) => {
    const accountId = authAccountId(auth);
    const secret = await readSecret(auth);
    if (!secret || typeof secret.accessToken !== "string" || secret.accessToken.length === 0) {
      invalidateAccountState(accountId);
      markInvalidated(auth);
      throw failure("account_removed", 404, "\u8D26\u53F7\u51ED\u636E\u4E0D\u5B58\u5728\u6216\u5DF2\u9000\u51FA account credential missing");
    }
    validateSecretForAuth(secret, auth, true);
    return secret;
  };
  const loadCurrentSecret = async (auth) => {
    validateAuthRecord(auth);
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u6388\u6743 sign-in expired", { signIn: "expired" });
    }
    if (auth.expires <= runtime.now()) {
      throw failure("sign_in_expired", 401, "\u51ED\u636E\u5DF2\u8FC7\u671F expired credential\uFF1B\u8BF7\u91CD\u65B0\u6388\u6743", { signIn: "expired" });
    }
    noteAuth(auth);
    return requireSecret(auth);
  };
  const fetchCatalog = async (account, secret, fetchOptions = {}) => {
    const fetchRaw = async () => {
      const timeoutMs = settings.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
      const tier = typeof fetchOptions.tier === "string" ? fetchOptions.tier.trim() : "";
      const useEntitlement = tier.length > 0 && tier !== "free-tier" && tier !== "legacy-tier";
      const request = async (withEntitlement) => {
        try {
          return await fetchJsonWithDeadline(runtime, `${runtime.endpoints.inference}/v1internal:fetchAvailableModels`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${secret.accessToken}`,
              "content-type": "application/json",
              accept: "application/json",
              "user-agent": UPSTREAM_USER_AGENT
            },
            body: JSON.stringify({
              project: account.project,
              ...withEntitlement ? { entitlement: { userTier: tier } } : {}
            })
          }, timeoutMs, fetchOptions.signal);
        } catch (error) {
          if (isTimeoutError2(error) || isAbortError(error))
            throw error;
          throw failure("catalog_unavailable", 502, "\u6A21\u578B\u76EE\u5F55\u4E0D\u53EF\u7528 catalog unavailable");
        }
      };
      let result = await request(useEntitlement);
      if (!result.ok && useEntitlement && result.status === 400)
        result = await request(false);
      if (!result.ok)
        throw failure("catalog_unavailable", 502, "\u6A21\u578B\u76EE\u5F55\u4E0D\u53EF\u7528 catalog unavailable");
      if (result.json === undefined)
        throw failure("invalid_response", 502, "\u6A21\u578B\u76EE\u5F55\u65E0\u6548 invalid catalog");
      return result.json;
    };
    return catalogs.refresh({ id: account.id, project: account.project, authVersion: account.authVersion }, fetchRaw, { force: fetchOptions.force, signal: fetchOptions.signal, now: fetchOptions.now ?? runtime.now() });
  };
  const buildUsageResult = (snapshot, auth, accountId, authVersion) => {
    const catalog = catalogs.get(accountId, authVersion);
    const modelsByGroup = {};
    if (catalog) {
      for (const modelId of Object.keys(catalog.routable)) {
        const groupName = groupForModel(modelId, snapshot.groups);
        if (!groupName)
          continue;
        if (!modelsByGroup[groupName])
          modelsByGroup[groupName] = [];
        if (!modelsByGroup[groupName].includes(modelId))
          modelsByGroup[groupName].push(modelId);
        const alias = publicModelId(modelId);
        if (alias !== modelId && !modelsByGroup[groupName].includes(alias))
          modelsByGroup[groupName].push(alias);
      }
    }
    return {
      ...toUsageResult(snapshot, {
        plan: auth.plan ?? planForTier(auth.tier),
        user: auth.email,
        now: runtime.now(),
        modelsByGroup
      }),
      stale: snapshot.stale,
      fetchedAt: snapshot.fetchedAt
    };
  };
  const refreshAuth = async (auth, _provider) => {
    checkReady();
    if (!auth || typeof auth !== "object") {
      throw failure("invalid_auth", 401, "\u767B\u5F55\u4FE1\u606F\u65E0\u6548 invalid auth record");
    }
    ensureAppAuthorized();
    validateAuthRecord(auth);
    const accountId = authAccountId(auth);
    const version = authVersionOf(auth);
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u6388\u6743 sign-in expired", { signIn: "expired" });
    }
    noteAuth(auth);
    const scope = input.magpie?.account;
    if (typeof scope !== "function")
      return;
    const slot = scope(PROVIDER_ID);
    if (!slot || await checkHostAuthCurrent(input.client, auth) !== "ok")
      return;
    const key = JSON.stringify([slot, auth.credentialRef, version, auth.revision]);
    const inFlight = refreshInFlight.get(key);
    if (inFlight)
      return inFlight;
    const promise = (async () => {
      const app = runtime.oauthApp;
      if (!imported && (!app || app.approved !== true || app.internalApiPermitted !== true)) {
        throw failure("authorization_blocked", 403, "\u7F3A\u5C11\u4E91\u7AEF\u5E94\u7528\u6388\u6743\u8BB8\u53EF (cloud app authorization permission)");
      }
      const secret = await readSecret(auth);
      if (!secret) {
        invalidateAccountState(accountId);
        markInvalidated(auth);
        throw failure("account_removed", 404, "\u8D26\u53F7\u51ED\u636E\u4E0D\u5B58\u5728\u6216\u5DF2\u9000\u51FA account credential missing");
      }
      validateSecretForAuth(secret, auth, false);
      if (typeof secret.refreshToken !== "string" || secret.refreshToken.length === 0) {
        markInvalidated(auth);
        throw failure("sign_in_expired", 401, "\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u6388\u6743 sign-in expired", { signIn: "expired" });
      }
      const clientId = typeof secret.clientId === "string" && secret.clientId.length > 0 ? secret.clientId : app?.clientId;
      const clientSecret = typeof secret.clientSecret === "string" && secret.clientSecret.length > 0 ? secret.clientSecret : app?.clientSecret;
      if (typeof clientId !== "string" || clientId.length === 0) {
        throw failure("authorization_blocked", 403, "\u7F3A\u5C11 OAuth \u5BA2\u6237\u7AEF\u914D\u7F6E (missing client configuration)");
      }
      let token;
      try {
        token = await refreshOAuthToken({
          runtime,
          signal: AbortSignal.timeout(30000),
          refreshToken: secret.refreshToken,
          clientId,
          ...typeof clientSecret === "string" && clientSecret.length > 0 ? { clientSecret } : {}
        });
      } catch (error) {
        if (isPluginError(error) && error.signIn === "expired") {
          markInvalidated(auth);
        }
        throw error;
      }
      const meta = accountMeta.get(accountId);
      const generation = auth.subject ? subjectGenerations.get(auth.subject) : undefined;
      if (isInvalidated(auth) || meta && (meta.authVersion !== version || meta.credentialRef !== auth.credentialRef) || generation && (generation.authVersion !== version || generation.credentialRef !== auth.credentialRef)) {
        return;
      }
      const updatedSecret = {
        ...secret,
        accessToken: token.accessToken,
        refreshToken: token.refreshToken ?? secret.refreshToken,
        expiresAt: token.expiresAt,
        ...typeof auth.subject === "string" ? { subject: auth.subject } : {},
        ...!imported && typeof auth.email === "string" ? { email: auth.email } : {},
        ...typeof auth.project === "string" ? { project: auth.project } : {}
      };
      if (scope(PROVIDER_ID) !== slot || await checkHostAuthCurrent(input.client, auth) !== "ok")
        return;
      if (auth.envelope !== undefined && store instanceof CredentialEnvelope) {
        const sealed = await store.seal(auth.credentialRef, updatedSecret);
        if (await checkHostAuthCurrent(input.client, auth) !== "ok")
          return;
        const label = imported && isAccountEmail(secret.email) ? { accountId: undefined, uid: auth.subject, email: secret.email } : {};
        return { ...sealed, expires: token.expiresAt, ...label };
      }
      if (!await vault.updateIfVersion(auth.credentialRef, version, updatedSecret, secret))
        return;
      return { expires: token.expiresAt };
    })();
    refreshInFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      refreshInFlight.delete(key);
    }
  };
  const configHook = async (cfg) => {
    if (configError)
      throw configError;
    if (hostBlockerError)
      throw hostBlockerError;
    if (!cfg || typeof cfg !== "object")
      return;
    if (!cfg.provider || typeof cfg.provider !== "object") {
      cfg.provider = {};
    }
    cfg.provider[PROVIDER_ID] = buildProviderConfigEntry({});
  };
  const authorize = (0, async () => {
    checkReady();
    return waitForFileImport(runtime.oauthTimeoutMs);
  });
  const importFailure = (error) => {
    if (isPluginError(error)) {
      return {
        type: "failed",
        error: error.message,
        code: error.code,
        ...error.blockers ? { blockers: error.blockers } : {},
        ...error.category === "cancelled" ? { cancelled: true } : {}
      };
    }
    if (error instanceof Error && (error.name === "AbortError" || /abort|cancel/i.test(error.message))) {
      return { type: "failed", error: "\u5BFC\u5165\u5DF2\u53D6\u6D88 (cancelled)", code: "cancelled", cancelled: true };
    }
    return { type: "failed", error: "\u5BFC\u5165\u5931\u8D25 import failed", code: "import_failed" };
  };
  const importHook = async (texts, ctx) => {
    checkReady();
    ensureAppAuthorized();
    if (!Array.isArray(texts) || texts.length === 0) {
      return [{ type: "failed", error: "\u6CA1\u6709\u53EF\u5BFC\u5165\u7684\u5185\u5BB9 empty import", code: "invalid_import" }];
    }
    if (texts.length > 100) {
      return [{ type: "failed", error: "\u4E00\u6B21\u6700\u591A\u5BFC\u5165 100 \u4E2A\u6587\u4EF6", code: "invalid_import" }];
    }
    const batch = [];
    let count = 0;
    for (const text of texts) {
      try {
        const entries = parseImportEntries(text);
        batch.push(entries);
        count += entries.length;
      } catch (error) {
        batch.push(importFailure(error));
        count++;
      }
      if (count > 100) {
        return [{ type: "failed", error: "\u4E00\u6B21\u6700\u591A\u5BFC\u5165 100 \u4E2A\u8D26\u53F7\uFF0C\u8BF7\u5206\u6279\u5BFC\u5165", code: "invalid_import" }];
      }
    }
    const results = [];
    for (const entries of batch) {
      if (ctx?.signal?.aborted) {
        results.push({ type: "failed", error: "\u5BFC\u5165\u5DF2\u53D6\u6D88 (cancelled)", code: "cancelled", cancelled: true });
        break;
      }
      if (!Array.isArray(entries)) {
        results.push(entries);
        continue;
      }
      for (const raw of entries) {
        try {
          results.push(await importAuthorization({
            runtime,
            raw,
            signal: ctx?.signal
          }));
        } catch (error) {
          results.push(importFailure(error));
        }
      }
    }
    return results;
  };
  const modelsHook = async (_p, ctx) => {
    checkReady();
    ensureAppAuthorized();
    const auth = ctx?.auth;
    validateAuthRecord(auth);
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u6388\u6743 sign-in expired", { signIn: "expired" });
    }
    if (await checkHostAuthCurrent(input.client, auth) !== "ok")
      throw failure("auth_changed", 401, "\u8D26\u53F7\u5DF2\u53D8\u66F4");
    const { accountId, authVersion } = noteAuth(auth);
    if (ctx.local)
      return catalogs.publishForAccount(accountId, authVersion);
    const secret = await loadCurrentSecret(auth);
    const existing = catalogs.get(accountId, authVersion);
    const force = ctx.refresh === true || existing !== undefined && existing.project !== projectOf(auth);
    await fetchCatalog({ id: accountId, project: projectOf(auth), authVersion }, secret, {
      force,
      signal: ctx.signal,
      now: runtime.now(),
      tier: typeof auth.tier === "string" ? auth.tier : ""
    });
    const hostCheck = await checkHostAuthCurrent(input.client, auth);
    if (hostCheck !== "ok") {
      invalidateAccountState(accountId);
      if (hostCheck === "missing")
        markInvalidated(auth);
      throw hostCheck === "missing" ? failure("account_removed", 404, "\u8D26\u53F7\u5DF2\u9000\u51FA\u6216\u51ED\u636E\u5DF2\u79FB\u9664 account removed") : failure("auth_changed", 401, "\u6388\u6743\u5DF2\u53D8\u5316 auth identity changed", { category: "auth" });
    }
    return catalogs.publishForAccount(accountId, authVersion);
  };
  const usageHook = async (getAuth, _info, usageOptions = {}) => {
    if (configError)
      throw configError;
    const asked = usageOptions?.asked === true;
    if (hostBlockerError) {
      const onlyQuotaForbidden = compatibility.blockers.length === 1 && compatibility.blockers[0].code === "quota_query_forbidden";
      if (asked && onlyQuotaForbidden) {
        const auth = await getAuth();
        return {
          plan: auth?.plan ?? planForTier(auth?.tier),
          user: auth?.email,
          windows: [],
          notRead: true,
          error: "\u5BBF\u4E3B\u4E0D\u517C\u5BB9\uFF1A\u7981\u6B62\u989D\u5EA6\u67E5\u8BE2 quota query forbidden (host_incompatible)"
        };
      }
      throw hostBlockerError;
    }
    ensureAppAuthorized();
    const auth = await getAuth();
    validateAuthRecord(auth);
    if (isInvalidated(auth)) {
      throw failure("sign_in_expired", 401, "\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u6388\u6743 sign-in expired", { signIn: "expired" });
    }
    if (await checkHostAuthCurrent(input.client, auth) !== "ok")
      throw failure("auth_changed", 401, "\u8D26\u53F7\u5DF2\u53D8\u66F4");
    const { accountId, authVersion } = noteAuth(auth);
    const quotaMode = offline || imported ? "allowed" : capabilities?.quotaQuery ?? "forbidden";
    const settingsAllow = settings.allowQuotaAutoRead !== false;
    const allowFetch = asked ? quotaMode !== "forbidden" : quotaMode === "allowed" && settingsAllow;
    if (!allowFetch) {
      const cached = quotas.get(accountId, authVersion);
      if (cached)
        return buildUsageResult(cached, auth, accountId, authVersion);
      return {
        plan: auth.plan ?? planForTier(auth.tier),
        user: auth.email,
        windows: [],
        notRead: true,
        error: "\u672A\u5141\u8BB8\u81EA\u52A8\u8BFB\u53D6\u989D\u5EA6\uFF0C\u8BF7\u7531\u7528\u6237\u4E3B\u52A8\u67E5\u8BE2 (quota auto read not permitted)"
      };
    }
    const secret = await loadCurrentSecret(auth);
    const fetchRaw = async () => {
      const timeoutMs = settings.quotaTimeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS;
      let result;
      try {
        result = await fetchJsonWithDeadline(runtime, `${runtime.endpoints.inference}/v1internal:retrieveUserQuotaSummary`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${secret.accessToken}`,
            "content-type": "application/json",
            accept: "application/json",
            "user-agent": UPSTREAM_USER_AGENT
          },
          body: JSON.stringify({ project: projectOf(auth) })
        }, timeoutMs, usageOptions.signal);
      } catch (error) {
        if (isTimeoutError2(error) || isAbortError(error))
          throw error;
        throw failure("quota_unavailable", 503, "\u989D\u5EA6\u67E5\u8BE2\u5931\u8D25 quota unavailable");
      }
      if (!result.ok)
        throw failure("quota_unavailable", 503, "\u989D\u5EA6\u67E5\u8BE2\u5931\u8D25 quota unavailable");
      if (result.json === undefined)
        throw failure("invalid_response", 502, "\u989D\u5EA6\u54CD\u5E94\u65E0\u6548 invalid quota response");
      return result.json;
    };
    let snapshot;
    try {
      snapshot = await quotas.refresh({ id: accountId, authVersion }, fetchRaw, { now: runtime.now(), allowAuto: true, signal: usageOptions.signal });
    } catch (error) {
      const cached = quotas.get(accountId, authVersion);
      if (cached && await checkHostAuthCurrent(input.client, auth) === "ok")
        return buildUsageResult(cached, auth, accountId, authVersion);
      throw toPluginFailure(error);
    }
    const hostCheck = await checkHostAuthCurrent(input.client, auth);
    if (hostCheck !== "ok") {
      invalidateAccountState(accountId);
      if (hostCheck === "missing")
        markInvalidated(auth);
      throw hostCheck === "missing" ? failure("account_removed", 404, "\u8D26\u53F7\u5DF2\u9000\u51FA\u6216\u51ED\u636E\u5DF2\u79FB\u9664 account removed") : failure("auth_changed", 401, "\u6388\u6743\u5DF2\u53D8\u5316 auth identity changed", { category: "auth" });
    }
    return buildUsageResult(snapshot, auth, accountId, authVersion);
  };
  const loaderHook = async (getAuth, _provider) => {
    if (configError)
      throw configError;
    if (hostBlockerError)
      throw hostBlockerError;
    ensureAppAuthorized();
    const initial = await getAuth();
    if (!initial) {
      throw failure("account_removed", 404, "\u8D26\u53F7\u5DF2\u9000\u51FA\u6216\u51ED\u636E\u5DF2\u79FB\u9664 account removed");
    }
    if (typeof initial.subject === "string" && typeof initial.credentialRef === "string" && typeof initial.authVersion === "string") {
      noteAuth(initial);
    }
    if (isInvalidated(initial)) {
      throw failure("sign_in_expired", 401, "\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u6388\u6743 sign-in expired", { signIn: "expired" });
    }
    const createdAuth = initial;
    const scope = input.magpie?.account;
    const slot = typeof scope === "function" ? scope(PROVIDER_ID) : undefined;
    const compat = runtime.antigravityCompat === true;
    const fetchFn = async (_input, init) => {
      checkReady();
      ensureAppAuthorized();
      const caller = callerAgentOf(init?.headers);
      if (allowedCallers.size > 0) {
        if (!caller || !allowedCallers.has(caller)) {
          return errorResponse(403, "caller_not_allowed", "\u8C03\u7528\u65B9\u4E0D\u5728 OMNIGRAVITY_ALLOWED_CALLERS \u767D\u540D\u5355\u4E2D caller not allowed");
        }
      }
      const sessionKey = sessions.take(fetchFn, init?.headers);
      const auth = await getAuth();
      if (!auth) {
        invalidateAccountState(authAccountId(createdAuth));
        markInvalidated(createdAuth);
        throw failure("account_removed", 404, "\u8D26\u53F7\u5DF2\u9000\u51FA\u6216\u51ED\u636E\u5DF2\u79FB\u9664 account removed");
      }
      if (auth.subject !== createdAuth.subject || auth.authVersion !== createdAuth.authVersion || auth.credentialRef !== createdAuth.credentialRef) {
        invalidateAccountState(authAccountId(createdAuth));
        markInvalidated(createdAuth);
        throw failure("auth_changed", 401, "\u6388\u6743\u5DF2\u53D8\u5316 auth identity changed", { category: "auth" });
      }
      validateAuthRecord(auth);
      if (!slot || typeof scope !== "function" || scope(PROVIDER_ID) !== slot || await checkHostAuthCurrent(input.client, auth) !== "ok") {
        throw failure("auth_changed", 401, "\u65E0\u6CD5\u786E\u8BA4\u5F53\u524D\u8D26\u53F7\u8EAB\u4EFD auth changed");
      }
      if (isInvalidated(auth)) {
        throw failure("sign_in_expired", 401, "\u767B\u5F55\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u6388\u6743 sign-in expired", { signIn: "expired" });
      }
      const { accountId, authVersion } = noteAuth(auth);
      const secret = await loadCurrentSecret(auth);
      const rawBody = typeof init?.body === "string" ? init.body : "";
      if (Buffer.byteLength(rawBody) > MAX_RESPONSE_BYTES)
        return errorResponse(413, "invalid_request", "\u8BF7\u6C42\u4F53\u8FC7\u5927");
      let request;
      try {
        const parsed = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return errorResponse(400, "invalid_request", "\u8BF7\u6C42\u4F53\u65E0\u6548 invalid request body");
        }
        if (compat || isAntigravityCallerName(caller)) {
          const record = parsed;
          delete record.service_tier;
          delete record.metadata;
          delete record.store;
        }
        request = parsed;
      } catch {
        return errorResponse(400, "invalid_request", "\u8BF7\u6C42\u4F53\u4E0D\u662F\u5408\u6CD5 JSON invalid JSON body");
      }
      try {
        validateChatRequest(request);
      } catch (error) {
        const pluginError = toPluginFailure(error);
        return errorResponse(pluginError.status, pluginError.code, pluginError.message);
      }
      if (isClaudeModelName(request.model) && !isAntigravityCallerName(caller)) {
        return errorResponse(403, "claude_caller_not_allowed", "Claude \u6A21\u578B\u4EC5\u5141\u8BB8 Google Antigravity Desktop \u6216 CLI \u8C03\u7528");
      }
      const stream = request.stream === true;
      let catalog = catalogs.get(accountId, authVersion);
      if (catalog && catalog.project !== projectOf(auth)) {
        catalogs.invalidate(accountId);
        catalog = undefined;
      }
      if (!catalog) {
        try {
          catalog = await fetchCatalog({ id: accountId, project: projectOf(auth), authVersion }, secret, { force: true, signal: init?.signal ?? undefined, now: runtime.now() });
        } catch (error) {
          if (isAbortError(error))
            throw error;
          const pluginError = toPluginFailure(error);
          return errorResponse(pluginError.status, pluginError.code, pluginError.message);
        }
      }
      const latestAuth = await getAuth();
      if (!latestAuth) {
        invalidateAccountState(accountId);
        markInvalidated(auth);
        throw failure("account_removed", 404, "\u8D26\u53F7\u5DF2\u9000\u51FA\u6216\u51ED\u636E\u5DF2\u79FB\u9664 account removed");
      }
      if (latestAuth.subject !== auth.subject || latestAuth.authVersion !== auth.authVersion || latestAuth.credentialRef !== auth.credentialRef || latestAuth.project !== auth.project) {
        invalidateAccountState(accountId);
        markInvalidated(auth);
        throw failure("auth_changed", 401, "\u6388\u6743\u5DF2\u53D8\u5316 auth identity changed", { category: "auth" });
      }
      if (latestAuth.revision !== auth.revision)
        throw failure("auth_changed", 401, "\u51ED\u636E\u521A\u521A\u8F6E\u6362");
      let resolved;
      try {
        resolved = resolveModelForAccount(catalog, {
          model: request.model,
          effort: request.reasoning_effort,
          bodyEffort: request.reasoning_effort
        });
      } catch (error) {
        const pluginError = toPluginFailure(error);
        return errorResponse(pluginError.status, pluginError.code, pluginError.message);
      }
      const accountKey = accountKeyOf(auth);
      let built;
      try {
        built = buildGenerateRequest({
          request,
          upstreamModel: resolved.upstreamModel,
          project: projectOf(auth),
          stream,
          effort: resolved.effort,
          accountKey,
          signatures,
          now: runtime.now(),
          sessionKey,
          antigravityCompat: compat
        });
      } catch (error) {
        const pluginError = toPluginFailure(error);
        return errorResponse(pluginError.status, pluginError.code, pluginError.message);
      }
      const requestTimeoutMs = settings.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
      let upstream;
      try {
        const option = input.magpie?.option;
        const useRelay = resolved.family === "gemini" && typeof option === "function" && option(PROVIDER_ID, GEMINI_RELAY_OPTION) === true;
        if (useRelay && !geminiRelay) {
          return errorResponse(503, "relay_unavailable", "Gemini \u4E13\u7528\u8F6C\u53D1\u7AEF\u53E3\u672A\u914D\u7F6E\u6216\u65E0\u6548");
        }
        upstream = await transportWithDeadline(runtime, built.endpoint, {
          ...useRelay ? { proxy: geminiRelay } : {},
          method: "POST",
          headers: {
            authorization: `Bearer ${secret.accessToken}`,
            "content-type": "application/json",
            accept: stream ? "text/event-stream" : "application/json",
            "user-agent": UPSTREAM_USER_AGENT
          },
          body: built.body,
          redirect: "manual"
        }, requestTimeoutMs, init?.signal ?? undefined);
      } catch (error) {
        if (init?.signal?.aborted || isAbortError(error))
          throw error;
        if (isPluginError(error))
          return errorResponse(error.status, error.code, error.message);
        return errorResponse(502, "upstream_result_unknown", "\u4E0A\u6E38\u7ED3\u679C\u4E0D\u660E upstream result unknown");
      }
      if (upstream.status < 200 || upstream.status >= 300) {
        return buildUpstreamErrorResponse(upstream, runtime.now(), requestTimeoutMs, init?.signal ?? undefined);
      }
      const conversationKey = compat ? "antigravity" : signatureConversationKey(sessionKey, request.messages);
      const onToolCalls = (calls) => {
        if (!compat && !sessionKey)
          return;
        signatures.remember(accountKey, resolved.upstreamModel, calls, {
          conversationKey,
          now: runtime.now(),
          expiresAt: runtime.now() + SIGNATURE_TTL_MS
        });
      };
      if (stream) {
        const transformOptions = {
          model: request.model,
          family: resolved.family,
          signal: init?.signal ?? undefined,
          now: runtime.now,
          timeoutMs: requestTimeoutMs,
          privateTools: Boolean(offline),
          onToolCalls
        };
        const preflight = await preflightUpstreamSse(upstream, transformOptions);
        if (preflight.error) {
          return errorResponse(preflight.error.status, preflight.error.code, preflight.error.message);
        }
        return preflight.response;
      }
      try {
        return await transformUpstreamJsonToChat(upstream, {
          model: request.model,
          family: resolved.family,
          now: runtime.now,
          privateTools: Boolean(offline),
          onToolCalls,
          timeoutMs: requestTimeoutMs,
          signal: init?.signal ?? undefined
        });
      } catch (error) {
        if (init?.signal?.aborted || isAbortError(error))
          throw error;
        const pluginError = toPluginFailure(error);
        return errorResponse(pluginError.status, pluginError.code, pluginError.message);
      }
    };
    sessions.register(fetchFn);
    return {
      apiKey: "omnigravity-oauth",
      baseURL: PROVIDER_API,
      fetch: fetchFn
    };
  };
  return {
    config: configHook,
    "chat.headers": sessions.headers,
    auth: {
      provider: PROVIDER_ID,
      options: [{
        key: GEMINI_RELAY_OPTION,
        label: "Gemini \u4F7F\u7528\u4E13\u7528\u51FA\u53E3",
        description: "\u4EC5\u8F6C\u53D1 OmniGravity \u7684 Gemini \u63A8\u7406\u8BF7\u6C42\u3002\u9700\u5DF2\u90E8\u7F72\u672C\u5730\u4E13\u7528\u8F6C\u53D1\uFF0C\u8FDE\u63A5\u5931\u8D25\u65F6\u4E0D\u4F1A\u81EA\u52A8\u6539\u4E3A\u76F4\u8FDE\u3002",
        default: false
      }],
      same: (a, b) => typeof a?.subject === "string" && a.subject.length > 0 && a.subject === b?.subject,
      methods: [
        {
          type: "oauth",
          label: imported ? "\u5BFC\u5165 Google \u8D26\u53F7 JSON" : "Google",
          authorize
        }
      ],
      refresh: refreshAuth,
      import: importHook,
      importFrom: "\u9009\u62E9\u6216\u7C98\u8D34 OmniProxy \u5BFC\u51FA\u7684 Google \u8D26\u53F7 JSON\u3002\u5BFC\u5165\u65F6\u4F1A\u5411 Google \u9A8C\u8BC1\u8D26\u53F7\u548C\u9879\u76EE\uFF0C\u8BF7\u4EC5\u5728\u53EF\u4FE1\u7684 Magpie \u5B9E\u4F8B\u4E2D\u64CD\u4F5C\u3002",
      keepAlive: true,
      refreshLead: 5 * 60 * 1000,
      loader: loaderHook,
      usage: usageHook
    },
    provider: {
      id: PROVIDER_ID,
      models: modelsHook
    }
  };
};
var index_default = OmniGravityPlugin;
export {
  OmniGravityPlugin,
  index_default as default
};
