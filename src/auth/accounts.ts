import { failure } from "../errors";

export interface AccountIdentity {
  subject: string;
  email: string;
  verified: boolean;
}

export interface ProjectInfo {
  project: string;
  plan: string;
  tier?: string;
}

export interface AccountBindingInput {
  identity: AccountIdentity;
  project: ProjectInfo;
  authVersion: string;
  credentialRef: string;
  expires: number;
  scopes?: string[];
}

export interface AccountBinding {
  subject: string;
  accountId: string;
  credentialRef: string;
  authVersion: string;
  project: string;
  plan: string;
  tier?: string;
  email: string;
  expires: number;
  scopes?: string[];
}

export function bindAccount(input: AccountBindingInput): AccountBinding {
  const subject = input.identity?.subject?.trim();
  if (!subject) {
    throw failure("invalid_identity", 401, "身份主体缺失 identity subject missing");
  }
  if (!input.identity.verified) {
    throw failure("email_not_verified", 403, "邮箱未验证 email not verified");
  }
  if (!input.project?.project) {
    throw failure("project_unavailable", 403, "项目不可用或无访问权限 project unavailable");
  }
  if (!Number.isFinite(input.expires) || input.expires <= 1e12) {
    throw failure("invalid_expiry", 502, "有效期非法 invalid expiry");
  }
  if (!input.credentialRef) {
    throw failure("invalid_credential_ref", 500, "凭据引用缺失 credential reference missing");
  }
  return {
    subject,
    accountId: subject,
    credentialRef: input.credentialRef,
    authVersion: input.authVersion,
    project: input.project.project,
    plan: input.project.plan,
    ...(input.project.tier ? { tier: input.project.tier } : {}),
    email: input.identity.email,
    expires: input.expires,
    ...(input.scopes ? { scopes: [...input.scopes] } : {}),
  };
}

export class AccountRegistry {
  private readonly byId = new Map<string, AccountBinding>();

  constructor(initial?: AccountBinding[]) {
    for (const binding of initial ?? []) {
      this.byId.set(binding.accountId, { ...binding });
    }
  }

  async register(binding: AccountBinding): Promise<AccountBinding> {
    for (const [id, existing] of this.byId.entries()) {
      if (existing.subject === binding.subject && id !== binding.accountId) {
        this.byId.delete(id);
      }
    }
    const stored = { ...binding };
    this.byId.set(stored.accountId, stored);
    return { ...stored };
  }

  async remove(accountId: string): Promise<void> {
    this.byId.delete(accountId);
  }

  async get(accountId: string): Promise<AccountBinding | undefined> {
    const found = this.byId.get(accountId);
    return found ? { ...found } : undefined;
  }

  async list(): Promise<AccountBinding[]> {
    return Array.from(this.byId.values()).map((binding) => ({ ...binding }));
  }

  async reauthorize(accountId: string, binding: AccountBinding): Promise<AccountBinding> {
    this.byId.set(accountId, { ...binding, accountId });
    return { ...binding, accountId };
  }

  async isCurrent(accountId: string, authVersion: string): Promise<boolean> {
    const found = this.byId.get(accountId);
    return Boolean(found && found.authVersion === authVersion);
  }
}
