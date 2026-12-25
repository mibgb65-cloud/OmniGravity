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

export function evaluateAuthorizationReadiness(_input: AuthorizationReadinessInput): AuthorizationReadiness {
  throw new Error("NOT_IMPLEMENTED: evaluateAuthorizationReadiness");
}

export function describeCloudMigrationReadiness(_input: AuthorizationReadinessInput): CloudMigrationReadiness {
  throw new Error("NOT_IMPLEMENTED: describeCloudMigrationReadiness");
}
