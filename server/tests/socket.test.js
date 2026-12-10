import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import mongoose from 'mongoose';
import { io as createClient } from 'socket.io-client';
import { connectDB } from '../src/db.js';
import app from '../src/app.js';
import { initSocket } from '../src/socket/index.js';
import {
  User, Team, Question, Tournament, Round, Battle, AnswerAttempt, TournamentEvent, Setting, ensureDefaultCategories, getSettings,
} from '../src/models/index.js';
import { signToken } from '../src/middleware/auth.js';
import { seed } from '../src/seed.js';
import { clearBattleTimer } from '../src/services/timer.js';
import { broadcastState } from '../src/services/broadcast.js';

const URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017/buzz_or_lose_socket_test';

let server;
let ioServer;
let baseUrl;
let adminUser;
let adminToken;
let buzzerKey;

const sockets = [];
function connectSock(auth) {
  const s = createClient(baseUrl, { auth, transports: ['websocket'], forceNew: true });
  sockets.push(s);
  return s;
}
function waitForEvent(sock, event, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timed out waiting for ${event}`)), timeoutMs);
    sock.once(event, (data) => {
      clearTimeout(t);
      resolve(data);
    });
  });
}

before(async () => {
  await connectDB(URI);
  server = http.createServer(app);
  ioServer = initSocket(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  sockets.forEach((s) => s.disconnect());
  clearBattleTimer();
  await new Promise((resolve) => ioServer.close(() => server.close(resolve)));
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

beforeEach(async () => {
  sockets.splice(0).forEach((s) => s.disconnect());
  clearBattleTimer();
  await Promise.all([User, Team, Question, Tournament, Round, Battle, AnswerAttempt, TournamentEvent, Setting].map((m) => m.deleteMany({})));
  await Promise.all([Battle, AnswerAttempt].map((m) => m.syncIndexes()));
  await ensureDefaultCategories();
  await seed();
  adminUser = await User.create({ name: 'Socket Admin', email: 'sock@arena.local', password: 'secret-password', role: 'admin' });
  adminToken = signToken(adminUser);
  buzzerKey = (await getSettings()).buzzerKey;
  await broadcastState();
});

test('socket auth rejects invalid host token and invalid buzzer key', async () => {
  const badHost = connectSock({ role: 'host', token: 'bad-token' });
  const hostErr = await waitForEvent(badHost, 'connect_error');
  assert.equal(hostErr.message, 'unauthorized');

  const missingHost = connectSock({ role: 'host', token: '' });
  const missingErr = await waitForEvent(missingHost, 'connect_error');
  assert.equal(missingErr.message, 'unauthorized');

  const badBuzz = connectSock({ role: 'buzzer', buzzerKey: 'wrong', side: 'A' });
  const buzzErr = await waitForEvent(badBuzz, 'connect_error');
  assert.equal(buzzErr.message, 'invalid_buzzer_key');
});

test('fast-path buzzer press locks simultaneous buzzes, updates audience via battle:live, and skips fx on buzzers', async () => {
  const host = connectSock({ role: 'host', token: adminToken });
  const audience = connectSock({ role: 'public' });
  const buzzerA = connectSock({ role: 'buzzer', buzzerKey, side: 'A' });
  const buzzerB = connectSock({ role: 'buzzer', buzzerKey, side: 'B' });

  await Promise.all([
    waitForEvent(host, 'state'),
    waitForEvent(audience, 'state'),
    waitForEvent(buzzerA, 'state'),
    waitForEvent(buzzerB, 'state'),
  ]);

  let buzzerSawFx = false;
  buzzerA.on('fx', () => {
    buzzerSawFx = true;
  });

  const emitCmd = (type, payload = {}) =>
    new Promise((resolve) => host.emit('host:cmd', { type, payload }, resolve));

  assert.equal((await emitCmd('tournament.start', { questionsPerBattle: 2 })).ok, true);
  await emitCmd('wheel.spin');
  const spin2 = await emitCmd('wheel.spin');
  const battleId = spin2.result.battleId;
  assert.equal((await emitCmd('battle.start', { battleId })).ok, true);
  assert.equal((await emitCmd('battle.showQuestion')).ok, true);
  const startLiveP = waitForEvent(buzzerA, 'battle:live');
  assert.equal((await emitCmd('battle.startTimer', { leadInMs: 250 })).ok, true);

  const startLive = await startLiveP;
  assert.equal(startLive.live.phase, 'buzz_open');
  assert.ok(startLive.live.timer.startsAt > startLive.serverNow);

  // Early press during 1-2-3 lead-in is rejected with reason: 'countdown'
  const earlyAck = await new Promise((resolve) => buzzerA.emit('buzzer:press', resolve));
  assert.deepEqual(earlyAck, { accepted: false, reason: 'countdown' });

  // Wait for lead-in + debounce window to pass so both buzzers can race fairly
  await new Promise((r) => setTimeout(r, 290));

  // Ensure buzzerA also has authoritative buzz_open state
  await new Promise((resolve) => {
    const check = (s) => {
      if (s?.battle?.live?.phase === 'buzz_open') {
        buzzerA.off('state', check);
        resolve();
      }
    };
    buzzerA.on('state', check);
    buzzerA.emit('sync', check);
  });

  const liveDeltaP = waitForEvent(audience, 'battle:live');
  const buzzFxP = waitForEvent(audience, 'fx');
  const persistedStateP = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Timed out waiting for persisted answering state')), 4000);
    const onState = (s) => {
      if (s?.battle?.live?.phase === 'answering') {
        clearTimeout(t);
        buzzerA.off('state', onState);
        resolve(s);
      }
    };
    buzzerA.on('state', onState);
  });
  const [ackA, ackB] = await Promise.all([
    new Promise((resolve) => buzzerA.emit('buzzer:press', resolve)),
    new Promise((resolve) => buzzerB.emit('buzzer:press', resolve)),
  ]);

  assert.equal([ackA.accepted, ackB.accepted].filter(Boolean).length, 1, `acks: ${JSON.stringify([ackA, ackB])}`);
  const delta = await liveDeltaP;
  assert.equal(delta.battleId, String(battleId));
  assert.equal(delta.live.phase, 'answering');

  const fx = await buzzFxP;
  assert.equal(fx.type, 'buzz');
  assert.equal(buzzerSawFx, false);

  const persisted = await persistedStateP;
  assert.equal(persisted.battle.live.phase, 'answering');

  // Buzzer sync returns slim state (only the 2 active teams, no roundBattles)
  const slim = await new Promise((resolve) => buzzerB.emit('sync', resolve));
  assert.equal(slim.roundBattles, undefined);
  assert.equal(Object.keys(slim.teams).length, 2);
  assert.ok(slim.bootId);
  assert.ok(typeof slim.version === 'number');
});
