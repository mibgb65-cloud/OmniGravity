import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { CredentialEnvelope } from "../auth/envelope";
import type { MagpiePluginInput } from "../index";
import type { RuntimeDeps } from "../runtime";
import type { AuthorizationSession } from "../types";

// Magpie 0.1.6641 只在等待页提供文件入口，选择页和失败页均不提供。
// 切换到文件导入时宿主会取消等待，账号只能由独立的 auth.import 校验后保存。
export function waitForFileImport(timeoutMs: number): AuthorizationSession {
  const stop = new AbortController();
  return {
    method: "auto",
    url: "",
    instructions: "无需打开其他网页。请点击「改为从文件导入…」，选择或粘贴 OmniProxy 导出的 Google 账号 JSON。",
    cancel: () => stop.abort(),
    async callback(_code, options) {
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([stop.signal, timeout, ...(options?.signal ? [options.signal] : [])]);
      if (!signal.aborted) {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      return timeout.aborted
        ? { type: "failed", code: "import_timeout", error: "等待导入超时，请重试并选择「改为从文件导入…」。" }
        : { type: "failed", code: "cancelled", cancelled: true, error: "已取消等待导入" };
    },
  };
}

// 原生 Magpie 将工作目录和 directory 都设为配置目录。不能使用插件安装目录：
// 更新插件时会替换它，也不能让其他兼容宿主把密钥写入用户的项目目录。
function nativeKey(input: MagpiePluginInput): string | undefined {
  const { directory, project } = input;
  if (typeof directory !== "string" || !isAbsolute(directory) || input.worktree !== directory ||
      !project || typeof project !== "object" || !("id" in project) || project.id !== "magpie" ||
      relative(process.cwd(), directory) !== "") return;
  const parent = join(directory, "omnigravity-private");
  const file = join(parent, "key");
  let created = false;
  try {
    mkdirSync(parent, { mode: 0o700 });
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(parent);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077)))) return;
  // 只有首次创建目录的进程能创建密钥。文件丢失或损坏时拒绝覆盖，避免旧账号永久失效。
  if (created) writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
  return file;
}

export function importedRuntime(input: MagpiePluginInput): RuntimeDeps | undefined {
  if (typeof input.magpie?.account !== "function" || typeof input.client?.auth?.lock !== "function" ||
      typeof input.magpie?.options !== "function" || typeof input.client?.auth?.set !== "function") return;
  const mode = process.env.OMNIGRAVITY_MODE;
  const configured = process.env.OMNIGRAVITY_KEY_FILE ?? process.env.OMNIGRAVITY_OFFLINE_KEY_FILE;
  // 任意显式配置都不允许回退到自动模式，尤其不能将隔离测试切换为真实外联。
  if (mode !== "imported" && (mode !== undefined || configured !== undefined)) return;
  try {
    const file = mode === "imported" ? configured?.trim() : nativeKey(input);
    if (!file || !isAbsolute(file)) return;
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size !== 32 || (process.platform !== "win32" && (stat.mode & 0o077))) return;
    return {
      secretStore: new CredentialEnvelope(readFileSync(file)),
      antigravityCompat: true,
    };
  } catch {
    // 文件系统异常可能包含用户目录，不能让原始错误进入宿主日志。
    return;
  }
}
