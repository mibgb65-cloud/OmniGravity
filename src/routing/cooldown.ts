export interface CooldownEntry {
  accountId: string;
  authVersion: string;
  model: string;
  until: number;
  code: string;
}

export class CooldownStore {
  constructor(_initial?: CooldownEntry[]) {}

  set(_entry: CooldownEntry): void {
    throw new Error("NOT_IMPLEMENTED: CooldownStore.set");
  }

  wait(_accountId: string, _authVersion: string, _model: string, _now: number): number {
    throw new Error("NOT_IMPLEMENTED: CooldownStore.wait");
  }

  clear(_accountId: string): void {
    throw new Error("NOT_IMPLEMENTED: CooldownStore.clear");
  }

  snapshot(): CooldownEntry[] {
    throw new Error("NOT_IMPLEMENTED: CooldownStore.snapshot");
  }

  get(_accountId: string, _model: string): CooldownEntry | undefined {
    throw new Error("NOT_IMPLEMENTED: CooldownStore.get");
  }
}
