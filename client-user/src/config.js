export const flags = {
  orderTracking: String(import.meta.env.VITE_FEATURE_ORDER_TRACKING || 'false').toLowerCase() === 'true',
  cod: String(import.meta.env.VITE_FEATURE_COD || 'false').toLowerCase() === 'true',
  freeDelivery: String(import.meta.env.VITE_FEATURE_FREE_DELIVERY || 'false').toLowerCase() === 'true',
  shippingFlatInr: Number(import.meta.env.VITE_SHIPPING_FLAT_INR || 49),
};

export function shippingFor(subtotal) {
  const sub = Number(subtotal || 0);
  if (flags.freeDelivery) {
    const above = Number(import.meta.env.VITE_SHIPPING_FREE_ABOVE_INR || 499);
    return sub >= above ? 0 : flags.shippingFlatInr;
  }
  return sub > 0 ? flags.shippingFlatInr : 0;
}
