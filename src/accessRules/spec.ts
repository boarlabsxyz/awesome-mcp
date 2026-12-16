// src/accessRules/spec.ts
// Describes a connector's rule set once, so the dashboard dialog, the save
// route's validation and the stored shape cannot drift apart. Each connector
// exports one ConnectorRulesSpec from src/<provider>/accessRulesSpec.ts and
// registry.ts collects them.

/** A list of strings (names, IDs, emails, URLs). Empty means "no restriction from this field". */
export interface ListField {
  kind: 'list';
  key: string;
  label: string;
  help: string;
  placeholder: string;
  /** Colours the label in the dialog: an allowlist narrows, a blocklist removes. */
  tone: 'allow' | 'block';
  /**
   * Turn one entry into its stored form (e.g. a pasted Drive URL into the
   * folder ID), or return an error message. Runs on save, server side, so a
   * value the matcher cannot use is refused instead of saved as a dead rule.
   */
  canonical?: (value: string) => { value: string } | { error: string };
  /**
   * Entries that differ only in case are different values (Drive file and
   * folder IDs), so de-duplication keeps both. Off by default: names, emails
   * and domains are compared without case.
   */
  caseSensitive?: boolean;
}

/** A switch. Stored as a boolean, false when off. */
export interface BoolField {
  kind: 'bool';
  key: string;
  label: string;
  help: string;
}

export type RuleField = ListField | BoolField;

export interface ConnectorRulesSpec {
  /** mcp_connections.mcp_slug this spec applies to. */
  slug: string;
  /** Shown as the dialog title suffix, e.g. "Gmail". */
  label: string;
  /** One or two sentences at the top of the dialog: what the rules bind, and what they do not. */
  intro: string;
  fields: RuleField[];
}

/** The client-safe part of a spec (no functions), served to the dashboard. */
export interface PublicRulesSpec {
  slug: string;
  label: string;
  intro: string;
  fields: Array<Omit<ListField, 'canonical'> | BoolField>;
}

export function publicSpec(spec: ConnectorRulesSpec): PublicRulesSpec {
  return {
    slug: spec.slug,
    label: spec.label,
    intro: spec.intro,
    fields: spec.fields.map(f => {
      if (f.kind === 'list') {
        const { canonical: _canonical, ...rest } = f;
        return rest;
      }
      return f;
    }),
  };
}

export const MAX_LIST_ENTRIES = 200;
export const MAX_ENTRY_CHARS = 500;

/**
 * Validate and normalise what the dashboard sent against the spec. Unknown
 * keys are dropped; lists are trimmed, canonicalised and de-duplicated; bools
 * are coerced. Returns `rules: null` when nothing is set at all, so the caller
 * can delete the stored key (an empty object would survive every reconnect).
 */
export function normalizeRules(
  spec: ConnectorRulesSpec,
  raw: unknown,
): { ok: true; rules: Record<string, unknown> | null } | { ok: false; error: string } {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rules: Record<string, unknown> = {};
  let anySet = false;

  for (const field of spec.fields) {
    if (field.kind === 'bool') {
      const on = input[field.key] === true;
      rules[field.key] = on;
      if (on) anySet = true;
      continue;
    }
    const value = input[field.key];
    if (value !== undefined && !Array.isArray(value)) {
      return { ok: false, error: `${field.label}: expected a list.` };
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of (value as unknown[] | undefined) ?? []) {
      const s = String(entry ?? '').trim();
      if (!s) continue;
      if (s.length > MAX_ENTRY_CHARS) {
        return { ok: false, error: `${field.label}: an entry is longer than ${MAX_ENTRY_CHARS} characters.` };
      }
      let stored = s;
      if (field.canonical) {
        const result = field.canonical(s);
        if ('error' in result) return { ok: false, error: `${field.label}: ${result.error}` };
        stored = result.value;
      }
      const key = field.caseSensitive ? stored : stored.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(stored);
    }
    if (out.length > MAX_LIST_ENTRIES) {
      return { ok: false, error: `${field.label}: at most ${MAX_LIST_ENTRIES} entries.` };
    }
    rules[field.key] = out;
    if (out.length) anySet = true;
  }

  return { ok: true, rules: anySet ? rules : null };
}

/** The stored rules as the dialog shows them: every field present, defaults filled in. */
export function rulesForDisplay(spec: ConnectorRulesSpec, stored: unknown): Record<string, unknown> {
  const input = (stored && typeof stored === 'object' ? stored : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const field of spec.fields) {
    if (field.kind === 'bool') out[field.key] = input[field.key] === true;
    else out[field.key] = Array.isArray(input[field.key]) ? (input[field.key] as unknown[]).map(String) : [];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reusable field pieces
// ---------------------------------------------------------------------------

export const READ_ONLY_FIELD = (what: string): BoolField => ({
  kind: 'bool',
  key: 'readOnly',
  label: 'Read-only',
  help: `Refuse every tool and REST call that would change ${what}. Reading still works.`,
});

/**
 * A name pattern (`*` and `?`, src/accessRules/glob.ts). A pattern of only
 * wildcards would match every name, which on an allowlist reads as a rule but
 * restricts nothing, and on a blocklist refuses everything: both are refused
 * so the user picks the intended rule instead (clear the list, or Read-only).
 */
export function canonicalNamePattern(value: string): { value: string } | { error: string } {
  const s = value.trim();
  if (!s.replace(/[*?\s]/g, '')) {
    return { error: `"${value}" matches every name. Use a pattern with some text in it, e.g. Budget *.` };
  }
  return { value: s };
}

/**
 * A Google Drive file or folder ID, from the ID itself or any Drive/Docs/
 * Sheets/Slides URL that carries one. Drive IDs are URL-safe base64-ish
 * tokens; anything else is refused rather than stored as a rule that can
 * never match.
 */
export function canonicalDriveId(value: string): { value: string } | { error: string } {
  const s = value.trim();
  const fromUrl =
    /\/(?:folders|d|file\/d|document\/d|spreadsheets\/d|presentation\/d|drive\/folders)\/([A-Za-z0-9_-]{10,})/.exec(s) ||
    /[?&]id=([A-Za-z0-9_-]{10,})/.exec(s);
  const id = fromUrl ? fromUrl[1] : s;
  if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) {
    return { error: `"${value}" is not a Google Drive ID or a Drive/Docs/Sheets/Slides link.` };
  }
  return { value: id };
}
