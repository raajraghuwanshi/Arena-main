import crypto from 'node:crypto';
import { buildSnapshot } from './snapshot.js';

const bootId = crypto.randomUUID();

let io = null;
let version = 0;
let buildEpoch = 0;
let cached = null;
let inflight = null;
let deferredQueue = null;

export const setIO = (instance) => {
  io = instance;
};
export const getIO = () => io;

function dispatchFx(fx) {
  io?.to(['hosts', 'public']).emit('fx', { ...fx, at: fx.at ?? Date.now() });
}

function dispatchLeaderboardChanged() {
  io?.to(['hosts', 'public']).emit('leaderboard:changed', { at: Date.now() });
}

/** Transient effects (animations + sounds) for host & audience screens (not podium buzzers). */
export function emitFx(fx) {
  if (deferredQueue) deferredQueue.fx.push({ ...fx, at: fx.at ?? Date.now() });
  else dispatchFx(fx);
}

/** Host-only live activity feed. */
export function emitActivity(event) {
  io?.to('hosts').emit('activity', event);
}

export function emitLeaderboardChanged() {
  if (deferredQueue) deferredQueue.leaderboard = true;
  else dispatchLeaderboardChanged();
}

/**
 * Buffers fx and leaderboard:changed emitted inside `fn` until after `broadcastState()`
 * pushes the matching authoritative state, so overlays/fetches never race ahead of state.
 */
export async function runWithDeferredEffects(fn) {
  if (deferredQueue) return fn();
  const q = { fx: [], leaderboard: false };
  deferredQueue = q;
  try {
    return await fn();
  } finally {
    deferredQueue = null;
    for (const fx of q.fx) dispatchFx(fx);
    if (q.leaderboard) dispatchLeaderboardChanged();
  }
}

/** Instant low-latency live-state patch sent before DB persistence completes. */
export function emitBattleLive({ battleId, live, serverNow = Date.now() }) {
  io?.to(['hosts', 'public', 'buzzers']).emit('battle:live', { battleId, live, serverNow });
}

/** Instant low-latency buzz notification sent before DB persistence completes. */
export function emitBuzzAccepted({ battleId, live, side, teamId, serverNow }) {
  if (!io) return;
  emitBattleLive({ battleId, live, serverNow });
  dispatchFx({ type: 'buzz', teamId, side, at: serverNow });
}

export function emitPresence(presence) {
  io?.to('hosts').emit('presence', presence);
}

export async function getSnapshot() {
  if (!cached) {
    if (!inflight) {
      const epoch = buildEpoch;
      inflight = buildSnapshot()
        .then((snap) => {
          if (epoch === buildEpoch) {
            version += 1;
            snap.host.version = version;
            snap.host.bootId = bootId;
            snap.pub.version = version;
            snap.pub.bootId = bootId;
            snap.buzzer.version = version;
            snap.buzzer.bootId = bootId;
            cached = snap;
          }
          return snap;
        })
        .finally(() => {
          if (epoch === buildEpoch) inflight = null;
        });
    }
    const snap = await inflight;
    const now = Date.now();
    return {
      host: { ...snap.host, serverNow: now },
      pub: { ...snap.pub, serverNow: now },
      buzzer: { ...snap.buzzer, serverNow: now },
    };
  }
  const now = Date.now();
  return {
    host: { ...cached.host, serverNow: now },
    pub: { ...cached.pub, serverNow: now },
    buzzer: { ...cached.buzzer, serverNow: now },
  };
}

/** Rebuilds the authoritative snapshot and pushes tailored state to hosts, public, and buzzers. */
export async function broadcastState() {
  buildEpoch += 1;
  cached = null;
  inflight = null;
  const snap = await getSnapshot();
  if (io) {
    io.to('hosts').emit('state', snap.host);
    io.to('public').emit('state', snap.pub);
    io.to('buzzers').emit('state', snap.buzzer);
  }
  return snap;
}
