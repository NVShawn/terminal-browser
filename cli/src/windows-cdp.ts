import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type net from "node:net";
import { WebSocketServer } from "ws";
import { connectLocal, listenLocal, localServer } from "shared";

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

async function websocketGateway(endpoint: string): Promise<{ url: string; close(): void }> {
  const token = Buffer.from(`/${randomBytes(32).toString("hex")}`);
  const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const websocket = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  server.on("upgrade", (request, socket, head) => {
    const supplied = Buffer.from(request.url ?? "");
    if (request.headers.origin || supplied.length !== token.length || !timingSafeEqual(supplied, token)) {
      socket.destroy();
      return;
    }
    websocket.handleUpgrade(request, socket, head, (ws) => {
      ws.pause();
      ws.on("error", () => ws.terminate());
      void connectLocal(endpoint).then((pipe) => {
        if (ws.readyState !== ws.OPEN) { pipe.destroy(); return; }
        ws.on("close", () => pipe.destroy());
        pipe.on("close", () => ws.close());
        pipe.on("error", () => pipe.destroy());
        packets(pipe, (data) => {
          if (ws.bufferedAmount > 32 * 1024 * 1024) ws.terminate();
          else ws.send(data);
        }, () => pipe.destroy());
        ws.on("message", (message, binary) => {
          const text = message.toString();
          if (binary || text.includes("\0") || pipe.writableLength > 32 * 1024 * 1024) ws.terminate();
          else pipe.write(`${text}\0`);
        });
        pipe.resume();
        ws.resume();
      }).catch(() => ws.terminate());
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as net.AddressInfo;
  return {
    url: `ws://127.0.0.1:${address.port}${token}`,
    close() {
      for (const ws of websocket.clients) ws.terminate();
      websocket.close();
      server.close();
    },
  };
}

export async function runWindowsCdp(endpoint: string, browser: string, argv: string[]): Promise<number> {
  const sockets = new Set<net.Socket>();
  const requests = new Map<number, { socket: net.Socket; id: number }>();
  let next = 0;
  let send: ((data: string) => void) | undefined;
  let gateway: Awaited<ReturnType<typeof websocketGateway>> | undefined;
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
        if (request.method === "TerminalBrowser.getAgentEndpoint") {
          socket.write(`${JSON.stringify({ id: request.id, result: { url: gateway?.url } })}\0`);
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
  try {
    gateway = await websocketGateway(endpoint);
  } catch (error) {
    server.close();
    throw error;
  }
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
    gateway.close();
    server.close();
  }
}
