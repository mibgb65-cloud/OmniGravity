export const REQUIRED_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
] as const;

export interface AuthorizationReadinessInput {
  oauthAppApproved?: boolean;
  internalApiPermitted?: boolean;
  accountAuthorized?: boolean;
  grantedScopes?: string[];
  requiredScopes?: string[];
  ordinaryOAuthOnly?: boolean;
  independentCloudApp?: boolean;
  localAccounts?: Array<{ subject?: string; email?: string; plan?: string }>;
}

export interface PermissionBlocker {
  code: string;
  message: string;
}

export interface AuthorizationReadiness {
  allowed: boolean;
  blockers: PermissionBlocker[];
}

export interface CloudMigrationReadiness {
  status: "ready" | "blocked" | "migrated";
  code?: string;
  message: string;
  blockers?: PermissionBlocker[];
  realRequests: number;
}

export function evaluateAuthorizationReadiness(input: AuthorizationReadinessInput): AuthorizationReadiness {
  const blockers: PermissionBlocker[] = [];

  if (input.oauthAppApproved !== true) {
    blockers.push({
      code: "oauth_app_not_approved",
      message: "OAuth 应用未获许可 (app approval required)：缺少获准的独立应用许可",
    });
  }
  if (input.internalApiPermitted !== true) {
    blockers.push({
      code: "internal_api_not_permitted",
      message: input.ordinaryOAuthOnly
        ? "仅证明普通 OAuth 可用 (ordinary OAuth only)，缺少内部接口许可 (internal API permission)"
        : "缺少调用内部接口的许可 (internal API permission)",
    });
  } else if (input.ordinaryOAuthOnly === true) {
    blockers.push({
      code: "ordinary_oauth_only",
      message: "仅证明普通 OAuth 可用 (ordinary OAuth only)，尚未确认内部接口许可 (internal API permission)",
    });
  }
  if (input.accountAuthorized === false) {
    blockers.push({
      code: "account_not_authorized",
      message: "账号未授权 (account not authorized)，请先完成授权",
    });
  }
  if (input.independentCloudApp === false) {
    blockers.push({
      code: "cloud_app_authorization_unconfirmed",
      message: "缺少云端独立应用授权 (cloud app authorization unconfirmed)",
    });
  }
  const required = input.requiredScopes ?? [...REQUIRED_SCOPES];
  if (input.grantedScopes !== undefined) {
    const granted = new Set(input.grantedScopes);
    const missing = required.filter((scope) => !granted.has(scope));
    if (missing.length > 0) {
      blockers.push({
        code: "scope_mismatch",
        message: `所需权限 scope 不足，缺少 cloud-platform 等权限：${missing.join(" ")}`,
      });
    }
  }

  return { allowed: blockers.length === 0, blockers };
}

export function describeCloudMigrationReadiness(input: AuthorizationReadinessInput): CloudMigrationReadiness {
  const hasLocalAccounts = Array.isArray(input.localAccounts) && input.localAccounts.length > 0;
  const readiness = evaluateAuthorizationReadiness({
    ...input,
    accountAuthorized: input.accountAuthorized ?? true,
  });
  const blockers = [...readiness.blockers];
  if (hasLocalAccounts && input.independentCloudApp !== true) {
    if (!blockers.some((item) => item.code === "cloud_app_authorization_unconfirmed")) {
      blockers.push({
        code: "cloud_app_authorization_unconfirmed",
        message: "缺少云端独立应用授权 (cloud app authorization unconfirmed)",
      });
    }
  }
  if (blockers.length > 0 || hasLocalAccounts) {
    return {
      status: "blocked",
      code: blockers[0]?.code ?? "cloud_migration_blocked",
      message: hasLocalAccounts
        ? "账号已有，云端应用授权未确认；真实请求为零，模拟结果不代表迁移成功"
        : "云端应用授权未确认；真实请求为零",
      blockers,
      realRequests: 0,
    };
  }
  return {
    status: "ready",
    message: "独立云端应用许可与账号授权已确认，可重新授权；不复制本地凭据",
    realRequests: 0,
  };
}
