import assert from 'node:assert/strict';
import { describe, it, afterEach } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  getSettingEntry,
  getSetting,
  setSetting,
  assertInstanceConfig,
  InstanceConfigError,
  CACHE_TTL_MS,
  __resetInstanceSettingsForTests,
  __setClockForTests,
  __pauseNextReadForTests,
} from '../instanceSettings.js';

// No DATABASE_URL in tests: the file backend, in this worker's private DATA_DIR.
const savedConfig = process.env.INSTANCE_CONFIG;
afterEach(() => {
  __resetInstanceSettingsForTests();
  if (savedConfig === undefined) delete process.env.INSTANCE_CONFIG;
  else process.env.INSTANCE_CONFIG = savedConfig;
});

function writeConfig(content: unknown): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'instance-config-')), 'instance.config.json');
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  process.env.INSTANCE_CONFIG = file;
  return file;
}

describe('instance settings', () => {
  it('falls back to the built-in default', async () => {
    assert.deepEqual(await getSettingEntry('signup'), { value: { mode: 'open', domains: [] }, source: 'default' });
    assert.deepEqual(await getSetting('mcps'), { disabled: [] });
  });

  it('takes a starting value from the config file', async () => {
    writeConfig({ signup: { mode: 'domains', domains: ['@Corp.Test'] } });
    const entry = await getSettingEntry('signup');
    assert.equal(entry.source, 'config file');
    assert.deepEqual(entry.value, { mode: 'domains', domains: ['corp.test'] });
  });

  it('prefers an admin change over the config file, and records who made it', async () => {
    writeConfig({ signup: { mode: 'domains', domains: ['corp.test'] } });
    const r = await setSetting('signup', { mode: 'open', domains: [] }, 'boss@corp.test');
    assert.ok(r.ok);
    const entry = await getSettingEntry('signup');
    assert.equal(entry.source, 'admin');
    assert.equal(entry.value.mode, 'open');
    assert.equal(entry.updatedBy, 'boss@corp.test');
    assert.ok(entry.updatedAt);
  });

  it('keeps an admin change across a restart (no seeding)', async () => {
    await setSetting('signup', { mode: 'domains', domains: ['corp.test'] }, 'boss@corp.test');
    // A restart: the cache and config are dropped, the stored row stays.
    const file = path.join(process.env.DATA_DIR || './data', 'instance-settings.json');
    const saved = fs.readFileSync(file, 'utf8');
    __resetInstanceSettingsForTests();
    fs.writeFileSync(file, saved);
    assertInstanceConfig();
    assert.deepEqual((await getSettingEntry('signup')).value, { mode: 'domains', domains: ['corp.test'] });
  });

  it('normalises domains and refuses bad input', async () => {
    const ok = await setSetting('signup', { mode: 'domains', domains: [' @Corp.Test ', 'corp.test', ''] }, 'a@b.test');
    assert.ok(ok.ok && ok.entry.value.domains.length === 1 && ok.entry.value.domains[0] === 'corp.test');
    for (const bad of [
      { mode: 'domains', domains: [] },
      { mode: 'domains', domains: ['not a domain'] },
      { mode: 'invite', domains: [] },
      'open',
    ]) {
      const r = await setSetting('signup', bad, 'a@b.test');
      assert.equal(r.ok, false, JSON.stringify(bad));
    }
  });

  it('serves a cached value until the TTL passes', async () => {
    let t = 1_000_000;
    __setClockForTests(() => t);
    await setSetting('signup', { mode: 'domains', domains: ['corp.test'] }, 'a@b.test');
    assert.equal((await getSetting('signup')).mode, 'domains');
    // Another service changes the row behind this process's back.
    const file = path.join(process.env.DATA_DIR || './data', 'instance-settings.json');
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    rows.signup.value = { mode: 'open', domains: [] };
    fs.writeFileSync(file, JSON.stringify(rows));
    t += CACHE_TTL_MS - 1;
    assert.equal((await getSetting('signup')).mode, 'domains', 'still cached');
    t += 2;
    assert.equal((await getSetting('signup')).mode, 'open', 'reread after the TTL');
  });

  it('does not cache a read that a save overtook', async () => {
    let t = 1_000_000;
    __setClockForTests(() => t);
    await setSetting('signup', { mode: 'open', domains: [] }, 'a@b.test');
    t += CACHE_TTL_MS + 1; // the cached entry is stale: the next read goes to the store
    let release!: () => void;
    // A slow read: it has read the old row and resumes only after the save.
    __pauseNextReadForTests(() => new Promise<void>((r) => { release = r; }));
    const slow = getSettingEntry('signup');
    await setSetting('signup', { mode: 'domains', domains: ['corp.test'] }, 'a@b.test');
    release();
    assert.equal((await slow).value.mode, 'open', 'the slow read saw the old row');
    assert.equal((await getSetting('signup')).mode, 'domains', 'but did not cache it over the save');
  });

  it('refuses a settings file whose root is not an object, for reads and saves', async () => {
    const file = path.join(process.env.DATA_DIR || './data', 'instance-settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let t = 1_000_000;
    __setClockForTests(() => t);
    for (const root of ['[]', 'null', '42']) {
      fs.writeFileSync(file, root);
      t += CACHE_TTL_MS + 1;
      await assert.rejects(() => getSettingEntry('signup'), /must hold a JSON object/, root);
      await assert.rejects(() => setSetting('signup', { mode: 'open', domains: [] }, 'a@b.test'), /must hold a JSON object/, root);
      assert.equal(fs.readFileSync(file, 'utf8'), root, 'left as it was');
    }
  });

  it('ignores an invalid stored row rather than refusing everyone', async () => {
    const file = path.join(process.env.DATA_DIR || './data', 'instance-settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ signup: { value: { mode: 'nonsense' }, updatedAt: 'x', updatedBy: 'y' } }));
    assert.equal((await getSettingEntry('signup')).source, 'default');
  });

  describe('config file at boot', () => {
    it('accepts a missing default file', () => {
      delete process.env.INSTANCE_CONFIG;
      // The default path is ./instance.config.json: look in an empty directory,
      // not at whatever the developer has in the repo root.
      const cwd = process.cwd();
      process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'instance-cwd-')));
      try {
        assert.doesNotThrow(() => assertInstanceConfig());
      } finally {
        process.chdir(cwd);
      }
    });

    it('refuses a named file that is missing, invalid JSON, an unknown key or a bad value', () => {
      for (const content of ['{not json', { unknown: 1 }, { signup: { mode: 'domains', domains: [] } }, [1]]) {
        writeConfig(content);
        assert.throws(() => assertInstanceConfig(), InstanceConfigError, JSON.stringify(content));
      }
      process.env.INSTANCE_CONFIG = '/nonexistent/instance.config.json';
      assert.throws(() => assertInstanceConfig(), InstanceConfigError);
    });
  });
});
