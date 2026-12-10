import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import toast from 'react-hot-toast';
import { api, apiUrl, auth, newActionId } from '../lib/api.js';
import { sound, FX_SOUND } from '../lib/sound.js';
import { useAuth } from './AuthContext.jsx';

const LiveCtx = createContext(null);

/**
 * Realtime connection to the arena.
 *  role="host"     → authenticated; receives full state + presence; can send commands.
 *  role="audience" → anonymous; receives sanitized read-only state.
 *  role="buzzer"   → podium device; authenticates with the buzzer key.
 */
export function LiveProvider({ role = 'audience', buzzer, children }) {
  const { user, logout } = useAuth() || {};
  const token = role === 'host' ? auth.token : null;
  const [state, setState] = useState(null);
  const [connected, setConnected] = useState(false);
  const [connError, setConnError] = useState(null);
  const [lbVersion, setLbVersion] = useState(0);
  const [reconnectVersion, setReconnectVersion] = useState(0);
  const [activity, setActivity] = useState([]);
  const [presence, setPresence] = useState(null);
  const offsetRef = useRef(0);
  const clockSyncedRef = useRef(false);
  const bestRttRef = useRef(Infinity);
  const lastBootRef = useRef(null);
  const lastVersionRef = useRef(0);
  const socketRef = useRef(null);
  const fxListeners = useRef(new Set());
  const [pending, setPending] = useState({});

  const applySnapshot = useCallback((s) => {
    if (!s) return;
    if (s.bootId && s.bootId !== lastBootRef.current) {
      lastBootRef.current = s.bootId;
      lastVersionRef.current = 0;
    }
    if (typeof s.version === 'number') {
      if (s.version < lastVersionRef.current) return;
      lastVersionRef.current = s.version;
    }
    if (!clockSyncedRef.current && s.serverNow) {
      offsetRef.current = s.serverNow - Date.now();
    }
    setState(s);
  }, []);

  useEffect(() => {
    sound.setRole(role === 'host' ? 'host' : 'audience');
    const fetchSound = () => {
      if (role === 'buzzer') return;
      fetch(apiUrl('/api/public/sound'))
        .then((r) => r.json())
        .then((c) => sound.configure(c))
        .catch(() => {});
    };
    fetchSound();

    const authPayload =
      role === 'host'
        ? { role: 'host', token }
        : role === 'buzzer'
          ? { role: 'buzzer', buzzerKey: buzzer?.key, side: buzzer?.side }
          : { role: 'public' };

    const socket = io(import.meta.env.VITE_API_URL || undefined, {
      auth: authPayload,
      transports: ['websocket', 'polling'],
      reconnectionDelay: 500,
      reconnectionDelayMax: 4000,
    });
    socketRef.current = socket;

    let burstTimers = [];
    let hadConnected = false;

    const pingOnce = (resetWindow = false) => {
      if (!socket.connected) return;
      if (resetWindow) bestRttRef.current = Infinity;
      const sent = Date.now();
      socket.volatile.emit('time:ping', sent, (res) => {
        if (!res || typeof res.serverNow !== 'number') return;
        const nowTs = Date.now();
        const rtt = nowTs - sent;
        if (rtt <= bestRttRef.current || !clockSyncedRef.current) {
          bestRttRef.current = rtt;
          offsetRef.current = res.serverNow + rtt / 2 - nowTs;
          clockSyncedRef.current = true;
        }
      });
    };

    const syncClockBurst = () => {
      burstTimers.forEach(clearTimeout);
      bestRttRef.current = Infinity;
      pingOnce(true);
      burstTimers = [
        setTimeout(() => pingOnce(false), 180),
        setTimeout(() => pingOnce(false), 450),
      ];
    };

    socket.on('connect', () => {
      setConnected(true);
      setConnError(null);
      syncClockBurst();
      if (hadConnected) {
        setReconnectVersion((v) => v + 1);
        fetchSound();
        socket.emit('sync', (s) => applySnapshot(s));
      }
      hadConnected = true;
    });

    socket.on('disconnect', () => setConnected(false));

    socket.on('connect_error', (e) => {
      setConnected(false);
      setConnError(e.message);
      if (e.message === 'unauthorized' && role === 'host') {
        socket.disconnect();
        logout?.();
      } else if (e.message === 'invalid_buzzer_key' && role === 'buzzer') {
        socket.disconnect();
      }
    });

    socket.on('state', applySnapshot);

    socket.on('battle:live', ({ battleId, live, serverNow }) => {
      if (!battleId || !live) return;
      if (!clockSyncedRef.current && serverNow) offsetRef.current = serverNow - Date.now();
      setState((prev) => {
        if (!prev?.battle || prev.battle.id !== battleId) return prev;
        const cur = prev.battle.live;
        if (cur?.qIndex === live.qIndex) {
          if (live.phase === 'buzz_open' && cur.phase !== 'question') return prev;
          if (live.phase === 'answering' && cur.phase !== 'buzz_open') return prev;
        }
        return { ...prev, battle: { ...prev.battle, live } };
      });
    });

    socket.on('fx', (fx) => {
      if (role !== 'buzzer' && FX_SOUND[fx.type]) sound.play(FX_SOUND[fx.type]);
      fxListeners.current.forEach((fn) => fn(fx));
    });

    socket.on('leaderboard:changed', () => setLbVersion((v) => v + 1));
    socket.on('sound:config', (c) => {
      if (role !== 'buzzer') sound.configure(c);
    });
    socket.on('activity', (ev) => setActivity((list) => [ev, ...list].slice(0, 60)));
    socket.on('presence', setPresence);

    const onVisibility = () => {
      if (document.visibilityState === 'visible' && socket.connected) {
        syncClockBurst();
        socket.emit('sync', (s) => applySnapshot(s));
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    const clockTimer = setInterval(() => pingOnce(true), 30000);

    return () => {
      burstTimers.forEach(clearTimeout);
      clearInterval(clockTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      socket.disconnect();
    };
  }, [role, token, user?.id, buzzer?.key, buzzer?.side, applySnapshot, logout]);

  // Audio may only start after a user gesture
  useEffect(() => {
    const unlock = () => sound.unlock();
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);

  const onFx = useCallback((fn) => {
    fxListeners.current.add(fn);
    return () => fxListeners.current.delete(fn);
  }, []);

  /** Send a host command. Resolves with the result or rejects; errors are toasted. */
  const send = useCallback(async (type, payload = {}, { key = type, success, silent } = {}) => {
    const socket = socketRef.current;
    setPending((p) => ({ ...p, [key]: true }));
    const body = { ...payload };
    if (type === 'battle.mark' || type === 'battle.adjust') body.actionId = body.actionId || newActionId();
    try {
      let reply;
      if (socket?.connected) {
        reply = await new Promise((resolve) => {
          let settled = false;
          const finish = (r) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.off('disconnect', onDrop);
            resolve(r);
          };
          const onDrop = () => finish({ ok: false, error: 'Connection lost. Check your network and retry.' });
          const timer = setTimeout(() => finish({ ok: false, error: 'The server did not respond. Check the connection.' }), 10000);
          socket.once('disconnect', onDrop);
          socket.emit('host:cmd', { type, payload: body }, finish);
        });
      } else {
        reply = await api('/live/command', { method: 'POST', body: { type, payload: body } }).catch((e) => ({ ok: false, error: e.message }));
        if (reply?.ok && reply.state) applySnapshot(reply.state);
      }
      if (!reply?.ok) throw new Error(reply?.error || 'Command failed');
      if (reply.result?.warning) toast(reply.result.warning, { icon: '⚠️' });
      if (success) toast.success(success);
      return reply.result;
    } catch (e) {
      if (!silent) toast.error(e.message);
      throw e;
    } finally {
      setPending((p) => {
        const n = { ...p };
        delete n[key];
        return n;
      });
    }
  }, [applySnapshot]);

  const pressBuzzer = useCallback(() => {
    const socket = socketRef.current;
    if (!socket?.connected) return Promise.resolve({ accepted: false, reason: 'disconnected' });
    return new Promise((resolve) => {
      let done = false;
      const finish = (r) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.off('disconnect', onDrop);
        resolve(r || { accepted: false, reason: 'error' });
      };
      const onDrop = () => finish({ accepted: false, reason: 'disconnected' });
      const timer = setTimeout(() => finish({ accepted: false, reason: 'timeout' }), 4000);
      socket.once('disconnect', onDrop);
      socket.volatile.emit('buzzer:press', finish);
    });
  }, []);

  const now = useCallback(() => Date.now() + offsetRef.current, []);
  const socket = socketRef;

  const value = useMemo(
    () => ({ role, state, connected, connError, send, pressBuzzer, pending, onFx, now, lbVersion, reconnectVersion, activity, presence, socket }),
    [role, state, connected, connError, send, pressBuzzer, pending, onFx, now, lbVersion, reconnectVersion, activity, presence, socket]
  );
  return <LiveCtx.Provider value={value}>{children}</LiveCtx.Provider>;
}

export const useLive = () => useContext(LiveCtx);

export function useFx(handler) {
  const { onFx } = useLive();
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => onFx((fx) => ref.current(fx)), [onFx]);
}
