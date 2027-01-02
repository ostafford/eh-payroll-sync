/**
 * Everything a `console.log` spy caught, without the time each line starts with:
 * a time ending `27.677Z` contains "7.6", so a search for leaked hours found it (#321).
 */
export function loggedText(log: { mock: { calls: unknown[][] } }): string {
  return log.mock.calls.join("\n").replace(/^\{"ts":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z",/gm, "{");
}
