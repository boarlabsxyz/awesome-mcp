// src/__tests__/github/accessRulesRepos.test.ts
// The repository allowlist and the read-only switch, on top of the owner rules
// covered in accessRules.test.ts: parsing and the merge over stored rules,
// enforcement inside GitHubClient (path, fork and new-repository
// destinations, search filtering, the dot-segment bypass), and every tool the
// server registers — classified, read-only refusing every write before any
// request, and the repository list refusing every repository-naming tool.
// Store-backed cases run against the file backend in a throwaway DATA_DIR.
import assert from 'node:assert/strict';
import { describe, it, before, after, afterEach } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'gh-repo-rules-'));
process.env.DATA_DIR = dir;
delete process.env.DATABASE_URL;

const toolMap = new Map<string, any>();
const FastMCPModule = await import('fastmcp');
const origAddTool = FastMCPModule.FastMCP.prototype.addTool;
FastMCPModule.FastMCP.prototype.addTool = function (tool: any) {
  toolMap.set(tool.name, tool);
  return origAddTool.call(this, tool);
};
await import('../../github/server.js');
FastMCPModule.FastMCP.prototype.addTool = origAddTool;

const { createMcpInstance } = await import('../../mcpConnectionStore.js');
const { AccessRuleDenied } = await import('../../accessRules/core.js');
const rules = await import('../../github/accessRules.js');
const { GitHubClient } = await import('../../github/apiHelpers.js');
const { GITHUB_READ_ROUTES, GITHUB_WRITE_ROUTES } = await import('../../github/restRoutes.js');
const ops = await import('../../github/ops.js');

const EMPTY_GOOGLE = { access_token: '', refresh_token: '', scope: '', token_type: '', expiry_date: 0 };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

function stub(handler: (method: string, path: string, init: any) => Response = () => json(200, {})) {
  const seen: string[] = [];
  const fetchImpl = (async (input: any, init: any) => {
    const url = new URL(String(input));
    seen.push(`${init.method} ${url.pathname}`);
    return handler(init.method, url.pathname, init);
  }) as typeof fetch;
  return { fetchImpl, seen };
}

const set = (...values: string[]) => new Set(values);
const denied = (reason: string) => (e: any) => {
  assert.ok(e instanceof AccessRuleDenied, `expected AccessRuleDenied, got ${e?.constructor?.name}: ${e?.message}`);
  assert.equal(e.status, 403);
  assert.equal(e.reason, reason);
  return true;
};

after(() => rmSync(dir, { recursive: true, force: true }));

describe('repository parsing', () => {
  it('accepts owner/name, a .git suffix and a github.com URL, lower-cased', () => {
    assert.equal(rules.normalizeRepo('Acme/Web-Site'), 'acme/web-site');
    assert.equal(rules.normalizeRepo(' acme/app.git '), 'acme/app');
    assert.equal(rules.normalizeRepo('https://github.com/Acme/App'), 'acme/app');
    assert.equal(rules.normalizeRepo('github.com/acme/app/'), 'acme/app');
    assert.equal(rules.normalizeRepo('acme/.github'), 'acme/.github');
  });

  it('refuses what cannot name one repository', () => {
    for (const bad of ['acme', 'acme/', '/app', 'acme/app/extra', 'acme/..', 'acme/.', 'ac me/app', 'acme/a b', '-acme/app', 'https://github.com/acme', 42, null, {}]) {
      assert.equal(rules.normalizeRepo(bad), null, JSON.stringify(bad));
    }
  });

  it('builds the policy: absent keys are unrestricted, a corrupted list refuses everything', () => {
    assert.deepEqual(rules.githubPolicyFromRules(undefined), { owners: null, repos: null, readOnly: false });
    const p = rules.githubPolicyFromRules({ allowedRepos: ['Acme/App'], readOnly: true });
    assert.equal(p.owners, null);
    assert.deepEqual([...p.repos!], ['acme/app']);
    assert.equal(p.readOnly, true);
    assert.equal(rules.githubPolicyFromRules({ allowedRepos: [] }).repos, null, 'an empty list is no list');
    assert.equal(rules.githubPolicyFromRules({ allowedRepos: ['not a repo'] }).repos!.size, 0, 'unparseable entries do not widen to "all"');
    assert.equal(rules.githubPolicyFromRules({ readOnly: 'yes' }).readOnly, false, 'only true is read-only');
  });

  it('repoAllowed needs both rules, case-insensitively, and drops an unknown repository under any rule', () => {
    assert.equal(rules.repoAllowed('Acme/App', set('acme'), set('acme/app')), true);
    assert.equal(rules.repoAllowed('acme/other', set('acme'), set('acme/app')), false);
    assert.equal(rules.repoAllowed('other/app', set('acme'), null), false);
    assert.equal(rules.repoAllowed('other/app', null, set('other/app')), true);
    assert.equal(rules.repoAllowed(null, null, set('acme/app')), false);
    assert.equal(rules.repoAllowed(null, null, null), true);
  });

  it('reads the repository from every search item shape', () => {
    assert.equal(rules.searchItemRepo({ repository_url: 'https://api.github.com/repos/acme/app' }), 'acme/app');
    assert.equal(rules.searchItemRepo({ repository: { full_name: 'acme/app' } }), 'acme/app');
    assert.equal(rules.searchItemRepo({ full_name: 'acme/app' }), 'acme/app');
    assert.equal(rules.searchItemRepo({ title: 'x' }), null);
  });
});

describe('saving: the body merges over the stored rules', () => {
  const stored = { allowedOwners: ['me', 'acme'], allowedRepos: ['acme/app'], readOnly: true };

  it('a body naming only owners keeps the stored repositories and read-only (a stale dashboard cannot drop them)', () => {
    assert.deepEqual(rules.parseGitHubAccessRulesBody({ allowedOwners: ['me', 'acme', 'beta'] }, stored),
      { ok: true, rules: { allowedOwners: ['me', 'acme', 'beta'], allowedRepos: ['acme/app'], readOnly: true } });
  });

  it('null removes the owner rule only; repositories and read-only stay', () => {
    assert.deepEqual(rules.parseGitHubAccessRulesBody(null, stored),
      { ok: true, rules: { allowedRepos: ['acme/app'], readOnly: true } });
    assert.deepEqual(rules.parseGitHubAccessRulesBody(null, { allowedOwners: ['me'] }), { ok: true, rules: null });
  });

  it('a present key replaces: [] or null clears the repositories, false clears read-only', () => {
    assert.deepEqual(rules.parseGitHubAccessRulesBody({ allowedRepos: [], readOnly: false }, stored),
      { ok: true, rules: { allowedOwners: ['me', 'acme'] } });
    assert.deepEqual(rules.parseGitHubAccessRulesBody({ allowedOwners: null, allowedRepos: null, readOnly: false }, stored),
      { ok: true, rules: null }, 'nothing left is null, which the route stores by deleting the key');
  });

  it('normalises and de-duplicates repositories, and stores read-only alone', () => {
    assert.deepEqual(rules.parseGitHubAccessRulesBody({ allowedRepos: ['Acme/App', 'https://github.com/acme/app', 'acme/web'] }),
      { ok: true, rules: { allowedRepos: ['acme/app', 'acme/web'] } });
    assert.deepEqual(rules.parseGitHubAccessRulesBody({ readOnly: true }), { ok: true, rules: { readOnly: true } });
  });

  it('refuses a bad repository, a non-boolean read-only and a non-list, naming the entry', () => {
    const bad = rules.parseGitHubAccessRulesBody({ allowedRepos: ['acme/app', 'acme'] });
    assert.equal(bad.ok, false);
    assert.match((bad as any).error, /"acme" is not a GitHub repository; write it as owner\/name/);
    for (const body of [{ readOnly: 'true' }, { allowedRepos: 'acme/app' }, { allowedOwners: [] }, [], 'x']) {
      assert.equal(rules.parseGitHubAccessRulesBody(body).ok, false, JSON.stringify(body));
    }
  });

  it('reposOutsideOwners names a repository its owner rule would never let through', () => {
    assert.deepEqual(rules.reposOutsideOwners({ allowedOwners: ['me', 'acme'], allowedRepos: ['acme/app', 'other/x'] }), ['other/x']);
    assert.deepEqual(rules.reposOutsideOwners({ allowedRepos: ['other/x'] }), [], 'no owner rule: every owner');
  });

  it('includeConnectedAccount leaves rules without an owner rule alone, with no GitHub call', async () => {
    let called = false;
    const client = { get: async () => { called = true; return { data: { login: 'me' } }; } } as any;
    assert.deepEqual(await rules.includeConnectedAccount({ readOnly: true }, client), { readOnly: true });
    assert.equal(called, false);
    assert.deepEqual(await rules.includeConnectedAccount({ allowedOwners: ['acme'], allowedRepos: ['acme/app'] }, client),
      { allowedOwners: ['me', 'acme'], allowedRepos: ['acme/app'] });
  });
});

describe('GitHubClient under a repository list', () => {
  const ruled = (fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) =>
    new GitHubClient('t', { fetchImpl, allowedRepos: set('acme/app'), ...extra });

  it('serves a listed repository, case-insensitively', async () => {
    const { fetchImpl, seen } = stub();
    await ruled(fetchImpl).get('/repos/ACME/App/issues');
    assert.deepEqual(seen, ['GET /repos/ACME/App/issues']);
  });

  it('refuses an unlisted repository of an allowed owner BEFORE anything is sent', async () => {
    const { fetchImpl, seen } = stub();
    await assert.rejects(ruled(fetchImpl).get('/repos/acme/secret/contents/x'), (e: any) => {
      denied('not-allowed')(e);
      assert.ok(e instanceof rules.GitHubRepoAccessDenied);
      assert.match(e.message, /do not allow the repository "acme\/secret" \(allowed repositories: acme\/app\)/);
      return true;
    });
    assert.deepEqual(seen, []);
  });

  it('a listed repository still has to pass the owner rule', async () => {
    const { fetchImpl, seen } = stub();
    const client = new GitHubClient('t', { fetchImpl, allowedOwners: set('me'), allowedRepos: set('acme/app') });
    await assert.rejects(client.get('/repos/acme/app'), rules.GitHubAccessDenied);
    assert.deepEqual(seen, []);
  });

  it('lets through the account-level reads and searches it can check, refuses every other path', async () => {
    const { fetchImpl, seen } = stub((_m, path) => path.startsWith('/search') ? json(200, { items: [] }) : json(200, { login: 'me' }));
    const client = ruled(fetchImpl);
    for (const path of ['/user', '/user/orgs', '/users/me/orgs', '/user/repos', '/search/users', '/search/code']) await client.get(path);
    assert.equal(seen.length, 6);
    for (const path of ['/orgs/acme/repos', '/notifications', '/gists', '/repositories/42', '/repos/acme']) {
      await assert.rejects(client.get(path), denied('not-allowed'), path);
    }
    assert.equal(seen.length, 6, 'nothing more was sent');
  });

  it('filters search hits by repository and counts what it hid', async () => {
    const { fetchImpl } = stub(() => json(200, { total_count: 4, incomplete_results: false, items: [
      { number: 1, repository_url: 'https://api.github.com/repos/acme/app' },
      { number: 2, repository_url: 'https://api.github.com/repos/acme/secret' },
      { number: 3, repository_url: 'https://api.github.com/repos/other/app' },
      { number: 4 },
    ] }));
    const res = await ruled(fetchImpl).get<any>('/search/issues', { q: 'bug' });
    assert.deepEqual(res.data.items.map((i: any) => i.number), [1]);
    assert.equal(res.hiddenByAccessRules, 3);
    const out = await ops.opSearchIssues(ruled(fetchImpl), { query: 'bug' } as any);
    assert.match(out, /3 result\(s\) on this page are in organizations or repositories this connector's access rules exclude/);
  });

  it('checks a fork destination: an organization from the body, else the connected account', async () => {
    const { fetchImpl, seen } = stub((_m, path) => path === '/user' ? json(200, { login: 'Me' }) : json(202, {}));
    await assert.rejects(ruled(fetchImpl).post('/repos/acme/app/forks', { organization: 'acme-forks' }), rules.GitHubRepoAccessDenied);
    await assert.rejects(ruled(fetchImpl).post('/repos/acme/app/forks', {}), /"Me\/app"/);
    assert.deepEqual(seen, ['GET /user'], 'only the login lookup was sent');
    const listed = new GitHubClient('t', { fetchImpl, allowedRepos: set('acme/app', 'me/app') });
    await listed.post('/repos/acme/app/forks', {});
    assert.deepEqual(seen.slice(-1), ['POST /repos/acme/app/forks']);
  });

  it('creates a repository only when the new owner/name is listed', async () => {
    const { fetchImpl, seen } = stub((_m, path) => path === '/user' ? json(200, { login: 'me' }) : json(201, {}));
    await assert.rejects(ruled(fetchImpl).post('/user/repos', { name: 'new' }), /"me\/new"/);
    assert.deepEqual(seen, ['GET /user']);
    await new GitHubClient('t', { fetchImpl, allowedRepos: set('me/new') }).post('/user/repos', { name: 'New' });
    assert.ok(seen.includes('POST /user/repos'));
  });

  it('listOrganizations states the repository rules and read-only', async () => {
    const { fetchImpl } = stub((_m, path) => path === '/user' ? json(200, { login: 'me' }) : json(200, []));
    const client = ruled(fetchImpl, { readOnly: true });
    const out = await ops.opListOrganizations(client);
    assert.match(out, /Access rules: no organization restriction, but the rules below apply/);
    assert.match(out, /Repository rules: only acme\/app/);
    assert.match(out, /Read-only: every write/);
    const data = await ops.performListOrganizations(client);
    assert.deepEqual(data.repositoryRules, ['acme/app']);
    assert.equal(data.readOnly, true);
  });
});

describe('a path the URL parser would rewrite is refused under any rule', () => {
  // The bypass this closes: the rules checked the owner in the raw string,
  // and fetch then resolved the dot segments to a different repository.
  it('a file path with ".." cannot climb out of an allowed repository', async () => {
    const { fetchImpl, seen } = stub();
    const client = new GitHubClient('t', { fetchImpl, allowedOwners: set('acme') });
    await assert.rejects(
      ops.opGetFileContents(client, { owner: 'acme', repo: 'app', path: '../../../other/secret/contents/README.md' } as any),
      denied('not-allowed'),
    );
    await assert.rejects(ops.opGetFileContents(client, { owner: 'acme', repo: '..', path: 'x' } as any), denied('not-allowed'));
    assert.deepEqual(seen, []);
  });

  it('refuses encoded dot segments, encoded slashes and backslashes', async () => {
    const { fetchImpl, seen } = stub();
    const client = new GitHubClient('t', { fetchImpl, allowedRepos: set('acme/app') });
    for (const path of ['/repos/acme/app/contents/%2e%2E/x', '/repos/acme/app/contents/.%2e/x', '/repos/acme/app%2F..%2Fother', '/repos/acme/app/contents\\..\\x']) {
      await assert.rejects(client.get(path), denied('not-allowed'), path);
    }
    assert.deepEqual(seen, []);
  });

  it('leaves an unrestricted connection alone', async () => {
    const { fetchImpl, seen } = stub();
    await new GitHubClient('t', { fetchImpl }).get('/repos/acme/app/contents/a.b/c');
    assert.equal(seen.length, 1);
  });
});

describe('read-only inside GitHubClient (the backstop)', () => {
  it('refuses every non-GET before sending, and still reads', async () => {
    const { fetchImpl, seen } = stub();
    const client = new GitHubClient('t', { fetchImpl, readOnly: true });
    for (const call of [() => client.post('/repos/a/b/issues', {}), () => client.put('/repos/a/b/contents/x', {}), () => client.patch('/repos/a/b/git/refs/heads/main', {})]) {
      await assert.rejects(call(), denied('read-only'));
    }
    assert.deepEqual(seen, []);
    await client.get('/repos/a/b');
    assert.deepEqual(seen, ['GET /repos/a/b']);
  });
});

// ---------------------------------------------------------------------------
// Every registered tool, through its real execute
// ---------------------------------------------------------------------------

/** Minimal valid args; owner/repo are "o"/"r", which the repository list below does not include. */
const ARGS: Record<string, Record<string, unknown>> = {
  searchRepositories: { query: 'mcp' },
  searchCode: { query: 'x' },
  searchIssues: { query: 'x' },
  searchUsers: { query: 'x' },
  listOrganizations: {},
  createRepository: { name: 'r' },
  forkRepository: { owner: 'o', repo: 'r' },
  getFileContents: { owner: 'o', repo: 'r', path: 'a.md' },
  createOrUpdateFile: { owner: 'o', repo: 'r', path: 'a.md', content: 'x', message: 'm', branch: 'main', sha: 's' },
  pushFiles: { owner: 'o', repo: 'r', branch: 'main', message: 'm', files: [{ path: 'a', content: 'x' }] },
  createBranch: { owner: 'o', repo: 'r', branch: 'b', fromBranch: 'main' },
  listCommits: { owner: 'o', repo: 'r' },
  listIssues: { owner: 'o', repo: 'r' },
  getIssue: { owner: 'o', repo: 'r', issueNumber: 3 },
  createIssue: { owner: 'o', repo: 'r', title: 't' },
  updateIssue: { owner: 'o', repo: 'r', issueNumber: 3, title: 't' },
  addIssueComment: { owner: 'o', repo: 'r', issueNumber: 3, body: 'b' },
  listPullRequests: { owner: 'o', repo: 'r' },
  getPullRequest: { owner: 'o', repo: 'r', pullNumber: 4 },
  createPullRequest: { owner: 'o', repo: 'r', title: 't', head: 'h', base: 'main' },
  createPullRequestReview: { owner: 'o', repo: 'r', pullNumber: 4, event: 'APPROVE' },
  mergePullRequest: { owner: 'o', repo: 'r', pullNumber: 4 },
  getPullRequestFiles: { owner: 'o', repo: 'r', pullNumber: 4 },
  getPullRequestStatus: { owner: 'o', repo: 'r', pullNumber: 4 },
  updatePullRequestBranch: { owner: 'o', repo: 'r', pullNumber: 4 },
  getPullRequestComments: { owner: 'o', repo: 'r', pullNumber: 4 },
  getPullRequestReviews: { owner: 'o', repo: 'r', pullNumber: 4 },
};

const byClass = (cls: string) => Object.entries(rules.GITHUB_TOOL_ACCESS).filter(([, c]) => c === cls).map(([n]) => n);

describe('tool classification', () => {
  it('every registered tool is classified, and every classified tool is registered', () => {
    const registered = [...toolMap.keys()].sort();
    assert.deepEqual(registered.filter(n => !(n in rules.GITHUB_TOOL_ACCESS)), [], 'unclassified tools');
    assert.deepEqual(Object.keys(rules.GITHUB_TOOL_ACCESS).filter(n => !toolMap.has(n)), [], 'classified but not registered');
  });

  it('the annotation agrees with the class', () => {
    for (const name of byClass('read')) assert.equal(toolMap.get(name).annotations?.readOnlyHint, true, name);
    for (const name of byClass('write')) assert.equal(toolMap.get(name).annotations?.readOnlyHint, false, name);
  });

  it('every REST route belongs to a tool of the same class, and every GitHub tool has one', () => {
    for (const route of GITHUB_READ_ROUTES) assert.equal(rules.GITHUB_TOOL_ACCESS[route.tool], 'read', route.path);
    for (const route of GITHUB_WRITE_ROUTES) assert.equal(rules.GITHUB_TOOL_ACCESS[route.tool], 'write', route.path);
    const routed = new Set([...GITHUB_READ_ROUTES, ...GITHUB_WRITE_ROUTES].map(r => r.tool));
    assert.deepEqual([...byClass('read'), ...byClass('write')].filter(n => !routed.has(n)), []);
  });
});

describe('every tool under stored rules', () => {
  const realFetch = globalThis.fetch;
  let seen: string[] = [];
  before(() => {
    globalThis.fetch = (async (input: any, init: any) => {
      seen.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`);
      return json(404, { message: 'Not Found' });
    }) as typeof fetch;
  });
  afterEach(() => { seen = []; });
  after(() => { globalThis.fetch = realFetch; });

  async function sessionWith(accessRules: unknown) {
    const conn = await createMcpInstance(1, 'github', `GitHub ${Math.random()}`, EMPTY_GOOGLE, null, 'github',
      { access_token: 'tok', accessRules } as any, null);
    return { githubAccessToken: 'tok', githubInstanceId: conn.instanceId } as any;
  }
  const run = (name: string, session: any) => {
    const tool = toolMap.get(name);
    return tool.execute(tool.parameters.parse(ARGS[name]), { log, session });
  };

  it('has args for every GitHub tool', () => {
    for (const name of [...byClass('read'), ...byClass('write')]) assert.ok(ARGS[name], name);
  });

  for (const name of byClass('write')) {
    it(`read-only refuses ${name} before any request`, async () => {
      const session = await sessionWith({ readOnly: true });
      await assert.rejects(run(name, session), (e: any) => {
        denied('read-only')(e);
        assert.match(e.message, new RegExp(`GitHub is read-only for this connection, so "${name}" was refused`));
        return true;
      });
      assert.deepEqual(seen, []);
    });
  }

  for (const name of byClass('read')) {
    it(`read-only lets ${name} read`, async () => {
      const session = await sessionWith({ readOnly: true });
      await run(name, session).catch(() => {});
      assert.ok(seen.length > 0, `${name} reached GitHub`);
      assert.ok(seen.every(s => s.startsWith('GET ')), `${name} only read: ${seen.join(', ')}`);
    });
  }

  const namesRepo = (name: string) => 'owner' in ARGS[name];
  for (const name of [...byClass('read'), ...byClass('write')].filter(namesRepo)) {
    it(`a repository list refuses ${name} on an unlisted repository before any request`, async () => {
      const session = await sessionWith({ allowedRepos: ['acme/app'] });
      await assert.rejects(run(name, session), denied('not-allowed'));
      assert.deepEqual(seen, []);
    });
  }

  it('createRepository under a repository list is refused unless the new repository is listed', async () => {
    globalThis.fetch = (async (input: any, init: any) => {
      seen.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`);
      return json(200, { login: 'me' });
    }) as typeof fetch;
    await assert.rejects(run('createRepository', await sessionWith({ allowedRepos: ['acme/app'] })), /"me\/r"/);
    assert.deepEqual(seen, ['GET /user']);
  });

  it('a listed repository is served', async () => {
    globalThis.fetch = (async (input: any, init: any) => {
      seen.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`);
      return json(200, []);
    }) as typeof fetch;
    const tool = toolMap.get('listIssues');
    const out = await tool.execute(tool.parameters.parse({ owner: 'Acme', repo: 'APP' }), { log, session: await sessionWith({ allowedRepos: ['acme/app'] }) });
    assert.equal(typeof out, 'string');
    assert.deepEqual(seen, ['GET /repos/Acme/APP/issues']);
  });

  it('an unreadable rule store refuses, retryably, rather than running unrestricted', async () => {
    await assert.rejects(
      rules.loadGitHubPolicy({ githubInstanceId: 'x' } as any, async () => { throw new Error('db down'); }),
      (e: any) => {
        assert.equal(e.status, 503);
        assert.match(e.message, /db down.*refused rather than run unrestricted/);
        return true;
      },
    );
  });
});
