// src/outline/accessRules.ts
// Per-connection access rules for the Outline connector (fields in
// ./accessRulesSpec.ts, stored under providerTokens.accessRules):
//
//   allowedCollections — names, URL ids or ids. While set, only documents in
//                        those collections can be listed, read or changed.
//   readOnly           — every write is refused.
//
// ENFORCED AT THE CLIENT, NOT PER TOOL. `ruleOutlineClient` wraps the
// OutlineClient in a Proxy whose every public method is either checked here or
// refused. The MCP tools (withRuledOutlineClient) and the REST routes
// (outlineRestClient in webServer.ts) both receive that wrapper, so a route or
// tool added later that calls the client is bound by the rules without anyone
// remembering to add a check. A client method this file does not know about
// fails CLOSED while rules are set — see the Proxy's `get` trap — and a test
// enumerates OutlineClient's prototype so the omission shows up in CI first.
//
// Failure posture is closed throughout (see src/accessRules/core.ts): an
// unreadable rule store, an allowlist entry that matches no collection, a
// record whose collection cannot be determined — each refuses rather than
// falls back to "unrestricted".

import { UserError } from 'fastmcp';

import {
  AccessRuleDenied,
  assertWriteAllowed,
  loadAccessRules,
  normalizeKeyList,
  requireRules,
  type RulesState,
} from '../accessRules/core.js';
import type { UserSession } from '../userSession.js';
import {
  OutlineClient,
  parseAttachmentIds,
  withOutlineClient,
  type OutlineCollection,
  type OutlineDocument,
  type OutlineToolLog,
} from './apiHelpers.js';

export const OUTLINE_RULES_LABEL = 'Outline';

export interface OutlineRules {
  allowedCollections?: string[];
  readOnly?: boolean;
}

export type OutlineToolAccess = 'read' | 'write' | 'exempt';

/**
 * Every Outline MCP tool, classified. `write` tools are refused first thing on
 * a read-only connection; `read` tools are scoped by the client wrapper;
 * `exempt` tools touch no Outline data. A test fails on a registered tool that
 * is missing here, and on a REST catalog entry whose tool is.
 */
export const OUTLINE_TOOL_ACCESS: Readonly<Record<string, OutlineToolAccess>> = {
  mintRestBearerForCurl: 'exempt',
  listRestEndpoints: 'exempt',
  getDocument: 'read',
  exportDocument: 'read',
  searchDocuments: 'read',
  getDocumentIdFromTitle: 'read',
  listRecentlyUpdatedDocuments: 'read',
  getDocumentBacklinks: 'read',
  listArchivedDocuments: 'read',
  listTrash: 'read',
  createDocument: 'write',
  updateDocument: 'write',
  moveDocument: 'write',
  archiveDocument: 'write',
  unarchiveDocument: 'write',
  restoreDocument: 'write',
  unpublishDocument: 'write',
  importHtmlDocument: 'write',
  deleteDocument: 'write',
  listCollections: 'read',
  getCollectionStructure: 'read',
  createCollection: 'write',
  updateCollection: 'write',
  archiveCollection: 'write',
  restoreCollection: 'write',
  deleteCollection: 'write',
  // Exports queue a server-side job but change no content; the MCP tools are
  // annotated read-only, so a read-only connection may still export.
  exportCollection: 'read',
  exportAllCollections: 'read',
  listDocumentComments: 'read',
  getComment: 'read',
  addComment: 'write',
  updateComment: 'write',
  resolveComment: 'write',
  reopenComment: 'write',
  deleteComment: 'write',
  // Workspace members, not collection content: not scoped by allowedCollections.
  listUsers: 'read',
  getUser: 'read',
  listTemplates: 'read',
  getTemplate: 'read',
  listDocumentRevisions: 'read',
  getDocumentRevision: 'read',
  compareDocumentRevisions: 'read',
  listDocumentAttachments: 'read',
  getAttachmentUrl: 'read',
  uploadAttachment: 'write',
};

/**
 * Where the rules come from. An object rather than a bare import so the tool
 * tests can swap in a failing or fixed loader without a database.
 */
export const outlineRulesSource: { load: (instanceId: string | undefined) => Promise<RulesState<OutlineRules>> } = {
  load: (instanceId) => loadAccessRules<OutlineRules>(instanceId),
};

/** The connection's rules, `undefined` when none are stored; throws when they cannot be read. */
export async function outlineRulesFor(session: Pick<UserSession, 'instanceId'> | undefined): Promise<OutlineRules | undefined> {
  return requireRules(await outlineRulesSource.load(session?.instanceId), OUTLINE_RULES_LABEL);
}

// ---------------------------------------------------------------------------
// Hidden counts
// ---------------------------------------------------------------------------

/**
 * How many items the allowlist removed from a listing the wrapper returned.
 * Kept beside the value rather than inside it so the value keeps the shape the
 * callers already consume (an array stays an array). `undefined` means the
 * listing was not filtered at all (no allowlist).
 */
const HIDDEN = new WeakMap<object, number>();

export function hiddenByRules(value: unknown): number | undefined {
  return value && typeof value === 'object' ? HIDDEN.get(value) : undefined;
}

function markHidden<T extends object>(value: T, hidden: number): T {
  HIDDEN.set(value, hidden);
  return value;
}

/** `{ hiddenByRules: n }` for a REST JSON body when the listing was filtered, `{}` otherwise. */
export function hiddenField(value: unknown): { hiddenByRules?: number } {
  const n = hiddenByRules(value);
  return n === undefined ? {} : { hiddenByRules: n };
}

/**
 * Append the hidden count to a rendered listing. When every result on the page
 * was hidden the listing would otherwise read "No documents found", which is
 * the one answer the rules must never give — so that case is replaced.
 */
export function withHiddenNote(
  text: string,
  value: unknown,
  kept: number,
  page?: { offset: number; limit: number },
): string {
  const hidden = hiddenByRules(value);
  if (!hidden) return text;
  const returned = kept + hidden;
  const more = page && returned >= page.limit ? ` More may be available: use offset=${page.offset + page.limit}.` : '';
  const line =
    `${hidden} result(s) on this page were hidden because they are outside the collections this connection may use ` +
    `(Allowed collections in its Access Rules).${more}`;
  return kept === 0 ? `No visible results. ${line}` : `${text}\n\n${line}`;
}

// ---------------------------------------------------------------------------
// Collection resolution (names → ids), cached per connection
// ---------------------------------------------------------------------------

const COLLECTION_CACHE_TTL_MS = 5 * 60_000;
const COLLECTION_CACHE_MAX = 500;
const COLLECTION_PAGE = 100;
const COLLECTION_MAX_PAGES = 50;

interface CollectionRef {
  id: string;
  urlId?: string;
  name?: string;
}

const collectionCache = new Map<string, { at: number; collections: CollectionRef[] }>();

/** Test hook: forget every cached collection list. */
export function clearOutlineCollectionCache(): void {
  collectionCache.clear();
}

function toRef(c: OutlineCollection): CollectionRef {
  return { id: c.id, urlId: c.urlId, name: c.name };
}

async function fetchCollections(inner: OutlineClient): Promise<CollectionRef[]> {
  const out: CollectionRef[] = [];
  for (let page = 0; page < COLLECTION_MAX_PAGES; page += 1) {
    const batch = await inner.listCollections({ limit: COLLECTION_PAGE, offset: page * COLLECTION_PAGE });
    out.push(...batch.filter((c) => c?.id).map(toRef));
    if (batch.length < COLLECTION_PAGE) break;
  }
  return out;
}

/**
 * Archived collections, which collections.list leaves out by default. Asked
 * only when an entry matched nothing among the active ones; an Outline too old
 * for `statusFilter` answers an error or the active list again, both harmless.
 */
async function fetchArchivedCollections(inner: OutlineClient): Promise<CollectionRef[]> {
  try {
    const res = await inner.post('/api/collections.list', { statusFilter: ['archived'], limit: COLLECTION_PAGE, offset: 0 });
    return ((res?.data ?? []) as OutlineCollection[]).filter((c) => c?.id).map(toRef);
  } catch {
    return [];
  }
}

interface ResolvedCollections {
  /** Lowercased ids and URL ids of allowed collections: what a collectionId argument is matched against. */
  keys: Set<string>;
  /** Lowercased ids: what a record's `collectionId` is matched against. */
  ids: Set<string>;
  /** The ids as Outline spells them, for narrowing a query. */
  exact: string[];
}

function matchEntries(collections: CollectionRef[], entries: string[]): ResolvedCollections & { unmatched: string[] } {
  const keys = new Set<string>();
  const ids = new Set<string>();
  const exact = new Set<string>();
  const unmatched: string[] = [];
  for (const entry of entries) {
    const e = entry.trim().toLowerCase();
    const hits = collections.filter(
      (c) => c.id.toLowerCase() === e || c.urlId?.toLowerCase() === e || c.name?.trim().toLowerCase() === e,
    );
    if (hits.length === 0) unmatched.push(entry);
    for (const c of hits) {
      exact.add(c.id);
      ids.add(c.id.toLowerCase());
      keys.add(c.id.toLowerCase());
      if (c.urlId) keys.add(c.urlId.toLowerCase());
    }
  }
  return { keys, ids, exact: [...exact], unmatched };
}

/**
 * The allowlist resolved against the workspace. Lazy and memoised per call, so
 * a tool that never needs a collection check never lists collections.
 */
class CollectionScope {
  private resolved?: Promise<ResolvedCollections>;

  constructor(
    private readonly inner: OutlineClient,
    private readonly entries: string[],
    private readonly cacheKey: string | undefined,
  ) {}

  allowed(): Promise<ResolvedCollections> {
    this.resolved ??= this.resolve();
    return this.resolved;
  }

  private async load(fresh: boolean): Promise<{ collections: CollectionRef[]; cached: boolean }> {
    const hit = this.cacheKey ? collectionCache.get(this.cacheKey) : undefined;
    if (!fresh && hit && Date.now() - hit.at < COLLECTION_CACHE_TTL_MS) return { collections: hit.collections, cached: true };
    const collections = await fetchCollections(this.inner);
    if (this.cacheKey) {
      if (collectionCache.size >= COLLECTION_CACHE_MAX) {
        const oldest = collectionCache.keys().next().value;
        if (oldest !== undefined) collectionCache.delete(oldest);
      }
      collectionCache.delete(this.cacheKey);
      collectionCache.set(this.cacheKey, { at: Date.now(), collections });
    }
    return { collections, cached: false };
  }

  private async resolve(): Promise<ResolvedCollections> {
    const first = await this.load(false);
    let collections = first.collections;
    const cached = first.cached;
    let result = matchEntries(collections, this.entries);
    // A collection created or renamed since the list was cached: look again once.
    if (result.unmatched.length && cached) {
      collections = (await this.load(true)).collections;
      result = matchEntries(collections, this.entries);
    }
    if (result.unmatched.length) {
      collections = [...collections, ...(await fetchArchivedCollections(this.inner))];
      result = matchEntries(collections, this.entries);
    }
    if (result.unmatched.length) {
      throw new AccessRuleDenied(
        `${OUTLINE_RULES_LABEL}: the Allowed collections ${result.unmatched.length > 1 ? 'entries' : 'entry'} ` +
          `${result.unmatched.map((u) => `"${u}"`).join(', ')} ${result.unmatched.length > 1 ? 'match' : 'matches'} no collection this connection can see, ` +
          'so the call was refused rather than guess what the rule meant. Fix or remove it in the connection\'s Access Rules on the dashboard.',
        'not-allowed',
      );
    }
    return { keys: result.keys, ids: result.ids, exact: result.exact };
  }
}

// ---------------------------------------------------------------------------
// The wrapper
// ---------------------------------------------------------------------------

type ClientMethods = { [K in keyof OutlineClient]?: OutlineClient[K] };

/**
 * OutlineClient's methods that are internal plumbing, never called from a tool
 * or route. Refused through the wrapper like any unknown method; listed so the
 * coverage test can tell "deliberately not wrapped" from "forgotten".
 */
export const OUTLINE_CLIENT_INTERNAL_METHODS: readonly string[] = ['request', 'post', 'postMultipart'];

/** Read off a ruled client, the method names it checks (for the coverage test). */
export const OUTLINE_RULED_METHODS: unique symbol = Symbol('outlineRuledMethods');

function denied(message: string): AccessRuleDenied {
  return new AccessRuleDenied(`${OUTLINE_RULES_LABEL}: ${message}`, 'not-allowed');
}

const RULE_HINT = 'Allowed collections in this connection\'s Access Rules';

/**
 * Wrap a client with the connection's rules. Returns the client untouched when
 * no rule is set, so an unrestricted connection pays nothing.
 */
export function ruleOutlineClient(inner: OutlineClient, rules: OutlineRules | undefined, cacheKey?: string): OutlineClient {
  const entries = (rules?.allowedCollections ?? []).map(String).filter((e) => e.trim());
  const scoped = normalizeKeyList(entries).length > 0;
  if (!scoped && !rules?.readOnly) return inner;
  const scope = scoped ? new CollectionScope(inner, entries, cacheKey) : undefined;

  const write = (action: string) => assertWriteAllowed(rules, OUTLINE_RULES_LABEL, action);

  /** True when the id (or URL id) names an allowed collection. Always true without an allowlist. */
  const collectionAllowed = async (id: string | null | undefined): Promise<boolean> => {
    if (!scope) return true;
    if (!id) return false;
    return (await scope.allowed()).keys.has(String(id).toLowerCase());
  };

  const assertCollection = async (id: string | null | undefined, what = 'collection'): Promise<void> => {
    if (!(await collectionAllowed(id))) {
      throw denied(`${what} ${id ? `"${id}" ` : ''}is not one of the collections this connection may use (${RULE_HINT}), so the call was refused.`);
    }
  };

  /** A document is in scope when its collection is; one with no collection (a private draft) is not. */
  const assertDocObj = async (doc: OutlineDocument | undefined, ref: string): Promise<void> => {
    if (!scope || doc === undefined) return;
    if (!doc.collectionId) {
      throw denied(`document "${ref}" is not in any collection (a draft outside a collection), and this connection is limited to certain collections (${RULE_HINT}), so the call was refused.`);
    }
    if (!(await collectionAllowed(doc.collectionId))) {
      throw denied(`document "${ref}" is in a collection this connection may not use (${RULE_HINT}), so the call was refused.`);
    }
  };

  const assertDocument = async (id: string | null | undefined): Promise<OutlineDocument | undefined> => {
    if (!scope) return undefined;
    if (!id) throw denied(`a document reference is required while this connection is limited to certain collections (${RULE_HINT}).`);
    const doc = await inner.getDocument(id);
    if (!doc) throw denied(`document "${id}" could not be read to check it against the access rules, so the call was refused.`);
    await assertDocObj(doc, id);
    return doc;
  };

  const assertComment = async (id: string): Promise<void> => {
    if (!scope) return;
    const c = await inner.getComment(id);
    if (!c?.documentId) throw denied(`comment "${id}" could not be tied to a document to check it against the access rules, so the call was refused.`);
    await assertDocument(c.documentId);
  };

  const assertTemplate = async (id: string): Promise<void> => {
    if (!scope) return;
    const t = await inner.getTemplate(id);
    if (!t) throw denied(`template "${id}" could not be read to check it against the access rules, so the call was refused.`);
    if (!t.collectionId) throw denied(`template "${id}" is workspace-wide, not in one of the collections this connection may use (${RULE_HINT}), so the call was refused.`);
    await assertCollection(t.collectionId, 'the template\'s collection');
  };

  const filterDocs = async (docs: OutlineDocument[]): Promise<OutlineDocument[]> => {
    if (!scope) return docs;
    const { ids } = await scope.allowed();
    const kept = docs.filter((d) => d?.collectionId && ids.has(d.collectionId.toLowerCase()));
    return markHidden(kept, docs.length - kept.length);
  };

  const overrides: ClientMethods = {
    // ---- Documents: reads ----
    getDocument: async (id) => {
      const doc = await inner.getDocument(id);
      await assertDocObj(doc, id);
      return doc;
    },
    exportDocument: async (id) => {
      await assertDocument(id);
      return inner.exportDocument(id);
    },
    searchDocuments: async (input) => {
      let query = input;
      if (scope) {
        if (input.collectionId) await assertCollection(input.collectionId);
        else {
          // One allowed collection: let Outline scope the search, so a page is
          // full of results the caller can see rather than mostly hidden ones.
          const { exact } = await scope.allowed();
          if (exact.length === 1) query = { ...input, collectionId: exact[0] };
        }
      }
      const res = await inner.searchDocuments(query);
      if (!scope) return res;
      const { ids } = await scope.allowed();
      const data = res.data.filter((r) => r.document?.collectionId && ids.has(r.document.collectionId.toLowerCase()));
      return markHidden({ data, pagination: res.pagination }, res.data.length - data.length);
    },
    listDocuments: async (input) => {
      if (input.collectionId) await assertCollection(input.collectionId);
      if (input.backlinkDocumentId) await assertDocument(input.backlinkDocumentId);
      if (input.parentDocumentId) await assertDocument(input.parentDocumentId);
      return filterDocs(await inner.listDocuments(input));
    },
    listArchivedDocuments: async () => filterDocs(await inner.listArchivedDocuments()),
    listTrash: async () => filterDocs(await inner.listTrash()),

    // ---- Documents: writes ----
    createDocument: async (input) => {
      write('createDocument');
      await assertCollection(input.collectionId);
      if (input.parentDocumentId) await assertDocument(input.parentDocumentId);
      if (input.templateId) await assertTemplate(input.templateId);
      return inner.createDocument(input);
    },
    updateDocument: async (input) => {
      write('updateDocument');
      await assertDocument(input.id);
      return inner.updateDocument(input);
    },
    unpublishDocument: async (id, detach) => {
      write('unpublishDocument');
      await assertDocument(id);
      return inner.unpublishDocument(id, detach);
    },
    importDocument: async (input) => {
      write('importDocument');
      if (scope && !input.collectionId && !input.parentDocumentId) {
        throw denied(`an import needs a target collection or parent document while this connection is limited to certain collections (${RULE_HINT}).`);
      }
      if (input.collectionId) await assertCollection(input.collectionId);
      if (input.parentDocumentId) await assertDocument(input.parentDocumentId);
      return inner.importDocument(input);
    },
    moveDocument: async (input) => {
      write('moveDocument');
      // Both ends: the document must be reachable now, and where it goes must be too.
      await assertDocument(input.id);
      if (input.collectionId) await assertCollection(input.collectionId, 'target collection');
      if (input.parentDocumentId) await assertDocument(input.parentDocumentId);
      return inner.moveDocument(input);
    },
    archiveDocument: async (id) => { write('archiveDocument'); await assertDocument(id); return inner.archiveDocument(id); },
    unarchiveDocument: async (id) => { write('unarchiveDocument'); await assertDocument(id); return inner.unarchiveDocument(id); },
    restoreDocument: async (id) => { write('restoreDocument'); await assertDocument(id); return inner.restoreDocument(id); },
    moveToTrash: async (id) => { write('deleteDocument'); await assertDocument(id); return inner.moveToTrash(id); },
    permanentlyDeleteDocument: async (id) => { write('deleteDocument'); await assertDocument(id); return inner.permanentlyDeleteDocument(id); },

    // ---- Collections ----
    listCollections: async (input) => {
      const list = await inner.listCollections(input);
      if (!scope) return list;
      const { ids } = await scope.allowed();
      const kept = list.filter((c) => ids.has(String(c.id).toLowerCase()));
      return markHidden(kept, list.length - kept.length);
    },
    createCollection: async (input) => {
      write('createCollection');
      if (scope) {
        throw denied(`a new collection would be outside the collections this connection may use (${RULE_HINT}), so creating one was refused. Create it in Outline, then add it to the rule.`);
      }
      return inner.createCollection(input);
    },
    updateCollection: async (input) => { write('updateCollection'); await assertCollection(input.id); return inner.updateCollection(input); },
    archiveCollection: async (id, reason) => { write('archiveCollection'); await assertCollection(id); return inner.archiveCollection(id, reason); },
    restoreCollection: async (id) => { write('restoreCollection'); await assertCollection(id); return inner.restoreCollection(id); },
    deleteCollection: async (id) => { write('deleteCollection'); await assertCollection(id); return inner.deleteCollection(id); },
    getCollectionDocuments: async (id) => { await assertCollection(id); return inner.getCollectionDocuments(id); },
    exportCollection: async (id, format) => { await assertCollection(id); return inner.exportCollection(id, format); },
    exportAllCollections: async (format) => {
      if (scope) {
        throw denied(`a whole-workspace export would include collections this connection may not use (${RULE_HINT}). Export each allowed collection with exportCollection instead.`);
      }
      return inner.exportAllCollections(format);
    },

    // ---- Comments ----
    listDocumentComments: async (input) => { await assertDocument(input.documentId); return inner.listDocumentComments(input); },
    getComment: async (id, includeAnchorText) => {
      const c = await inner.getComment(id, includeAnchorText);
      if (scope && c) {
        if (!c.documentId) throw denied(`comment "${id}" could not be tied to a document to check it against the access rules, so the call was refused.`);
        await assertDocument(c.documentId);
      }
      return c;
    },
    createComment: async (input) => { write('addComment'); await assertDocument(input.documentId); return inner.createComment(input); },
    updateComment: async (id, text) => { write('updateComment'); await assertComment(id); return inner.updateComment(id, text); },
    deleteComment: async (id) => { write('deleteComment'); await assertComment(id); return inner.deleteComment(id); },
    resolveComment: async (id) => { write('resolveComment'); await assertComment(id); return inner.resolveComment(id); },
    unresolveComment: async (id) => { write('reopenComment'); await assertComment(id); return inner.unresolveComment(id); },

    // ---- Users: workspace members, not collection content ----
    listUsers: (input) => inner.listUsers(input),
    getUser: (id) => inner.getUser(id),

    // ---- Templates ----
    listTemplates: async (input) => {
      if (scope && input.collectionId) await assertCollection(input.collectionId);
      const res = await inner.listTemplates(input);
      if (!scope) return res;
      const { ids } = await scope.allowed();
      // Workspace-wide templates (no collection) are hidden too: they are not
      // in a collection this connection may use.
      const data = res.data.filter((t) => t.collectionId && ids.has(t.collectionId.toLowerCase()));
      return markHidden({ data, pagination: res.pagination }, res.data.length - data.length);
    },
    getTemplate: async (id) => {
      const t = await inner.getTemplate(id);
      if (scope && t) {
        if (!t.collectionId) throw denied(`template "${id}" is workspace-wide, not in one of the collections this connection may use (${RULE_HINT}), so the call was refused.`);
        await assertCollection(t.collectionId, 'the template\'s collection');
      }
      return t;
    },

    // ---- Revisions ----
    listRevisions: async (input) => { await assertDocument(input.documentId); return inner.listRevisions(input); },
    getRevision: async (id) => {
      const r = await inner.getRevision(id);
      if (scope && r) {
        if (!r.documentId) throw denied(`revision "${id}" could not be tied to a document to check it against the access rules, so the call was refused.`);
        await assertDocument(r.documentId);
      }
      return r;
    },

    // ---- Attachments ----
    createAttachment: async (input) => {
      write('uploadAttachment');
      if (scope && !input.documentId) {
        throw denied(`an attachment must belong to a document (documentId) while this connection is limited to certain collections (${RULE_HINT}).`);
      }
      if (input.documentId) await assertDocument(input.documentId);
      return inner.createAttachment(input);
    },
    uploadAttachmentBytes: async (upload, bytes, contentType, fileName) => {
      // The record was checked by createAttachment; this only moves its bytes.
      write('uploadAttachment');
      return inner.uploadAttachmentBytes(upload, bytes, contentType, fileName);
    },
    getAttachmentRedirectUrl: async (id, opts) => {
      if (scope) {
        // Outline has no attachments.info, so an attachment id alone cannot be
        // placed in a collection. It must come with the document that links it.
        if (!opts?.documentId) {
          throw denied(`attachment "${id}" cannot be tied to a collection on its own. Pass documentId (the document that links it) while this connection is limited to certain collections (${RULE_HINT}).`);
        }
        const doc = await assertDocument(opts.documentId);
        if (!parseAttachmentIds(doc?.text ?? '').some((a) => a.id.toLowerCase() === id.toLowerCase())) {
          throw denied(`attachment "${id}" is not linked from document "${opts.documentId}", so it cannot be checked against the access rules and was refused.`);
        }
      }
      return inner.getAttachmentRedirectUrl(id, opts);
    },
  };

  return new Proxy(inner, {
    get(target, prop, _receiver) {
      if (prop === OUTLINE_RULED_METHODS) return Object.keys(overrides);
      if (typeof prop === 'string' && Object.prototype.hasOwnProperty.call(overrides, prop)) {
        return (overrides as Record<string, unknown>)[prop];
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      // A method this file does not classify: fail closed rather than let it
      // through unchecked.
      return () => {
        throw denied(`"${String(prop)}" is not covered by this connection's access rules, so it was refused.`);
      };
    },
  });
}

/**
 * The MCP tools' entry point: classify, load the rules (refusing when they
 * cannot be read), refuse a write on a read-only connection before anything
 * reaches Outline, then run the body against the ruled client.
 */
export async function withRuledOutlineClient<T>(
  tool: string,
  prefix: string,
  session: UserSession | undefined,
  log: OutlineToolLog,
  fn: (client: OutlineClient) => Promise<T>,
): Promise<T> {
  const access = OUTLINE_TOOL_ACCESS[tool];
  if (!access) throw new UserError(`${OUTLINE_RULES_LABEL}: "${tool}" has no access-rule classification, so it was refused.`);
  const rules = await outlineRulesFor(session);
  if (access === 'write') assertWriteAllowed(rules, OUTLINE_RULES_LABEL, tool);
  return withOutlineClient(prefix, session, log, (client) => fn(ruleOutlineClient(client, rules, session?.instanceId)));
}
