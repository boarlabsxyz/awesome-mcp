// src/accessRules/glob.ts
// Name patterns for access rules: `*` matches any run of characters, `?` one
// character, everything else literally; case is ignored and the whole name
// must match. The Slack channel patterns and the Sheets spreadsheet-name
// patterns use this one definition, so the dialog help means the same thing
// on both.
//
// NOT A REGEX, on purpose. A pattern is typed by a user and evaluated on every
// call, and a glob compiled to `.*` runs still backtracks: `*a*a*a…b` against
// a 30-character title took seconds and blocked the event loop. This is the
// classic two-pointer wildcard match, which remembers only the last `*` and so
// does at most pattern × name steps. It also walks code points, so `?` is one
// whole character (an emoji too) and `*` spans line breaks, which `.` did not.

function chars(s: string): string[] {
  return Array.from(s.toLowerCase());
}

export function matchGlob(pattern: string, name: string): boolean {
  const p = chars(pattern);
  const s = chars(name);
  let pi = 0;
  let si = 0;
  let star = -1; // index in p of the last `*` seen
  let resume = 0; // where in s that `*` currently ends
  while (si < s.length) {
    if (pi < p.length && p[pi] === '*') {
      star = pi++;
      resume = si;
    } else if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      pi++;
      si++;
    } else if (star !== -1) {
      // Let the last `*` swallow one more character and retry after it.
      pi = star + 1;
      si = ++resume;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

/** The first pattern `name` matches, or undefined. */
export function firstMatchingGlob(patterns: readonly string[], name: string): string | undefined {
  return patterns.find((p) => matchGlob(p, name));
}
