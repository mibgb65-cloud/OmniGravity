function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactText(text: string, secrets: readonly string[]): string {
  if (typeof text !== "string" || text.length === 0) return text;
  let output = text;
  const unique = Array.from(new Set(secrets.filter((secret) => typeof secret === "string" && secret.length > 0))).sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of unique) {
    output = output.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED]");
  }
  return output;
}

export function redactValue<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") {
    return redactText(value, secrets) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secrets)) as unknown as T;
  }
  if (value && typeof value === "object") {
    if (value instanceof Error) {
      const copy = new Error(redactText(value.message, secrets));
      copy.name = value.name;
      return copy as unknown as T;
    }
    if (value instanceof Headers || value instanceof URL || value instanceof Date || value instanceof Uint8Array) {
      return value;
    }
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = redactValue(item, secrets);
    }
    return result as T;
  }
  return value;
}

export function createRedactor(secrets: () => readonly string[]): {
  text(value: string): string;
  value<T>(input: T): T;
} {
  return {
    text: (value: string) => redactText(value, secrets()),
    value: <T>(input: T): T => redactValue(input, secrets()),
  };
}
