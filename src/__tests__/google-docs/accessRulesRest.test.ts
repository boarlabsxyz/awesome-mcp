// Google Docs access rules on the REST plane: every /api/v1/docs endpoint in the
// catalog runs the same checks as its MCP tool, with the rules read from the
// connection the bearer resolves to (the real file store, no seam).
import assert from 'node:assert/strict';
import { describe, it, before, beforeEach, mock } from 'node:test';
import request from 'supertest';

if (!process.env.GOOGLE_CREDENTIALS) {
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({
    web: {
      client_id: 'test-client-id.apps.googleusercontent.com',
      client_secret: 'test-client-secret',
      redirect_uris: ['http://localhost:8080/auth/callback'],
    },
  });
}

const { createWebOnlyApp } = await import('../../website/webServer.js');
const { createOrUpdateUser, getUserByGoogleId } = await import('../../userStore.js');
const { createMcpInstance, patchMcpInstanceProviderTokens } = await import('../../mcpConnectionStore.js');
const { createUserSessionFromConnection } = await import('../../userSession.js');
const { REST_CATALOG } = await import('../../restCatalog.js');
const { __clearDriveScopeCache } = await import('../../accessRules/driveScope.js');

const USER_ID = 8911;
const ALLOWED = 'ALLOWED_FOLDER_1';
const TREE: Record<string, { name: string; parents: string[] }> = {
  root: { name: 'My Drive', parents: [] },
  [ALLOWED]: { name: 'Clients', parents: ['root'] },
  OTHER_FOLDER_00: { name: 'Personal', parents: ['root'] },
  'doc-in': { name: 'Q3 plan', parents: [ALLOWED] },
  'doc-salary': { name: 'Salary review 2026', parents: [ALLOWED] },
  'doc-out': { name: 'Team notes', parents: ['OTHER_FOLDER_00'] },
};

function mkDrive() {
  return {
    files: {
      get: mock.fn(async ({ fileId }: { fileId: string }) => {
        const node = TREE[fileId];
        if (!node) { const e: any = new Error('not found'); e.code = 404; throw e; }
        return { data: { id: fileId, name: node.name, parents: node.parents, driveId: null } };
      }),
      list: mock.fn(async () => ({
        data: { files: ['doc-in', 'doc-salary', 'doc-out'].map(id => ({ id, name: TREE[id].name })), nextPageToken: 'next-1' },
      })),
      create: mock.fn(async () => ({ data: { id: 'new-1', name: 'New', webViewLink: 'https://docs/new-1' } })),
    },
  };
}
function mkDocs() {
  return {
    documents: {
      get: mock.fn(async ({ documentId }: { documentId: string }) => ({
        data: { documentId, title: TREE[documentId]?.name, body: { content: [] }, tabs: [], comments: [], suggestions: [] },
      })),
      batchUpdate: mock.fn(async () => ({ data: { replies: [{}] } })),
    },
  };
}

describe('Docs access rules on the REST plane', () => {
  const app = createWebOnlyApp();
  let bearer: string;
  let instanceId: string;
  let drive: ReturnType<typeof mkDrive>;
  let docs: ReturnType<typeof mkDocs>;
  let sessionObj: any;

  const setRules = (rules: Record<string, unknown> | undefined) =>
    patchMcpInstanceProviderTokens(instanceId, { accessRules: rules });
  const auth = () => ({ Authorization: `Bearer ${bearer}` });
  const googleCalls = () =>
    drive.files.get.mock.callCount() + drive.files.list.mock.callCount() + drive.files.create.mock.callCount()
    + docs.documents.get.mock.callCount() + docs.documents.batchUpdate.mock.callCount();

  before(async () => {
    const created = await createOrUpdateUser(
      { email: 'docs-rules-rest@example.com', googleId: 'google-docs-rules-rest', name: 'Docs Rules' },
      { access_token: 'a', refresh_token: 'r', scope: 'email', token_type: 'Bearer', expiry_date: Date.now() + 3600_000 },
    );
    bearer = created.apiKey;
    const user = await getUserByGoogleId('google-docs-rules-rest');
    if (user) (user as any).id = USER_ID;
    const conn = await createMcpInstance(
      USER_ID, 'google-docs', 'Docs', { access_token: 'x', refresh_token: 'y', scope: '', token_type: 'Bearer', expiry_date: Date.now() + 3600_000 }, null,
    );
    instanceId = conn.instanceId;
    // createServiceAuth builds this connection's session through
    // createUserSessionFromConnection, which caches it by apiKey + instance id;
    // building it here first hands the routes the same object, whose Google
    // clients are then swapped for fakes.
    sessionObj = createUserSessionFromConnection({ ...created, id: USER_ID } as any, conn, 'cid', 'secret');
  });

  beforeEach(() => {
    drive = mkDrive();
    docs = mkDocs();
    sessionObj.googleDrive = drive;
    sessionObj.googleDocs = docs;
    __clearDriveScopeCache();
  });

  const docsEntries = REST_CATALOG.filter(e => e.service === 'docs' && e.status === 'live');
  const concretePath = (path: string, documentId: string) =>
    path.replace('{documentId}', documentId).replace(/\{[A-Za-z]+\}/g, 'x1').replace(/\?.*$/, '');

  it('read-only refuses every Docs POST endpoint with 403 before any Google call', async () => {
    await setRules({ readOnly: true });
    const posts = docsEntries.filter(e => e.method === 'POST');
    assert.ok(posts.length >= 28, `only ${posts.length} POST endpoints`);
    for (const e of posts) {
      const res = await request(app).post(concretePath(e.path, 'doc-in')).set(auth()).send({});
      assert.equal(res.status, 403, `${e.path}: ${res.status} ${JSON.stringify(res.body)}`);
      assert.equal(res.body.reason, 'read-only', e.path);
      assert.match(res.body.error, new RegExp(`"${e.mcpToolName}" was refused`), e.path);
    }
    assert.equal(googleCalls(), 0);
  });

  it('refuses every per-document GET endpoint for a document outside the allowed folders', async () => {
    await setRules({ allowedFolders: [ALLOWED] });
    const gets = docsEntries.filter(e => e.method === 'GET' && e.path.includes('{documentId}'));
    assert.ok(gets.length >= 6);
    for (const e of gets) {
      const res = await request(app).get(concretePath(e.path, 'doc-out')).set(auth());
      assert.equal(res.status, 403, `${e.path}: ${res.status} ${JSON.stringify(res.body)}`);
      assert.equal(res.body.reason, 'not-allowed', e.path);
    }
    const legacy = await request(app).post('/api/v1/docs/read').set(auth()).send({ documentId: 'doc-out' });
    assert.equal(legacy.status, 403);
    assert.equal(docs.documents.get.mock.callCount(), 0, 'no document was read');
  });

  it('serves a document inside the allowed folders', async () => {
    await setRules({ allowedFolders: [ALLOWED], hiddenTitles: ['salary'] });
    const res = await request(app).get('/api/v1/docs/doc-in/structure').set(auth());
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  it('refuses a hidden-title document on reads and writes', async () => {
    await setRules({ hiddenTitles: ['SALARY'] });
    const read = await request(app).get('/api/v1/docs/doc-salary').set(auth());
    assert.equal(read.status, 403);
    assert.equal(read.body.reason, 'hidden');
    const write = await request(app).post('/api/v1/docs/doc-salary/text').set(auth()).send({ textToInsert: 'x', index: 1 });
    assert.equal(write.status, 403);
    assert.equal(write.body.reason, 'hidden');
    assert.equal(docs.documents.batchUpdate.mock.callCount(), 0);
  });

  it('refuses a write to an out-of-scope document after validating the body', async () => {
    await setRules({ allowedFolders: [ALLOWED] });
    const bad = await request(app).post('/api/v1/docs/doc-out/text').set(auth()).send({});
    assert.equal(bad.status, 400, 'an invalid body is still a 400');
    const res = await request(app).post('/api/v1/docs/doc-out/text').set(auth()).send({ textToInsert: 'x', index: 1 });
    assert.equal(res.status, 403);
    assert.equal(res.body.reason, 'not-allowed');
    assert.equal(docs.documents.batchUpdate.mock.callCount(), 0);
  });

  it('creates through REST only inside an allowed folder', async () => {
    await setRules({ allowedFolders: [ALLOWED] });
    const res = await request(app).post('/api/v1/docs/import').set(auth()).send({ title: 'New', content: 'c' });
    assert.equal(res.status, 403);
    const ok = await request(app).post('/api/v1/docs/import').set(auth()).send({ title: 'New', content: 'c', parentFolderId: ALLOWED });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(drive.files.create.mock.callCount(), 1);
  });

  it('filters list, search and recent and reports hiddenByRules', async () => {
    await setRules({ allowedFolders: [ALLOWED], hiddenTitles: ['salary'] });
    for (const path of ['/api/v1/docs', '/api/v1/docs?q=plan', '/api/v1/docs/recent']) {
      const res = await request(app).get(path).set(auth());
      assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.body)}`);
      assert.deepEqual(res.body.files.map((f: any) => f.id), ['doc-in'], path);
      assert.equal(res.body.hiddenByRules, 2, path);
    }
  });

  it('reports hiddenByRules: 0 on an unrestricted connection', async () => {
    await setRules(undefined);
    const res = await request(app).get('/api/v1/docs').set(auth());
    assert.equal(res.status, 200);
    assert.equal(res.body.files.length, 3);
    assert.equal(res.body.hiddenByRules, 0);
  });
});
