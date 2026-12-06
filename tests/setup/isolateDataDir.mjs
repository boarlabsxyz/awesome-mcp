// Preloaded into every `node --test` worker (see the `test` scripts in
// package.json). Each worker gets a private DATA_DIR, removed when it exits,
// and an empty INSTANCE_CONFIG inside it.
// A test file that needs a particular directory sets DATA_DIR itself; its code
// runs after this preload, so it wins.
//
// Without this, every such file shares ./data: the file-fallback stores
// (users, connections, catalog) of parallel test processes overwrite each
// other's JSON, a torn write leaves "Unexpected non-whitespace character after
// JSON", and unrelated suites fail. Tests also wrote into the developer's own
// data/ folder.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Only inside a test worker, never in the runner itself: workers inherit the
// runner's environment, so a dir set there would be shared again. A DATA_DIR
// inherited from the shell is overridden for the same reason: every worker
// would share it, and it may be the developer's real store.
if (process.env.NODE_TEST_CONTEXT) {
  const dir = mkdtempSync(join(tmpdir(), 'amcp-test-data-'));
  process.env.DATA_DIR = dir;
  // Likewise the instance config: a developer's ./instance.config.json, or an
  // inherited INSTANCE_CONFIG, would change the "default" settings every test
  // expects. An empty object, not a missing path: a named file that is
  // missing is a boot error (src/instanceSettings.ts).
  const config = join(dir, 'instance.config.json');
  writeFileSync(config, '{}');
  process.env.INSTANCE_CONFIG = config;
  const cleanup = () => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  };
  process.on('exit', cleanup);
  // `exit` handlers do not run when a signal kills the process, and watch
  // mode stops a running worker with SIGTERM. Clean up, then re-send the
  // signal: the listener is gone by then, so the default action terminates
  // the worker exactly as before.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      cleanup();
      process.kill(process.pid, signal);
    });
  }
}
