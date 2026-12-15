// The network CLI sees only network/ at /work. Stage source, never credentials or node_modules.
const fs = require('node:fs');
const root = '../network/artifacts';
fs.mkdirSync(root, { recursive: true });
const path = fs.mkdtempSync(root + '/chainpermit-');
for (const file of ['package.json', 'package-lock.json', 'tsconfig.json', 'scripts/prepare.cjs', 'src']) {
  fs.cpSync(file, path + '/' + file, { recursive: true });
}
fs.writeFileSync(path + '/staged.json', '{"frozen":true}\n');
console.log(path);
