export function redactText(_text: string, _secrets: readonly string[]): string {
  throw new Error("NOT_IMPLEMENTED: redactText");
}

export function redactValue<T>(_value: T, _secrets: readonly string[]): T {
  throw new Error("NOT_IMPLEMENTED: redactValue");
}

export function createRedactor(_secrets: () => readonly string[]): {
  text(value: string): string;
  value<T>(input: T): T;
} {
  throw new Error("NOT_IMPLEMENTED: createRedactor");
}
