const fs = require('fs');
const path = require('path');

const db = require('./db');

// ---------------------------------------------------------------
// Durable database snapshots on Vercel
// ---------------------------------------------------------------
// Vercel functions get a fresh, empty writable filesystem per instance, so a
// plain SQLite file in /tmp disappears whenever the platform recycles an
// instance. That is what made accounts and orders vanish between requests.
//
// This module keeps the authoritative copy in a private Vercel Blob store:
//   * cold start  -> download the latest snapshot to DB_PATH before SQLite opens
//   * every write -> checkpoint the WAL, then upload a fresh snapshot
//
// Locally (or on any host with a persistent disk) it does nothing except run
// the normal auto-seed once.
// ---------------------------------------------------------------

const TOKEN = process.env.BLOB_READ_WRITE_TOKEN;
const BLOB_PATH = process.env.DB_BLOB_PATH || 'db/devamart.db';
const ENABLED = Boolean(process.env.VERCEL && TOKEN);
const DB_PATH = db.DB_PATH;

let booted = null;
let pushTimer = null;
let pushWaiters = [];
let pushChain = Promise.resolve();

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

async function restore() {
  const { get } = require('@vercel/blob');
  const found = await get(BLOB_PATH, { access: 'private', token: TOKEN, useCache: false });
  if (!found || found.statusCode !== 200 || !found.stream) return false;
  const size = Number(found.blob && found.blob.size) || 0;
  if (size && (size < 512 || size > 64 * 1024 * 1024)) return false;

  const tmp = `${DB_PATH}.restore`;
  const body = Buffer.from(await new Response(found.stream).arrayBuffer());
  if (body.length < 512 || !body.subarray(0, 15).equals(Buffer.from('SQLite format 3'))) return false;
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, DB_PATH);
  return true;
}

// Restores the latest snapshot (if any) and seeds a brand-new database.
// Safe to call on every request: the work happens once per instance.
function bootstrap() {
  if (booted) return booted;
  booted = (async () => {
    if (ENABLED && !fs.existsSync(DB_PATH)) {
      try {
        const ok = await restore();
        if (ok) console.log('[db] restored snapshot from Blob:', DB_PATH);
      } catch (e) {
        console.error('[db] snapshot restore failed:', e.message);
      }
    }
    try {
      require('./seed').autoSeedIfEmpty();
    } catch (e) {
      console.error('[db] auto-seed failed:', e.message);
    }
    return 'ready';
  })();
  return booted;
}

async function uploadNow() {
  await bootstrap();
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) { /* readers busy */ }

  const tmp = `${DB_PATH}.upload`;
  fs.copyFileSync(DB_PATH, tmp);
  const body = fs.readFileSync(tmp);
  try {
    if (body.length < 512 || !sqliteHeaderOk(tmp)) return;
    const { put } = require('@vercel/blob');
    await put(BLOB_PATH, body, {
      access: 'private',
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: 'application/vnd.sqlite3',
      cacheControlMaxAge: 60,
      token: TOKEN,
    });
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  }
}

// Collapses a burst of writes into one upload. The returned promise resolves
// after the snapshot is safely stored, so callers can keep the function alive
// with waitUntil().
function schedulePush() {
  if (!ENABLED) return Promise.resolve();
  return new Promise((resolve) => {
    pushWaiters.push(resolve);
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      const waiters = pushWaiters;
      pushWaiters = [];
      pushChain = pushChain
        .then(uploadNow)
        .catch((e) => console.error('[db] snapshot upload failed:', e.message))
        .then(() => waiters.forEach((fn) => fn()));
    }, 350);
  });
}

module.exports = { bootstrap, schedulePush, ENABLED, BLOB_PATH, DB_PATH, uploadNow };
