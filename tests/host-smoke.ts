import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// 直接运行上游原版 Bun 宿主，仅以 stdin/stdout 协议驱动，不导入插件或伪造输入。
const source = join(process.argv[2] ?? join(tmpdir(), "magpie-ref", "repo"), "internal/plugin/host.js");
const js = readFileSync(source, "utf8").replaceAll("\r\n", "\n");
const blob = createHash("sha1").update(`blob ${Buffer.byteLength(js)}\0`).update(js).digest("hex");
if (blob !== "f33d4885dd1c9d279827d134f6226022259add6a") throw Error("请先核对新版本宿主源码");
const dir = mkdtempSync(join(tmpdir(), "og-host-"));
const key = join(dir, "mock.key");
const provider = "omnigravity", model = "gemini-helium-high";
const target = resolve(".");
const common = { provider, model, npm: "@ai-sdk/openai-compatible", url: "https://omnigravity.invalid/v1/chat/completions" };

function check(ok: unknown, stage: string): asserts ok {
  if (!ok) throw Error(`宿主验证失败：${stage}`);
}

async function run(restart: boolean, previousB?: string) {
  const child = Bun.spawn([process.execPath, join(dir, "host.js")], {
    cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "ignore",
    env: {
      SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir,
      XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_DATA_HOME: dir, BUN_INSTALL_AUTO: "disable",
      OMNIGRAVITY_MODE: "isolated-mock", OMNIGRAVITY_OFFLINE_KEY_FILE: key,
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
    const loaded = await rpc("init", { authPath: join(dir, "plugin-auth.json"), directory: dir,
      plugins: [{ spec: provider, target }] });
    check(loaded.plugins.length === 1 && !loaded.plugins[0].error, "package.json 加载");
    const a = restart ? provider : await login("A");
    const b = restart ? previousB! : await login("B");
    check(a === provider && b.startsWith(provider + "#"), "账号分槽");
    if (!restart) check(await login("A") === a, "同主体重登");
    const account = restart ? b : a;
    const renewed = await rpc("keepSignedIn", { provider, account });
    check(renewed.renewed, "独立续期");
    const info = await rpc("check", { provider, account });
    check(info.models.includes(model), "模型发现");
    const usage = await rpc("usage", { provider, account, asked: true });
    check(usage.windows.some((w: any) => w.used === 25), "额度查询");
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
  writeFileSync(key, randomBytes(32), { mode: 0o600 });
  writeFileSync(join(dir, "host.js"), js);
  await run(true, await run(false));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
