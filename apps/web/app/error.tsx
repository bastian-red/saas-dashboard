'use client';

import { Brand } from '../components/brand';

/**
 * What a page shows when it could not be drawn, which in practice is the API not
 * answering, or refusing someone who asked too often: this side is not told which. A load and not `reset()`: that draws the same failed answer again.
 */
export default function ErrorPage() {
  return (
    <main id="main" className="auth-page">
      <div className="auth-card">
        <Brand />
        <h1 className="auth-title">This page could not be loaded</h1>
        <p className="muted">
          Something went wrong on our side, or there were too many requests at once. Your dashboards
          are still there. Try again in a minute.
        </p>
        <button className="button button-primary" type="button" onClick={() => location.reload()}>
          Try again
        </button>
      </div>
    </main>
  );
}
