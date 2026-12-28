/**
 * Reads fields out of another system's JSON. Each function throws on a shape it
 * doesn't expect, naming the field but never its value, which could be personal.
 */

export type Fields = Record<string, unknown>;

export function object(value: unknown, name: string): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw unexpected(name);
  return value as Fields;
}

export function list(from: Fields, name: string): unknown[] {
  const value = from[name];
  if (!Array.isArray(value)) throw unexpected(name);
  return value;
}

export function number(from: Fields, name: string): number {
  const value = from[name];
  if (typeof value !== "number") throw unexpected(name);
  return value;
}

export function string(from: Fields, name: string): string {
  const value = from[name];
  if (typeof value !== "string") throw unexpected(name);
  return value;
}

export function boolean(from: Fields, name: string): boolean {
  const value = from[name];
  if (typeof value !== "boolean") throw unexpected(name);
  return value;
}

/** An empty field may be left out or sent as null. Both mean null here. */
export function orNull<T>(
  from: Fields,
  name: string,
  read: (from: Fields, name: string) => T,
): T | null {
  return from[name] == null ? null : read(from, name);
}

export function unexpected(name: string): Error {
  return new Error(`unexpected response: ${name}`);
}

/** A field that must be one of `values`. */
export function oneOf<T extends string>(from: Fields, name: string, values: readonly T[]): T {
  const value = string(from, name);
  const found = values.find((one) => one === value);
  if (found === undefined) throw unexpected(name);
  return found;
}
