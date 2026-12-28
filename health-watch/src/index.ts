/**
 * Watches one eh-payroll-sync deployment from outside it. The sync reports its
 * own trouble through Connecteam, so a broken Connecteam key also breaks that
 * report. This Worker holds neither API key and only reads `GET /health`.
 */
import { watch, type State } from "./watch.js";

export interface Env {
  STATE: KVNamespace;
  /** The deployment's `GET /health` address. */
  HEALTH_URL: string;
  /** Secret: takes a POST of `{ "text": "..." }`, as a Slack incoming webhook does. */
  ALERT_WEBHOOK_URL?: string;
}

const STATE_KEY = "state";

export default {
  async scheduled(_controller, env): Promise<void> {
    const webhook = env.ALERT_WEBHOOK_URL;
    if (!webhook) throw new Error("ALERT_WEBHOOK_URL isn't set, so nobody would hear about a failure");

    const result = await watch({
      healthUrl: env.HEALTH_URL,
      fetch: (url, init) => fetch(url, init),
      store: {
        load: () => env.STATE.get<State>(STATE_KEY, "json"),
        save: (state) => env.STATE.put(STATE_KEY, JSON.stringify(state)),
      },
      say: (text) => post(webhook, text),
      now: () => new Date(),
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    console.log(JSON.stringify(result));
  },
} satisfies ExportedHandler<Env>;

/** Errors never carry the address, because the address is the secret. */
async function post(webhook: string, text: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("alert not sent: the webhook didn't answer");
  }
  await res.body?.cancel();
  if (!res.ok) throw new Error(`alert not sent: the webhook answered HTTP ${res.status}`);
}
