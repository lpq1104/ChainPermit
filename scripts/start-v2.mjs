import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const children = new Set();
const services = [
  ['supplier', 3102, 'dist/src/main.js'],
  ['procurement', 3101, 'dist/src/server.js'],
  ['audit', 3103, '--import', 'tsx', 'src/serve.ts'],
  ['agent', 3104, 'dist/src/main.js'],
  ['gateway', 3100, 'services/gateway/main.mjs'],
  ['web', 5173, 'node_modules/vite/bin/vite.js', '--mode', 'v2', '--host', '127.0.0.1'],
];

async function probe(name, port) {
  const auth = name === 'gateway' || name === 'web';
  try {
    const result = await fetch(`http://127.0.0.1:${port}${auth ? '/auth/me' : '/health'}`,
      { signal: AbortSignal.timeout(8000) });
    const body = await result.json();
    if (auth && result.status === 401 && body.error?.code === 'UNAUTHENTICATED') return 'ready';
    if (body.data?.service !== name || body.data.mode !== 'real') return 'unexpected';
    return result.ok ? 'ready' : 'unhealthy';
  } catch (error) {
    return error.cause?.code === 'ECONNREFUSED' ? 'offline' : 'unexpected';
  }
}

function launch(name, args) {
  const directory = resolve(root, name === 'web' ? 'web' : 'services/' + name);
  const config = parseEnv(readFileSync(resolve(directory, '.env.v2'), 'utf8'));
  const child = spawn(process.execPath, args, {
    cwd: name === 'gateway' ? root : directory,
    env: { ...process.env, ...config },
    stdio: 'inherit',
  });
  children.add(child);
  child.on('exit', () => children.delete(child));
  return child;
}

function stop() {
  for (const child of children) child.kill();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  for (const [name, port, ...args] of services) {
    let state = await probe(name, port);
    if (state === 'offline') {
      const child = launch(name, args);
      for (let attempt = 0; attempt < 60 && state === 'offline'; attempt++) {
        await delay(500);
        if (child.exitCode !== null) break;
        state = await probe(name, port);
      }
    }
    if (state === 'unexpected' || state === 'offline') throw new Error(`${name} :${port} ${state}`);
    console.log(`${name} :${port} ${state}`);
    if (state === 'unhealthy') process.exitCode = 1;
  }
  console.log('http://localhost:5173/supervisor');
} catch (error) {
  stop();
  console.error(error.message);
  process.exitCode = 1;
}
