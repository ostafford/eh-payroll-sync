/** What the leave module posts to the admin channel. Connecteam cuts a message at 500 characters. */
import { personLabel, type PersonRef } from "../sync/messages.js";
import type { ApprovedRequest } from "./connecteam.js";

export const DEAD_LETTER_ALERT = [
  "Leave balances aren't updating in Connecteam for some or all employees. Every retry failed.",
  "Until it's fixed they keep showing the last balance. Onboarding isn't affected.",
  "Check the Employment Hero API key and that Employment Hero and Connecteam are up. The sync tries again every hour, and this message repeats once a day at most.",
].join("\n\n");

/** `more` is how many others there are besides the ones named. */
export function notInEhAlert(named: ReadonlyArray<{ request: ApprovedRequest; person: PersonRef }>, more: number): string {
  const lines = named.map(({ request, person }) => `• ${shorten(personLabel(person))}: ${dates(request)}`);
  if (more > 0) lines.push(`• and ${more} more, in Connecteam's time off`);
  return [
    "Time off was approved in Connecteam, but Employment Hero doesn't have it:",
    lines.join("\n"),
    "It won't be paid as leave. Enter it in Employment Hero, or decline it in Connecteam. Until then it's taken off their Connecteam balance.",
  ].join("\n\n");
}

function dates({ startDate, endDate }: ApprovedRequest): string {
  return startDate === endDate ? startDate : `${startDate} to ${endDate}`;
}

/** Five of these and the rest of the message fit in 500 characters. */
function shorten(name: string): string {
  return name.length <= 24 ? name : `${name.slice(0, 23)}…`;
}
