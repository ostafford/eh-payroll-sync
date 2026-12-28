/** A stand-in for Connecteam's or EH's API: answers by path, and keeps every call. */

export interface Call {
  method: string;
  url: URL;
  headers: Headers;
  body: unknown;
  /** When it was sent (ms). */
  at: number;
}

export type Answer = { status?: number; body?: unknown; headers?: Record<string, string> } | "hang" | "drop" | "cut";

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
    // The headers arrive, then the connection goes.
    if (reply === "cut") return new Response(new ReadableStream({ start: (body) => body.error(new Error("cut off")) }));
    if (reply === "hang") {
      return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
    return new Response(text, { status: reply.status ?? 200, headers: reply.headers ?? {} });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
