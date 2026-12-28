/**
 * One call to Connecteam or EH for the leave module. Its own copy rather than
 * src/http/json.ts, because leave needs a timeout on every call and onboarding's
 * calls must stay as they are. Nothing here retries: the leave queue does.
 */

export type Failure =
  /** `reason` never holds the other system's own words, which could name a person: it's safe to log. */
  | { outcome: "failed"; status: number | null; reason: string }
  /** Too much of Connecteam's day is used up. Not a fault: leave stops until tomorrow so onboarding can go on. */
  | { outcome: "paused" };

export type Result<T> = { outcome: "ok"; data: T } | Failure;

const TIMEOUT_MS = 15_000;

export function failed(status: number | null, reason: string): Failure {
  return { outcome: "failed", status, reason };
}

export interface ApiCall<T> {
  /** For the failure's reason. */
  system: "Connecteam" | "EH";
  method: "GET" | "POST" | "PUT" | "DELETE";
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  /** Reads what's needed out of the answer (undefined if it was empty). Throws on a shape it doesn't expect. */
  read: (body: unknown) => T;
  /** Told the headers of every answer, failures included. */
  onAnswer?: (headers: Headers) => void;
  fetchImpl: typeof fetch;
}

export async function callApi<T>(call: ApiCall<T>): Promise<Result<T>> {
  const { fetchImpl, system } = call;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, TIMEOUT_MS);
  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(call.url, {
      method: call.method,
      headers: {
        accept: "application/json",
        ...call.headers,
        ...(call.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      redirect: "manual", // Following one could hand the API key to another site.
      signal: controller.signal,
    });
    text = await response.text();
  } catch {
    return failed(null, timedOut ? `${system} didn't answer in time` : `${system} couldn't be reached`);
  } finally {
    clearTimeout(timer);
  }

  call.onAnswer?.(response.headers);
  if (!response.ok) return failed(response.status, `${system} answered ${response.status}`);
  try {
    return { outcome: "ok", data: call.read(text ? JSON.parse(text) : undefined) };
  } catch {
    return failed(response.status, `${system}'s answer couldn't be read`);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
