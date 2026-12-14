import { createContext, useContext, useEffect, useCallback, useState } from 'react';
import { api, getSocket } from '../api';
import { useAuth } from './AuthContext';
import { toast } from '../components/Toast';

const CartContext = createContext(null);

export function CartProvider({ children }) {
  const { user } = useAuth();
  const [cart, setCart] = useState({ items: [], count: 0, total: 0 });
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => {
    if (!user) { setCart({ items: [], count: 0, total: 0 }); return; }
    api('/api/cart').then(setCart).catch(() => setCart({ items: [], count: 0, total: 0 }));
  }, [user]);

  useEffect(() => { refresh(); }, [refresh]);

  // Live catalogue updates (price / image / availability) refresh the cart too.
  useEffect(() => {
    const s = getSocket();
    const on = () => refresh();
    s.on('product:changed', on);
    s.on('categories:changed', on);
    return () => { s.off('product:changed', on); s.off('categories:changed', on); };
  }, [refresh]);

  // Every mutation reports its own failure so a guest cannot hit a silent
  // unhandled rejection (e.g. add-to-cart without a login token).
  async function add(productId, qty = 1) {
    setBusy(true);
    try {
      await api('/api/cart', { method: 'POST', body: { productId, qty } });
      await refresh();
      return true;
    } catch (e) {
      toast(e.message || 'Could not add this item to your cart. Please try again.');
      return false;
    } finally { setBusy(false); }
  }
  async function update(itemId, qty) {
    try {
      await api(`/api/cart/${itemId}`, { method: 'PATCH', body: { qty } });
      await refresh();
      return true;
    } catch (e) {
      toast(e.message || 'Could not update your cart. Please try again.');
      return false;
    }
  }
  async function remove(itemId) {
    try {
      await api(`/api/cart/${itemId}`, { method: 'DELETE' });
      await refresh();
      return true;
    } catch (e) {
      toast(e.message || 'Could not remove this item. Please try again.');
      return false;
    }
  }
  async function clear() {
    try {
      await api('/api/cart', { method: 'DELETE' });
      await refresh();
      return true;
    } catch (e) {
      toast(e.message || 'Could not clear your cart. Please try again.');
      return false;
    }
  }

  return (
    <CartContext.Provider value={{ cart, busy, add, update, remove, clear, refresh }}>
      {children}
    </CartContext.Provider>
  );
}

export const useCart = () => useContext(CartContext);