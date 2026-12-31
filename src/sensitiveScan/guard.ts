// The sensitive-info scan of MCP tool results.
//
// Applied to every tool by instrumentServer (src/usage/instrumentServer.ts),
// inside the analytics wrapper, so analytics see what Claude actually got.
// With the `sensitiveScan` instance setting off (the default) it is a pure
// pass-through: the result is returned and the error rethrown untouched.
//
// When it is on, every result is scanned (scanner.ts). No findings: unchanged.
// Findings: the USER chooses, in their client's own UI through MCP
// elicitation, so the model cannot answer for them:
//   deny      - Claude learns only that N secrets (types) were withheld;
//   redacted  - the content with each value replaced by a placeholder;
//   full      - the original result.
// A client that cannot show the dialog gets the redacted form and a note:
// there is no path by which the model alone releases a value.

import { z } from 'zod';
import { getSetting } from '../instanceSettings.js';
import { scanText, type ScanResult } from './scanner.js';
import { makeMasker, type Masker } from './mask.js';
import { currentCall } from './requestContext.js';

type AnyTool = { name: string; execute: (args: any, context: any) => Promise<any> };

/** Never scanned: their output is a credential the caller asked for on purpose. */
export const ALWAYS_EXEMPT: ReadonlySet<string> = new Set(['mintRestBearerForCurl']);

export const ELICIT_TIMEOUT_MS = 10 * 60_000;

export type Choice = 'deny' | 'redacted' | 'full';

const ElicitResultSchema = z
  .object({
    action: z.enum(['accept', 'decline', 'cancel']),
    content: z.record(z.unknown()).optional(),
  })
  .passthrough();

/** Whether `tool` is scanned right now. An unreadable setting means "off": a settings outage must not block every tool. */
async function scanApplies(toolName: string): Promise<boolean> {
  if (ALWAYS_EXEMPT.has(toolName)) return false;
  try {
    const setting = await getSetting('sensitiveScan');
    return setting.enabled && !setting.exemptTools.includes(toolName);
  } catch (err: any) {
    console.error('[sensitive-scan] cannot read the sensitiveScan setting; not scanning:', err?.message ?? err);
    return false;
  }
}

// ---------- Result text ----------

/** Every text a client will show the model, from any result shape FastMCP accepts. */
function textsOf(result: unknown): string[] {
  if (typeof result === 'string') return [result];
  if (!result || typeof result !== 'object') return [];
  const items: any[] = Array.isArray((result as any).content) ? (result as any).content : 'type' in (result as any) ? [result] : [];
  const out: string[] = [];
  for (const item of items) {
    if (item?.type === 'text' && typeof item.text === 'string') out.push(item.text);
    else if (item?.type === 'resource' && typeof item.resource?.text === 'string') out.push(item.resource.text);
  }
  return out;
}

function maskItem(item: any, masker: Masker): any {
  if (item?.type === 'text' && typeof item.text === 'string') return { ...item, text: masker.mask(item.text) };
  if (item?.type === 'resource' && typeof item.resource?.text === 'string') {
    return { ...item, resource: { ...item.resource, text: masker.mask(item.resource.text) } };
  }
  return item;
}

/** `result` with every text masked, as a content list headed by `note`. */
function maskedResult(result: unknown, masker: Masker, note: string): { content: any[]; isError?: boolean } {
  const head = { type: 'text', text: note };
  if (typeof result === 'string') return { content: [head, { type: 'text', text: masker.mask(result) }] };
  const r = result as any;
  if (Array.isArray(r?.content)) {
    return { ...r, content: [head, ...r.content.map((i: any) => maskItem(i, masker))] };
  }
  return { content: [head, maskItem(r, masker)] };
}

// ---------- Notes (types and counts only, never a value) ----------

function extent(scan: ScanResult): string {
  switch (scan.llm) {
    case 'complete':
      return '';
    case 'not-configured':
      return ' Only pattern matching ran (no scanning model is configured), so other secrets may remain.';
    case 'failed':
      return ' Only pattern matching ran (the scanning model was unavailable), so other secrets may remain.';
    case 'partial':
      return ` The scanning model checked ${scan.llmScannedChars.toLocaleString('en-US')} of ${scan.totalChars.toLocaleString('en-US')} characters; pattern matching checked all of them, but other secrets may remain.`;
  }
}

function redactedNote(masker: Masker, scan: ScanResult, why: string): string {
  return (
    `[sensitive-scan] This result contained ${masker.count} secret${masker.count === 1 ? '' : 's'} (${masker.summary}). ` +
    `Their values are replaced with [REDACTED ...] placeholders ${why}.${extent(scan)} ` +
    'Do not try to recover the values; if you need one, ask the user.'
  );
}

function deniedText(masker: Masker): string {
  return (
    `[sensitive-scan] The user declined to release this result: it contained ${masker.count} secret${masker.count === 1 ? '' : 's'} ` +
    `(${masker.summary}). Nothing of its content was sent. Do not call the tool again for the same content unless the user asks you to.`
  );
}

// ---------- Asking the user ----------

function elicitParams(toolName: string, slug: string, masker: Masker) {
  return {
    mode: 'form' as const,
    message:
      `"${toolName}" (${slug}) returned content that looks like it contains ${masker.count} secret${masker.count === 1 ? '' : 's'}: ` +
      `${masker.summary}. The assistant has not seen it yet. What should it receive?`,
    requestedSchema: {
      type: 'object' as const,
      properties: {
        choice: {
          type: 'string' as const,
          title: 'Send to the assistant',
          enum: ['deny', 'redacted', 'full'],
          enumNames: ['Nothing (deny)', 'The content with the secrets masked', 'The full content, secrets included'],
        },
      },
      required: ['choice'],
    },
  };
}

export type AskOutcome = Choice | 'unsupported' | 'failed';

/** Ask the user through the client's elicitation UI. Never throws. */
export async function askUser(toolName: string, slug: string, masker: Masker, server: any, context: any): Promise<AskOutcome> {
  const call = currentCall();
  const sdkServer =
    call?.sdkServer ??
    (Array.isArray(server?.sessions)
      ? (server.sessions.find((s: any) => s?.sessionId === context?.sessionId) ?? (server.sessions.length === 1 ? server.sessions[0] : undefined))?.server
      : undefined);
  if (!sdkServer?.getClientCapabilities?.()?.elicitation) return 'unsupported';

  const params = elicitParams(toolName, slug, masker);
  try {
    let answer: z.infer<typeof ElicitResultSchema>;
    if (call?.extra?.sendRequest) {
      // Related to this tools/call, so it travels on the call's own response stream.
      answer = await call.extra.sendRequest({ method: 'elicitation/create', params }, ElicitResultSchema, {
        timeout: ELICIT_TIMEOUT_MS,
        signal: call.extra.signal,
      });
    } else {
      answer = await sdkServer.elicitInput(params, { timeout: ELICIT_TIMEOUT_MS });
    }
    if (answer.action !== 'accept') return 'deny';
    const choice = answer.content?.choice;
    return choice === 'redacted' || choice === 'full' || choice === 'deny' ? choice : 'deny';
  } catch (err: any) {
    // -32001 is the SDK's request timeout: the user saw the dialog and did not
    // answer. An aborted call is the client giving up on tools/call first (its
    // own request timeout, often 60 s): the same thing, from the other end.
    if (err?.code === -32001 || call?.extra?.signal?.aborted) return 'deny';
    console.error(`[sensitive-scan] confirmation dialog failed for ${toolName}:`, err?.message ?? err);
    return 'failed';
  }
}

// ---------- The wrapper ----------

function logDetection(slug: string, tool: string, scan: ScanResult, outcome: string): void {
  const types = [...new Set(scan.findings.map((f) => f.type))].join(',');
  console.error(`[sensitive-scan] ${slug} ${tool} findings=${scan.findings.length} types=${types} llm=${scan.llm} choice=${outcome}`);
}

/** Mask secrets in a thrown error's message in place, keeping its class, code and status. */
async function maskError(err: unknown, slug: string, toolName: string): Promise<void> {
  if (!(err instanceof Error) || !err.message) return;
  const scan = await scanText(err.message);
  if (scan.findings.length === 0) return;
  const masker = makeMasker(scan.findings);
  logDetection(slug, toolName, scan, 'error-masked');
  try {
    err.message = masker.mask(err.message);
    if (typeof err.stack === 'string') err.stack = masker.mask(err.stack);
  } catch {
    // A frozen error: nothing safe to do but leave it.
  }
}

export function wrapWithSensitiveScan<T extends AnyTool>(tool: T, slug: string, server: any): T {
  const execute = tool.execute;
  const wrapped = async (args: any, context: any) => {
    if (!(await scanApplies(tool.name))) return execute.call(tool, args, context);

    let result: unknown;
    try {
      result = await execute.call(tool, args, context);
    } catch (err) {
      await maskError(err, slug, tool.name);
      throw err;
    }

    const texts = textsOf(result);
    if (texts.length === 0) return result;
    const scan = await scanText(texts.join('\n'));
    if (scan.findings.length === 0) {
      if (scan.llm !== 'complete') console.error(`[sensitive-scan] ${slug} ${tool.name} findings=0 llm=${scan.llm}`);
      return result;
    }

    const masker = makeMasker(scan.findings);
    const outcome = await askUser(tool.name, slug, masker, server, context);
    logDetection(slug, tool.name, scan, outcome);
    switch (outcome) {
      case 'full':
        return result;
      case 'deny':
        return { content: [{ type: 'text', text: deniedText(masker) }] };
      case 'redacted':
        return maskedResult(result, masker, redactedNote(masker, scan, "at the user's choice"));
      case 'unsupported':
        return maskedResult(
          result,
          masker,
          redactedNote(masker, scan, 'because this client cannot show a confirmation dialog (MCP elicitation), which releasing them requires'),
        );
      case 'failed':
        return maskedResult(result, masker, redactedNote(masker, scan, 'because the confirmation dialog could not be shown'));
    }
  };
  return { ...tool, execute: wrapped };
}
