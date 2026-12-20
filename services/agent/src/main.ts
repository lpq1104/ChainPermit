import { configuration } from './config.js';
import { createAgent } from './server.js';
import { localReal } from './local-real.js';

async function startupConfig() {
  const check = process.argv.includes('--check-real');
  if (!check && !process.argv.includes('--local-real')) return configuration(process.env);
  try {
    const config = await localReal(process.env);
    if (check) {
      console.log('real 预检通过：采购与供应商健康，模型密钥' +
        (config.model.key ? '已配置' : '未配置') + '（未请求模型，未验证令牌权限）');
      process.exit(0);
    }
    if (!config.model.key) throw new Error('请配置本机 DEEPSEEK_API_KEY');
    return config;
  } catch (error) {
    console.error('real 预检失败', error instanceof Error ? error.message : '请核对本机配置');
    process.exit(1);
  }
}

const config = await startupConfig();
const agent = createAgent(config);
agent.server.listen(config.port, config.host, () => {
  console.log(`6号 agent ${config.mode} http://${config.host}:${config.port}`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void agent.close().catch(() => { process.exitCode = 1; });
  });
}
