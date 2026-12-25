export const T = Date.parse("2026-12-25T00:00:00Z");

export class FakeClock {
  private current: number;

  constructor(start = T) {
    this.current = start;
  }

  readonly now = (): number => this.current;

  set(ms: number): void {
    this.current = ms;
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

export function makeClock(start = T): FakeClock {
  return new FakeClock(start);
}
