const fs = require('fs');

const db = require('./db');

// ---------------------------------------------------------------
// Durable database snapshots on Vercel Blob
// ---------------------------------------------------------------
// Vercel functions get a fresh, empty writable filesystem per instance, so a
// plain SQLite file in /tmp disappears whenever the platform recycles an
// instance. That is what made accounts and orders vanish between requests.
//
// The authoritative copy lives in a private Vercel Blob store as an ordered
// chain of immutable snapshots:
//   db/devamart-000001.db, db/devamart-000002.db, ...
// Every snapshot carries its own revision inside the database (`__persist`), so
// instances can tell which copy is newer even when Blob timestamps are only
// accurate to the second.
//
//   * cold start   -> install the newest snapshot before SQLite opens
//   * fresh check  -> list the chain cheaply and adopt a newer revision
//   * every write  -> take a Blob lease, adopt the newest snapshot, apply the
//                     change, then publish revision N+1 before responding
//
// Locally (or on any host with a persistent disk) it does nothing except run
// the normal auto-seed once.
// ---------------------------------------------------------------

const TOKEN = process.env.BLOB_READ_WRITE_TOKEN;
const ENABLED = Boolean(process.env.VERCEL && TOKEN);
const DB_PATH = db.DB_PATH;

// Snapshot chain and the legacy single-file snapshot kept for migration.
const PREFIX = process.env.DB_BLOB_PREFIX || 'db/devamart';
const LEGACY_PATH = process.env.DB_BLOB_PATH || 'db/devamart.db';
const LOCK_PATH = `${PREFIX}.lock`;
const KEEP_SNAPSHOTS = 8;
const FRESH_DEBOUNCE_MS = 1000;
const LOCK_TTL_MS = 20000;

let booted = null;
let pushChain = Promise.resolve();
let localRev = 0;
let lastFreshCheck = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function snapPath(rev) {
  return `${PREFIX}-${String(rev).padStart(6, '0')}.db`;
}

function revFromPath(pathname) {
  const m = /-(\d{6,})\.db$/.exec(String(pathname || ''));
  return m ? Number(m[1]) : 0;
}

function sqliteHeaderOk(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(16);
    fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    return buf.toString('utf8', 0, 15) === 'SQLite format 3';
  } catch (e) {
    return false;
  }
}

async function fetchBlob(pathname) {
  const { get } = require('@vercel/blob');
  const found = await get(pathname, { access: 'private', token: TOKEN, useCache: false });
  if (!found || found.statusCode !== 200 || !found.stream) return null;
  const size = Number(found.blob && found.blob.size) || 0;
  if (size && (size < 512 || size > 64 * 1024 * 1024)) return null;
  const body = Buffer.from(await new Response(found.stream).arrayBuffer());
  if (body.length < 512 || !body.subarray(0, 15).equals(Buffer.from('SQLite format 3'))) return null;
  return { body, size: body.length };
}

async function latestRemoteRev() {
  // Use list() to find the highest existing revision (covers fresh instances
  // after old snapshots were pruned), then HEAD-walk forward so a just-published
  // revision that hasn't appeared in list() yet is still seen.
  const { head, list } = require('@vercel/blob');
  let rev = localRev;
  try {
    const { blobs } = await list({ prefix: `${PREFIX}-`, token: TOKEN, limit: 1000 });
    for (const blob of blobs) rev = Math.max(rev, revFromPath(blob.pathname));
  } catch (e) {
    // Fall back to the local revision; the HEAD walk below may still advance it.
  }
  for (let i = 0; i < 20; i++) {
    try {
      await head(snapPath(rev + 1), { token: TOKEN });
      rev += 1;
    } catch (e) {
      break;
    }
  }
  return rev;
}

// Replace the local database file with the snapshot for `rev`.
async function installSnapshot(rev) {
  if (!ENABLED || !rev) return false;
  const snap = await fetchBlob(snapPath(rev));
  if (!snap) return false;
  // A local write may have advanced the revision while we downloaded.
  if (rev <= localRev) return false;

  const tmp = `${DB_PATH}.next`;
  fs.writeFileSync(tmp, snap.body);
  if (db.isOpen()) db.reset();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB_PATH + suffix); } catch (e) { /* absent */ }
  }
  fs.renameSync(tmp, DB_PATH);
  localRev = rev;
  return true;
}

// The revision is stored inside the database so a downloaded copy keeps it.
function ensureRevTable() {
  db.exec('CREATE TABLE IF NOT EXISTS __persist (id INTEGER PRIMARY KEY CHECK (id = 1), rev INTEGER NOT NULL)');
  const row = db.prepare('SELECT rev FROM __persist WHERE id = 1').get();
  const stored = Number(row && row.rev) || 0;
  if (!row) db.prepare('INSERT INTO __persist (id, rev) VALUES (1, ?)').run(localRev);
  else if (stored > localRev) localRev = stored;
  else if (stored < localRev) db.prepare('UPDATE __persist SET rev = ? WHERE id = 1').run(localRev);
}

// Restores the newest snapshot (or migrates the old single-file snapshot) and
// seeds a brand-new database. Safe to call on every request: once per instance.
function bootstrap() {
  if (booted) return booted;
  booted = (async () => {
    if (ENABLED) {
      try {
        let remote = await latestRemoteRev();
        if (!remote) {
          // One-time migration from the earlier single-file layout.
          const legacy = await fetchBlob(LEGACY_PATH);
          if (legacy) {
            try {
              const { put } = require('@vercel/blob');
              await put(snapPath(1), legacy.body, {
                access: 'private', addRandomSuffix: false, allowOverwrite: false,
                contentType: 'application/vnd.sqlite3', token: TOKEN,
              });
              remote = 1;
            } catch (e) {
              // Another cold instance migrated first; use whatever they wrote.
              remote = await latestRemoteRev();
            }
          }
        }
        if (remote > 0) {
          const ok = await installSnapshot(remote);
          if (ok) console.log('[db] restored snapshot revision', remote);
        }
      } catch (e) {
        console.error('[db] snapshot restore failed:', e.message);
      }
    }

    try {
      require('./seed').autoSeedIfEmpty();
    } catch (e) {
      console.error('[db] auto-seed failed:', e.message);
    }

    if (ENABLED) {
      try { ensureRevTable(); } catch (e) { console.error('[db] revision init failed:', e.message); }
    }
    return 'ready';
  })();
  return booted;
}

// Adopt a newer snapshot. Used by reads (debounced) and, under the lease, by
// every mutating request so nobody ever writes on top of a stale copy.
async function refreshFromBlob() {
  if (!ENABLED) return false;
  try {
    const remote = await latestRemoteRev();
    if (remote <= localRev) return false;
    const ok = await installSnapshot(remote);
    if (ok) console.log('[db] adopted snapshot revision', remote);
    return ok;
  } catch (e) {
    console.error('[db] snapshot refresh failed:', e.message);
    return false;
  }
}

async function ensureFresh(force = false) {
  if (!ENABLED) return false;
  const now = Date.now();
  if (!force && now - lastFreshCheck < FRESH_DEBOUNCE_MS) return false;
  lastFreshCheck = now;
  try {
    const remote = await latestRemoteRev();
    if (remote <= localRev) return false;
    return await refreshFromBlob();
  } catch (e) {
    // Transient Blob error: keep serving the local copy.
    return false;
  }
}

// ---------------------------------------------------------------------------
// Cross-instance write lease. Blob creation is atomic when overwriting is
// disabled, so the first writer to create the lock file owns the lease.
// ---------------------------------------------------------------------------
async function acquireLock() {
  if (!ENABLED) return true;
  const { put, head, del } = require('@vercel/blob');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      await put(LOCK_PATH, String(Date.now()), {
        access: 'private', addRandomSuffix: false, allowOverwrite: false,
        contentType: 'text/plain', token: TOKEN,
      });
      return true;
    } catch (e) {
      try {
        const meta = await head(LOCK_PATH, { token: TOKEN });
        if (Date.now() - new Date(meta.uploadedAt).getTime() > LOCK_TTL_MS) {
          await del(LOCK_PATH, { token: TOKEN });
          continue;
        }
      } catch (err) { /* lock vanished, retry */ }
      await sleep(120 + Math.floor(Math.random() * 180));
    }
  }
  console.error('[db] write lease timeout; continuing without it');
  return false;
}

async function releaseLock() {
  if (!ENABLED) return;
  try {
    const { del } = require('@vercel/blob');
    await del(LOCK_PATH, { token: TOKEN });
  } catch (e) { /* already gone */ }
}

async function pruneSnapshots(latest) {
  try {
    const { list, del } = require('@vercel/blob');
    const { blobs } = await list({ prefix: `${PREFIX}-`, token: TOKEN, limit: 1000 });
    const stale = blobs
      .filter((b) => {
        const rev = revFromPath(b.pathname);
        return rev > 0 && rev <= latest - KEEP_SNAPSHOTS;
      })
      .map((b) => b.url);
    if (stale.length) await del(stale, { token: TOKEN });
  } catch (e) { /* housekeeping only */ }
}

// Publish the current database as the next immutable revision.
async function uploadNow() {
  if (!ENABLED) return;
  await bootstrap();
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) { /* readers busy */ }

  ensureRevTable();
  const rev = localRev + 1;
  db.prepare('UPDATE __persist SET rev = ? WHERE id = 1').run(rev);
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) { /* readers busy */ }

  const tmp = `${DB_PATH}.upload`;
  fs.copyFileSync(DB_PATH, tmp);
  const body = fs.readFileSync(tmp);
  try {
    if (body.length < 512 || !sqliteHeaderOk(tmp)) return;
    const { put } = require('@vercel/blob');
    // Overwriting is disabled: a revision can never clobber another one.
    await put(snapPath(rev), body, {
      access: 'private', addRandomSuffix: false, allowOverwrite: false,
      contentType: 'application/vnd.sqlite3', cacheControlMaxAge: 60, token: TOKEN,
    });
    localRev = rev;
    await pruneSnapshots(rev);
  } catch (e) {
    // Roll the local counter back so the next attempt reuses this revision.
    try { db.prepare('UPDATE __persist SET rev = ? WHERE id = 1').run(localRev); } catch (err) { /* ignore */ }
    // A timed-out PUT may still have landed. Under the lease that revision is ours.
    try {
      const { head } = require('@vercel/blob');
      await head(snapPath(rev), { token: TOKEN });
      localRev = rev;
      return;
    } catch (err) { /* genuinely not stored */ }
    throw e;
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  }
}

// Serialised publish for mutating requests. The response is held until the
// snapshot lands, so the next request (from any instance) always sees it.
// Failures are propagated: callers must not report success for an unsaved write.
function pushNow() {
  if (!ENABLED) return Promise.resolve();
  const run = pushChain.catch(() => {}).then(uploadNow);
  pushChain = run.catch(() => {});
  return run;
}

// Legacy debounced helper kept for callers that do not hold a lease.
function schedulePush() {
  if (!ENABLED) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pushNow().then(resolve, resolve);
    }, 350);
    timer.unref && timer.unref();
  });
}

module.exports = {
  bootstrap, schedulePush, pushNow, ensureFresh, refreshFromBlob,
  acquireLock, releaseLock,
  ENABLED, BLOB_PATH: LEGACY_PATH, DB_PATH, uploadNow,
};
