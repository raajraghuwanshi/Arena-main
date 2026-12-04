import http from 'node:http';
import mongoose from 'mongoose';
import { config } from './config.js';
import { connectDB } from './db.js';
import app from './app.js';
import { initSocket } from './socket/index.js';
import { User, ensureDefaultCategories, getSettings } from './models/index.js';
import { recoverLiveBattle } from './services/battleEngine.js';
import { broadcastState } from './services/broadcast.js';
import { clearBattleTimer } from './services/timer.js';

async function ensureAdmin() {
  if (await User.exists({})) return;
  if (!config.admin.password) {
    console.warn('[setup] No users exist and ADMIN_PASSWORD is not set — set it in server/.env to create the first admin.');
    return;
  }
  await User.create({ name: config.admin.name, email: config.admin.email, password: config.admin.password, role: 'admin' });
  console.log(`[setup] Admin account created for ${config.admin.email} (password from server/.env)`);
}

async function main() {
  await connectDB();
  await ensureDefaultCategories();
  await getSettings();
  await ensureAdmin();

  const server = http.createServer(app);
  const io = initSocket(server);

  const live = await recoverLiveBattle();
  if (live) console.log(`[recovery] Live battle #${live.battleNumber} restored (phase: ${live.live.phase})`);
  await broadcastState();

  server.listen(config.port, () => {
    console.log(`\n  BUZZ OR LOSE – THE ARENA  ·  API + realtime on http://localhost:${config.port}\n`);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearBattleTimer();
    const force = setTimeout(() => process.exit(0), 5000);
    force.unref();
    io.close(() => {
      server.close(() => {
        mongoose.disconnect().finally(() => process.exit(0));
      });
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error('Failed to start server:', e.message);
  process.exit(1);
});
