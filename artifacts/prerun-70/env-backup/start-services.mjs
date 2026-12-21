// 脱离当前 shell 启动三服务：detached + unref，日志写 env-backup/logs。
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { join } from 'node:path';

const REPO = 'd:\\区块链';
const LOG = join(REPO, 'artifacts', 'prerun-70', 'env-backup', 'logs');
const node = process.execPath;

const SERVICES = [
  { name: 'procurement', cwd: join(REPO, 'services', 'procurement'), args: ['--env-file=.env', 'dist/src/server.js'] },
  { name: 'supplier', cwd: join(REPO, 'services', 'supplier'), args: ['--env-file-if-exists=.env', 'dist/src/main.js'] },
  { name: 'audit', cwd: join(REPO, 'services', 'audit'), args: ['--env-file-if-exists=.env', '--import', 'tsx', 'src/serve.ts'] },
];

const only = process.argv.slice(2);
for (const service of SERVICES.filter((item) => only.length === 0 || only.includes(item.name))) {
  const out = openSync(join(LOG, `${service.name}.out.log`), 'a');
  const err = openSync(join(LOG, `${service.name}.err.log`), 'a');
  const child = spawn(node, service.args, {
    cwd: service.cwd, detached: true, windowsHide: true, stdio: ['ignore', out, err],
  });
  child.unref();
  console.log(`${service.name} pid=${child.pid}`);
}
