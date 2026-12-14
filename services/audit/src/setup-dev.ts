import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const template = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
const config = template.replace(/^(AUDITOR_TOKEN|MOCK_SUPERVISOR_TOKEN)=$/gm, (_, name) =>
  name + "=" + randomBytes(32).toString("hex"),
);
try {
  writeFileSync(new URL("../.env", import.meta.url), config, { flag: "wx", mode: 0o600 });
  console.log("已生成本地 .env，使用 npm run serve 启动审计服务。");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  console.log("已存在本地 .env，沿用现有配置。");
}
