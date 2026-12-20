// Read only the running service. Do not load .env, credentials or the SQLite database.
const port = process.argv[2] ?? '3102';

class ReadinessError extends Error {}

async function check() {
  if (process.argv.length > 3 || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
    throw new ReadinessError('Usage: npm run check:real -- [port]');
  }
  const response = await fetch('http://127.0.0.1:' + port + '/health', {
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json();
  const data = body?.data;
  if (data?.service !== 'supplier') throw new ReadinessError('Expected supplier service');
  if (data.mode !== 'real' || body.meta?.mode !== 'real') {
    throw new ReadinessError('Expected real mode in both data and meta');
  }
  const deps = data.dependencies;
  if (deps?.sqlite?.status !== 'UP') throw new ReadinessError('SQLite unavailable');
  if (deps?.orgS?.status === 'NOT_CONFIGURED') throw new ReadinessError('OrgS not configured');
  if (deps?.orgS?.status !== 'UP') throw new ReadinessError('OrgS unavailable');
  if (response.status !== 200 || body.ok !== true) throw new ReadinessError('Health check failed');
  console.log('SUPPLIER_READ_READY mode=real sqlite=UP orgS=UP port=' + port);
}

try {
  await check();
} catch (err) {
  // Do not echo arbitrary response bodies, URLs or transport errors.
  const detail =
    err instanceof ReadinessError ? err.message : 'Check the local port and health response';
  console.error('SUPPLIER_NOT_READY', detail);
  process.exitCode = 1;
}
