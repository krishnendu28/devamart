const bool = (v, def = false) => {
  if (v == null || v === '') return def;
  const s = String(v).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return def;
};

const num = (v, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};

const flags = {
  orderTracking: bool(process.env.FEATURE_ORDER_TRACKING, false),
  cod: bool(process.env.FEATURE_COD, false),
  freeDelivery: bool(process.env.FEATURE_FREE_DELIVERY, false),
  shippingFlat: num(process.env.SHIPPING_FLAT_INR, 49),
  shippingFreeAbove: num(process.env.SHIPPING_FREE_ABOVE_INR, Infinity),
};

function shippingFor(subtotal) {
  const sub = Number(subtotal || 0);
  if (flags.freeDelivery && sub >= flags.shippingFreeAbove) return 0;
  return sub > 0 ? Math.max(0, flags.shippingFlat) : 0;
}

module.exports = { flags, shippingFor, bool, num };
