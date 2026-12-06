// src/google-gmail/accessRulesSpec.ts
// Access-rule fields for the Gmail connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, type ConnectorRulesSpec } from '../accessRules/spec.js';

/** An email address or an @domain, lowercased. */
export function canonicalSender(value: string): { value: string } | { error: string } {
  const s = value.trim().toLowerCase();
  if (/^@[a-z0-9.-]+\.[a-z]{2,}$/.test(s) || /^[^@\s]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(s)) return { value: s };
  return { error: `"${value}" is not an email address or an @domain.` };
}

export const gmailRulesSpec: ConnectorRulesSpec = {
  slug: 'google-gmail',
  label: 'Gmail',
  intro: 'Rules bind every Gmail tool and REST endpoint of this connection. They do not change what the Google account itself can do.',
  fields: [
    {
      kind: 'list',
      key: 'allowedLabels',
      label: 'Allowed labels',
      help: 'While set, only messages carrying at least one of these labels can be listed, searched or read. Use label names as Gmail shows them (e.g. Clients/Acme) or system labels such as INBOX. Empty allows every label.',
      placeholder: 'Clients/Acme',
      tone: 'allow',
    },
    {
      kind: 'list',
      key: 'hiddenSenders',
      label: 'Hidden senders and domains',
      help: 'Messages from these addresses, or from any address at a domain written as @domain.com, are never shown, even if their label is allowed.',
      placeholder: 'payroll@company.com or @lawfirm.com',
      tone: 'block',
      canonical: canonicalSender,
    },
    READ_ONLY_FIELD('mail, labels, drafts or filters'),
  ],
};
