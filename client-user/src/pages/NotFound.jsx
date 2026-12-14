import { Link } from 'react-router-dom';
import Icon from '../components/Icons';
import Seo from '../components/Seo';

export default function NotFound() {
  return (
    <div className="container page">
      <Seo title="Page Not Found" description="The page you are looking for does not exist at DevaMart." path="/404" noindex />
      <div className="empty">
        <div className="big"><Icon name="lamp" size={52} /></div>
        <h1>Page not found</h1>
        <p>The page you were looking for has moved or never existed. Let’s get you back to the puja essentials.</p>
        <div className="row mt" style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
          <Link to="/" className="btn">Back to Home</Link>
          <Link to="/shop" className="btn ghost">Browse Shop</Link>
          <Link to="/contact" className="btn ghost">Contact Us</Link>
        </div>
      </div>
    </div>
  );
}
