import fs from "node:fs";
import path from "node:path";
import { runTests } from "@vscode/test-electron";

async function main() {
  try {
    const extensionDevelopmentPath = path.resolve(__dirname, "../../");
    const extensionTestsPath = path.resolve(__dirname, "./suite/index");
    const workspace = path.resolve(__dirname, "../../test-fixtures/simple-workspace");
    // Use an installed VS Code when given (no download); otherwise test-electron downloads one.
    const installed = "/Applications/Visual Studio Code.app/Contents/MacOS/Code";
    const vscodeExecutablePath =
      process.env.VSCODE_EXECUTABLE_PATH ?? (process.env.VSCODE_USE_INSTALLED && fs.existsSync(installed) ? installed : undefined);

    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath,
      extensionTestsPath,
      launchArgs: [
        workspace,
        "--disable-workspace-trust",
        "--disable-extensions",
        "--skip-welcome",
        "--skip-release-notes",
        `--user-data-dir=${path.resolve(__dirname, "../../.vscode-test/user-data")}`
      ]
    });
  } catch (err) {
    console.error("VS Code extension tests failed:", err);
    process.exit(1);
  }
}

main();
