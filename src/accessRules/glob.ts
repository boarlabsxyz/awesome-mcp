// src/accessRules/glob.ts
// Name patterns for access rules: `*` matches any run of characters, `?` one
// character, everything else literally; case is ignored and the whole name
// must match. The Slack channel patterns and the Sheets spreadsheet-name
// patterns use this one definition, so the dialog help means the same thing
// on both.
//
// Deliberately not regular expressions: a pattern is typed by a user into the
// dashboard and evaluated on every call, and a regex there would invite both
// mistakes (an unescaped `.`) and catastrophic backtracking. A glob compiles
// to a regex with no nested quantifiers.

export function globToRegExp(pattern: string): RegExp {
  return new RegExp(
    '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$',
    'i',
  );
}

export function matchGlob(pattern: string, name: string): boolean {
  return globToRegExp(pattern).test(name);
}

/** The first pattern `name` matches, or undefined. */
export function firstMatchingGlob(patterns: readonly string[], name: string): string | undefined {
  return patterns.find((p) => matchGlob(p, name));
}
