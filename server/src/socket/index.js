import crypto from 'node:crypto';
import { Server } from 'socket.io';
import { config } from '../config.js';
import { userFromToken, verifyTokenPayload } from '../middleware/auth.js';
import { getCachedBuzzerKey, Tournament, Battle, Team } from '../models/index.js';
import { setIO, getSnapshot, emitBuzzAccepted, emitPresence, broadcastState } from '../services/broadcast.js';
import { executeCommand, executeDeviceBuzz } from '../services/commands.js';
import { idStr } from '../utils/random.js';

function safeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function snapshotFor(snap, role) {
  if (!snap) return null;
  if (role === 'host') return snap.host;
  if (role === 'buzzer') return snap.buzzer;
  return snap.pub;
}

/**
 * Rooms:
 *  - "hosts":   authenticated admin/host sockets → full state + presence, can send host:cmd
 *  - "public":  audience screens → sanitized state, fx, sound config
 *  - "buzzers": podium buzzers → minimal battle state, no audience fx/sound
 */
export function initSocket(httpServer) {
  const io = new Server(httpServer, {
    cors: { origin: config.clientOrigin, credentials: true },
    pingInterval: 25000,
    pingTimeout: 20000,
    maxHttpBufferSize: 1e6,
    connectionStateRecovery: { maxDisconnectionDuration: 2 * 60 * 1000 },
  });
  setIO(io);

  let presenceTimer = null;
  const collectPresence = () => {
    let hosts = 0;
    let audience = 0;
    let buzzerA = 0;
    let buzzerB = 0;
    for (const [, s] of io.sockets.sockets) {
      if (s.data.role === 'host') hosts += 1;
      else if (s.data.role === 'buzzer') {
        if (s.data.buzzSide === 'A') buzzerA += 1;
        else if (s.data.buzzSide === 'B') buzzerB += 1;
      } else {
        audience += 1;
      }
    }
    return { hosts, audience, buzzerA, buzzerB };
  };
  const schedulePresence = () => {
    if (presenceTimer) return;
    presenceTimer = setTimeout(() => {
      presenceTimer = null;
      emitPresence(collectPresence());
    }, 80);
  };

  io.use(async (socket, next) => {
    try {
      const { token, buzzerKey, side, role } = socket.handshake.auth || {};
      if (role === 'host' || token) {
        const user = await userFromToken(token);
        if (!user) return next(new Error('unauthorized'));
        socket.data.user = user;
        socket.data.token = token;
        socket.data.role = 'host';
      } else if (role === 'buzzer' || buzzerKey) {
        const expected = await getCachedBuzzerKey();
        if (!safeEqualStr(buzzerKey, expected) || !['A', 'B'].includes(side)) {
          return next(new Error('invalid_buzzer_key'));
        }
        socket.data.buzzSide = side;
        socket.data.role = 'buzzer';
      } else {
        socket.data.role = 'public';
      }
      next();
    } catch (e) {
      console.error('[socket:auth]', e.message);
      next(new Error('auth_error'));
    }
  });

  io.on('connection', async (socket) => {
    const role = socket.data.role || 'public';
    const room = role === 'host' ? 'hosts' : role === 'buzzer' ? 'buzzers' : 'public';
    socket.join(room);
    socket.on('error', (err) => console.error('[socket]', err.message));

    schedulePresence();
    socket.on('disconnect', schedulePresence);

    if (role === 'host') {
      socket.emit('presence', collectPresence());
    }

    if (!socket.recovered) {
      const snap = await getSnapshot().catch(() => null);
      if (snap) socket.emit('state', snapshotFor(snap, role));
    }

    let syncTokens = 5;
    let lastSyncRefill = Date.now();
    socket.on('sync', async (ack) => {
      if (typeof ack !== 'function') return;
      const now = Date.now();
      syncTokens = Math.min(5, syncTokens + ((now - lastSyncRefill) / 1000) * 5);
      lastSyncRefill = now;
      if (syncTokens < 1) return ack(null);
      syncTokens -= 1;
      const s = await getSnapshot().catch(() => null);
      ack(snapshotFor(s, role));
    });

    socket.on('time:ping', (clientSent, ack) => {
      if (typeof ack === 'function') ack({ clientSent, serverNow: Date.now() });
    });

    if (role === 'host') {
      let tokens = 20;
      let lastRefill = Date.now();
      socket.on('host:cmd', async (msg, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        if (!verifyTokenPayload(socket.data.token)) {
          reply({ ok: false, error: 'Session expired. Please sign in again.', code: 'UNAUTHORIZED' });
          socket.disconnect(true);
          return;
        }
        const now = Date.now();
        tokens = Math.min(20, tokens + ((now - lastRefill) / 1000) * 20);
        lastRefill = now;
        if (tokens < 1) return reply({ ok: false, error: 'Too many requests.' });
        tokens -= 1;
        try {
          const result = await executeCommand(String(msg?.type || ''), msg?.payload, { user: socket.data.user });
          reply({ ok: true, result });
        } catch (e) {
          if (!e.status) console.error('[host:cmd]', msg?.type, e);
          reply({ ok: false, error: e.status ? e.message : 'Server error — please try again.', code: e.code });
        }
      });
    }

    if (role === 'buzzer') {
      let last = 0;
      socket.on('buzzer:hello', async (ack) => {
        if (typeof ack !== 'function') return;
        try {
          const t = await Tournament.findOne({ status: 'active', activeBattle: { $ne: null } }).select('activeBattle').lean();
          const b = t ? await Battle.findById(t.activeBattle).select('teamA teamB').lean() : null;
          if (!b) return ack({ side: socket.data.buzzSide, team: null });
          const team = await Team.findById(socket.data.buzzSide === 'A' ? b.teamA : b.teamB).select('teamName').lean();
          ack({ side: socket.data.buzzSide, team: team ? { id: idStr(team._id), teamName: team.teamName } : null });
        } catch (e) {
          console.error('[buzzer:hello]', e.message);
          ack({ side: socket.data.buzzSide, team: null });
        }
      });
      socket.on('buzzer:press', async (ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        const now = Date.now();
        if (now - last < 250) return reply({ accepted: false, reason: 'debounced' });
        last = now;
        let replied = false;
        const sendReply = (res) => {
          if (replied) return;
          replied = true;
          reply(res);
        };
        try {
          const res = await executeDeviceBuzz(socket.data.buzzSide, {
            onAccepted: (accepted) => {
              sendReply({ accepted: true, side: accepted.side });
              emitBuzzAccepted(accepted);
            },
          });
          sendReply(res);
        } catch (e) {
          if (replied) {
            console.error('[buzzer:press:persist]', e);
            broadcastState().catch(() => {});
          } else {
            sendReply({ accepted: false, reason: e.status ? e.message : 'error' });
          }
        }
      });
    }
  });

  return io;
}
