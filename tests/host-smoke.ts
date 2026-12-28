import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// 直接运行上游原版 Bun 宿主，仅以 stdin/stdout 协议驱动，不导入插件或伪造输入。
const dist = process.argv[2] === "--dist";
const source = join(process.argv[dist ? 3 : 2] ?? join(tmpdir(), "magpie-ref", "repo"), "internal/plugin/host.js");
const js = readFileSync(source, "utf8").replaceAll("\r\n", "\n");
const blob = createHash("sha1").update(`blob ${Buffer.byteLength(js)}\0`).update(js).digest("hex");
if (blob !== "f33d4885dd1c9d279827d134f6226022259add6a") throw Error("请先核对新版本宿主源码");
const dir = mkdtempSync(join(tmpdir(), "og-host-"));
const key = join(dir, "mock.key");
const provider = "omnigravity", model = "gemini-4-helium-high";
const target = resolve(dist ? "dist" : ".");
const common = { provider, model, npm: "@ai-sdk/openai-compatible", url: "https://omnigravity.invalid/v1/chat/completions" };

function check(ok: unknown, stage: string): asserts ok {
  if (!ok) throw Error(`宿主验证失败：${stage}`);
}

async function run(restart: boolean, previousB?: string, webImport = false) {
  const cwd = webImport ? join(dir, "web") : dir;
  const preload = webImport ? ["--preload", join(dir, "mock-google.js")] : [];
  const child = Bun.spawn([process.execPath, ...preload, join(dir, "host.js")], {
    cwd, stdin: "pipe", stdout: "pipe", stderr: "ignore",
    env: {
      SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir,
      XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_DATA_HOME: dir, BUN_INSTALL_AUTO: "disable",
      OMNIGRAVITY_GEMINI_RELAY_PORT: "8080",
      ...(!webImport && { OMNIGRAVITY_MODE: "isolated-mock", OMNIGRAVITY_OFFLINE_KEY_FILE: key }),
    },
  });
  const timer = setTimeout(() => child.kill(), 15000);
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let seq = 0, buffer = "";
  async function rpc(method: string, params: object): Promise<any> {
    const id = ++seq;
    child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    await child.stdin.flush();
    let status = 0, body = "";
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) {
        const next = await reader.read();
        check(!next.done && buffer.length < 1048576, method + " 通道异常");
        buffer += decoder.decode(next.value, { stream: true });
        continue;
      }
      const msg = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (msg.id !== id) continue;
      check(!msg.error, `${method} RPC`);
      if (msg.event === "head") status = msg.status;
      else if (msg.event === "chunk") body += Buffer.from(msg.data, "base64").toString();
      else if ("result" in msg) return method === "fetch" ? { status, body } : msg.result;
    }
  }
  async function login(name: string) {
    const start = await rpc("authorize", { provider, method: 0, account: "new" });
    check(start.ok && start.method === "auto", "authorize");
    const url = new URL(start.url);
    check(url.origin === "https://offline.invalid", "模拟登录域");
    const callback = new URL(url.searchParams.get("redirect_uri")!);
    check(callback.protocol === "http:" && callback.hostname === "127.0.0.1" &&
      callback.pathname === "/oauth2callback" && callback.port, "回环地址");
    callback.searchParams.set("code", `offline-${name}`);
    callback.searchParams.set("state", url.searchParams.get("state")!);
    const res = await fetch(callback, { redirect: "error", signal: AbortSignal.timeout(3000) });
    check(res.ok, "回环 " + res.status);
    const saved = await rpc("callback", { session: start.session });
    check(saved.ok && saved.account, "callback");
    return saved.account as string;
  }
  try {
    const loaded = await rpc("init", { authPath: join(cwd, "plugin-auth.json"), directory: cwd,
      plugins: [{ spec: provider, target }] });
    check(loaded.plugins.length === 1 && !loaded.plugins[0].error, "package.json 加载");
    if (webImport) {
      if (restart) {
        const renewal = await rpc("keepSignedIn", { provider, account: provider });
        check(renewal.renewed, "旧数字账号续期");
      }
      const list = await rpc("providers", {});
      const row = list.find((item: any) => item.id === provider);
      check(row?.importable, "宿主识别文件导入");
      check(row.options?.some((o: any) => o.key === "geminiRelay" && !o.default), "宿主识别默认关闭的 Gemini 出口开关");
      check(row.icon?.startsWith("data:image/svg+xml,") && decodeURIComponent(row.icon).includes("<svg "), "内嵌图标");
      if (restart) check(row.accounts[0]?.accountId === "mock@example.test", "旧账号续期后显示邮箱");
      if (restart) {
        // 复用已续期的模拟账号，按 Magpie provider/test 的 Chat 载荷走完整宿主链路。
        const probeModel = "gemini-4-neon-high";
        const role = "gemini-pro-orchestrator-neon";
        const info = await rpc("check", { provider, account: provider });
        check(info.models.includes(role) && !info.models.includes("gemini-pro-orchestrator-carbon"),
          "只发布当前账号可见的编排型号");
        const request = { model: probeModel, messages: [{ role: "user", content: "hi" }], max_tokens: 16 };
        for (const caller of ["", "agy", "antigravity"]) {
          await rpc("setProviderOptions", { options: { [provider]: { geminiRelay: !!caller } } });
          const headers = caller ? { "x-magpie-caller-agent": caller } : { "x-magpie-fallback": "1" };
          const payload = caller ? { ...request, metadata: {}, store: false, service_tier: "auto", stream: true } : request;
          const result = await rpc("fetch", {
            ...common, model: probeModel, account: provider, headers,
            body: Buffer.from(JSON.stringify(payload)).toString("base64"),
          });
          check(result.status === 200 && result.body.includes("probe-ok") &&
            (!caller || result.body.includes("[DONE]")), `模型测试与客户端：${caller || "Magpie"}`);
        }
        await rpc("setProviderOptions", { options: {} });
        const routed = await rpc("fetch", {
          ...common, model: role, account: provider,
          body: Buffer.from(JSON.stringify({ ...request, model: role })).toString("base64"),
        });
        check(routed.status === 200 && JSON.parse(routed.body).choices[0].message.content === role,
          "编排型号原样转发，不替换为普通 Neon");
        console.log("Magpie 模型测试、CLI/桌面流式请求和编排型号路由通过（模拟上游）");
      }
      const start = await rpc("authorize", { provider, method: 0, account: "new" });
      check(start.ok && start.method === "auto" && !start.url && start.instructions.includes("从文件导入"), "首屏不跳转 OAuth");
      await rpc("cancelAuthorization", { session: start.session });
      const text = JSON.stringify({
        clientId: "fake-id", clientSecret: "fake-client-secret", accessToken: "fake-access",
        refreshToken: "fake-refresh", expiresAt: Date.now() + 180000, subject: "mock-subject",
        email: "untrusted@example.test", project: "mock-project",
      });
      const { results } = await rpc("importFiles", { provider, texts: ["{", text] });
      check(results[0]?.status === "failed" && results[1]?.status === (restart ? "updated" : "added"),
        "混合导入与同账号更新");
      check(results[1].user === "mock@example.test", "显示 Google 验证邮箱而非文件自报邮箱");
      const saved = readFileSync(join(cwd, "plugin-auth.json"), "utf8");
      const records = JSON.parse(saved);
      check(Object.keys(records).length === 1 && records[provider].uid === "mock-subject" &&
        records[provider].accountId === undefined, "稳定主体与显示名分离");
      check(!/fake-(access|refresh|client-secret)/.test(saved + JSON.stringify(results)) &&
        JSON.parse(saved)[provider]?.envelope, "导入后令牌不明文落盘或回显");
      console.log(`网页导入协议：${restart ? "重新导入" : "首次添加"}通过`);
      return provider;
    }
    const a = restart ? provider : await login("A");
    const b = restart ? previousB! : await login("B");
    check(a === provider && b.startsWith(provider + "#"), "账号分槽");
    if (!restart) check(await login("A") === a, "同主体重登");
    const account = restart ? b : a;
    const renewed = await rpc("keepSignedIn", { provider, account });
    check(renewed.renewed, "独立续期");
    const info = await rpc("check", { provider, account });
    check(info.models.includes(model) && !info.models.includes("gemini-helium-high"), "模型发现");
    const usage = await rpc("usage", { provider, account, asked: true });
    check(usage.windows.some((w: any) => w.models?.includes(model) && w.models.includes("gemini-helium-high")), "新旧 ID 共享额度");
    check(usage.windows.some((w: any) => w.name === "Gemini · 5h" && w.used === 25 && !w.display), "额度短标签与用量");
    const messages = [{ role: "user", content: "weather" }];
    const chat = (request: object, session = "host-session") => rpc("fetch", {
      ...common, account, session, body: Buffer.from(JSON.stringify({ model, messages, ...request })).toString("base64"),
    });
    const marker = `offline:${restart ? "B" : "A"}:generation=2`;
    const first = await chat({});
    check(first.status === 200 && first.body.includes(marker), `JSON ${first.status}`);
    const stream = await chat({ stream: true });
    check(stream.status === 200 && stream.body.includes(marker) && stream.body.includes("[DONE]"), "SSE");
    const tools = [{ type: "function", function: { name: "weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }];
    const result = await chat({ tools });
    check(!result.body.includes("offline-signature"), "签名仅保存在内存");
    const call = JSON.parse(result.body).choices?.[0]?.message?.tool_calls?.[0];
    check(call?.id && call.function?.name && JSON.parse(call.function.arguments).city, "工具首轮");
    const next = { tools, messages: [...messages, { role: "assistant", content: null, tool_calls: [
      { id: call.id, type: "function", function: call.function },
    ] }, { role: "tool", tool_call_id: call.id, content: "sunny" }] };
    check((await chat(next, "")).status === 400, "无会话拒绝");
    check((await chat(next, "magpie-" + "a".repeat(24))).status === 400, "拒绝历史哈希");
    check((await chat(next, "another")).status === 400, "跨会话拒绝");
    check((await chat(next)).body.includes(marker), "工具续接");
    const file = readFileSync(join(dir, "plugin-auth.json"), "utf8");
    check(!/offline-[ar]-[AB]-|offline-signature/.test(file) && Object.keys(JSON.parse(file)).length === 2, "加密持久化");
    console.log(`${restart ? "重启恢复 B" : "首次登录 A/B"}：续期、模型、额度、JSON/SSE、工具续接通过`);
    return b;
  } finally {
    clearTimeout(timer);
    child.kill();
    await child.exited;
  }
}

try {
  writeFileSync(join(dir, "host.js"), js);
  // 精简包不包含隔离登录模拟器；仍使用原版宿主验证导入、续期和推理。
  if (!dist) {
    writeFileSync(key, randomBytes(32), { mode: 0o600 });
    await run(true, await run(false));
  }
  // 只替换上游传输，使用未经修改的宿主及真实插件入口，不加载用户配置或访问 Google。
  mkdirSync(join(dir, "web"), { mode: 0o700 });
  writeFileSync(join(dir, "mock-google.js"), `
    globalThis.fetch = async (input, init) => {
      const url = String(input.url ?? input);
      if (url === "https://oauth2.googleapis.com/token")
        return Response.json({access_token:"fake-access-renewed", expires_in:3600,
          scope:["cloud-platform", "userinfo.email", "userinfo.profile"].map(s => "https://www.googleapis.com/auth/" + s).join(" ")});
      if (url === "https://www.googleapis.com/oauth2/v2/userinfo")
        return Response.json({id:"mock-subject", email:"mock@example.test", verified_email:true});
      if (url === "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist")
        return Response.json({cloudaicompanionProject:"mock-project"});
      const base = "https://daily-cloudcode-pa.googleapis.com/v1internal:";
      // 只检查传输选项，不连接本地代理或真实上游。
      if (init?.proxy !== (url === base + "streamGenerateContent?alt=sse" ? "http://127.0.0.1:8080" : undefined))
        throw Error("Gemini 转发开关未生效或影响了其他请求");
      const model = "gemini-4-neon-high";
      const role = "gemini-pro-orchestrator-neon";
      if (url === base + "retrieveUserQuotaSummary") return Response.json({groups:[]});
      if (url === base + "fetchAvailableModels")
        return Response.json({
          models:{[model]:{displayName:"Mock Neon"}, [role]:{}, "gemini-pro-orchestrator-carbon":{disabled:true}},
          agentModelSorts:[{groups:[{modelIds:[model]}]}],
        });
      if (url === base + "generateContent" || url === base + "streamGenerateContent?alt=sse") {
        const body = JSON.parse(init.body);
        if (![model, role].includes(body.model) || body.project !== "mock-project" || body.request.generationConfig?.thinkingConfig ||
            body.request.contents[0]?.parts[0]?.text !== "hi") return new Response(null, {status:400});
        const text = body.model === role ? role : "probe-ok";
        const reply = {response:{candidates:[{content:{parts:[{text}]},finishReason:"STOP"}]}};
        return url.endsWith("alt=sse")
          ? new Response("data: " + JSON.stringify(reply) + "\\n\\ndata: [DONE]\\n\\n", {headers:{"content-type":"text/event-stream"}})
          : Response.json(reply);
      }
      throw Error("非预期外联");
    };
  `);
  await run(false, undefined, true);
  // 在宿主停止后模拟 0.1.1 的账号元数据，保留真实测试封套和原始账号槽。
  const authFile = join(dir, "web", "plugin-auth.json");
  const legacy = JSON.parse(readFileSync(authFile, "utf8"));
  legacy[provider].accountId = legacy[provider].subject;
  delete legacy[provider].uid;
  writeFileSync(authFile, JSON.stringify(legacy));
  const keyFile = join(dir, "web", "omnigravity-private", "key");
  const original = readFileSync(keyFile);
  await run(true, undefined, true);
  check(original.length === 32 && original.equals(readFileSync(keyFile)), "重启复用密钥");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
