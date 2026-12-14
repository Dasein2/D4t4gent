// Operator-only acceptance. No Docker access, embedded credentials or host Python fallback.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const cwd = fileURLToPath(new URL("../", import.meta.url));
const env = process.env;
const required = ["URL", "TOKEN", "IMAGE"].map(key => "DATA_AGENT_PYTHON_SANDBOX_" + key);
if (required.some(key => !env[key]) || !env.DATA_AGENT_PYTHON_SANDBOX_OWNERS?.split(",").map(x => x.trim()).includes("account/eval")) {
  console.error("Provide a private HTTPS runner, token, pinned image and explicit account/eval test grant. No jobs started.");
  process.exit(2);
}
const steps = [
  ["sandbox/verify-runner.ts", "--science"],
  ["--test", "tests/python-execution.test.ts"],
  ["docs/architecture-v2/evaluate-v2.ts", "--driver", "reference", "--case", "multi-dataset", "--variant", "v2", "--lean-tools", "--science", "--output", ".tmp/science-acceptance.json"],
];
for (const args of steps) {
  const result = spawnSync(process.execPath, ["--import", "tsx", ...args], { cwd, stdio: "inherit", timeout: 300000,
    env: { ...env, DATA_AGENT_PI_IMPORT: "0", DATA_AGENT_ENV_FILE: ".tmp/empty-science-acceptance.env", NODE_ENV: "development",
      DATA_AGENT_V2_WORKSPACE: "1", DATA_AGENT_V2_EXECUTE_CODE: "1", DATA_AGENT_V2_SCIENCE: "1", D4T4GENT_TEST_REAL_PYTHON: "1" } });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
