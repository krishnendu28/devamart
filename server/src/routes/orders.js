const express = require('express');
const db = require('../db');
const { requireAuth } = require('../middleware');
const { productToView, resolveImage } = require('../images');
const { cleanText, normalizePhone } = require('../security');
const { refreshDailyTotals } = require('../daily');
const { rateLimit } = require('../security');
const { flags, shippingFor } = require('../config');

const router = express.Router();

// Order creation is expensive and a favourite target for fake-COD abuse.
const orderLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 40,
  message: 'Too many orders from this connection. Please try again later or contact us on WhatsApp.',
});

const STATUS_FLOW = ['placed', 'packed', 'ready', 'shipped', 'on_the_way', 'delivered'];
const STATUS_LABEL = {
  placed: 'Order Placed', packed: 'Packed', ready: 'Ready for Dispatch', shipped: 'Shipped',
  on_the_way: 'On The Way', delivered: 'Delivered', cancelled: 'Cancelled',
};

function makeOrderNo() {
  const d = new Date();
  const y = String(d.getFullYear()).slice(2);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `DM${y}${m}${dd}${String(Math.floor(100000 + Math.random() * 900000))}`;
}

function orderView(o) {
  let items = [];
  try { items = JSON.parse(o.items); } catch (e) {}
  let address = {};
  try { address = JSON.parse(o.address); } catch (e) {}
  return {
    id: o.id, order_no: o.order_no, user_id: o.user_id,
    items, subtotal: o.subtotal, shipping: o.shipping, total: o.total,
    address, payment_method: o.payment_method, payment_status: o.payment_status,
    status: o.status, status_label: STATUS_LABEL[o.status] || o.status,
    note: o.note || '',
    placed_at: o.placed_at, updated_at: o.updated_at,
    customer_name: o.customer_name,
    customer_email: o.customer_email,
    customer_phone: o.customer_phone,
  };
}

function emit(io, event, payload) {
  if (io) io.emit(event, payload);
}

// POST /api/orders  -> create order from user's cart
router.post('/', requireAuth('user'), orderLimiter, (req, res) => {
  const { address, paymentMethod, note, upiApp } = req.body || {};
  // D8: COD is not supported. Server enforces even if a stale client sends it.
  if (String(paymentMethod || '').toLowerCase() === 'cod') {
    return res.status(400).json({ error: 'Cash on Delivery is not available. Please pay securely online via UPI.' });
  }
  const raw = address || {};
  const cleanAddress = {
    name: cleanText(raw.name, 80),
    phone: normalizePhone(raw.phone),
    line: cleanText(raw.line, 180),
    line2: cleanText(raw.line2, 180),
    city: cleanText(raw.city, 60),
    state: cleanText(raw.state, 60),
    pincode: String(raw.pincode || '').replace(/\D/g, '').slice(0, 6),
  };
  if (!cleanAddress.name || !cleanAddress.phone || !cleanAddress.line || !cleanAddress.city || !cleanAddress.state || !/^\d{6}$/.test(cleanAddress.pincode)) {
    return res.status(400).json({ error: 'Complete delivery address is required' });
  }
  if (paymentMethod !== 'online') {
    return res.status(400).json({ error: 'Please choose a supported online payment method (UPI).' });
  }
  const cleanNote = String(note || '').trim().slice(0, 500);
  const cleanUpi = ['gpay', 'phonepe', 'paytm', 'upi'].includes(upiApp) ? upiApp : 'upi';

  // The storefront keeps the cart in the browser, so the request may carry the
  // lines directly. Every line is re-priced from the catalogue and re-checked
  // against stock, so a tampered price, quantity or unknown product is rejected.
  const submitted = Array.isArray(req.body?.items) ? req.body.items : [];
  let cartRows;

  if (submitted.length) {
    const wanted = new Map();
    for (const line of submitted.slice(0, 50)) {
      const id = parseInt(line && (line.productId ?? line.product_id ?? line.id), 10);
      const qty = Math.max(1, Math.min(99, parseInt(line && line.qty, 10) || 1));
      if (!id) continue;
      wanted.set(id, Math.min(99, (wanted.get(id) || 0) + qty));
    }
    const ids = [...wanted.keys()];
    if (!ids.length) return res.status(400).json({ error: 'Your cart is empty' });

    const rows = db.prepare(`
      SELECT p.*, c.name AS category_name
      FROM products p JOIN categories c ON c.id=p.category_id
      WHERE p.active=1 AND p.id IN (${ids.map(() => '?').join(',')})
    `).all(...ids);
    if (rows.length !== ids.length) {
      return res.status(400).json({ error: 'One or more items in your cart are no longer available. Please refresh your cart.' });
    }
    cartRows = rows.map(r => ({ ...r, qty: wanted.get(r.id) }));
  } else {
    cartRows = db.prepare(`
      SELECT ci.id AS cart_id, ci.qty, p.*, c.name AS category_name
      FROM cart_items ci JOIN products p ON p.id=ci.product_id AND p.active=1
      JOIN categories c ON c.id=p.category_id
      WHERE ci.user_id=?
    `).all(req.user.id);
  }

  if (!cartRows.length) return res.status(400).json({ error: 'Your cart is empty' });

  const unavailable = cartRows.filter(r => Number(r.available) === 0 || Number(r.coming_soon) === 1);
  if (unavailable.length) {
    const names = unavailable.map(r => r.name).join(', ');
    return res.status(400).json({ error: `Currently unavailable or coming soon: ${names}. Please remove ${unavailable.length > 1 ? 'them' : 'it'} from your cart to continue.` });
  }

  const items = cartRows.map(r => {
    const pricePaise = r.price_paise != null ? Number(r.price_paise) : Math.round(Number(r.price || 0) * 100);
    return {
      product_id: r.id, name: r.name, price: +(pricePaise / 100).toFixed(2), price_paise: pricePaise, qty: r.qty,
      image: resolveImage(r), category: r.category_name,
    };
  });
  const subtotalPaise = items.reduce((s, i) => s + (i.price_paise * i.qty), 0);
  const subtotal = +(subtotalPaise / 100).toFixed(2);
  const shipping = +shippingFor(subtotal).toFixed(2);
  const total = +((subtotalPaise + Math.round(shipping * 100)) / 100).toFixed(2);

  // Validate stock before writing anything, so the customer gets a clear message.
  const short = cartRows.filter(r => Number(r.stock) < Number(r.qty));
  if (short.length) {
    return res.status(409).json({
      error: `Only ${short[0].stock} left of ${short[0].name}. Please update your cart quantity.`,
      out_of_stock: short.map(r => ({ id: r.id, name: r.name, available: r.stock })),
    });
  }

  const orderNo = makeOrderNo();
  const insert = db.transaction(() => {
    const info = db.prepare(`
      INSERT INTO orders (order_no, user_id, items, subtotal, shipping, total, address, payment_method, payment_status, status, note)
      VALUES (?,?,?,?,?,?,?,?,?, 'placed', ?)
    `).run(orderNo, req.user.id, JSON.stringify(items), subtotal, shipping, total,
      JSON.stringify(cleanAddress), paymentMethod, 'pending', cleanNote);

    // Conditional decrement makes the last-stock race safe: if another order
    // took the stock first this returns 0 changes and the whole transaction rolls back.
    const dec = db.prepare('UPDATE products SET stock = stock - ? WHERE id=? AND stock >= ?');
    for (const r of cartRows) {
      const changed = dec.run(r.qty, r.id, r.qty).changes;
      if (!changed) {
        const e = new Error('OUT_OF_STOCK');
        e.productName = r.name;
        throw e;
      }
    }
    db.prepare('DELETE FROM cart_items WHERE user_id=?').run(req.user.id);

    if (paymentMethod === 'online') {
      db.prepare('INSERT INTO payments (order_id, amount, method, gateway, status) VALUES (?,?,?,?,?)')
        .run(info.lastInsertRowid, total, 'upi', cleanUpi, 'pending');
    }
    return info.lastInsertRowid;
  });

  let orderId;
  try {
    orderId = insert();
  } catch (e) {
    if (e.message === 'OUT_OF_STOCK') {
      return res.status(409).json({ error: `${e.productName} just went out of stock. Please update your cart.` });
    }
    throw e;
  }
  try { refreshDailyTotals(); } catch (e) { /* daily lock is best-effort */ }
  const order = orderView(db.prepare('SELECT * FROM orders WHERE id=?').get(orderId));

  const io = req.app.get('io');
  emit(io, 'order:new', order);  // live to admin dashboard

  res.status(201).json({ order: { ...order, payment_url: paymentMethod === 'online' ? `/payment/${orderId}` : null } });
});

// GET /api/orders - my orders
router.get('/', requireAuth('user'), (req, res) => {
  const rows = db.prepare('SELECT * FROM orders WHERE user_id=? ORDER BY id DESC').all(req.user.id);
  res.json(rows.map(orderView));
});

// GET /api/orders/:id - one order of the logged in user
router.get('/:id', requireAuth('user'), (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  res.json(orderView(o));
});

// PUT STOCK BACK when an order is cancelled (shared by user + admin cancel flows).
function restockOrder(order) {
  let items = [];
  try { items = JSON.parse(order.items || '[]'); } catch (e) { return; }
  const inc = db.prepare('UPDATE products SET stock = stock + ? WHERE id=?');
  for (const it of items) {
    const id = Number(it.product_id);
    const qty = Number(it.qty);
    if (id > 0 && qty > 0) inc.run(qty, id);
  }
}

// POST /api/orders/:id/cancel - customer self-service cancellation before dispatch
router.post('/:id/cancel', requireAuth('user'), (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status === 'cancelled') return res.status(400).json({ error: 'This order is already cancelled' });
  if (['shipped', 'on_the_way', 'delivered'].includes(order.status)) {
    return res.status(400).json({ error: 'This order has already shipped. Please contact us on WhatsApp for help.' });
  }

  const wasPaid = order.payment_status === 'paid';
  const cancel = db.transaction(() => {
    db.prepare(`UPDATE orders SET status='cancelled', updated_at=datetime('now') WHERE id=?`).run(order.id);
    if (wasPaid) {
      db.prepare(`UPDATE orders SET payment_status='refund_pending' WHERE id=?`).run(order.id);
      db.prepare(`UPDATE payments SET status='refund_pending' WHERE order_id=? AND status='paid'`).run(order.id);
    }
    restockOrder(order);
  });
  cancel();
  try { refreshDailyTotals(); } catch (e) { /* best-effort */ }

  const updated = orderView(db.prepare('SELECT * FROM orders WHERE id=?').get(order.id));
  const io = req.app.get('io');
  emit(io, 'order:updated', updated);
  res.json({
    ok: true,
    order: updated,
    refund_pending: wasPaid,
    message: wasPaid
      ? 'Order cancelled. Your refund will be processed within 5–7 business days.'
      : 'Order cancelled successfully.',
  });
});

// GET /api/track/:orderNo - public order tracking (disabled by feature flag)
router.get('/track/:orderNo', (req, res) => {
  if (!flags.orderTracking) return res.status(404).json({ error: 'Order tracking is currently unavailable.' });
  const o = db.prepare('SELECT * FROM orders WHERE order_no=?').get(req.params.orderNo);
  if (!o) return res.status(404).json({ error: 'Order not found. Check the order number and try again.' });

  const current = o.status;
  const progress = o.status === 'cancelled'
    ? []
    : STATUS_FLOW.map(s => ({ status: s, label: STATUS_LABEL[s], reached: STATUS_FLOW.indexOf(s) <= STATUS_FLOW.indexOf(current) }));
  res.json({
    order_no: o.order_no,
    status: o.status,
    status_label: STATUS_LABEL[o.status] || o.status,
    current_step: Math.max(0, STATUS_FLOW.indexOf(o.status)),
    total_steps: STATUS_FLOW.length - 1,
    progress,
    placed_at: o.placed_at,
    updated_at: o.updated_at,
    payment_method: o.payment_method,
    payment_status: o.payment_status,
    total: o.total,
    items_count: (() => { try { return JSON.parse(o.items).length; } catch (e) { return 0; } })(),
  });
});

module.exports = router;
module.exports.STATUS_FLOW = STATUS_FLOW;
module.exports.STATUS_LABEL = STATUS_LABEL;
module.exports.orderView = orderView;
module.exports.restockOrder = restockOrder;