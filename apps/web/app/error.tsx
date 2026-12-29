'use client';

import { Brand } from '../components/brand';

/**
 * What a page shows when it could not be drawn, which in practice is the API not
 * answering. A load and not `reset()`: that draws the same failed answer again.
 */
export default function ErrorPage() {
  return (
    <main id="main" className="auth-page">
      <div className="auth-card">
        <Brand />
        <h1 className="auth-title">This page could not be loaded</h1>
        <p className="muted">
          The service is not answering. Your dashboards are still there. Try again in a moment.
        </p>
        <button className="button button-primary" type="button" onClick={() => location.reload()}>
          Try again
        </button>
      </div>
    </main>
  );
}
