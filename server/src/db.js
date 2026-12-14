const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

// Serverless (Vercel) has a read-only project filesystem: only /tmp is writable.
function resolveDbPath() {
  if (process.env.DB_PATH) return process.env.DB_PATH;
  if (process.env.VERCEL) return path.join('/tmp', 'devamart.db');
  return path.join(__dirname, '..', 'data', 'devamart.db');
}

const DB_PATH = resolveDbPath();
let db = null;

// The connection is opened lazily so a serverless cold start can restore the
// latest backup from Vercel Blob first (see persist.js). Every route calls
// db.prepare() inside a request handler, so the proxy always sees the restored
// file — there are no module-level prepared statements to go stale.
function open() {
  if (db) return db;

  try {
    const dir = path.dirname(DB_PATH);
    if (DB_PATH !== ':memory:' && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    // Read-only filesystem (serverless) — the DB itself lives in /tmp.
  }

  const conn = new Database(DB_PATH);
  conn.pragma('journal_mode = WAL');
  conn.pragma('foreign_keys = ON');

  conn.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT,
  email TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  city TEXT,
  last_login_at TEXT,
  last_login_ip TEXT,
  login_count INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  icon TEXT DEFAULT '🪔',
  description TEXT DEFAULT '',
  active INTEGER DEFAULT 1
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sku TEXT,
  name TEXT NOT NULL,
  category_id INTEGER,
  description TEXT DEFAULT '',
  price REAL NOT NULL,
  mrp REAL,
  image TEXT DEFAULT '',
  images TEXT DEFAULT '[]',
  stock INTEGER DEFAULT 100,
  available INTEGER DEFAULT 1,
  coming_soon INTEGER DEFAULT 0,
  active INTEGER DEFAULT 1,
  featured INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (category_id) REFERENCES categories(id)
);

CREATE TABLE IF NOT EXISTS cart_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  qty INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, product_id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (product_id) REFERENCES products(id)
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no TEXT UNIQUE NOT NULL,
  user_id INTEGER NOT NULL,
  items TEXT NOT NULL,
  subtotal REAL NOT NULL,
  shipping REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL,
  address TEXT NOT NULL,
  payment_method TEXT NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'pending',
  status TEXT NOT NULL DEFAULT 'placed',
  note TEXT DEFAULT '',
  placed_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  method TEXT NOT NULL,
  gateway TEXT DEFAULT 'devamart',
  tx_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT,
  FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE TABLE IF NOT EXISTS payment_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT UNIQUE NOT NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS contact_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  message TEXT NOT NULL,
  is_read INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS banners (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  subtitle TEXT DEFAULT '',
  image_url TEXT NOT NULL,
  link TEXT DEFAULT '',
  pos TEXT DEFAULT 'center',
  active INTEGER DEFAULT 1,
  sort INTEGER DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS login_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT,
  role TEXT DEFAULT 'user',
  ip TEXT,
  user_agent TEXT,
  success INTEGER DEFAULT 0,
  portal TEXT DEFAULT 'user',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chatbot_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  sender TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Saved delivery addresses (checkout "Save Address")
CREATE TABLE IF NOT EXISTS addresses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  label TEXT DEFAULT 'Home',
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  line TEXT NOT NULL,
  line2 TEXT DEFAULT '',
  city TEXT NOT NULL,
  state TEXT NOT NULL,
  pincode TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (user_id) REFERENCES users(id)
);

-- Revenue figures locked per calendar day (Asia/Kolkata) so refreshing the
-- admin dashboard does not change the numbers. A new day starts a new row.
CREATE TABLE IF NOT EXISTS daily_totals (
  day TEXT PRIMARY KEY,
  revenue_today REAL DEFAULT 0,
  revenue_month REAL DEFAULT 0,
  total_revenue REAL DEFAULT 0,
  total_sales REAL DEFAULT 0,
  cod_outstanding REAL DEFAULT 0,
  today_orders INTEGER DEFAULT 0,
  month_orders INTEGER DEFAULT 0,
  computed_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

  // Lightweight migration: kit checklist + instructions for older databases
  const productCols = conn.prepare('PRAGMA table_info(products)').all().map((c) => c.name);
  if (!productCols.includes('checklist')) conn.exec("ALTER TABLE products ADD COLUMN checklist TEXT DEFAULT '[]'");
  if (!productCols.includes('instructions')) conn.exec("ALTER TABLE products ADD COLUMN instructions TEXT DEFAULT '[]'");
  if (!productCols.includes('images')) conn.exec("ALTER TABLE products ADD COLUMN images TEXT DEFAULT '[]'");
  if (!productCols.includes('available')) conn.exec('ALTER TABLE products ADD COLUMN available INTEGER DEFAULT 1');
  if (!productCols.includes('coming_soon')) conn.exec('ALTER TABLE products ADD COLUMN coming_soon INTEGER DEFAULT 0');
  if (!productCols.includes('availability_changed_at')) conn.exec('ALTER TABLE products ADD COLUMN availability_changed_at TEXT');
  if (!productCols.includes('price_paise')) conn.exec('ALTER TABLE products ADD COLUMN price_paise INTEGER');
  if (!productCols.includes('mrp_paise')) conn.exec('ALTER TABLE products ADD COLUMN mrp_paise INTEGER');
  conn.exec("UPDATE products SET price_paise = CAST(ROUND(price * 100) AS INTEGER) WHERE price_paise IS NULL AND price IS NOT NULL");
  conn.exec("UPDATE products SET mrp_paise = CAST(ROUND(mrp * 100) AS INTEGER) WHERE mrp_paise IS NULL AND mrp IS NOT NULL");
  conn.exec("UPDATE products SET availability_changed_at = COALESCE(availability_changed_at, updated_at, created_at) WHERE availability_changed_at IS NULL");

  conn.exec(`CREATE TABLE IF NOT EXISTS price_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL,
    old_price_paise INTEGER,
    new_price_paise INTEGER,
    old_mrp_paise INTEGER,
    new_mrp_paise INTEGER,
    changed_by INTEGER,
    changed_by_email TEXT,
    source TEXT DEFAULT 'admin',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (product_id) REFERENCES products(id)
  )`);

  // Migration: customer profile fields used by the admin Customers list
  const userCols = conn.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('city')) conn.exec('ALTER TABLE users ADD COLUMN city TEXT');
  if (!userCols.includes('last_login_at')) conn.exec('ALTER TABLE users ADD COLUMN last_login_at TEXT');
  if (!userCols.includes('last_login_ip')) conn.exec('ALTER TABLE users ADD COLUMN last_login_ip TEXT');
  if (!userCols.includes('login_count')) conn.exec('ALTER TABLE users ADD COLUMN login_count INTEGER DEFAULT 0');

  // Case-insensitive e-mail lookups (signup/login) even for legacy rows.
  try {
    conn.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users(lower(email))');
  } catch (e) {
    // A legacy database may already contain duplicate addresses; normalisation
    // in the auth routes still protects new accounts.
  }

  // Migration: customer note on orders + read flag on contact messages
  const orderCols = conn.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
  if (!orderCols.includes('note')) conn.exec("ALTER TABLE orders ADD COLUMN note TEXT DEFAULT ''");
  const msgCols = conn.prepare('PRAGMA table_info(contact_messages)').all().map((c) => c.name);
  if (!msgCols.includes('is_read')) conn.exec('ALTER TABLE contact_messages ADD COLUMN is_read INTEGER DEFAULT 0');

  db = conn;
  return db;
}

function reset() {
  if (!db) return;
  try { db.close(); } catch (e) { /* already closed */ }
  db = null;
}

const target = {
  DB_PATH,
  isOpen: () => !!db,
  open,
  reset,
};

module.exports = new Proxy(target, {
  get(t, prop) {
    if (prop in t) return t[prop];
    const conn = open();
    const value = conn[prop];
    return typeof value === 'function' ? value.bind(conn) : value;
  },
  set(t, prop, value) {
    open()[prop] = value;
    return true;
  },
});
