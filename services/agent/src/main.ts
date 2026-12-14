import { configuration } from './config.js';
import { createAgent } from './server.js';

const config = configuration(process.env);
const agent = createAgent(config);
agent.server.listen(config.port, config.host, () => {
  console.log(`6号 agent ${config.mode} http://${config.host}:${config.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void agent.close().catch(() => { process.exitCode = 1; });
  });
}
