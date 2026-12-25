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

export function bindAccount(_input: AccountBindingInput): AccountBinding {
  throw new Error("NOT_IMPLEMENTED: bindAccount");
}

export class AccountRegistry {
  constructor(_initial?: AccountBinding[]) {}

  async register(_binding: AccountBinding): Promise<AccountBinding> {
    throw new Error("NOT_IMPLEMENTED: AccountRegistry.register");
  }

  async remove(_accountId: string): Promise<void> {
    throw new Error("NOT_IMPLEMENTED: AccountRegistry.remove");
  }

  async get(_accountId: string): Promise<AccountBinding | undefined> {
    throw new Error("NOT_IMPLEMENTED: AccountRegistry.get");
  }

  async list(): Promise<AccountBinding[]> {
    throw new Error("NOT_IMPLEMENTED: AccountRegistry.list");
  }

  async reauthorize(_accountId: string, _binding: AccountBinding): Promise<AccountBinding> {
    throw new Error("NOT_IMPLEMENTED: AccountRegistry.reauthorize");
  }

  async isCurrent(_accountId: string, _authVersion: string): Promise<boolean> {
    throw new Error("NOT_IMPLEMENTED: AccountRegistry.isCurrent");
  }
}
