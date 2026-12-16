import { copyFileSync, mkdirSync } from 'node:fs';

// Keep the service's dist/src entry points stable while compiling the chaincode's source.
const output = new URL('../src/generated/', import.meta.url);
mkdirSync(output, { recursive: true });
copyFileSync(new URL('../../../shared/chainpermit.ts', import.meta.url), new URL('chainpermit.ts', output));
