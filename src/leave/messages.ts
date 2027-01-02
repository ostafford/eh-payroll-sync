/** What the leave module posts to the admin channel. Connecteam cuts a message at 500 characters. */
import { personLabel, type PersonRef } from "../sync/messages.js";
import type { ApprovedRequest } from "./connecteam.js";

export const DEAD_LETTER_ALERT = [
  "Leave balances aren't updating in Connecteam for some or all employees. Every retry failed.",
  "Until it's fixed they keep showing the last balance.",
  "Check that Employment Hero and Connecteam are up, and that the API keys for both still work. Onboarding uses the same keys, so a wrong one stops it too. It tries again every hour, and this message repeats once a day at most.",
].join("\n\n");

/** The same alert when the cause is known: the Leave type mapping itself (ADR-0019). */
export const LEAVE_TYPES_ALERT = [
  "Leave balances aren't updating in Connecteam, because the saved list of leave types can't be used.",
  "Until it's fixed, employees keep showing the last balance.",
  "Ask your integrator to save a working list with: npm run save-settings. The sync's /health page says what is wrong with it. This message repeats once a day at most.",
].join("\n\n");

/** `more` is how many others there are besides the ones named. */
export function notInEhAlert(named: ReadonlyArray<{ request: ApprovedRequest; person: PersonRef }>, more: number): string {
  const lines = named.map(({ request, person }) => `• ${shorten(personLabel(person))}: ${dates(request.startDate, request.endDate)}`);
  if (more > 0) lines.push(`• and ${more} more`);
  return [
    "Time off was approved in Connecteam, but Employment Hero doesn't have it:",
    lines.join("\n"),
    "It won't be paid as leave. Enter it in Employment Hero, or decline it in Connecteam. Until then, it may be taken off the balance they see in Connecteam.",
  ].join("\n\n");
}

export function dates(from: string, to: string): string {
  return from === to ? from : `${from} to ${to}`;
}

/** So the message fits in 500 characters with the most people named. */
function shorten(name: string): string {
  return name.length <= 24 ? name : `${name.slice(0, 23)}…`;
}
