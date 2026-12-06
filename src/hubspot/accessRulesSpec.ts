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
  intro: 'Rules bind every HubSpot tool and REST endpoint of this connection. They narrow what the connected HubSpot user can already see; they never widen it. ' +
    'While any type, pipeline, owner or team rule is set, the conversations inbox is refused (a thread cannot be checked against them); the user and team directory stays readable.',
  fields: [
    {
      kind: 'list',
      key: 'allowedObjects',
      label: 'Allowed object types',
      help: 'While set, only these object types can be read or changed: contacts, companies, deals, tickets, notes, calls, emails, meetings, tasks. Their property definitions and pipelines follow the same list, and activities of other types are left out of a company\'s timeline.',
      placeholder: 'contacts',
      tone: 'allow',
      canonical: canonicalHubspotObject,
    },
    {
      kind: 'list',
      key: 'allowedPipelines',
      label: 'Allowed pipelines',
      help: 'While set, deals and tickets outside these pipelines are hidden, and none can be created in or moved to another pipeline. One list covers both: name ticket pipelines too, or every ticket is hidden. Use the pipeline ID or its label; an entry that matches no pipeline refuses every deal and ticket call until it is fixed.',
      placeholder: 'default or Enterprise sales',
      tone: 'allow',
    },
    {
      kind: 'list',
      key: 'allowedOwners',
      label: 'Allowed owners',
      help: 'While set, only records (including activities) owned by these HubSpot users can be reached; unowned records are hidden, and new records must name an allowed owner. Use the owner email, owner ID or user ID. Needs the crm.objects.owners.read scope; an entry that matches no owner refuses until it is fixed.',
      placeholder: 'rep@company.com',
      tone: 'allow',
    },
    {
      kind: 'list',
      key: 'allowedTeams',
      label: 'Allowed teams',
      help: 'Records owned by members of these HubSpot teams can be reached too (together with Allowed owners, one list). Use the team name or ID.',
      placeholder: 'EMEA sales',
      tone: 'allow',
    },
    READ_ONLY_FIELD('CRM records'),
  ],
};
