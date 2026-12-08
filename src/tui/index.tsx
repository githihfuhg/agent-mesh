import { render } from "ink";
import { App } from "./App.tsx";

export async function launchTui(): Promise<void> {
  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    console.error("agent-mesh tui requires an interactive terminal (TTY).");
    process.exitCode = 1;
    return;
  }

  const instance = render(<App />);
  await instance.waitUntilExit();
}
