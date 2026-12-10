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
  intro: 'Rules bind every Gmail tool and REST endpoint of this connection. They do not change what the Google account itself can do. ' +
    'While Allowed labels or Hidden senders is set, filters cannot be created or deleted here, because a filter acts on mail those rules hide.',
  fields: [
    {
      kind: 'list',
      key: 'allowedLabels',
      label: 'Allowed labels',
      help: 'While set, only messages carrying at least one of these labels can be listed, searched, read or changed, and only these labels are listed. Use label names as Gmail shows them (e.g. Clients/Acme), label IDs, or system labels such as INBOX or STARRED. An entry that matches no label refuses mail calls until it is fixed. Empty allows every label.',
      placeholder: 'Clients/Acme',
      tone: 'allow',
    },
    {
      kind: 'list',
      key: 'hiddenSenders',
      label: 'Hidden senders and domains',
      help: 'Messages from these addresses, or from any address at a domain written as @domain.com (its subdomains too), are never shown or changed, even if their label is allowed. Matched on the From header.',
      placeholder: 'payroll@company.com or @lawfirm.com',
      tone: 'block',
      canonical: canonicalSender,
    },
    READ_ONLY_FIELD('mail, labels, drafts or filters'),
  ],
};
