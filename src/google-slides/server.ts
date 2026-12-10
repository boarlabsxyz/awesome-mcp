// src/google-slides/server.ts
import { FastMCP } from 'fastmcp';
import { instrumentServer } from '../usage/instrumentServer.js';
import { z } from 'zod';

import { UserSession } from '../userSession.js';
import { createMcpAuthenticateHandler } from '../mcpAuthenticate.js';
import {
  getSlidesClient,
  getDriveClient,
  handleCreatePresentation,
  handleGetPresentation,
  handleGetPage,
  handleGetPageThumbnail,
  handleBatchUpdatePresentation,
  handleListPresentationComments,
} from './toolHandlers.js';
import { batchUpdatePresentationSchema, createPresentationSchema } from './schemas.js';
import { registerMintRestBearerForCurl } from '../sharedTools/mintRestBearerForCurl.js';
import { registerListRestEndpoints } from '../sharedTools/listRestEndpoints.js';
import { enforceRulesOnServer } from '../google-drive/fileRules.js';
import { SLIDES_RULES_LABEL, SLIDES_TOOL_ACCESS } from './accessRules.js';

const slidesServer = instrumentServer(new FastMCP<UserSession>({
  name: 'Google Slides MCP Server',
  version: '1.0.0',
  authenticate: createMcpAuthenticateHandler(process.env.MCP_SLUG || 'google-slides'),
}), 'google-slides');

// Access rules bind every tool registered below: the table in accessRules.ts
// classifies each one, and a tool missing from it throws here at registration.
enforceRulesOnServer(slidesServer, SLIDES_TOOL_ACCESS, SLIDES_RULES_LABEL);

registerMintRestBearerForCurl(slidesServer);
registerListRestEndpoints(slidesServer);

// === TOOL DEFINITIONS ===

slidesServer.addTool({
  name: 'createPresentation',
  annotations: { readOnlyHint: false },
  description: 'Create a new Google Slides presentation.',
  parameters: createPresentationSchema,
  execute: async (args, { log, session }) => {
    return handleCreatePresentation(getSlidesClient(session), args, log);
  },
});

slidesServer.addTool({
  name: 'getPresentation',
  annotations: { readOnlyHint: true },
  description: 'Get presentation metadata, slide IDs, and text content from all slides.',
  parameters: z.object({
    presentationId: z.string().describe('The ID of the presentation to retrieve.'),
  }),
  execute: async (args, { log, session }) => {
    return handleGetPresentation(getSlidesClient(session), args, log);
  },
});

slidesServer.addTool({
  name: 'getPage',
  annotations: { readOnlyHint: true },
  description: 'Get details of a specific slide including shapes, tables, and other elements.',
  parameters: z.object({
    presentationId: z.string().describe('The ID of the presentation.'),
    pageObjectId: z.string().describe('The object ID of the slide/page to retrieve.'),
  }),
  execute: async (args, { log, session }) => {
    return handleGetPage(getSlidesClient(session), args, log);
  },
});

slidesServer.addTool({
  name: 'getPageThumbnail',
  annotations: { readOnlyHint: true },
  description: 'Get a PNG thumbnail URL for a specific slide.',
  parameters: z.object({
    presentationId: z.string().describe('The ID of the presentation.'),
    pageObjectId: z.string().describe('The object ID of the slide/page.'),
    thumbnailSize: z.enum(['LARGE', 'MEDIUM', 'SMALL']).optional().default('MEDIUM')
      .describe('The size of the thumbnail.'),
  }),
  execute: async (args, { log, session }) => {
    return handleGetPageThumbnail(getSlidesClient(session), args, log);
  },
});

slidesServer.addTool({
  name: 'batchUpdatePresentation',
  annotations: { readOnlyHint: false },
  description: 'Apply multiple operations to a presentation (create slides, add shapes, insert text, delete objects, etc.). Pass an array of Google Slides API request objects.',
  parameters: batchUpdatePresentationSchema,
  execute: async (args, { log, session }) => {
    return handleBatchUpdatePresentation(getSlidesClient(session), args, log);
  },
});

slidesServer.addTool({
  name: 'listPresentationComments',
  annotations: { readOnlyHint: true },
  description: 'List comments on a Google Slides presentation (via Drive API).',
  parameters: z.object({
    presentationId: z.string().describe('The ID of the presentation.'),
  }),
  execute: async (args, { log, session }) => {
    return handleListPresentationComments(getDriveClient(session), args, log);
  },
});

export { slidesServer };
