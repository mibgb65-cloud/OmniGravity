// 从本机 OmniProxy 的登录态导出 Google 订阅账号，供 OmniGravity 插件导入。
// 只在 Windows 当前用户下运行：OmniProxy 用 DPAPI 保护 credential 文件。
// 输出文件包含令牌与客户端配置，脚本只打印脱敏摘要，不打印任何秘密。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Database } from "bun:sqlite";

interface Options {
  account?: string;
  all: boolean;
  out?: string;
  dataDir?: string;
  profile: string;
}

interface AccountRow {
  id: string;
  name: string;
  auth_email: string;
  auth_plan: string;
  auth_account_id: string;
  credential_ref: string;
  updated_at: string;
}

interface OmniProxyCredential {
  clientId?: unknown;
  clientSecret?: unknown;
  accessToken?: unknown;
  refreshToken?: unknown;
  expiresAt?: unknown;
  subject?: unknown;
  email?: unknown;
  project?: unknown;
  plan?: unknown;
  tier?: unknown;
}

function usage(): string {
  return [
    "usage: bun scripts/export-omniproxy.ts [--account <email|id>] [--all] [--out <file>] [--data-dir <dir>] [--profile <name>]",
    "",
    "  默认导出 OmniProxy 中最近更新的 1 个已认证 Google 订阅账号。",
    "  --account  按账号 id 或邮箱指定账号。",
    "  --all      导出全部已认证 Google 订阅账号。",
    "  --out      输出 JSON 路径；默认写入系统临时目录。",
    "  --data-dir OmniProxy 数据目录；默认读取 app.json 或 %APPDATA%\\OmniProxy。",
    "  --profile  credentials 子目录，默认 production。",
  ].join("\n");
}

function parseArgs(argv: string[]): Options {
  const options: Options = { all: false, profile: "production" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    }
    if (arg === "--all") {
      options.all = true;
      continue;
    }
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[++i];
      if (!next || next.startsWith("--")) throw Error(`${flag} 需要参数值`);
      return next;
    };
    switch (flag) {
      case "--account":
        options.account = value();
        break;
      case "--out":
        options.out = value();
        break;
      case "--data-dir":
        options.dataDir = value();
        break;
      case "--profile":
        options.profile = value();
        break;
      default:
        throw Error(`未知参数: ${arg}\n${usage()}`);
    }
  }
  if (options.all && options.account) throw Error("--all 与 --account 不能同时使用");
  return options;
}

function configDir(): string {
  const override = process.env.OMNIPROXY_CONFIG_DIR?.trim();
  if (override) return override;
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (appData) return join(appData, "OmniProxy");
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg && xdg.trim() ? xdg : join(homedir(), ".config"), "OmniProxy");
}

function resolveDataDir(options: Options): string {
  if (options.dataDir) return resolve(options.dataDir);
  const configPath = join(configDir(), "app.json");
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { dataDir?: unknown };
      if (typeof parsed.dataDir === "string" && parsed.dataDir.trim()) return resolve(parsed.dataDir.trim());
    } catch {
      // 配置损坏时回退到默认目录；数据库缺失会在下一步明确报错。
    }
  }
  return join(configDir(), "v2");
}

function nonEmptyString(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw Error(`OmniProxy 凭据字段无效: ${name}`);
  }
  return value;
}

function optionalString(value: unknown, name: string, max: number): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || value.length > max) throw Error(`OmniProxy 凭据字段无效: ${name}`);
  return value;
}

function decryptDpapi(path: string): string {
  if (process.platform !== "win32") {
    throw Error("OmniProxy 的凭据由 Windows DPAPI 保护，导出只能在 Windows 上运行");
  }
  const script = [
    "Add-Type -AssemblyName System.Security",
    "$bytes = [System.IO.File]::ReadAllBytes($env:OG_CRED_FILE)",
    "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($plain))",
  ].join("; ");
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      encoding: "utf8",
      env: { ...process.env, OG_CRED_FILE: path },
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 4 << 20,
    },
  );
  if (result.error) throw Error(`DPAPI 解密失败: ${result.error.message}`);
  if (result.status !== 0) throw Error("DPAPI 解密失败：当前 Windows 用户无法解封该凭据");
  const encoded = (result.stdout ?? "").trim();
  if (!encoded) throw Error("DPAPI 解密结果为空");
  const plain = Buffer.from(encoded, "base64").toString("utf8");
  if (!plain) throw Error("DPAPI 解密结果无效");
  return plain;
}

function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

function exportAccount(dataDir: string, profile: string, row: AccountRow): Record<string, string> {
  const path = join(dataDir, "credentials", profile, `${row.credential_ref}.bin`);
  if (!existsSync(path)) throw Error(`账号 ${maskEmail(row.auth_email)} 的凭据文件不存在: ${row.credential_ref}`);
  const raw = JSON.parse(decryptDpapi(path)) as OmniProxyCredential;
  const clientId = nonEmptyString(raw.clientId, "clientId", 512);
  const clientSecret = nonEmptyString(raw.clientSecret, "clientSecret", 512);
  const accessToken = nonEmptyString(raw.accessToken, "accessToken", 16384);
  const refreshToken = nonEmptyString(raw.refreshToken, "refreshToken", 16384);
  const expiresAt = nonEmptyString(raw.expiresAt, "expiresAt", 64);
  const subject = nonEmptyString(raw.subject, "subject", 256);
  const email = nonEmptyString(raw.email, "email", 320);
  const project = nonEmptyString(raw.project, "project", 256);
  const plan = optionalString(raw.plan, "plan", 80);
  const tier = optionalString(raw.tier, "tier", 80);
  if (!Number.isFinite(Date.parse(expiresAt))) throw Error(`账号 ${maskEmail(email)} 的 expiresAt 无效`);
  if (subject !== row.auth_account_id) throw Error(`账号 ${maskEmail(email)} 的凭据主体与数据库记录不一致`);
  return { clientId, clientSecret, accessToken, refreshToken, expiresAt, subject, email, project, plan, tier };
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const dataDir = resolveDataDir(options);
  const dbPath = join(dataDir, "omniproxy.db");
  if (!existsSync(dbPath)) throw Error(`找不到 OmniProxy 数据库: ${dbPath}`);
  if (!isAbsolute(dataDir)) throw Error("OmniProxy 数据目录必须是绝对路径");

  const db = new Database(dbPath, { readonly: true });
  let rows: AccountRow[];
  try {
    rows = db
      .query(
        `SELECT a.id, a.name, a.auth_email, a.auth_plan, a.auth_account_id, a.credential_ref, a.updated_at
         FROM accounts a JOIN providers p ON p.id = a.provider_id
         WHERE p.kind = 'google' AND a.auth_method = 'subscription_login' AND a.auth_state = 'authenticated'
         ORDER BY a.updated_at DESC, a.id DESC`,
      )
      .all() as AccountRow[];
  } finally {
    db.close();
  }
  if (rows.length === 0) throw Error("OmniProxy 中没有已认证的 Google 订阅账号");
  let selected = rows;
  if (options.account) {
    const needle = options.account.trim().toLowerCase();
    selected = rows.filter(
      (row) => row.id.toLowerCase() === needle || row.auth_email.toLowerCase() === needle || row.name.toLowerCase() === needle,
    );
    if (selected.length === 0) throw Error(`未找到指定账号: ${options.account}`);
  } else if (!options.all) {
    selected = rows.slice(0, 1);
  }

  const accounts = selected.map((row) => exportAccount(dataDir, options.profile, row));
  const payload = {
    format: "omnigravity-import",
    version: 1,
    source: "omniproxy",
    exportedAt: new Date().toISOString(),
    accounts,
  };
  const out = options.out
    ? resolve(options.out)
    : join(tmpdir(), `og-omniproxy-export-${Date.now()}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });

  const now = Date.now();
  console.log(`已导出 ${accounts.length} 个账号: ${out}`);
  for (const account of accounts) {
    const expires = Date.parse(account.expiresAt);
    console.log(
      `  ${maskEmail(account.email)} · plan=${account.plan || "unknown"} · tier=${account.tier || "unknown"} · project=${account.project} · ${expires <= now ? "access token 已过期（导入时会刷新）" : "access token 有效"}`,
    );
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
