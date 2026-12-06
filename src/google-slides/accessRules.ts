// src/google-slides/accessRules.ts
// Per-connection access rules for the Google Slides connector (fields in
// accessRulesSpec.ts): allowed folders and read-only.
//
// A presentation is in scope when it sits inside an allowed folder at any
// depth (src/accessRules/driveScope.ts); with no allowed folders, every one is.
// Every tool is classified in SLIDES_TOOL_ACCESS; the wiring is
// src/google-drive/fileRules.ts.

import { AccessRuleDenied } from '../accessRules/core.js';
import {
  enforceRest,
  strictFolderVerdict,
  type RuleContext,
  type RulesSession,
  type ToolAccessTable,
} from '../google-drive/fileRules.js';

export const SLIDES_RULES_LABEL = 'Google Slides';

export interface SlidesAccessRules {
  allowedFolders?: string[];
  readOnly?: boolean;
}

type C = RuleContext<SlidesAccessRules>;

function allowedFolders(rules: SlidesAccessRules | undefined): string[] {
  return (rules?.allowedFolders ?? []).map(String).filter(Boolean);
}

/** Refuse unless the presentation is inside an allowed folder. */
export async function assertPresentationInScope(c: C, presentationId: string | undefined): Promise<void> {
  const folders = allowedFolders(c.rules);
  if (!folders.length || !presentationId) return;
  const verdict = await strictFolderVerdict(c, presentationId, { allowedFolders: folders });
  if (verdict === 'allowed') return;
  if (verdict === 'unlocatable') {
    throw new AccessRuleDenied(
      `${c.label}: this presentation could not be located in Google Drive (it is not visible to this account there), ` +
        'so your access rules could not confirm it is inside an allowed folder, and refused it.',
      'not-allowed',
    );
  }
  throw new AccessRuleDenied(`${c.label}: this presentation is outside the folders your access rules allow.`, 'not-allowed');
}

/**
 * createPresentation has no folder parameter: Google puts a new presentation
 * in My Drive root, outside every allowed folder, where the rules would not
 * let the assistant reach it again. So it is refused while folders are set.
 */
function assertCreateAllowed(c: C): void {
  if (!allowedFolders(c.rules).length) return;
  throw new AccessRuleDenied(
    `${c.label}: your access rules allow only some folders, and a new presentation is always created in My Drive root, outside them, ` +
      'so createPresentation was refused. Create it in Google Drive inside an allowed folder (or copy one there), then edit it here.',
    'not-allowed',
  );
}

const presentation = async (c: C, args: any) => assertPresentationInScope(c, args.presentationId);

/**
 * Every Slides tool, classified. A tool registered on the Slides server
 * without an entry here throws at registration; the REST handlers look their
 * guard up here by the catalog's mcpToolName.
 */
export const SLIDES_TOOL_ACCESS: ToolAccessTable<SlidesAccessRules> = {
  mintRestBearerForCurl: { kind: 'exempt' },
  listRestEndpoints: { kind: 'exempt' },

  getPresentation: { kind: 'read', guard: presentation },
  getPage: { kind: 'read', guard: presentation },
  getPageThumbnail: { kind: 'read', guard: presentation },
  listPresentationComments: { kind: 'read', guard: presentation },

  createPresentation: { kind: 'write', guard: async (c) => assertCreateAllowed(c) },
  batchUpdatePresentation: { kind: 'write', guard: presentation },
};

/** REST: enforce `tool`'s entry for this request. */
export function enforceSlidesRest(session: RulesSession | undefined, tool: string, args: Record<string, unknown>) {
  return enforceRest(SLIDES_TOOL_ACCESS, SLIDES_RULES_LABEL, session, tool, args);
}
