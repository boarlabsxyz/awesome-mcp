// A small Drive tree behind a fake drive_v3.Drive, shared by the access-rules
// tests of the Drive, Sheets and Slides connectors. Every mutating method
// records its call in `writes`, so a test can prove a refused call reached
// nothing upstream.
//
//   ROOT_ID (My Drive root, also answers to 'root')
//   ├── ALLOWED_FOLDER
//   │   ├── IN_ALLOWED            (a Google Sheet)
//   │   ├── DECK_IN_ALLOWED       (a Google Slides deck)
//   │   └── BLOCKED_FOLDER
//   │       └── IN_BLOCKED
//   ├── OUTSIDE_FOLDER
//   │   └── OUTSIDE               (a Google Sheet)
//   └── TEXT_IN_ALLOWED lives in ALLOWED_FOLDER too (text/plain)
//   SHARED_DRIVE (a shared drive) └── IN_SHARED_DRIVE
//   GHOST: Drive answers 404 for it (a file Drive cannot see).

export const ROOT_ID = 'ROOTxxxxxxxxxx';
export const ALLOWED_FOLDER = 'ALLOWEDfolder01';
export const BLOCKED_FOLDER = 'BLOCKEDfolder01';
export const OUTSIDE_FOLDER = 'OUTSIDEfolder01';
export const IN_ALLOWED = 'inAllowedFile01';
export const DECK_IN_ALLOWED = 'deckInAllowed01';
export const TEXT_IN_ALLOWED = 'textInAllowed01';
export const IN_BLOCKED = 'inBlockedFile01';
export const OUTSIDE = 'outsideFile0001';
export const SHARED_DRIVE = 'SHAREDdrive0001';
export const IN_SHARED_DRIVE = 'inSharedDrive01';
export const GHOST = 'ghostFile000001';

const SHEET = 'application/vnd.google-apps.spreadsheet';
const DECK = 'application/vnd.google-apps.presentation';
const FOLDER = 'application/vnd.google-apps.folder';

interface Node { id: string; name: string; parents: string[]; driveId?: string; mimeType: string }

export const TREE: Record<string, Node> = {
  [ROOT_ID]: { id: ROOT_ID, name: 'My Drive', parents: [], mimeType: FOLDER },
  [ALLOWED_FOLDER]: { id: ALLOWED_FOLDER, name: 'Allowed', parents: [ROOT_ID], mimeType: FOLDER },
  [BLOCKED_FOLDER]: { id: BLOCKED_FOLDER, name: 'Blocked', parents: [ALLOWED_FOLDER], mimeType: FOLDER },
  [OUTSIDE_FOLDER]: { id: OUTSIDE_FOLDER, name: 'Outside', parents: [ROOT_ID], mimeType: FOLDER },
  [IN_ALLOWED]: { id: IN_ALLOWED, name: 'Budget', parents: [ALLOWED_FOLDER], mimeType: SHEET },
  [DECK_IN_ALLOWED]: { id: DECK_IN_ALLOWED, name: 'Deck', parents: [ALLOWED_FOLDER], mimeType: DECK },
  [TEXT_IN_ALLOWED]: { id: TEXT_IN_ALLOWED, name: 'notes.txt', parents: [ALLOWED_FOLDER], mimeType: 'text/plain' },
  [IN_BLOCKED]: { id: IN_BLOCKED, name: 'Salaries', parents: [BLOCKED_FOLDER], mimeType: SHEET },
  [OUTSIDE]: { id: OUTSIDE, name: 'Elsewhere', parents: [OUTSIDE_FOLDER], mimeType: SHEET },
  [IN_SHARED_DRIVE]: { id: IN_SHARED_DRIVE, name: 'Team plan', parents: [SHARED_DRIVE], driveId: SHARED_DRIVE, mimeType: SHEET },
};

function notFound(id: string): Error {
  const e: any = new Error(`File not found: ${id}`);
  e.code = 404;
  return e;
}

export function node(id: string): Node {
  const key = id === 'root' ? ROOT_ID : id;
  const n = TREE[key];
  if (!n) throw notFound(id);
  return n;
}

/** The fake client. `listFiles` is what files.list answers; `changes` what changes.list answers. */
export function fakeDrive(opts: { listFiles?: string[]; changes?: any[]; drives?: any[] } = {}) {
  const writes: string[] = [];
  const record = (what: string, data: any) => async () => { writes.push(what); return { data }; };
  const drive: any = {
    files: {
      get: async (params: { fileId: string; alt?: string }) => {
        const n = node(params.fileId);
        if (params.alt === 'media') return { data: Buffer.from('hello').buffer };
        return { data: { ...n, driveId: n.driveId ?? null, webViewLink: `https://drive/${n.id}`, size: '5' } };
      },
      list: async () => ({ data: { files: (opts.listFiles ?? []).map((id) => ({ ...node(id), webViewLink: `https://drive/${id}` })) } }),
      create: record('files.create', { id: 'newFile00000001', name: 'New', webViewLink: 'https://drive/new', mimeType: 'text/plain' }),
      copy: record('files.copy', { id: 'copyFile0000001', name: 'Copy', webViewLink: 'https://drive/copy' }),
      update: record('files.update', { id: IN_ALLOWED, name: 'Renamed', trashed: true, webViewLink: 'https://drive/x' }),
      delete: record('files.delete', {}),
      export: async () => ({ data: Buffer.from('%PDF').buffer }),
    },
    permissions: {
      create: record('permissions.create', { id: 'perm1', role: 'reader', type: 'anyone' }),
      list: async () => ({ data: { permissions: [{ id: 'p', type: 'user', role: 'owner', emailAddress: 'me@example.com' }] } }),
    },
    comments: { list: async () => ({ data: { comments: [] } }) },
    drives: {
      list: async () => ({ data: { drives: opts.drives ?? [] } }),
    },
    changes: {
      getStartPageToken: async () => ({ data: { startPageToken: '1' } }),
      list: async () => ({ data: { changes: opts.changes ?? [], newStartPageToken: '2' } }),
    },
    about: { get: async () => ({ data: { importFormats: { 'text/csv': [SHEET] } } }) },
  };
  return { drive, writes };
}

export const noopLog = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
