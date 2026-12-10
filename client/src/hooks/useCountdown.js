import { useEffect, useRef, useState } from 'react';
import { useLive } from '../context/LiveContext.jsx';
import { sound } from '../lib/sound.js';

const LEAD_IN_MS = 3000;

/** Live remaining time of the server-authoritative battle timer (plus synced 1-2-3 lead-in). */
export function useCountdown(timer, { ticks = false } = {}) {
  const { now } = useLive();
  const snap = () => {
    const t = now();
    if (!timer?.kind) return { ms: 0, leadInMs: 0, justStarted: false };
    const leadInMs = timer.running && timer.startsAt ? Math.max(0, timer.startsAt - t) : 0;
    const justStarted = !leadInMs && !!timer.running && !!timer.startsAt && t - timer.startsAt < 700;
    if (leadInMs > 0) return { ms: timer.duration ?? 0, leadInMs, justStarted: false };
    if (timer.running && timer.endsAt) return { ms: Math.max(0, timer.endsAt - t), leadInMs: 0, justStarted };
    return { ms: timer.remainingMs ?? 0, leadInMs: 0, justStarted: false };
  };
  const [cur, setCur] = useState(snap);
  const lastSec = useRef(null);
  const lastLeadStep = useRef(null);

  useEffect(() => {
    lastSec.current = null;
    lastLeadStep.current = null;
    let raf;
    const loop = () => {
      const next = snap();
      setCur(next);
      if (ticks && timer?.running) {
        if (next.leadInMs > 0) {
          const step = Math.min(3, Math.max(1, 4 - Math.ceil(next.leadInMs / (LEAD_IN_MS / 3))));
          if (step !== lastLeadStep.current) {
            sound.play('tick');
            lastLeadStep.current = step;
          }
        } else {
          const s = Math.ceil(next.ms / 1000);
          if (s !== lastSec.current && s <= 3 && s > 0) sound.play('tick');
          lastSec.current = s;
        }
      }
      if (timer?.running) raf = requestAnimationFrame(loop);
    };
    loop();
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timer?.kind, timer?.running, timer?.startsAt, timer?.endsAt, timer?.remainingMs]);

  const duration = timer?.duration || 1;
  const inLeadIn = cur.leadInMs > 0;
  const leadInStep = inLeadIn ? Math.min(3, Math.max(1, 4 - Math.ceil(cur.leadInMs / (LEAD_IN_MS / 3)))) : null;
  return {
    ms: cur.ms,
    seconds: Math.ceil(cur.ms / 1000),
    progress: Math.min(1, cur.ms / duration),
    running: !!timer?.running,
    kind: timer?.kind,
    leadInMs: cur.leadInMs,
    inLeadIn,
    leadInStep,
    justStarted: cur.justStarted,
  };
}
