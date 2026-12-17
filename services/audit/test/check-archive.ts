import { readArchive, verifyArchive } from "./archive.ts";

const dirs = process.argv.slice(2);
if (!dirs.length) {
  console.error("请指定 CP-LOOP-001 的轮次目录");
  process.exitCode = 2;
}
for (const [index, dir] of dirs.entries()) {
  try {
    console.log(JSON.stringify({ ok: true, source: "archive", ...verifyArchive(readArchive(dir)) }));
  } catch (error) {
    // 归档可能含会话或业务信息，不在命令行转储原始断言差异。
    const code = error instanceof Error && error.message === "FAILED_RUN" ? "FAILED_RUN" : "INVALID_ARCHIVE";
    console.error(JSON.stringify({ ok: false, input: index + 1, code }));
    process.exitCode = 1;
  }
}
