import { Component } from 'react';

/**
 * Last-resort guard: a single broken component should never leave the customer
 * with a blank white page. Shows a friendly recovery screen instead.
 */
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // Keep a breadcrumb for debugging without shipping stack traces to the UI.
    console.error('DevaMart UI error:', error, info?.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="container page">
        <div className="empty">
          <div className="big"><span style={{ fontSize: 44 }} role="img" aria-label="Namaste">🙏</span></div>
          <h2>Something went wrong</h2>
          <p>We hit an unexpected snag while loading this page. Your cart and account are safe.</p>
          <div className="row mt" style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
            <button className="btn" onClick={() => window.location.reload()}>Reload Page</button>
            <a className="btn ghost" href="/">Go to Home</a>
          </div>
        </div>
      </div>
    );
  }
}
