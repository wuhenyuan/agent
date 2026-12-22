// 测试辅助 CLI（cli 通道占位符替换测试用）。
// 约定与 Native CLI 契约一致：读 input.json，写 report.json；
// 并把收到的三个占位符替换后的实际路径回显进报告，供测试断言。
import { readFileSync, writeFileSync } from "node:fs";

const [inputPath, reportPath, artifactsDir] = process.argv.slice(2);
const input = JSON.parse(readFileSync(inputPath, "utf8"));
const report = {
  status: "succeeded",
  inputPath,
  reportPath,
  artifactsDir,
  echoed: input,
};
writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");
process.stdout.write(`${JSON.stringify(report)}\n`);
