// Masking and describing scan findings without ever repeating a value.

import type { Finding } from './scanner.js';

export interface Masker {
  mask(text: string): string;
  /** "2 api keys, 1 password": types and counts only. */
  summary: string;
  count: number;
}

const PLURAL: Record<string, string> = { password: 'passwords', private_key: 'private keys' };

function label(type: string, n: number): string {
  const words = type.replace(/_/g, ' ');
  if (n === 1) return words;
  return PLURAL[type] ?? `${words}s`;
}

/**
 * One placeholder per distinct value, numbered per type in order of finding:
 * `[REDACTED API_KEY #1]`. The same value always gets the same placeholder,
 * so Claude can still tell "the key in line 3 is the one in line 40".
 */
export function makeMasker(findings: Finding[]): Masker {
  const perType = new Map<string, number>();
  const placeholders = findings.map((f) => {
    const n = (perType.get(f.type) ?? 0) + 1;
    perType.set(f.type, n);
    return { value: f.value, placeholder: `[REDACTED ${f.type.toUpperCase()} #${n}]` };
  });
  // Longest first, so a value that contains another is replaced whole.
  placeholders.sort((a, b) => b.value.length - a.value.length);

  const summary = [...perType.entries()].map(([type, n]) => `${n} ${label(type, n)}`).join(', ');
  return {
    count: findings.length,
    summary,
    mask(text: string): string {
      let out = text;
      for (const { value, placeholder } of placeholders) {
        if (out.includes(value)) out = out.split(value).join(placeholder);
      }
      return out;
    },
  };
}
