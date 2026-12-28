/** Responses in the shapes Connecteam and EH really send, with made-up values (from the time off repo). */
import { readFileSync } from "node:fs";

export const fixture = (name: string): any => JSON.parse(readFileSync(`test/fixtures/leave/${name}.json`, "utf8"));
