const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const { requireAuth } = require('../middleware');

const router = express.Router();

const RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';
const RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || '';
const gatewayMode = () => (RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET ? 'razorpay' : 'demo');

function loadClient() {
  try { return require('razorpay'); } catch (e) { return null; }
}
function razorClient() {
  const R = loadClient();
  if (!R) return null;
  return new R({ key_id: RAZORPAY_KEY_ID, key_secret: RAZORPAY_KEY_SECRET });
}

// GET /api/payment/gateway  -> which gateway is active
router.get('/gateway', (req, res) => {
  res.json({ mode: gatewayMode(), key_id: RAZORPAY_KEY_ID });
});

function safeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function eventIdFor(req) {
  const header = String(req.headers['x-razorpay-event-id'] || '');
  return header || crypto.createHash('sha256').update(req.rawBody || Buffer.alloc(0)).digest('hex');
}

function noteOrderId(entity) {
  const notes = entity?.notes || {};
  const receipt = String(entity?.receipt || '');
  const id = Number(notes.order_id || String(receipt).replace(/^rcpt_/, ''));
  return Number.isInteger(id) && id > 0 ? id : null;
}

function setPaymentFailed(payment, gateway, errorCode, io) {
  const tx = db.transaction(() => {
    db.prepare(`UPDATE payments SET status='failed', gateway=COALESCE(?,gateway), tx_ref=COALESCE(tx_ref,?) WHERE id=?`)
      .run(gateway, errorCode || `FAILED${Date.now()}`, payment.id);
    db.prepare(`UPDATE orders SET payment_status='failed', updated_at=datetime('now') WHERE id=? AND payment_status='pending'`)
      .run(payment.order_id);
  });
  tx();
  const order = db.prepare('SELECT * FROM orders WHERE id=?').get(payment.order_id);
  if (io && order) io.emit('payment:failed', { order_no: order.order_no, gateway, error: errorCode || 'payment_failed' });
}

function setRefundPending(order, io) {
  db.prepare(`UPDATE orders SET payment_status='refund_pending', updated_at=datetime('now') WHERE id=?`).run(order.id);
  if (io) io.emit('order:updated', { id: order.id, order_no: order.order_no, status: order.status, payment_status: 'refund_pending' });
}

// POST /api/payment/webhook  — Razorpay signed events. No user session; the
// HMAC over the raw request body is the only authority for these mutations.
router.post('/webhook', (req, res) => {
  const signature = req.headers['x-razorpay-signature'];
  if (!RAZORPAY_WEBHOOK_SECRET || !req.rawBody || !signature) {
    return res.status(400).json({ error: 'Payment webhook is not configured' });
  }
  const expected = crypto.createHmac('sha256', RAZORPAY_WEBHOOK_SECRET).update(req.rawBody).digest('hex');
  if (!safeEqualHex(expected, signature)) return res.status(400).json({ error: 'Invalid webhook signature' });

  const body = req.body || {};
  const eventType = String(body.event || '');
  const eventId = eventIdFor(req);
  const inserted = db.prepare(
    `INSERT OR IGNORE INTO payment_events (event_id, event_type, status, payload) VALUES (?,?,?,?)`
  ).run(eventId, eventType, 'received', JSON.stringify(body).slice(0, 20000));
  if (!inserted.changes) return res.json({ ok: true, duplicate: true });

  try {
    const entity = body.payload?.payment?.entity || body.payload?.refund?.entity || {};
    const io = req.app.get('io');
    let handled = false;

    if (eventType === 'payment.captured' || eventType === 'order.paid') {
      const orderId = noteOrderId(entity);
      const order = orderId ? db.prepare('SELECT * FROM orders WHERE id=?').get(orderId) : null;
      if (order && order.status !== 'cancelled' && order.payment_status !== 'paid') {
        const payment = db.prepare(
          `SELECT * FROM payments WHERE order_id=? AND status IN ('pending','failed') ORDER BY id DESC LIMIT 1`
        ).get(order.id);
        const gatewayOrderId = String(entity.order_id || '');
        const matchesSession = payment && (!payment.tx_ref || payment.tx_ref === gatewayOrderId || payment.tx_ref === String(entity.id || ''));
        const amountMatches = Number(entity.amount) === Math.round(order.total * 100);
        const currency = String(entity.currency || 'INR').toUpperCase();
        if (payment && matchesSession && amountMatches && currency === 'INR') {
          markPaid(order, 'razorpay', String(entity.id || gatewayOrderId), io);
          handled = true;
        }
      }
    } else if (eventType === 'payment.failed') {
      const payment = db.prepare(`SELECT * FROM payments WHERE tx_ref=? ORDER BY id DESC LIMIT 1`).get(String(entity.order_id || ''));
      if (payment) {
        setPaymentFailed(payment, 'razorpay', entity.error_code || entity.error_description, io);
        handled = true;
      }
    } else if (eventType === 'refund.processed' || eventType === 'refund.failed') {
      const payment = db.prepare(`SELECT * FROM payments WHERE tx_ref=? ORDER BY id DESC LIMIT 1`).get(String(entity.payment_id || entity.order_id || ''));
      const order = payment ? db.prepare('SELECT * FROM orders WHERE id=?').get(payment.order_id) : null;
      if (order) {
        setRefundPending(order, io);
        handled = true;
      }
    }

    db.prepare('UPDATE payment_events SET status=? WHERE event_id=?').run(handled ? 'processed' : 'ignored', eventId);
    return res.json({ ok: true, handled, event: eventType });
  } catch (e) {
    // Allow a gateway retry of this same event after a transient failure.
    db.prepare('DELETE FROM payment_events WHERE event_id=?').run(eventId);
    console.error('payment webhook error', e);
    return res.status(500).json({ error: 'Could not process webhook' });
  }
});

function markPaid(order, gateway, tx, io) {
  const done = db.transaction(() => {
    db.prepare(`UPDATE payments SET status='paid', gateway=?, tx_ref=?, paid_at=datetime('now') WHERE order_id=?`)
      .run(gateway, tx, order.id);
    db.prepare(`UPDATE orders SET payment_status='paid', updated_at=datetime('now') WHERE id=?`).run(order.id);
  });
  done();
  const updated = db.prepare('SELECT * FROM orders WHERE id=?').get(order.id);
  if (io) {
    io.emit('order:updated', { id: updated.id, order_no: updated.order_no, status: updated.status, payment_status: 'paid' });
    io.emit('payment:confirmed', { order_no: updated.order_no, amount: updated.total, gateway, tx_ref: tx });
  }
  return updated;
}

// POST /api/payment/init  { orderId }
// Prepares a payment session against an online order belonging to the user.
// - Razorpay mode: creates a real Razorpay order on the gateway.
// - Demo mode: simulates the UPI session (for local/testing without keys).
router.post('/init', requireAuth('user'), async (req, res) => {
  try {
    const { orderId } = req.body || {};
    const order = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(orderId, req.user.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.status === 'cancelled') return res.status(400).json({ error: 'This order was cancelled' });
    if (order.payment_method !== 'online') return res.status(400).json({ error: 'This order does not use online payment' });
    if (order.payment_status === 'paid') return res.status(400).json({ error: 'Order already paid' });

    // Reuse any existing pending payment row for this order
    let payment = db.prepare(`SELECT * FROM payments WHERE order_id=? AND status='pending'`).get(order.id);
    if (!payment) {
      const info = db.prepare(`
        INSERT INTO payments (order_id, amount, method, gateway, tx_ref, status)
        VALUES (?,?,?,?,?, 'pending')
      `).run(order.id, order.total, 'upi', gatewayMode(), `DM${order.order_no}T${Date.now()}`);
      payment = db.prepare('SELECT * FROM payments WHERE id=?').get(info.lastInsertRowid);
    }

    const base = {
      status: 'initiated',
      mode: gatewayMode(),
      payment_id: payment.id,
      order_no: order.order_no,
      amount: order.total,
      available_gateways: [
        { key: 'gpay', label: 'Google Pay' },
        { key: 'phonepe', label: 'PhonePe' },
        { key: 'paytm', label: 'Paytm UPI' },
        { key: 'upi', label: 'Other UPI App' },
      ],
    };

    // Real Razorpay flow
    if (gatewayMode() === 'razorpay') {
      const client = razorClient();
      if (!client) return res.status(500).json({ error: 'Payment gateway not configured' });
      const rzp = await client.orders.create({
        amount: Math.round(order.total * 100),
        currency: 'INR',
        receipt: `rcpt_${order.order_no}`,
        notes: { order_id: String(order.id), order_no: order.order_no },
      });
      // Remember which gateway order belongs to this payment so verification
      // cannot be replayed with a different (cheaper) Razorpay payment.
      db.prepare('UPDATE payments SET tx_ref=?, gateway=? WHERE id=?').run(rzp.id, 'razorpay', payment.id);
      return res.json({ ...base, mode: 'razorpay', rzp_order_id: rzp.id, key_id: RAZORPAY_KEY_ID });
    }

    // Demo UPI flow
    res.json({ ...base, upi_id: process.env.UPI_ID || 'devamart@upi' });
  } catch (e) {
    console.error('payment/init error', e);
    res.status(500).json({ error: 'Could not initialise payment. Please try again.' });
  }
});

// POST /api/payment/:orderId/complete  { gateway }
// Demo mode: simulates the user completing payment on the chosen UPI app.
router.post('/:orderId/complete', requireAuth('user'), (req, res) => {
  // Never allow the simulated "payment" path when real gateway keys are live.
  if (gatewayMode() !== 'demo') {
    return res.status(403).json({ error: 'Live payments must be completed through the Razorpay checkout' });
  }
  const { gateway = 'upi' } = req.body || {};
  const order = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(req.params.orderId, req.user.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status === 'cancelled') return res.status(400).json({ error: 'This order was cancelled' });
  if (order.payment_method !== 'online') return res.status(400).json({ error: 'This order does not use online payment' });
  if (order.payment_status === 'paid') return res.status(400).json({ error: 'Order already paid' });

  const tx = `TXN${Date.now()}${Math.floor(1000 + Math.random() * 9000)}`;
  const updated = markPaid(order, gateway, tx, req.app.get('io'));

  res.json({ ok: true, status: 'paid', tx_ref: tx, gateway, order_no: updated.order_no });
});

// POST /api/payment/razorpay/verify  { orderId, rzp_order_id, rzp_payment_id, rzp_signature }
// Real Razorpay flow: verifies the gateway signature and marks the order paid.
router.post('/razorpay/verify', requireAuth('user'), async (req, res) => {
  try {
    const { orderId, rzp_order_id, rzp_payment_id, rzp_signature } = req.body || {};
    if (!orderId || !rzp_order_id || !rzp_payment_id || !rzp_signature) {
      return res.status(400).json({ error: 'Missing payment verification details' });
    }
    const order = db.prepare('SELECT * FROM orders WHERE id=? AND user_id=?').get(orderId, req.user.id);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.status === 'cancelled') return res.status(400).json({ error: 'This order was cancelled' });
    if (order.payment_method !== 'online') return res.status(400).json({ error: 'This order does not use online payment' });
    if (order.payment_status === 'paid') return res.status(400).json({ error: 'Order already paid' });

    // The gateway order id must be the one this order's payment session
    // created — otherwise a valid signature from another order could be replayed.
    const storedPayment = db.prepare(
      `SELECT * FROM payments WHERE order_id=? AND status='pending' ORDER BY id DESC LIMIT 1`
    ).get(order.id);
    if (!storedPayment || storedPayment.tx_ref !== rzp_order_id) {
      return res.status(400).json({ error: 'Payment session does not match this order. Please retry checkout.' });
    }

    const R = loadClient();
    if (!R) return res.status(500).json({ error: 'Payment gateway not configured' });
    const rzp = razorClient();
    const body = `${rzp_order_id}|${rzp_payment_id}`;
    const crypto = require('crypto');
    const expected = crypto.createHmac('sha256', RAZORPAY_KEY_SECRET).update(body).digest('hex');
    if (expected !== rzp_signature) return res.status(400).json({ error: 'Payment signature verification failed' });

    // Fetch payment details from Razorpay and cross-check the amount/currency.
    let verified = false;
    try {
      const pay = await rzp.payments.fetch(rzp_payment_id);
      const expectedAmount = Math.round(order.total * 100);
      verified = pay
        && pay.order_id === rzp_order_id
        && pay.status === 'captured'
        && Number(pay.amount) === expectedAmount
        && (pay.currency || 'INR') === 'INR';
    } catch (e) { verified = false; }
    if (!verified) {
      // Signature is valid but payment not captured yet — mark captured if possible
      try { await rzp.payments.capture(rzp_payment_id, Math.round(order.total * 100), 'INR'); verified = true; } catch (e) { verified = false; }
    }
    if (!verified) return res.status(400).json({ error: 'Payment not captured on gateway' });

    const updated = markPaid(order, 'razorpay', rzp_payment_id, req.app.get('io'));
    res.json({ ok: true, status: 'paid', tx_ref: rzp_payment_id, gateway: 'razorpay', order_no: updated.order_no });
  } catch (e) {
    console.error('razorpay verify error', e);
    res.status(500).json({ error: 'Could not verify payment. Please contact support.' });
  }
});

module.exports = router;