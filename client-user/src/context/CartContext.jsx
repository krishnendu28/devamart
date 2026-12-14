import { createContext, useContext, useEffect, useCallback, useState } from 'react';
import { api, getSocket, connectEvents } from '../api';
import { useAuth } from './AuthContext';
import { toast } from '../components/Toast';

const CartContext = createContext(null);

// The cart lives in the browser (localStorage) and the server re-validates every
// line at checkout. This keeps the cart intact even when the API is served by a
// different serverless instance, and lets guests build a cart before signing in.
const KEY = (userId) => `dm_cart_v1:${userId || 'guest'}`;

function read(userId) {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY(userId)) || '[]');
    return Array.isArray(raw) ? raw.filter(i => i && i.product_id && i.qty > 0) : [];
  } catch (e) { return []; }
}

function write(userId, items) {
  try { localStorage.setItem(KEY(userId), JSON.stringify(items)); } catch (e) { /* private mode */ }
}

function snapshot(product, qty) {
  return {
    id: product.id,
    product_id: product.id,
    name: product.name,
    price: product.price,
    mrp: product.mrp,
    image: product.image,
    images: product.images,
    stock: product.stock,
    available: product.available,
    coming_soon: product.coming_soon,
    category_slug: product.category_slug,
    qty,
  };
}

function summarise(items) {
  const detailed = items.map(i => ({ ...i, line_total: +(i.price * i.qty).toFixed(2) }));
  return {
    items: detailed,
    count: detailed.reduce((s, i) => s + i.qty, 0),
    total: +detailed.reduce((s, i) => s + i.line_total, 0).toFixed(2),
  };
}

export function CartProvider({ children }) {
  const { user } = useAuth();
  const userId = user ? user.id : null;
  const [items, setItems] = useState(() => read(null));
  const [busy, setBusy] = useState(false);

  const commit = useCallback((next, targetId = userId) => {
    setItems(next);
    write(targetId, next);
  }, [userId]);

  // Signing in adopts the guest cart once, so nothing is lost at the login step.
  useEffect(() => {
    let mine = read(userId);
    const guest = read(null);
    if (userId && guest.length) {
      const merged = [...mine];
      for (const g of guest) {
        const found = merged.find(m => m.product_id === g.product_id);
        if (found) found.qty = Math.max(found.qty, g.qty);
        else merged.push(g);
      }
      mine = merged;
      write(userId, mine);
      write(null, []);
    }
    setItems(mine);
  }, [userId]);

  // Re-price and re-check stock on realtime catalogue changes.
  const refresh = useCallback(() => {
    const current = read(userId);
    if (!current.length) { setItems([]); return; }
    Promise.allSettled(current.map(it => api(`/api/products/${it.product_id}`, { auth: false })))
      .then(results => {
        const next = results.map((r, i) => {
          const base = current[i];
          if (r.status !== 'fulfilled' || !r.value) return { ...base, available: 0 };
          return snapshot(r.value, base.qty);
        });
        commit(next, userId);
      });
  }, [userId, commit]);

  useEffect(() => {
    const s = getSocket();
    const on = () => refresh();
    s.on('product:changed', on);
    s.on('categories:changed', on);
    s.on('products:changed', on);
    const offSse = connectEvents(() => refresh());
    return () => { s.off('product:changed', on); s.off('categories:changed', on); s.off('products:changed', on); offSse(); };
  }, [refresh]);

  async function add(productOrId, qty = 1) {
    setBusy(true);
    try {
      let product = productOrId;
      if (typeof productOrId === 'number' || typeof productOrId === 'string') {
        product = await api(`/api/products/${productOrId}`, { auth: false });
      }
      if (!product || !product.id) throw new Error('This product is no longer available.');
      if (Number(product.coming_soon) === 1) throw new Error('This product is coming soon.');
      if (Number(product.available) === 0) throw new Error('This product is currently unavailable.');
      if (Number(product.stock) <= 0) throw new Error('This product is out of stock.');

      const addQty = Math.max(1, parseInt(qty, 10) || 1);
      const current = read(userId);
      const found = current.find(i => i.product_id === product.id);
      const nextQty = Math.min((found ? found.qty : 0) + addQty, Number(product.stock));
      if (found && nextQty === found.qty) throw new Error(`Only ${product.stock} left in stock`);

      const line = snapshot(product, nextQty);
      const next = found
        ? current.map(i => (i.product_id === product.id ? line : i))
        : [...current, line];
      commit(next, userId);
      return true;
    } catch (e) {
      toast(e.message || 'Could not add this item to your cart. Please try again.');
      return false;
    } finally { setBusy(false); }
  }

  async function update(itemId, qty) {
    const id = Number(itemId);
    const current = read(userId);
    const line = current.find(i => i.product_id === id || i.id === id);
    if (!line) return false;
    const max = Math.max(1, Number(line.stock) || 99);
    const next = Math.min(Math.max(1, parseInt(qty, 10) || 1), max);
    commit(current.map(i => (i.product_id === line.product_id ? { ...i, qty: next } : i)), userId);
    return true;
  }

  async function remove(itemId) {
    const id = Number(itemId);
    const current = read(userId);
    const next = current.filter(i => i.product_id !== id && i.id !== id);
    if (next.length === current.length) return false;
    commit(next, userId);
    return true;
  }

  async function clear() {
    commit([], userId);
    return true;
  }

  return (
    <CartContext.Provider value={{ cart: summarise(items), busy, add, update, remove, clear, refresh }}>
      {children}
    </CartContext.Provider>
  );
}

export const useCart = () => useContext(CartContext);
