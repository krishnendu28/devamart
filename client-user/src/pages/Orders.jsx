import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, money, placeholderUrl } from '../api';
import { connectSocket } from '../api';
import { useAuth } from '../context/AuthContext';
import { getToken } from '../api';
import Icon from '../components/Icons';
import Seo from '../components/Seo';
import { toast } from '../components/Toast';

export default function Orders() {
  const { user } = useAuth();
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [cancelling, setCancelling] = useState(null);

  useEffect(() => {
    api('/api/orders').then(setOrders).catch(() => {}).finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    const socket = connectSocket(getToken());
    const onUpdate = (o) => {
      setOrders(list => list.map(x => x.id === o.id ? { ...x, ...o } : x));
    };
    socket.on('order:updated', onUpdate);
    return () => socket.off('order:updated', onUpdate);
  }, []);

  const pills = {
    placed: ['placed', 'Order Placed'], packed: ['packed', 'Packed'], ready: ['ready', 'Ready for Dispatch'],
    shipped: ['shipped', 'Shipped'], on_the_way: ['on_the_way', 'On The Way'],
    delivered: ['delivered', 'Delivered'], cancelled: ['cancelled', 'Cancelled'],
  };

  const CANCELLABLE = ['placed', 'packed', 'ready'];

  async function cancelOrder(o) {
    if (!window.confirm(`Cancel order #${o.order_no}?\n\nThis cannot be undone. Stock will be released and any payment will be refunded.`)) return;
    setCancelling(o.id);
    try {
      const d = await api(`/api/orders/${o.id}/cancel`, { method: 'POST' });
      setOrders(list => list.map(x => (x.id === o.id ? d.order : x)));
      toast(d.message || 'Order cancelled');
    } catch (e) {
      toast(e.message || 'Could not cancel this order');
    } finally {
      setCancelling(null);
    }
  }

  return (
    <div className="container page">
      <Seo title="My Orders" description="Track every DevaMart order with live status updates." path="/orders" noindex />
      <div className="section-title"><h2>My Orders</h2><span className="sub">{orders.length} order{orders.length !== 1 ? 's' : ''} · live updates enabled</span></div>
      {loading ? (
        <div className="loading">Loading orders…</div>
      ) : orders.length === 0 ? (
        <div className="empty">
          <div className="big"><Icon name="box" size={52} /></div>
          <h3>No orders yet</h3>
          <p>Your puja samagri is waiting. Place your first order!</p>
          <Link to="/shop" className="btn mt">Shop Now</Link>
        </div>
      ) : (
        orders.map(o => {
          const [cls, label] = pills[o.status] || ['placed', o.status_label];
          const refund = o.payment_status === 'refund_pending';
          return (
            <div className="order-card" key={o.id}>
              <div className="top">
                <div>
                  <span className="ono">#{o.order_no}</span>
                  <span className="muted small"> · {new Date(o.placed_at + 'Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                </div>
                <div className="row wrap">
                  <span className={`pill ${cls}`}>{label}</span>
                  <span className={`pill ${refund ? 'pending' : o.payment_status === 'paid' ? 'paid' : 'pending'}`}>{o.payment_method === 'cod' ? 'COD' : 'Online'} · {o.payment_status === 'paid' ? 'Paid' : refund ? 'Refund pending' : o.payment_method === 'cod' ? 'Pay on delivery' : 'Pending'}</span>
                </div>
              </div>
              <div className="row between wrap">
                <div className="row mini-thumbs">
                  {o.items.slice(0, 4).map((it, i) => <img key={i} src={it.image} alt={it.name} title={it.name} onError={e => { e.currentTarget.onerror = null; e.currentTarget.src = placeholderUrl(it.product_id || it.id); }} />)}
                  {o.items.length > 4 && <span className="muted" style={{ fontStyle: 'italic' }}>+{o.items.length - 4} more</span>}
                </div>
                <div className="row">
                  <span className="muted small">{o.items.reduce((s, i) => s + i.qty, 0)} items</span>
                  <b style={{ color: 'var(--red-dark)' }}>{money(o.total)}</b>
                  {CANCELLABLE.includes(o.status) && (
                    <button className="btn ghost sm" disabled={cancelling === o.id} onClick={() => cancelOrder(o)}>
                      {cancelling === o.id ? 'Cancelling…' : 'Cancel'}
                    </button>
                  )}
                  <Link to={`/track?order=${o.order_no}`} className="btn ghost sm">Track</Link>
                </div>
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}