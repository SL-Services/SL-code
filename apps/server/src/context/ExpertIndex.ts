interface Expert {
  readonly name: string;
  readonly email: string;
  readonly commits: number;
}

/** Parses `git shortlog -sne` output ("  12\tName <mail>"), most active first. */
export const parseShortlog = (text: string): ReadonlyArray<Expert> =>
  text
    .split("\n")
    .flatMap((line) => {
      const match = /^\s*(\d+)\t(.*?)\s*<([^>]*)>\s*$/.exec(line);
      return match === null
        ? []
        : [{ commits: Number(match[1]), name: match[2]!, email: match[3]! }];
    })
    .toSorted((a, b) => b.commits - a.commits);
