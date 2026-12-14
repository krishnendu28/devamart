require('dotenv').config();
const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const db = require('./db');
const persist = require('./persist');
const pkg = require('../package.json');
const { svgPlaceholder } = require('./images');
const { verifyToken } = require('./auth');
const { securityHeaders, corsOrigin, rateLimit } = require('./security');

const app = express();
const server = http.createServer(app);

const CORS_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const originCheck = corsOrigin(CORS_ORIGINS);

const io = new Server(server, {
  cors: { origin: originCheck, methods: ['GET', 'POST'] },
  maxHttpBufferSize: 1e6,
});

app.set('io', io);
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(securityHeaders);
app.use(cors({ origin: originCheck, methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'], maxAge: 86400 }));
// Keep the exact raw bytes for signed gateway webhooks (HMAC must verify the
// bytes Razorpay signed, not a re-serialised object).
app.use(express.json({
  limit: '512kb',
  verify: (req, res, buf) => { if (req.path === '/api/payment/webhook') req.rawBody = buf; },
}));

// Broad abuse guard; credential endpoints have their own stricter limiter.
app.use('/api', rateLimit({ windowMs: 60 * 1000, max: 600, message: 'Too many requests. Please slow down.' }));

// On serverless, restore the latest durable snapshot before any route touches
// SQLite, and seed a genuinely new database exactly once.
app.use(async (req, res, next) => {
  try {
    await persist.bootstrap();
    await persist.ensureFresh();
  } catch (e) { console.error('[db] bootstrap failed:', e.message); }
  next();
});

// Mutations are read-modify-write against the shared snapshot chain: take the
// cross-instance lease, adopt the newest revision, apply the change, publish a
// new immutable revision and only then answer. This makes an admin toggle or a
// stock check visible to the very next request, whichever instance serves it.
app.use(async (req, res, next) => {
  const mutating = persist.ENABLED && req.path.startsWith('/api') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (!mutating) return next();

  const locked = await persist.acquireLock();
  try { await persist.ensureFresh(true); } catch (e) { /* keep serving */ }

  let saved = null;
  const save = () => {
    if (!saved) {
      const timeout = new Promise((resolve, reject) => setTimeout(() => reject(new Error('snapshot upload timeout')), 8000));
      saved = Promise.race([persist.pushNow(), timeout])
        .then(() => true)
        .catch((e) => { console.error('[db] snapshot upload failed:', e.message); return false; })
        .finally(() => { if (locked) persist.releaseLock(); });
    }
    return saved;
  };
  const json = res.json.bind(res);
  const send = res.send.bind(res);
  const end = res.end.bind(res);
  const fail = { error: 'We could not save your change safely. Please try again.' };
  res.json = (body) => {
    save().then((ok) => { if (ok) json(body); else { res.status(503); json(fail); } });
    return res;
  };
  res.send = (body) => {
    save().then((ok) => { if (ok) send(body); else { res.status(503); json(fail); } });
    return res;
  };
  res.end = (...args) => { save().finally(() => end(...args)); return res; };
  return next();
});

// ---------- Generated placeholder images (works offline, zero external calls) ----------
app.get('/images/placeholder/:id.svg', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const p = db.prepare(`
    SELECT p.*, c.slug AS category_slug, c.icon AS category_icon
    FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.id=?
  `).get(id);
  const product = p || { id: id || 0, name: 'DevaMart', sku: 'DM' };
  const category = p ? { slug: p.category_slug, icon: p.category_icon } : {};
  res.set('Content-Type', 'image/svg+xml');
  res.set('Cache-Control', 'public, max-age=3600');
  res.send(svgPlaceholder(product, category));
});

// ---------- REST API ----------
app.get('/', (req, res) => {
  res.json({
    name: 'DevaMart API',
    status: 'ok',
    version: pkg.version,
    health: '/api/health',
    endpoints: {
      catalogue: '/api/products',
      categories: '/api/categories',
      auth: '/api/auth/login',
      cart: '/api/cart',
      orders: '/api/orders',
      admin: '/api/admin',
    },
  });
});

app.get('/api/health', (req, res) => {
  let dbStatus = 'ok';
  try { db.prepare('SELECT 1 AS ok').get(); } catch (e) { dbStatus = 'unavailable'; }
  const healthy = dbStatus === 'ok';
  res.status(healthy ? 200 : 503).json({
    ok: healthy,
    service: 'DevaMart API',
    version: pkg.version,
    db: dbStatus,
    uptime_seconds: Math.round(process.uptime()),
    time: new Date().toISOString(),
  });
});

// D14: lightweight realtime fallback (SSE). Works without Redis; socket.io remains primary.
// Clients should reconnect automatically; on reconnect they refetch state.
app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders && res.flushHeaders();
  res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
  const onEvent = (payload) => {
    try { res.write(`event: change\ndata: ${JSON.stringify(payload)}\n\n`); } catch {}
  };
  app.locals.sseClients = app.locals.sseClients || new Set();
  app.locals.sseClients.add(onEvent);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 25000);
  req.on('close', () => { clearInterval(ping); app.locals.sseClients && app.locals.sseClients.delete(onEvent); });
});

app.locals.emitChange = (event, data) => {
  const payload = { event, data, ts: Date.now() };
  try { io.emit(event, data); } catch {}
  if (app.locals.sseClients) {
    for (const fn of app.locals.sseClients) { try { fn(payload); } catch {} }
  }
};

app.use('/api/auth', require('./routes/auth'));
app.use('/api/addresses', require('./routes/addresses'));
app.use('/api', require('./routes/products'));
app.use('/api/cart', require('./routes/cart'));
app.use('/api/orders', require('./routes/orders'));
app.use('/api/payment', require('./routes/payment'));
app.use('/api/chat', require('./routes/chat'));
app.use('/api/content', require('./routes/content'));
app.use('/api/admin', require('./routes/admin'));

// Consistent JSON 404 for every unknown API path (never an HTML error page).
app.use('/api', (req, res) => res.status(404).json({ error: `Endpoint not found: ${req.method} ${req.originalUrl}` }));

// ---------- Optional: serve built frontends in production ----------
const USER_DIST = path.join(__dirname, '..', '..', 'client-user', 'dist');
const ADMIN_DIST = path.join(__dirname, '..', '..', 'client-admin', 'dist');
if (fs.existsSync(ADMIN_DIST)) {
  app.use('/admin', express.static(ADMIN_DIST));
  app.get('/admin/*', (req, res) => res.sendFile(path.join(ADMIN_DIST, 'index.html')));
}
if (fs.existsSync(USER_DIST)) {
  app.use(express.static(USER_DIST));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/images') || req.path.startsWith('/socket.io')) return next();
    res.sendFile(path.join(USER_DIST, 'index.html'));
  });
}

// ---------- Socket.io ----------
io.on('connection', (socket) => {
  socket.on('join-admin', (token) => {
    try {
      const payload = verifyToken(token);
      if (payload.role === 'admin') {
        socket.join('admins');
        socket.emit('admin:joined', { ok: true });
      }
    } catch (e) { /* ignore */ }
  });
  socket.on('join-user', (token) => {
    try {
      const payload = verifyToken(token);
      if (payload.role === 'user') socket.join(`user:${payload.id}`);
    } catch (e) { /* ignore */ }
  });
});

// ---------- Error handler ----------
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ error: 'Request is too large' });
  }
  if (err && (err.type === 'entity.parse.failed' || err.status === 400)) {
    return res.status(400).json({ error: 'Invalid request body' });
  }
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
});

const PORT = process.env.PORT || 4000;

// Local development / self-hosted: start listening directly.
if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`\n🪔  DevaMart API running at http://localhost:${PORT}`);
    console.log(`    Health check:            http://localhost:${PORT}/api/health`);
    console.log(`    User frontend (dev):     http://localhost:5173`);
    console.log(`    Admin frontend (dev):    http://localhost:5174\n`);
  });
}

// Vercel (serverless Node): export the http server so the runtime proxies into it,
// keeping REST + socket.io (WebSocket/polling) working in one function.
module.exports = server;
module.exports.app = app;
module.exports.io = io;