// A staged package already contains a frozen copy of these inputs.
const fs = require('node:fs');
const dest = 'src/generated';
if (!fs.existsSync('staged.json')) {
  const { identities } = require('../../network/identities/identity-map.json');
  const registry = identities.map(({ mspId, role, supplierId, canonicalIdentity }) =>
    ({ mspId, role, supplierId, canonicalIdentity }));
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(dest + '/registry.json', JSON.stringify(registry, null, 2) + '\n');
  fs.copyFileSync('../shared/chainpermit.ts', dest + '/chainpermit.ts');
}
