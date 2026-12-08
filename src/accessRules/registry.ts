// src/accessRules/registry.ts
// Every connector that uses the shared access-rules dialog and route, keyed
// by mcp slug. Slack, Browserbase, Pinecone, Supabase and GitHub have their
// own dialogs and are not listed here.

import { publicSpec, type ConnectorRulesSpec, type PublicRulesSpec } from './spec.js';
import { gmailRulesSpec } from '../google-gmail/accessRulesSpec.js';
import { driveRulesSpec } from '../google-drive/accessRulesSpec.js';
import { docsRulesSpec } from '../google-docs/accessRulesSpec.js';
import { sheetsRulesSpec } from '../google-sheets/accessRulesSpec.js';
import { slidesRulesSpec } from '../google-slides/accessRulesSpec.js';
import { calendarRulesSpec } from '../google-calendar/accessRulesSpec.js';
import { hubspotRulesSpec } from '../hubspot/accessRulesSpec.js';
import { clickupRulesSpec } from '../clickup/accessRulesSpec.js';
import { outlineRulesSpec } from '../outline/accessRulesSpec.js';
import { redmineRulesSpec } from '../redmine/accessRulesSpec.js';
import { peopleforceRulesSpec } from '../peopleforce/accessRulesSpec.js';
import { peopleforceV4RulesSpec } from '../peopleforce-v4/accessRulesSpec.js';

const SPECS: ConnectorRulesSpec[] = [
  gmailRulesSpec,
  driveRulesSpec,
  docsRulesSpec,
  sheetsRulesSpec,
  slidesRulesSpec,
  calendarRulesSpec,
  hubspotRulesSpec,
  clickupRulesSpec,
  outlineRulesSpec,
  redmineRulesSpec,
  peopleforceRulesSpec,
  peopleforceV4RulesSpec,
];

const BY_SLUG = new Map(SPECS.map(spec => [spec.slug, spec]));

export function rulesSpecFor(slug: string | undefined): ConnectorRulesSpec | undefined {
  return slug ? BY_SLUG.get(slug) : undefined;
}

export function allPublicRulesSpecs(): PublicRulesSpec[] {
  return SPECS.map(publicSpec);
}
