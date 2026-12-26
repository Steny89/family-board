import { useEffect, useState } from 'react';

const COLUMNS = [
  { id: 'todo', label: 'To do', accent: '#2dd4bf' },
  { id: 'in_progress', label: 'In Progress', accent: '#60a5fa' },
  { id: 'questions', label: 'Questions', accent: '#c084fc' },
  { id: 'waiting', label: 'Waiting', accent: '#fbbf24' },
  { id: 'done', label: 'Done', accent: '#4ade80' },
] as const;

const PEOPLE = ['Jesse', 'Kristen', 'Sereane'] as const;

function useClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

export default function App() {
  const now = useClock();
  const [postingAs, setPostingAs] = useState<(typeof PEOPLE)[number]>('Jesse');

  const dateLabel = now.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    timeZone: 'America/Chicago',
  });
  const timeLabel = now.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'America/Chicago',
  });

  return (
    <div className="shell">
      <header className="header">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">⌂</div>
          <div>
            <h1>Family Board</h1>
            <p>Everyone on the same page</p>
          </div>
        </div>
        <div className="clock">
          <span className="clock-date">{dateLabel}</span>
          <span className="clock-time">{timeLabel}</span>
        </div>
        <div className="posting" role="group" aria-label="Posting as">
          <span className="posting-label">Posting as</span>
          {PEOPLE.map((person) => (
            <button
              key={person}
              type="button"
              className={`chip${postingAs === person ? ' chip-active' : ''}`}
              aria-pressed={postingAs === person}
              onClick={() => setPostingAs(person)}
            >
              <span className="avatar" aria-hidden="true">{person[0]}</span>
              {person}
            </button>
          ))}
        </div>
        <button type="button" className="add-button">+ Add task</button>
      </header>

      <main className="board">
        {COLUMNS.map((col) => (
          <section key={col.id} className="column" aria-label={col.label}>
            <h2 className="column-title">
              <span className="column-dot" style={{ background: col.accent }} />
              {col.label}
              <span className="column-count">0</span>
            </h2>
            <div className="column-empty">Nothing here yet</div>
          </section>
        ))}
      </main>

      <footer className="footer">
        Phase 0 shell — login and live data land in Phases 1–2.
      </footer>
    </div>
  );
}
