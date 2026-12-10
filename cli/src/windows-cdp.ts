import { spawn } from "node:child_process";
import type net from "node:net";
import { listenLocal, localServer } from "shared";

interface CdpMessage {
  id?: number;
  method?: string;
}

function packets(stream: NodeJS.ReadableStream, receive: (value: string) => void, fail: () => void): void {
  stream.setEncoding("utf8");
  let queued = "";
  stream.on("data", (chunk: string) => {
    queued += chunk;
    let end;
    while ((end = queued.indexOf("\0")) >= 0) {
      const packet = queued.slice(0, end);
      queued = queued.slice(end + 1);
      receive(packet);
    }
    if (queued.length > 32 * 1024 * 1024) fail();
  });
}

export async function runWindowsCdp(endpoint: string, browser: string, argv: string[]): Promise<number> {
  const sockets = new Set<net.Socket>();
  const requests = new Map<number, { socket: net.Socket; id: number }>();
  let next = 0;
  let send: ((data: string) => void) | undefined;
  const server = localServer((socket) => {
    if (!send) { socket.destroy(); return; }
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      for (const [id, request] of requests) if (request.socket === socket) requests.delete(id);
    });
    packets(socket, (text) => {
      try {
        const request = JSON.parse(text) as CdpMessage;
        if (!Number.isSafeInteger(request?.id) || typeof request.method !== "string" || requests.size >= 4096) {
          socket.destroy();
          return;
        }
        const id = ++next;
        requests.set(id, { socket, id: request.id! });
        send?.(`${JSON.stringify({ ...request, id })}\0`);
      } catch { socket.destroy(); }
    }, () => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
    listenLocal(server, endpoint);
  });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(browser, [...argv, "--remote-debugging-pipe"], {
    env,
    windowsHide: true,
    stdio: ["ignore", "ignore", "inherit", "pipe", "pipe"],
  });
  const input = child.stdio[3] as NodeJS.WritableStream;
  const output = child.stdio[4] as NodeJS.ReadableStream;
  input.on("error", () => child.kill());
  output.on("error", () => child.kill());
  send = (data) => { input.write(data); };
  const deliver = (socket: net.Socket, text: string) => {
    if (socket.writableLength > 32 * 1024 * 1024) socket.destroy();
    else socket.write(`${text}\0`);
  };
  packets(output, (text) => {
    try {
      const message = JSON.parse(text) as CdpMessage;
      if (message.id === undefined) {
        for (const socket of sockets) deliver(socket, text);
        return;
      }
      const request = requests.get(message.id);
      requests.delete(message.id);
      if (request) deliver(request.socket, JSON.stringify({ ...message, id: request.id }));
    } catch { child.kill(); }
  }, () => child.kill());
  const stop = () => child.kill();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? 1));
    });
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    for (const socket of sockets) socket.destroy();
    server.close();
  }
}
