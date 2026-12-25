import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { randomInt, randomUUID } from "node:crypto";

// 仅供本地 Docker 隔离验收。所有资源名由本次运行生成，不接受外部卷、网络或 URL。
const run = `og-${randomUUID()}`;
const image = "ghcr.io/yetone/magpie:0.1.7582";
const bun = "oven/bun:1.5.0-slim";
const network = `${run}-net`, volume = `${run}-config`, keys = `${run}-keys`;
const port = randomInt(40000, 60000);
const backup = `${run}-backup`, rollback = `${run}-rollback`;
const owner = "65532:65532";
const label = `omnigravity.test=${run}`;
const cleanup: string[][] = [];
let running = "";
let stage = "镜像检查";
function requireOK(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(`${stage}：${reason}`);
}
function docker(args: string[], input?: string) {
  const result = spawnSync("docker", args, { encoding: "utf8", input, timeout: 45000, maxBuffer: 4194304, windowsHide: true });
  if (result.status !== 0) {
    const diagnostic = (result.stderr ?? "").match(/permission denied|read-only file system|not found|no such file|connection refused|not writable|not installed|unknown command|not signed in|timed out|not available|invalid mount|not running|executable file not found|network is unreachable|no plugin signs in|not a directory|no such provider|provider not found|unknown provider|no models|host incompatible|not enabled|disabled|auth changed|not connected|TypeError|SyntaxError|EAGAIN|ECONNREFUSED|ERR_[A-Z_]+|fetch failed|AbortError|bad port|EPIPE|ECONNRESET|TimeoutError/i);
    throw Error(`${stage}：docker ${args[0]} ${result.status ?? "超时或不可用"} ${diagnostic?.[0] ?? ""}`);
  }
  return result.stdout.trim();
}
function localImage(tag: string, hash: string) {
  const info = JSON.parse(docker(["image", "inspect", tag]))[0];
  requireOK(info.RepoDigests.some((d: string) => d.endsWith(`@sha256:${hash}`)), "本地摘要与已核对镜像不符");
  return info.Id as string;
}
function setup(id: string, mounts: string[], script: string) {
  docker(["run", "--rm", "--pull=never", "--network=none", "--user", owner, "--label", label,
    ...mounts.flatMap(m => ["-v", m]), "--entrypoint", "/bin/sh", id, "-ec", script]);
}
function verify(id: string, target: string) {
  const info = JSON.parse(docker(["inspect", id]))[0];
  const net = JSON.parse(docker(["network", "inspect", network]))[0];
  requireOK(info.Id === id && info.State.Running && info.Config.User === owner && !info.HostConfig.Privileged &&
    net.Internal && Object.keys(net.Containers).length === 1 && net.Containers[id] &&
    Object.keys(info.NetworkSettings.Networks).length === 1 && info.NetworkSettings.Networks[network]?.NetworkID === net.Id, "隔离网络或用户不符");
  const mount = (dest: string) => info.Mounts.find((m: any) => m.Destination === dest);
  requireOK(mount("/config")?.Name === target && mount("/run/og")?.Name === keys && !mount("/run/og").RW &&
    ["src", "package.json"].every(file => mount(`/plugins/omnigravity/${file}`)?.RW === false), "挂载不符");
  const ports = info.NetworkSettings.Ports;
  // internal 网络在部分引擎不转发 -p。只在该容器自己的网络命名空间探测随机回环端口。
  requireOK(Object.values(ports ?? {}).flat().filter(Boolean).length === 0 &&
    info.Config.Env.includes(`MAGPIE_ADDR=127.0.0.1:${port}`), "端口意外公开或监听地址不符");
  return `http://127.0.0.1:${port}`;
}
function exec(id: string, ...args: string[]) { return docker(["exec", id, ...args]); }
function login(id: string, account: "A" | "B") {
  // 在容器中处理一次性回环地址，授权 URL、state 和模拟 code 不出容器。
  const result = docker(["exec", "-i", id, "node", "-"], `
    const p = require('node:child_process').spawn('/magpie',['plugin','login','omnigravity','--no-open']);
    let text='', sent=false;
    const timer=setTimeout(()=>p.kill(),20000);
    p.stderr.resume();
    p.stdout.on('data',chunk=>{
      text+=chunk;
      const match=text.match(/https:\\/\\/offline\\.invalid\\/auth\\?[^\\s\\x1b]+(?=[\\s\\x1b])/);
      if(sent || !match) return;
      const u=new URL(match[0]); const dest=new URL(u.searchParams.get('redirect_uri'));
      if(dest.protocol!=='http:' || dest.hostname!=='127.0.0.1' || !dest.port || dest.pathname!=='/oauth2callback') return;
      dest.searchParams.set('code','offline-${account}'); dest.searchParams.set('state',u.searchParams.get('state'));
      sent=true; p.stdin.end(dest.href+'\\n');
    });
    p.on('close',code=>{clearTimeout(timer); console.log(sent && code===0?'ok':sent?'callback':'authorize')});`);
  requireOK(result === "ok", result === "callback" ? "回填失败" : "未收到模拟登录地址");
}
async function gateway(id: string, base: string, account: string, generation: number, toolsCheck: boolean) {
  const model = "omnigravity/gemini-helium-high";
  const headers = { "content-type": "application/json", "x-session-id": randomUUID(), "x-magpie-account": account };
  const messages = [{ role: "user", content: "weather" }];
  async function ask(data: object) {
    const raw = docker(["exec", "-i", id, "node", "--input-type=module", "-e", `
      let data=''; for await (const chunk of process.stdin) data+=chunk; const input=JSON.parse(data);
      await fetch('${base}/v1/chat/completions',{...input, method:'POST',redirect:'error',signal:AbortSignal.timeout(32000)})
        .then(async r=>console.log(JSON.stringify({status:r.status,body:await r.text()})))`],
      JSON.stringify({ headers, body: JSON.stringify({ model, messages, ...data }) }));
    const response = JSON.parse(raw);
    if (response.status !== 200) console.log("网关诊断", String(response.body).match(/stream_options|prompt_cache_key|parallel_tool_calls|reasoning|thinking|user|store|metadata|unsupported_parameter|unsupported_content|invalid_request|auth_changed|invalid_response|no account|unknown model|unauthorized|not found|upstream_error|account_removed|not signed in|unknown provider|invalid_auth|unavailable|unsupported|401|denied|blocked|timed out|no such|disabled|account|tool signature|signature session|bad gateway/gi)?.slice(0, 6));
    requireOK(response.status === 200, `HTTP ${response.status}`);
    return response.body as string;
  }
  const marker = `offline:${account}:generation=${generation}`;
  requireOK((await ask({ stream: false })).includes(marker), "未观察到独立续期后的模拟身份");
  stage += " SSE";
  const stream = await ask({ stream: true });
  requireOK(stream.includes(marker) && stream.includes("[DONE]"), "SSE 缺失");
  if (!toolsCheck) return;
  stage = "工具首轮";
  const tools = [{ type: "function", function: { name: "weather", parameters: { type: "object", properties: { city: { type: "string" } } } } }];
  const call = JSON.parse(await ask({ tools })).choices?.[0]?.message?.tool_calls?.[0];
  requireOK(call?.id && call.function?.name === "weather" && JSON.parse(call.function.arguments)?.city, "调用参数无效");
  stage = "工具续接";
  const next = await ask({ tools, messages: [...messages, { role: "assistant", content: null, tool_calls: [call] },
    { role: "tool", tool_call_id: call.id, content: "sunny" }] });
  requireOK(next.includes(marker), "未恢复签名");
}
async function main() {
  const endpoint = JSON.parse(docker(["context", "inspect"]))[0]?.Endpoints?.docker?.Host;
  requireOK(!process.env.DOCKER_HOST && typeof endpoint === "string" &&
    (endpoint.startsWith("npipe:////./pipe/") || endpoint.startsWith("unix:///")), "仅允许本地 Docker 上下文");
  const baseline = localImage(image, "b05d2ee95a4a276adeb2da774ca72ea596df3fa3e2a6ff32e049dc43dfd060d8");
  const latest = localImage("ghcr.io/yetone/magpie:0.1.7616", "b3e38887443837b91f89dacf62ffba735a3c20f200e07d50583b138b61203a6e");
  const runtime = localImage(bun, "87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d");
  stage = "隔离资源初始化";
  docker(["network", "create", "--internal", "--label", label, network]);
  cleanup.push(["network", "rm", network]);
  for (const name of [volume, keys, backup, rollback]) {
    docker(["volume", "create", "--label", label, name]);
    requireOK(JSON.parse(docker(["volume", "inspect", name]))[0].Labels?.["omnigravity.test"] === run, "卷名冲突");
    cleanup.push(["volume", "rm", name]);
  }
  setup(baseline, [`${keys}:/config`], "umask 077; head -c 32 /dev/urandom > /config/key");
  setup(baseline, [`${volume}:/config`], "mkdir -p /config/magpie/runtimes/bun/1.5.0");
  const bin = "/config/magpie/runtimes/bun/1.5.0/magpie-bun";
  setup(runtime, [`${volume}:/config`], `cp /usr/local/bin/bun ${bin}; chmod 755 ${bin}`);
  // 在非 root 的空卷中复制已停机的备份。源卷永远只读；回滚不覆盖升级后的卷。
  const copy = (from: string, to: string) => {
    requireOK(from !== to && [backup, rollback].includes(to), "目标卷异常");
    setup(baseline, [`${from}:/source:ro`, `${to}:/config`],
      'test ! -e /config/magpie/plugin-auth.json; cp -R /source/. /config/; test -w /config/magpie');
  };
  for (const turn of [1, 2, 3]) {
    const host = turn === 2 ? latest : baseline;
    const target = turn === 3 ? rollback : volume;
    if (turn === 3) {
      stage = "回滚到全新测试卷";
      copy(backup, rollback);
    }
    stage = `容器 ${turn} 启动`;
    const id = docker(["run", "--pull=never", "-d", "--name", `${run}-${turn}`, "--label", label, "--network", network,
      "--user", owner, "-e", `MAGPIE_ADDR=127.0.0.1:${port}`, "-v", `${target}:/config`, "-v", `${keys}:/run/og:ro`,
      ...["src", "package.json"].flatMap(file => ["-v", `${resolve(file)}:/plugins/omnigravity/${file}:ro`]),
      "-e", "OMNIGRAVITY_MODE=isolated-mock", "-e", "OMNIGRAVITY_OFFLINE_KEY_FILE=/run/og/key", "-e", `MAGPIE_BUN=${bin}`, host]);
    requireOK(/^[0-9a-f]{64}$/.test(id), "容器标识异常");
    running = id;
    cleanup.push(["rm", "-f", id]);
    await Bun.sleep(1200);
    const base = verify(id, target);
    exec(id, "/magpie", "healthcheck");
    requireOK(exec(id, bin, "--version") === "1.5.0", "Bun 版本错误");
    console.log(`${stage}，隔离核验通过`);
    if (turn === 1) {
      stage = "插件注册";
      exec(id, "/magpie", "plugin", "add", "/plugins/omnigravity");
    }
    stage = "插件加载";
    const list = JSON.parse(exec(id, "/magpie", "plugin", "list", "--json"));
    requireOK(list.loaded?.some((item: any) => !item.error && item.provides?.includes("omnigravity")), "未加载 Provider");
    console.log(stage + "通过");
    if (turn === 1) {
      stage = "模拟登录 A";
      login(id, "A");
    }
    stage = "模型目录";
    exec(id, "/magpie", "provider", "refresh", "omnigravity");
    const models = exec(id, "/magpie", "models");
    if (!models.includes("gemini-helium-high")) {
      const detail = exec(id, "/magpie", "provider", "omnigravity");
      console.log("模型可见性", { listed: models.includes("omnigravity"), catalog: detail.includes("gemini-helium-high"), off: detail.includes("off"), signed: detail.includes("signed in") });
    }
    requireOK(models.includes("gemini-helium-high"), "模型不可见");
    stage = "订阅额度";
    const quota = exec(id, "/magpie", "quota", "refresh", "omnigravity", "--json");
    requireOK(quota.includes("Gemini Models") || exec(id, "/magpie", "quota", "omnigravity", "--json").includes("Gemini Models"), "窗口不可见");
    console.log("模型、订阅额度通过");
    if (turn === 1) {
      stage = "重载插件";
      docker(["restart", id]);
      await Bun.sleep(2000);
      verify(id, target);
      exec(id, "/magpie", "healthcheck");
    }
    stage = "网关 A";
    await gateway(id, base, "A", turn === 1 ? 2 : 3, true);
    if (turn === 1) {
      stage = "模拟登录 B";
      login(id, "B");
    } else {
      stage = "网关 B";
      await gateway(id, base, "B", 2, false);
    }
    requireOK(verify(id, target) === base, "映射变动");
    console.log(`容器 ${turn} ${turn === 2 ? "0.1.7616" : "0.1.7582"} 推理与复核通过`);
    docker(["stop", id]);
    docker(["rm", id]);
    cleanup.pop();
    if (turn === 1) {
      stage = "升级前备份";
      copy(volume, backup);
      // A 第二代令牌 330 秒过期，提前 300 秒续期。停机等待跨过续期时点。
      console.log("备份完成，等待 A 进入续期窗口");
      await Bun.sleep(31000);
    }
  }
}
try {
  await main();
} catch (err) {
  if (running) {
    const log = spawnSync("docker", ["logs", "--tail", "50", running], { encoding: "utf8", windowsHide: true });
    console.log("宿主诊断", (log.stdout + log.stderr).match(/error|timed out|no such|not found|network is unreachable|failed|denied|omnigravity|unsupported|plugin|connect|invalid|refused|canceled|deadline|retry|429|502|400|200/gi)?.slice(-25));
  }
  console.error(err instanceof Error && err.message.startsWith(stage + "：") ? err.message : `${stage} 失败`);
  process.exitCode = 1;
} finally {
  for (const args of cleanup.reverse()) {
    try { docker(args); } catch { console.error("隔离资源清理失败", args.at(-1)); process.exitCode = 1; }
  }
}
