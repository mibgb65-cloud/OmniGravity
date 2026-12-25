import { readFileSync, lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { CredentialEnvelope } from "../auth/envelope";
import { REQUIRED_SCOPES } from "../auth/permissions";
import type { MagpiePluginInput } from "../index";
import type { RuntimeDeps, Transport } from "../runtime";

// 仅用于独立测试卷。任何未识别的请求都失败，绝不回退到网络 fetch。
const simulate: Transport = async (input, init) => {
  const url = new URL(String(input));
  const reply = Response.json;
  if (url.pathname === "/token") {
    const form = new URLSearchParams(String(init?.body));
    const prior = form.get("refresh_token");
    const match = prior ? /^offline-r-([AB])-(\d{1,6})$/.exec(prior) : /^offline-([AB])$/.exec(form.get("code") ?? "");
    if (!match) return reply({ error: "invalid_grant" }, { status: 400 });
    const generation = Number(match[2] ?? 0) + 1;
    const suffix = `${match[1]}-${generation}`;
    return reply({ access_token: `offline-a-${suffix}`, refresh_token: `offline-r-${suffix}`,
      expires_in: generation === 1 ? 240 : generation === 2 && match[1] === "A" ? 330 : 3600, scope: REQUIRED_SCOPES.join(" ") });
  }
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  const match = /^Bearer offline-a-([AB])-(\d{1,6})$/.exec(auth);
  if (!match) return new Response(null, { status: 401 });
  const [, id, generation] = match;
  const model = "gemini-helium-high";
  const project = `offline-${id}`;
  if (url.pathname === "/userinfo") return reply({ id, email: `${id}@example.invalid`, verified_email: true });
  if (url.pathname.endsWith(":loadCodeAssist")) return reply({ cloudaicompanionProject: project, paidTier: { id: "g1-pro-tier" } });
  if (url.pathname.endsWith(":fetchAvailableModels")) return reply({
    models: { [model]: { displayName: "Offline Gemini" } }, agentModelSorts: [{ groups: [{ modelIds: [model] }] }],
  });
  if (url.pathname.endsWith(":retrieveUserQuotaSummary")) return reply({
    groups: [{ displayName: "Gemini Models", buckets: [{ bucketId: "gemini-five-hour", displayName: "5 hours",
      window: "5h", remainingFraction: 0.75, resetTime: new Date(Date.now() + 3600000).toISOString() }] }],
  });
  if (!/:(generateContent|streamGenerateContent)$/.test(url.pathname)) return new Response(null, { status: 404 });
  const body = JSON.parse(String(init?.body));
  if (body.project !== project || body.model !== model) return new Response(null, { status: 403 });
  const parts = body.request.contents.flatMap((v: { parts: unknown[] }) => v.parts);
  const continued = parts.some((v: { functionResponse?: unknown }) => v.functionResponse);
  const signature = `offline-signature-${id}`;
  if (continued && !parts.some((v: { thoughtSignature?: string }) => v.thoughtSignature === signature)) {
    return new Response(null, { status: 400 });
  }
  const part = body.request.tools?.length && !continued
    ? { functionCall: { name: "weather", args: { city: "Oslo" } }, thoughtSignature: signature }
    : { text: `offline:${id}:generation=${generation}` };
  const value = { response: { candidates: [{ content: { parts: [part] }, finishReason: "STOP" }] } };
  return url.searchParams.get("alt") === "sse"
    ? new Response(`data: ${JSON.stringify(value)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    : reply(value);
};

export function offlineRuntime(input: MagpiePluginInput): RuntimeDeps | undefined {
  const file = process.env.OMNIGRAVITY_OFFLINE_KEY_FILE;
  if (process.env.OMNIGRAVITY_MODE !== "isolated-mock" || !file || !isAbsolute(file) ||
      typeof input.magpie?.account !== "function" || typeof input.client?.auth?.lock !== "function" ||
      typeof input.magpie?.options !== "function" || typeof input.client?.auth?.set !== "function") return;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size !== 32 || (process.platform !== "win32" && (stat.mode & 0o077))) return;
  return {
    transport: simulate,
    secretStore: new CredentialEnvelope(readFileSync(file)),
    endpoints: { auth: "https://offline.invalid/auth", token: "https://offline.invalid/token", userInfo: "https://offline.invalid/userinfo" },
    oauthApp: { clientId: "offline.invalid", approved: true, internalApiPermitted: true, scopes: [...REQUIRED_SCOPES] },
  };
}
