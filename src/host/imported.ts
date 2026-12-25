import { readFileSync, lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { CredentialEnvelope } from "../auth/envelope";
import type { MagpiePluginInput } from "../index";
import type { RuntimeDeps } from "../runtime";

// 显式导入模式：使用 OmniProxy 导出的真实 Google 凭据与客户端配置，访问固定官方端点。
// 仅在独立密钥文件存在、宿主提供原生客户端接口时启用；未设置该模式时保持原有隔离限制。
export function importedRuntime(input: MagpiePluginInput): RuntimeDeps | undefined {
  const file = (process.env.OMNIGRAVITY_KEY_FILE ?? process.env.OMNIGRAVITY_OFFLINE_KEY_FILE ?? "").trim();
  if (process.env.OMNIGRAVITY_MODE !== "imported" || !file || !isAbsolute(file) ||
      typeof input.magpie?.account !== "function" || typeof input.client?.auth?.lock !== "function" ||
      typeof input.magpie?.options !== "function" || typeof input.client?.auth?.set !== "function") return;
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size !== 32 || (process.platform !== "win32" && (stat.mode & 0o077))) return;
  return {
    secretStore: new CredentialEnvelope(readFileSync(file)),
    antigravityCompat: true,
  };
}
