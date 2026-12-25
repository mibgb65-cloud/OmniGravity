export function notImplemented(feature: string): never {
  throw new Error(`NOT_IMPLEMENTED: ${feature}`);
}
