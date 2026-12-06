// src/hubspot/accessRulesSpec.ts
// Access-rule fields for the HubSpot connector: what the dashboard dialog
// shows and what the save route validates. Enforcement lives next to the tools.
import { READ_ONLY_FIELD, type ConnectorRulesSpec } from '../accessRules/spec.js';

export const HUBSPOT_RULE_OBJECTS = ['contacts', 'companies', 'deals', 'tickets', 'notes', 'calls', 'emails', 'meetings', 'tasks'] as const;

export function canonicalHubspotObject(value: string): { value: string } | { error: string } {
  const s = value.trim().toLowerCase();
  if ((HUBSPOT_RULE_OBJECTS as readonly string[]).includes(s)) return { value: s };
  return { error: `"${value}" is not one of: ${HUBSPOT_RULE_OBJECTS.join(', ')}.` };
}

export const hubspotRulesSpec: ConnectorRulesSpec = {
  slug: 'hubspot',
  label: 'HubSpot',
  intro: 'Rules bind every HubSpot tool and REST endpoint of this connection. They narrow what the connected HubSpot user can already see; they never widen it.',
  fields: [
    {
      kind: 'list',
      key: 'allowedObjects',
      label: 'Allowed object types',
      help: 'While set, only these object types can be read or changed: contacts, companies, deals, tickets, notes, calls, emails, meetings, tasks.',
      placeholder: 'contacts',
      tone: 'allow',
      canonical: canonicalHubspotObject,
    },
    {
      kind: 'list',
      key: 'allowedPipelines',
      label: 'Allowed pipelines',
      help: 'While set, deals and tickets outside these pipelines are hidden. Use the pipeline ID or its label.',
      placeholder: 'default or Enterprise sales',
      tone: 'allow',
    },
    {
      kind: 'list',
      key: 'allowedOwners',
      label: 'Allowed owners',
      help: 'While set, only records owned by these HubSpot users can be reached. Use the owner email or owner ID.',
      placeholder: 'rep@company.com',
      tone: 'allow',
    },
    {
      kind: 'list',
      key: 'allowedTeams',
      label: 'Allowed teams',
      help: 'Records owned by members of these HubSpot teams can be reached too. Use the team name or ID.',
      placeholder: 'EMEA sales',
      tone: 'allow',
    },
    READ_ONLY_FIELD('CRM records'),
  ],
};
