import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';

class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error) { console.error('Family Board crash:', error); }
  render() {
    if (this.state.error) {
      return (
        <div className="shell">
          <div className="center-card">
            <h2>Family Board hit a snag</h2>
            <p>Something crashed while loading. Your tasks are safe in the database.</p>
            <p className="muted">{this.state.error.message}</p>
            <button type="button" className="primary" onClick={() => {
              const url = new URL(window.location.href);
              url.searchParams.set('v', Date.now().toString(36));
              window.location.replace(url.toString());
            }}>Reload board</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
