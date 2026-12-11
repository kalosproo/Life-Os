import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut } from 'firebase/auth';
import { deleteField, doc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore';
import { auth, db, googleProvider } from './firebase';
import BlackBoxCard from './BlackBoxCard';

const VB_W = 1000;
const VB_H = 380;
const PAD_L = 46;
const PAD_R = 26;
const PAD_T = 28;
const PAD_B = 46;
const CHART_W = VB_W - PAD_L - PAD_R;
const CHART_H = VB_H - PAD_T - PAD_B;

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function daysInMonth(year, month) {
  return new Date(year, month + 1, 0).getDate();
}

function monthKey(year, month) {
  return `${year}-${String(month + 1).padStart(2, '0')}`;
}

function localMonthKey(year, month) {
  return `entries:${monthKey(year, month)}`;
}

function normalizeEntries(value) {
  return Object.fromEntries(
    Object.entries(value || {})
      .map(([day, entry]) => {
        const rating = typeof entry === 'number' ? entry : Number(entry?.rating);
        const rawNote = typeof entry === 'object' && entry !== null ? entry.note : '';
        const note = typeof rawNote === 'string' ? rawNote.slice(0, 200) : '';
        return [String(Number(day)), { rating, note }];
      })
      .filter(([day, entry]) => Number(day) >= 1 && Number(day) <= 31 && entry.rating >= 1 && entry.rating <= 10),
  );
}

function entryRating(entry) {
  return entry?.rating;
}

function xForDay(day, total) {
  if (total <= 1) return PAD_L + CHART_W / 2;
  return PAD_L + ((day - 1) / (total - 1)) * CHART_W;
}

function yForRating(rating) {
  const r = Math.min(10, Math.max(1, rating));
  return PAD_T + CHART_H - ((r - 1) / 9) * CHART_H;
}


function buildSmoothPath(points) {
  if (points.length < 2) return '';
  let d = `M ${points[0].x} ${points[0].y}`;
  for (let i = 0; i < points.length - 1; i++) {
    const prev = points[i - 1] || points[i];
    const curr = points[i];
    const next = points[i + 1];
    const after = points[i + 2] || next;
    const cp1x = curr.x + (next.x - prev.x) / 6;
    const cp1y = curr.y + (next.y - prev.y) / 6;
    const cp2x = next.x - (after.x - curr.x) / 6;
    const cp2y = next.y - (after.y - curr.y) / 6;
    d += ` C ${cp1x} ${cp1y} ${cp2x} ${cp2y} ${next.x} ${next.y}`;
  }
  return d;
}

function groupConsecutive(days, entries) {
  const segments = [];
  let current = [];
  for (const day of days) {
    if (entries[day] !== undefined) {
      current.push(day);
    } else {
      if (current.length) segments.push(current);
      current = [];
    }
  }
  if (current.length) segments.push(current);
  return segments;
}

export default function EmotionTracker() {
  const today = useMemo(() => new Date(), []);
  const [year, setYear] = useState(today.getFullYear());
  const [month, setMonth] = useState(today.getMonth());
  const [entries, setEntries] = useState({});
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState('');
  const [syncStatus, setSyncStatus] = useState('Local mode');
  const [selectedDay, setSelectedDay] = useState(null);
  const [exporting, setExporting] = useState(false);
  const svgRef = useRef(null);
  const chipRefs = useRef({});
  const editorRef = useRef(null);
  const dirtyDaysRef = useRef(new Set());

  const total = daysInMonth(year, month);
  const isCurrentMonth = year === today.getFullYear() && month === today.getMonth();
  const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

  useEffect(() => onAuthStateChanged(auth, (nextUser) => {
    setUser(nextUser);
    setAuthReady(true);
  }), []);

  useEffect(() => {
    if (!authReady) return undefined;
    setLoading(true);
    setSelectedDay(null);
    const dirtyDays = new Set();
    dirtyDaysRef.current = dirtyDays;

    if (user) {
      setEntries({});
      setSyncStatus('Connecting…');
      return onSnapshot(
        doc(db, 'users', user.uid, 'emotionMonths', monthKey(year, month)),
        { includeMetadataChanges: true },
        (snapshot) => {
          const syncedEntries = snapshot.exists() ? normalizeEntries(snapshot.data().entries) : {};
          // Keep edits that are still waiting for the debounced write.
          const unsavedDays = [...dirtyDays];
          setEntries(current => {
            const next = { ...syncedEntries };
            for (const day of unsavedDays) {
              if (current[day] === undefined) delete next[day];
              else next[day] = current[day];
            }
            return next;
          });
          setSyncStatus(
            snapshot.metadata.hasPendingWrites || unsavedDays.length ? 'Syncing…'
              : snapshot.metadata.fromCache ? 'Waiting for connection…' : 'Synced ✓',
          );
          setLoading(false);
        },
        (error) => {
          console.error('Failed to listen for mood updates', error);
          setSyncStatus(`Sync failed: ${error.code || error.message || 'listen-failed'}`);
          setLoading(false);
        },
      );
    }

    try {
      const raw = window.localStorage.getItem(localMonthKey(year, month));
      setEntries(raw ? normalizeEntries(JSON.parse(raw)) : {});
      setSyncStatus('Saved on this device');
    } catch (error) {
      setEntries({});
      console.error('Failed to load local moods', error);
      setSyncStatus(`Sync failed: ${error.code || error.message || 'load-failed'}`);
    } finally {
      setLoading(false);
    }
    return undefined;
  }, [authReady, user, year, month]);

  useEffect(() => {
    const dirtyDays = dirtyDaysRef.current;
    if (loading || !authReady || !dirtyDays.size) return undefined;
    const data = normalizeEntries(entries);
    const handle = setTimeout(async () => {
      const daysToSave = [...dirtyDays];
      dirtyDays.clear();
      try {
        if (user) {
          setSyncStatus('Syncing…');
          await setDoc(doc(db, 'users', user.uid, 'emotionMonths', monthKey(year, month)), {
            entries: Object.fromEntries(daysToSave.map(day => [day, data[day] ?? deleteField()])),
            updatedAt: serverTimestamp(),
          }, { merge: true });
          if (dirtyDays === dirtyDaysRef.current && !dirtyDays.size) setSyncStatus('Synced ✓');
        } else {
          window.localStorage.setItem(localMonthKey(year, month), JSON.stringify(data));
          setSyncStatus('Saved on this device');
        }
      } catch (e) {
        console.error('Failed to sync emotion month to Firestore', e);
        if (dirtyDays === dirtyDaysRef.current) {
          daysToSave.forEach(day => dirtyDays.add(day));
          setSyncStatus(`Sync failed: ${e.code || e.message || 'unknown-error'}`);
        }
      }
    }, 350);
    return () => clearTimeout(handle);
  }, [entries, year, month, loading, authReady, user]);

  useEffect(() => {
    if (selectedDay === null) return;
    const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
    if (window.matchMedia('(max-width: 600px)').matches) {
      editorRef.current?.scrollIntoView({ behavior, block: 'nearest' });
    } else {
      chipRefs.current[selectedDay]?.scrollIntoView({ behavior, inline: 'center', block: 'nearest' });
    }
  }, [selectedDay]);

  const goPrev = useCallback(() => {
    setMonth(m => {
      if (m === 0) { setYear(y => y - 1); return 11; }
      return m - 1;
    });
  }, []);

  const goNext = useCallback(() => {
    setMonth(m => {
      if (m === 11) { setYear(y => y + 1); return 0; }
      return m + 1;
    });
  }, []);

  const days = useMemo(() => Array.from({ length: total }, (_, i) => i + 1), [total]);
  const segments = useMemo(() => groupConsecutive(days, entries), [days, entries]);


  const selectDay = useCallback((day) => {
    setSelectedDay(day);
  }, []);

  const handleSliderChange = useCallback((e) => {
    if (selectedDay === null) return;
    const rating = Number(e.target.value);
    dirtyDaysRef.current.add(selectedDay);
    setEntries(prev => ({
      ...prev,
      [selectedDay]: { rating, note: prev[selectedDay]?.note || '' },
    }));
  }, [selectedDay]);

  const handleNoteChange = useCallback((e) => {
    if (selectedDay === null) return;
    const note = e.target.value.slice(0, 200);
    dirtyDaysRef.current.add(selectedDay);
    setEntries(prev => {
      if (prev[selectedDay] === undefined) return prev;
      return {
        ...prev,
        [selectedDay]: { rating: prev[selectedDay].rating, note },
      };
    });
  }, [selectedDay]);

  const signIn = useCallback(async () => {
    setAuthError('');
    setAuthBusy(true);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (error) {
      console.error('Google sign-in failed', error);
      const messages = {
        'auth/popup-blocked': 'Allow pop-ups for this site, then try again.',
        'auth/popup-closed-by-user': 'The Google sign-in window closed. Try again when ready.',
        'auth/unauthorized-domain': 'Google sign-in is unavailable on this URL. This domain must be authorized in Firebase.',
        'auth/operation-not-allowed': 'Google sign-in must be enabled in Firebase.',
        'auth/network-request-failed': 'Check your connection and try again.',
      };
      setAuthError(messages[error.code] || 'Google sign-in failed. Please try again.');
    } finally {
      setAuthBusy(false);
    }
  }, []);

  const signOutUser = useCallback(async () => {
    setAuthError('');
    setAuthBusy(true);
    try {
      await signOut(auth);
    } catch (error) {
      console.error('Sign-out failed', error);
      setAuthError('Unable to sign out. Please try again.');
    } finally {
      setAuthBusy(false);
    }
  }, []);

  const clearSelected = useCallback(() => {
    if (selectedDay === null) return;
    dirtyDaysRef.current.add(selectedDay);
    setEntries(prev => {
      const copy = { ...prev };
      delete copy[selectedDay];
      return copy;
    });
  }, [selectedDay]);

  const exportPNG = useCallback(() => {
    const svgEl = svgRef.current;
    if (!svgEl || exporting) return;
    setExporting(true);
    try {
      const scale = 2;
      const headerH = 60;
      const outW = VB_W * scale;
      const outH = (VB_H + headerH) * scale;

      const clone = svgEl.cloneNode(true);
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
      clone.setAttribute('width', String(VB_W));
      clone.setAttribute('height', String(VB_H));

      const svgString = new XMLSerializer().serializeToString(clone);
      const svg64 = btoa(unescape(encodeURIComponent(svgString)));
      const imgSrc = 'data:image/svg+xml;base64,' + svg64;

      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = outW;
          canvas.height = outH;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#000000';
          ctx.fillRect(0, 0, outW, outH);
          ctx.fillStyle = '#FFFFFF';
          ctx.textBaseline = 'middle';
          ctx.font = `600 ${16 * scale}px -apple-system, Helvetica, Arial, sans-serif`;
          ctx.fillText(`${MONTH_NAMES[month].toUpperCase()} ${year} — EMOTION TRACKER`, 16 * scale, (headerH * scale) / 2);
          ctx.drawImage(img, 0, headerH * scale, outW, VB_H * scale);
          canvas.toBlob(blob => {
            setExporting(false);
            if (!blob) return;
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `emotion-tracker-${year}-${String(month + 1).padStart(2, '0')}.png`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
          }, 'image/png');
        } catch (err) {
          setExporting(false);
        }
      };
      img.onerror = () => setExporting(false);
      img.src = imgSrc;
    } catch (err) {
      setExporting(false);
    }
  }, [month, year, exporting]);

  const loggedCount = Object.keys(entries).length;
  const avg = loggedCount
    ? (Object.values(entries).reduce((a, entry) => a + entry.rating, 0) / loggedCount).toFixed(1)
    : null;

  const tickDays = useMemo(() => {
    if (total <= 15) return days;
    const set = new Set([1, total]);
    for (let d = 5; d < total; d += 5) set.add(d);
    return Array.from(set).sort((a, b) => a - b);
  }, [days, total]);

  const selectedX = selectedDay !== null ? xForDay(selectedDay, total) : null;
  const selectedY = selectedDay !== null && entries[selectedDay] !== undefined
    ? yForRating(entryRating(entries[selectedDay]))
    : null;
  const bandWidth = CHART_W / Math.max(total - 1, 1);

  return (
    <div className="life-shell">
      <header className="life-topbar">
        <div className="life-brand">
          <span className="life-mark" aria-hidden="true">✳</span>
          <span>Life OS</span>
        </div>
        <div className="life-account">
          <span className="life-status" role="status">{syncStatus}</span>
          <button className="et-login-btn" onClick={user ? signOutUser : signIn} disabled={!authReady || authBusy}>
            {authBusy ? 'Please wait…' : user ? 'Sign out' : 'Sign in with Google'}
          </button>
        </div>
      </header>

      <main className="et-root">
        {authError && <p className="life-error" role="alert">{authError}</p>}
        <header className="life-intro">
          <div>
            <h1>Emotion Tracker</h1>
            <p>Track how you feel and reflect on your month.</p>
          </div>
          <button className="et-export-btn" onClick={exportPNG} disabled={exporting}>
            {exporting ? 'Exporting…' : 'Export PNG'}
          </button>
        </header>

        <div className="life-dashboard">
          <section className="life-card life-trend" aria-labelledby="month-heading">
            <header className="life-card-header">
              <div>
                <p className="life-label">Monthly trend</p>
                <h2 id="month-heading">{MONTH_NAMES[month]} {year}</h2>
              </div>
              <div className="life-month-nav">
                <button className="et-nav-btn" onClick={goPrev} aria-label="Previous month">‹</button>
                <button className="et-nav-btn" onClick={goNext} aria-label="Next month">›</button>
              </div>
            </header>
            <div className="et-fade" style={{ opacity: loading ? 0.35 : 1 }}>
              <svg
                ref={svgRef}
                viewBox={`0 0 ${VB_W} ${VB_H}`}
                className="life-chart"
                role="img"
                aria-label={`Emotion ratings for ${MONTH_NAMES[month]} ${year}`}
                preserveAspectRatio="none"
              >
                {selectedX !== null && (
                  <rect
                    x={selectedX - bandWidth / 2} y={PAD_T}
                    width={bandWidth} height={CHART_H}
                    fill="none"
                    stroke="#FFFFFF" strokeOpacity={0.28} strokeDasharray="3 4"
                  />
                )}

                {days.map(d => (
                  <line
                    key={`v${d}`}
                    x1={xForDay(d, total)} x2={xForDay(d, total)}
                    y1={PAD_T} y2={PAD_T + CHART_H}
                    stroke="#FFFFFF" strokeOpacity={0.08}
                  />
                ))}

                {Array.from({ length: 10 }, (_, i) => i + 1).map(r => (
                  <g key={r}>
                    <line
                      x1={PAD_L} x2={VB_W - PAD_R}
                      y1={yForRating(r)} y2={yForRating(r)}
                      stroke="#FFFFFF" strokeOpacity={r === 1 || r === 10 ? 0.25 : 0.08}
                    />
                    <text x={PAD_L - 10} y={yForRating(r) + 3} textAnchor="end" className="life-axis-label" fontSize={13} style={styles.axisLabel}>{r}</text>
                  </g>
                ))}

                <rect x={PAD_L} y={PAD_T} width={CHART_W} height={CHART_H} fill="none" stroke="#565656" strokeWidth={1} />

                {isCurrentMonth && (
                  <line
                    x1={xForDay(today.getDate(), total)} x2={xForDay(today.getDate(), total)}
                    y1={PAD_T} y2={PAD_T + CHART_H}
                    stroke="#FFFFFF" strokeWidth={1} strokeDasharray="2 3"
                  />
                )}

                {selectedX !== null && selectedY !== null && (
                  <>
                    <line x1={PAD_L} x2={selectedX} y1={selectedY} y2={selectedY} stroke="#FFFFFF" strokeWidth={1} strokeDasharray="2 3" />
                    <line x1={selectedX} x2={selectedX} y1={selectedY} y2={PAD_T + CHART_H} stroke="#FFFFFF" strokeWidth={1} strokeDasharray="2 3" />
                  </>
                )}

                {segments.map((seg, i) => (
                  <path
                    key={i}
                    d={buildSmoothPath(seg.map(d => ({ x: xForDay(d, total), y: yForRating(entryRating(entries[d])) })))}
                    fill="none" stroke="#ffffff" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round"
                  />
                ))}

                {tickDays.map(d => (
                  <text key={d} x={xForDay(d, total)} y={VB_H - PAD_B + 30} textAnchor="middle" className={d === total - 1 ? "life-axis-label life-adjacent-tick" : "life-axis-label"} fontSize={13} style={styles.axisLabel}>{d}</text>
                ))}

                {days.map(d => {
                  const hasEntry = entries[d] !== undefined;
                  const y = hasEntry ? yForRating(entryRating(entries[d])) : PAD_T + CHART_H;
                  const isSelected = selectedDay === d;
                  return (
                    <circle
                      key={d}
                      cx={xForDay(d, total)} cy={y}
                      r={isSelected ? 6.5 : hasEntry ? 4 : 3}
                      fill={hasEntry ? '#ffffff' : '#000000'}
                      stroke={isSelected ? "#ffffff" : "#9a9a9a"}
                      strokeWidth={hasEntry ? 0 : 1.5}
                    />
                  );
                })}

                {selectedX !== null && selectedY !== null && (
                  <g>
                    <rect x={selectedX - 14} y={selectedY - 28} width={28} height={20} rx={5} fill="#ffffff" />
                    <text x={selectedX} y={selectedY - 14} textAnchor="middle" style={styles.chipLabel}>
                      {entryRating(entries[selectedDay])}
                    </text>
                  </g>
                )}

              </svg>
            </div>

            <div className="life-label life-day-label">Choose a day</div>
            <div className="et-chip-row" style={{ '--first-day-column': new Date(year, month, 1).getDay() + 1 }}>
              {WEEKDAYS.map(day => <span key={day} className="life-weekday" aria-hidden="true">{day}</span>)}
              {days.map(d => {
                const hasEntry = entries[d] !== undefined;
                const isSelected = selectedDay === d;
                return (
                  <button
                    key={d}
                    ref={el => { chipRefs.current[d] = el; }}
                    className="et-chip"
                    data-logged={hasEntry}
                    aria-pressed={isSelected}
                    aria-current={isCurrentMonth && d === today.getDate() ? "date" : undefined}
                    onClick={() => selectDay(d)}
                    aria-label={`Day ${d}${hasEntry ? `, rated ${entryRating(entries[d])}` : ', not logged'}`}
                  >
                    {d}
                  </button>
                );
              })}
            </div>
          </section>
          <aside className="life-aside">
            <section className="life-card life-summary" aria-label="Monthly summary">
              <div><strong>{loading ? '—' : loggedCount}<small> / {total}</small></strong><span>Days logged</span></div>
              <div><strong>{loading ? '—' : avg ?? '—'}<small> / 10</small></strong><span>Average mood</span></div>
            </section>

            <section ref={editorRef} className="life-card life-editor" aria-labelledby="check-in-heading">
              <h2 id="check-in-heading">Daily check-in</h2>
              {selectedDay === null ? (
                <div className="life-placeholder">Choose a day to record a rating or add a note.</div>
              ) : (
                <div>
                  <div className="life-editor-header">
                    <span className="life-label">{MONTH_NAMES[month]} {selectedDay}</span>
                    <button className="et-close-btn" onClick={() => setSelectedDay(null)} aria-label="Close">×</button>
                  </div>
                  <div className="life-rating">
                    <input
                      type="range" min={1} max={10} step={1}
                      className="et-slider"
                      value={entryRating(entries[selectedDay]) ?? 5}
                      onChange={handleSliderChange}
                      aria-label={`Emotion rating for day ${selectedDay}`}
                    />
                    <span className="life-rating-value">{entryRating(entries[selectedDay]) ?? '–'}</span>
                  </div>
                  <textarea
                    className="life-note"
                    value={entries[selectedDay]?.note || ''}
                    onChange={handleNoteChange}
                    maxLength={200}
                    placeholder={entries[selectedDay] === undefined ? "Set a rating to add a note" : "Optional note (200 characters max)"}
                    disabled={entries[selectedDay] === undefined}
                    aria-label={`Optional note for day ${selectedDay}`}
                  />
                  <div className="life-note-count">{(entries[selectedDay]?.note || '').length}/200</div>
                  {entries[selectedDay] !== undefined && (
                    <button className="et-clear-btn" onClick={clearSelected}>Clear entry</button>
                  )}
                </div>
              )}
            </section>

            <BlackBoxCard
              enabled={Boolean(isCurrentMonth && entries[today.getDate()] !== undefined)}
              todayKey={todayKey}
            />
          </aside>
        </div>
      </main>
    </div>
  );
}

const styles = {
  axisLabel: { fill: '#bfbfbf', fontWeight: 500, fontFamily: 'system-ui, sans-serif' },
  chipLabel: { fontSize: 12, fill: '#000000', fontWeight: 700, fontFamily: 'system-ui, sans-serif' },
};
