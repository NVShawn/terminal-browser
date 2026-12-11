import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { SOCKETS_DIR, agentBrowserSession, localControlKeyPath } from "shared";

const STOP_GRACE_MS = 3000;

function signal(pid: number, name: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, name);
    return true;
  } catch {
    return false;
  }
}

function answers(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(socket);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

async function stopSession(session: string): Promise<void> {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(path.join(SOCKETS_DIR, `${session}.pid`), "utf8").trim());
  } catch {
    return;
  }
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    const root = process.env.TERMINAL_BROWSER_DIST_ROOT;
    const executable = process.env.TERMINAL_BROWSER_AGENT ?? (root && path.join(root, "agent-browser", "bin", "agent-browser.exe"));
    if (!executable || !fs.existsSync(executable)) return;
    await new Promise<void>((resolve) => {
      execFile(executable, ["--session", session, "close"], {
        env: { ...process.env, AGENT_BROWSER_SOCKET_DIR: SOCKETS_DIR, AGENT_BROWSER_PRIVATE_CONTROL_KEY: localControlKeyPath() },
        windowsHide: true,
        timeout: STOP_GRACE_MS,
      }, () => resolve());
    });
    return;
  }
  if (!(await answers(path.join(SOCKETS_DIR, `${session}.sock`)))) return;
  if (!signal(pid, "SIGTERM")) return;
  const deadline = Date.now() + STOP_GRACE_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!signal(pid, 0)) return;
  }
  signal(pid, "SIGKILL");
}

export function stopAgentBrowser(browserKey: string): Promise<void> {
  return stopSession(agentBrowserSession(browserKey));
}

export async function stopAllAgentBrowsers(): Promise<void> {
  let entries: string[];
  try {
    entries = fs.readdirSync(SOCKETS_DIR);
  } catch {
    return;
  }
  const sessions = entries.filter((entry) => entry.endsWith(".pid")).map((entry) => entry.slice(0, -".pid".length));
  await Promise.all(sessions.map(stopSession));
}
