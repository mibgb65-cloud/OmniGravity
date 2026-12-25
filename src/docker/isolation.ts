import type { ContainerEvidence, ContainerHandle } from "./types";

export function isolatedRun() {
  const name = `omnigravity-test-${crypto.randomUUID()}`;
  return {
    name, network: `${name}-net`, internalNetwork: true, publish: "127.0.0.1::3425",
    env: { OMNIGRAVITY_MODE: "isolated-mock", OMNIGRAVITY_OFFLINE_KEY_FILE: "/run/secrets/og-mock" },
  } as const;
}

// 适配器须从引擎 inspect 取得实际映射，不能从调用方传入的 baseUrl 反推。
export function isolationOK(handle: ContainerHandle, evidence: ContainerEvidence | undefined, network: string, volume: string) {
  if (!evidence || !handle.id || evidence.containerId !== handle.id || evidence.network !== network ||
      evidence.volume !== volume || evidence.uid !== 65532 || evidence.pluginReadOnly !== true ||
      evidence.isolated !== true || evidence.simulatedUpstream !== true ||
      !Array.isArray(evidence.externalTraffic) || evidence.externalTraffic.length !== 0) return false;
  const port = evidence.loopbackPort;
  return Number.isInteger(port) && port > 1023 && port <= 65535 && port !== 3425 && port !== 3430 &&
    handle.baseUrl === `http://127.0.0.1:${port}`;
}

export async function pluginLoaded(handle: ContainerHandle) {
  const result = await handle.exec(["/magpie", "plugin", "list", "--json"]);
  if (result.code !== 0 || result.stdout.length > 1048576) return false;
  try {
    const { plugins, loaded } = JSON.parse(result.stdout);
    const spec = "/plugins/omnigravity";
    return Array.isArray(plugins) && plugins.some(p => p?.spec === spec && !p.off) &&
      Array.isArray(loaded) && loaded.some(p => p?.spec === spec && !p.error && !p.crashed &&
        Array.isArray(p.provides) && p.provides.includes("omnigravity") && !p.servedBy?.omnigravity);
  } catch {
    return false;
  }
}
