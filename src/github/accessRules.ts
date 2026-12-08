// src/github/accessRules.ts
// Per-connection access rules, stored in providerTokens.accessRules exactly
// like Slack's and Browserbase's rules. Three independent keys:
//   - allowedOwners ("Allowed Organisations"): users/organizations reachable.
//     What lets one GitHub account back several connectors, each limited to
//     the organizations its workspace should reach.
//   - allowedRepos: `owner/name` repositories reachable, INSIDE the owner
//     rules — a repository must pass both.
//   - readOnly: every write is refused, whatever repository it names.
//
// A GUARDRAIL, NOT A SECURITY BOUNDARY. An OAuth or classic token reaches every
// organization the account granted; these rules make this connector refuse,
// they do not change what the token can do. A fine-grained PAT scoped to one
// owner is the GitHub-enforced alternative, and the dashboard says so.
//
// Semantics:
//   - No rules stored (`accessRules` absent): UNRESTRICTED. Every connector
//     made before this existed keeps working, and a new one is usable before
//     anyone opens the dialog — the Browserbase default, not Slack's. Each key
//     is optional on its own: an absent `allowedOwners` means every owner.
//   - allowedOwners stored: only the listed owners (users or organizations)
//     are reachable. The save route always adds the connected account itself.
//   - allowedRepos stored: only the listed repositories are reachable, and
//     only through paths this module can attribute to a repository (see
//     REPO_RULE_SAFE_PATHS in apiHelpers): anything else is refused.
//   - The stored rules could not be READ: fail CLOSED. Browserbase fails open
//     on a lookup error because its stored default is "no restriction"; here a
//     user who saved rules asked for other workspaces to be unreachable, and a
//     database blip is not a reason to hand them out.

import { UserError } from 'fastmcp';

import { AccessRuleDenied, assertWriteAllowed } from '../accessRules/core.js';
import type { UserSession } from '../userSession.js';

export interface GitHubAccessRules {
  /** GitHub logins (users or organizations), lower-cased. Absent: every owner. */
  allowedOwners?: string[];
  /** `owner/name`, lower-cased. Absent: every repository of the allowed owners. */
  allowedRepos?: string[];
  /** Refuse every write. Stored only when true. */
  readOnly?: boolean;
}

/** Allowed owners, lower-cased; null means unrestricted. */
export type OwnerPolicy = ReadonlySet<string> | null;
/** Allowed repositories as `owner/name`, lower-cased; null means unrestricted. */
export type RepoPolicy = ReadonlySet<string> | null;

/** Everything a GitHubClient enforces. */
export interface GitHubPolicy {
  owners: OwnerPolicy;
  repos: RepoPolicy;
  readOnly: boolean;
}

export const UNRESTRICTED: GitHubPolicy = Object.freeze({ owners: null, repos: null, readOnly: false });

/** The label the shared access-rule messages use. */
export const GITHUB_RULES_LABEL = 'GitHub';

/**
 * GitHub's own login rule: alphanumerics and single hyphens, no leading or
 * trailing hyphen, at most 39 characters. Anything else cannot name an owner,
 * so it is refused rather than saved as a rule that matches nothing.
 */
const LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;

/** Normalise a pasted owner (login, `@login`, or a github.com URL) or return null. */
export function normalizeOwner(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let text = value.trim();
  const url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#]+)/i.exec(text);
  if (url) text = url[1];
  text = text.replace(/^@/, '');
  return LOGIN.test(text) ? text.toLowerCase() : null;
}

/**
 * GitHub's repository-name rule: ASCII letters, digits, `.`, `-` and `_`, at
 * most 100 characters. `.` and `..` are not repository names (and would be
 * dot segments in a URL path, which the URL parser resolves away).
 */
const REPO_NAME = /^[a-z\d._-]{1,100}$/i;

export function isRepoName(value: string): boolean {
  return REPO_NAME.test(value) && value !== '.' && value !== '..';
}

/**
 * Normalise a pasted repository (`owner/name`, `owner/name.git`, or a
 * github.com URL) to lower-cased `owner/name`, or return null.
 */
export function normalizeRepo(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let text = value.trim();
  const url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)\/?(?:[?#].*)?$/i.exec(text);
  if (url) text = `${url[1]}/${url[2]}`;
  const parts = text.split('/');
  if (parts.length !== 2) return null;
  const owner = normalizeOwner(parts[0]);
  const name = parts[1].replace(/\.git$/i, '');
  if (!owner || !isRepoName(name)) return null;
  return `${owner}/${name.toLowerCase()}`;
}

export function policyFromRules(rules: unknown): OwnerPolicy {
  const owners = (rules as Partial<GitHubAccessRules> | null | undefined)?.allowedOwners;
  if (!Array.isArray(owners)) return null;
  return new Set(owners.map(o => normalizeOwner(o)).filter((o): o is string => !!o));
}

/** The repository allowlist; null when none is stored (an empty list is none). */
export function repoPolicyFromRules(rules: unknown): RepoPolicy {
  const repos = (rules as Partial<GitHubAccessRules> | null | undefined)?.allowedRepos;
  if (!Array.isArray(repos)) return null;
  const set = new Set(repos.map(r => normalizeRepo(r)).filter((r): r is string => !!r));
  // Every stored entry failed to parse: refuse everything rather than read a
  // corrupted list as "no restriction". The save route never stores one.
  if (!set.size && repos.length) return new Set();
  return set.size ? set : null;
}

/** The full policy from a stored `accessRules` value. */
export function githubPolicyFromRules(rules: unknown): GitHubPolicy {
  if (!rules || typeof rules !== 'object') return UNRESTRICTED;
  return {
    owners: policyFromRules(rules),
    repos: repoPolicyFromRules(rules),
    readOnly: (rules as GitHubAccessRules).readOnly === true,
  };
}

export function ownerAllowed(owner: string | null | undefined, policy: OwnerPolicy): boolean {
  if (!policy) return true;
  return !!owner && policy.has(owner.toLowerCase());
}

/**
 * Whether `owner/name` passes BOTH rules: its owner is allowed, and (when a
 * repository list is stored) it is listed. Null — an item whose repository
 * cannot be determined — passes only when neither rule is set.
 */
export function repoAllowed(fullName: string | null | undefined, owners: OwnerPolicy, repos: RepoPolicy): boolean {
  if (!owners && !repos) return true;
  if (!fullName || !fullName.includes('/')) return false;
  const key = fullName.toLowerCase();
  if (!ownerAllowed(key.split('/')[0], owners)) return false;
  return !repos || repos.has(key);
}

/** The owner a REST path addresses (`/repos/<owner>/...`), or null for any other path. */
export function ownerFromPath(path: string): string | null {
  const match = /^\/repos\/([^/?#]+)/.exec(path);
  return match ? decodeURIComponent(match[1]) : null;
}

/**
 * The repository (`owner/name`) of a search result, from the same fields as
 * searchItemOwner: `repository_url` (issues), `repository.full_name` (code),
 * `full_name` (repositories).
 */
export function searchItemRepo(item: any): string | null {
  const fromUrl = typeof item?.repository_url === 'string' ? /\/repos\/([^/]+)\/([^/?#]+)/.exec(item.repository_url) : null;
  if (fromUrl) return `${decodeURIComponent(fromUrl[1])}/${decodeURIComponent(fromUrl[2])}`;
  const fullName = item?.repository?.full_name ?? item?.full_name;
  return typeof fullName === 'string' && /^[^/]+\/[^/]+$/.test(fullName) ? fullName : null;
}

/**
 * The owner of a search result. Read from `repository_url`/`full_name` rather
 * than `owner.login` because those are present on every search type: an issue
 * carries only `repository_url`, a code hit only `repository`.
 */
export function searchItemOwner(item: any): string | null {
  const fromUrl = typeof item?.repository_url === 'string' ? /\/repos\/([^/]+)\//.exec(item.repository_url) : null;
  if (fromUrl) return fromUrl[1];
  const fullName = item?.repository?.full_name ?? item?.full_name;
  return typeof fullName === 'string' && fullName.includes('/') ? fullName.split('/')[0] : null;
}

/**
 * An owner the rules exclude. An AccessRuleDenied (status 403, reason
 * `not-allowed`) so the REST plane's sendAccessDenied and githubRestError both
 * answer 403 with this message.
 */
export class GitHubAccessDenied extends AccessRuleDenied {
  constructor(owner: string, policy: ReadonlySet<string>) {
    super(
      `This GitHub connector's access rules do not allow "${owner}" (allowed: ${listed(policy)}). `
      + 'Change them from the dashboard: Access Rules on this connector. '
      + 'If another connector covers that organization, use it instead.',
      'not-allowed',
    );
  }
}

/** A repository the repository allowlist does not list. */
export class GitHubRepoAccessDenied extends AccessRuleDenied {
  constructor(repo: string, policy: ReadonlySet<string>) {
    super(
      `This GitHub connector's access rules do not allow the repository "${repo}" (allowed repositories: ${listed(policy)}). `
      + 'Change them from the dashboard: Access Rules on this connector.',
      'not-allowed',
    );
  }
}

function listed(policy: ReadonlySet<string>): string {
  return [...policy].sort((a, b) => a.localeCompare(b)).join(', ') || 'none';
}

/** Refuse a repository either rule excludes; the owner rule is checked first. */
export function assertRepoAllowed(fullName: string, owners: OwnerPolicy, repos: RepoPolicy): void {
  const [owner] = fullName.split('/');
  assertOwnerAllowed(owner, owners);
  if (repos && !repos.has(fullName.toLowerCase())) throw new GitHubRepoAccessDenied(fullName, repos);
}

/** Refuse a write on a read-only connection (the shared message). */
export function assertGitHubWriteAllowed(policy: GitHubPolicy, action: string): void {
  assertWriteAllowed(policy, GITHUB_RULES_LABEL, action);
}

type ParseResult = { ok: true; rules: GitHubAccessRules | null } | { ok: false; error: string };

/**
 * The stored rules, re-normalised, so a merge starts from what enforcement
 * reads. `unreadableRepos` is set when a stored repository list has entries
 * but none parses: enforcement refuses every repository then, and dropping
 * the list here would widen that to every repository on the next save.
 */
function storedRules(stored: unknown): { rules: GitHubAccessRules; unreadableRepos: boolean } {
  if (!stored || typeof stored !== 'object') return { rules: {}, unreadableRepos: false };
  const owners = policyFromRules(stored);
  const repos = repoPolicyFromRules(stored);
  return {
    rules: {
      ...(owners ? { allowedOwners: [...owners] } : {}),
      ...(repos?.size ? { allowedRepos: [...repos] } : {}),
      ...((stored as GitHubAccessRules).readOnly === true ? { readOnly: true } : {}),
    },
    unreadableRepos: repos !== null && repos.size === 0,
  };
}

const UNREADABLE_REPOS_ERROR =
  'The stored repository list cannot be read, so this connector currently reaches no repository. '
  + 'Send allowedRepos (a list, or null to remove the repository rule) to replace it.';

/**
 * Validate the dashboard's POST body and merge it over the stored rules.
 *
 * Each key that is ABSENT from the body keeps its stored value; each key that
 * is present replaces it. That is what keeps a client that knows only
 * `allowedOwners` (a dashboard tab loaded before the repository rules shipped,
 * or a script) from silently dropping `allowedRepos` or `readOnly` when it
 * saves owners — the route used to replace `accessRules` whole.
 *
 *   - `accessRules: null` removes the OWNER restriction (what it always meant)
 *     and keeps the repository list and read-only.
 *   - `allowedOwners`: null removes it; a list must name at least one valid
 *     owner. A name that cannot be a GitHub login is refused rather than
 *     dropped: a rule the enforcement cannot match would read as saved while
 *     restricting nothing the user meant it to.
 *   - `allowedRepos`: null or [] removes it; every entry must be `owner/name`.
 *   - `readOnly`: a boolean.
 *
 * Nothing left at all → `rules: null`, which the route stores by deleting the
 * key (never `{}`: the reconnect merge keeps any non-empty accessRules).
 */
export function parseGitHubAccessRulesBody(accessRules: unknown, stored?: unknown): ParseResult {
  if (accessRules === undefined) {
    return { ok: false, error: 'accessRules is required: an object, or null to remove the organization restriction' };
  }
  const { rules: next, unreadableRepos } = storedRules(stored);
  if (accessRules === null) {
    if (unreadableRepos) return { ok: false, error: UNREADABLE_REPOS_ERROR };
    delete next.allowedOwners;
    return { ok: true, rules: emptyToNull(next) };
  }
  if (typeof accessRules !== 'object' || Array.isArray(accessRules)) {
    return { ok: false, error: 'accessRules must be an object, or null' };
  }
  const body = accessRules as Record<string, unknown>;
  if (!['allowedOwners', 'allowedRepos', 'readOnly'].some(k => body[k] !== undefined)) {
    return { ok: false, error: 'Allow at least one owner, or remove the rules to reach every organization.' };
  }

  if (unreadableRepos && body.allowedRepos === undefined) return { ok: false, error: UNREADABLE_REPOS_ERROR };

  if (body.allowedOwners === null) {
    delete next.allowedOwners;
  } else if (body.allowedOwners !== undefined) {
    if (!Array.isArray(body.allowedOwners)) return { ok: false, error: 'allowedOwners must be a list of GitHub user or organization names, or null.' };
    const allowedOwners: string[] = [];
    for (const value of body.allowedOwners) {
      const owner = normalizeOwner(value);
      if (!owner) return { ok: false, error: `${JSON.stringify(value)} is not a GitHub user or organization name.` };
      if (!allowedOwners.includes(owner)) allowedOwners.push(owner);
    }
    if (!allowedOwners.length) {
      return { ok: false, error: 'Allow at least one owner, or remove the rules to reach every organization.' };
    }
    next.allowedOwners = allowedOwners;
  }

  if (body.allowedRepos === null) {
    delete next.allowedRepos;
  } else if (body.allowedRepos !== undefined) {
    if (!Array.isArray(body.allowedRepos)) return { ok: false, error: 'allowedRepos must be a list of "owner/name" repositories, or null.' };
    const allowedRepos: string[] = [];
    for (const value of body.allowedRepos) {
      const repo = normalizeRepo(value);
      if (!repo) return { ok: false, error: `${JSON.stringify(value)} is not a GitHub repository; write it as owner/name, e.g. acme/website.` };
      if (!allowedRepos.includes(repo)) allowedRepos.push(repo);
    }
    if (allowedRepos.length) next.allowedRepos = allowedRepos;
    else delete next.allowedRepos;
  }

  if (body.readOnly !== undefined) {
    if (typeof body.readOnly !== 'boolean') return { ok: false, error: 'readOnly must be true or false.' };
    if (body.readOnly) next.readOnly = true;
    else delete next.readOnly;
  }
  return { ok: true, rules: emptyToNull(next) };
}

function emptyToNull(rules: GitHubAccessRules): GitHubAccessRules | null {
  return rules.allowedOwners || rules.allowedRepos || rules.readOnly ? rules : null;
}

/**
 * Repositories whose owner the owner rule excludes. Listed, they could never be
 * reached — a saved rule that does nothing — so the route refuses to store
 * them. Checked after includeConnectedAccount, so the account's own
 * repositories are never reported.
 */
export function reposOutsideOwners(rules: GitHubAccessRules): string[] {
  if (!rules.allowedOwners || !rules.allowedRepos) return [];
  const owners = new Set(rules.allowedOwners);
  return rules.allowedRepos.filter(r => !owners.has(r.split('/')[0]));
}

/**
 * Put the connected account itself into an owner rule before it is stored.
 * The dashboard always ticks it, but the route is reachable without the
 * dashboard, and a policy without it is incoherent rather than stricter:
 * GitHub sends an organization-less fork and `POST /user/repos` to that
 * account regardless (no owner in the path or body to check), while an
 * explicit read of the same account's repositories would be refused. Done
 * once at save time, not per call, so enforcement costs no extra `/user`
 * request. Rules without an owner restriction are returned untouched, with no
 * call to GitHub.
 */
export async function includeConnectedAccount(
  rules: GitHubAccessRules,
  client: { get<T>(path: string): Promise<{ data: T }> },
): Promise<GitHubAccessRules> {
  if (!rules.allowedOwners) return rules;
  const { data } = await client.get<{ login?: unknown }>('/user');
  const self = normalizeOwner(data?.login);
  if (!self) throw new Error('GitHub did not return the connected account login');
  return rules.allowedOwners.includes(self) ? rules : { ...rules, allowedOwners: [self, ...rules.allowedOwners] };
}

export function assertOwnerAllowed(owner: string, policy: OwnerPolicy): void {
  if (policy && !ownerAllowed(owner, policy)) throw new GitHubAccessDenied(owner, policy);
}

/**
 * Read this connection's rules from storage, on every call. FastMCP's stateful
 * transport keeps the UserSession for the life of the MCP session, so a copy
 * taken when the session was built would go on serving rules the user has
 * since changed — in the permissive direction, too, if they just narrowed them.
 *
 * Fails CLOSED with a retryable 503 (not the shared `rules-unavailable` 403):
 * this connector's REST plane has always answered a store failure 503, which
 * tells a pipeline to retry rather than to fix its permissions.
 */
export async function loadGitHubPolicy(
  session: UserSession | undefined,
  lookup: (instanceId: string) => Promise<{ providerTokens?: unknown } | null> = defaultLookup,
): Promise<GitHubPolicy> {
  const instanceId = session?.githubInstanceId;
  if (!instanceId) return UNRESTRICTED;
  try {
    const connection = await lookup(instanceId);
    return githubPolicyFromRules((connection?.providerTokens as any)?.accessRules);
  } catch (err: any) {
    const error = new UserError(
      `Could not read this GitHub connector's access rules (${err?.message ?? err}), so the call was refused rather than run unrestricted. Try again in a moment.`,
    );
    (error as any).status = 503; // the REST plane's answer: ours to fix, retryable
    throw error;
  }
}

/** The owner half of loadGitHubPolicy. */
export async function loadGitHubOwnerPolicy(
  session: UserSession | undefined,
  lookup?: (instanceId: string) => Promise<{ providerTokens?: unknown } | null>,
): Promise<OwnerPolicy> {
  return (await loadGitHubPolicy(session, lookup)).owners;
}

async function defaultLookup(instanceId: string) {
  const { getMcpConnectionByInstanceId } = await import('../mcpConnectionStore.js');
  return getMcpConnectionByInstanceId(instanceId);
}

// ---------------------------------------------------------------------------
// Tool classification
// ---------------------------------------------------------------------------

/**
 * Every tool the GitHub server registers, classified. `write` tools assert
 * read-only first (withGitHubClient with `write: true`); `read` tools are
 * bound by the owner and repository rules inside GitHubClient; `exempt` tools
 * touch no GitHub data. src/__tests__/github/accessRulesRepos.test.ts fails on
 * a registered tool missing here, so a tool added later cannot skip the rules
 * by accident.
 */
export const GITHUB_TOOL_ACCESS: Readonly<Record<string, 'read' | 'write' | 'exempt'>> = {
  searchRepositories: 'read',
  getFileContents: 'read',
  listCommits: 'read',
  listIssues: 'read',
  getIssue: 'read',
  searchCode: 'read',
  searchIssues: 'read',
  searchUsers: 'read',
  listOrganizations: 'read',
  listPullRequests: 'read',
  getPullRequest: 'read',
  getPullRequestFiles: 'read',
  getPullRequestStatus: 'read',
  getPullRequestComments: 'read',
  getPullRequestReviews: 'read',
  createRepository: 'write',
  forkRepository: 'write',
  createOrUpdateFile: 'write',
  pushFiles: 'write',
  createBranch: 'write',
  createIssue: 'write',
  updateIssue: 'write',
  addIssueComment: 'write',
  createPullRequest: 'write',
  createPullRequestReview: 'write',
  mergePullRequest: 'write',
  updatePullRequestBranch: 'write',
  // Shared REST helpers: they mint a bearer and list endpoints, no GitHub data.
  mintRestBearerForCurl: 'exempt',
  listRestEndpoints: 'exempt',
};
