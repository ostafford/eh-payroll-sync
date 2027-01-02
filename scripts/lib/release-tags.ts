/** The numbers of the releases already out, lowest first, from `git tag --list`. Each is tagged `release-<number>`. */
export function releasedNumbers(tags: string): number[] {
  return tags.split("\n").flatMap((tag) => /^release-([1-9]\d*)$/.exec(tag.trim())?.[1] ?? []).map(Number).sort((a, b) => a - b);
}
