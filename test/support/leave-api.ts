/** A stand-in for Connecteam's or EH's API: answers by path, and keeps every call. */
import { readFileSync } from "node:fs";

export interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
  /** When it was sent (ms). */
  at: number;
}

export type Answer = { status?: number; body?: unknown; headers?: Record<string, string> } | "hang" | "drop";

export function fakeApi(answer: (call: Call) => Answer) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const call: Call = {
      method: init.method ?? "GET",
      url: new URL(String(input)),
      headers: new Headers(init.headers),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      at: Date.now(),
    };
    calls.push(call);
    const reply = answer(call);
    if (reply === "drop") throw new TypeError("fetch failed: secret detail");
    if (reply === "hang") {
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
    return new Response(text, { status: reply.status ?? 200, headers: reply.headers ?? {} });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

export const fixture = (name: string): any => JSON.parse(readFileSync(`test/fixtures/leave/${name}.json`, "utf8"));
