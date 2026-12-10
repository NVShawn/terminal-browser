import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { ensureSocketsDir, SOCKETS_DIR } from "./paths";

function address(endpoint: string): string {
  if (process.platform !== "win32") return endpoint;
  const digest = crypto.createHash("sha256").update(path.resolve(endpoint).toLowerCase()).digest("hex");
  return `\\\\.\\pipe\\terminal-browser-${digest}`;
}

export function localControlKeyPath(): string {
  ensureSocketsDir();
  const file = path.join(SOCKETS_DIR, "control-key");
  if (!fs.existsSync(file)) {
    const tmp = `${file}.${crypto.randomBytes(16).toString("hex")}`;
    fs.writeFileSync(tmp, crypto.randomBytes(32), { flag: "wx", mode: 0o600 });
    try {
      fs.linkSync(tmp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      fs.rmSync(tmp);
    }
  }
  return file;
}

function key(): Buffer {
  const secret = fs.readFileSync(localControlKeyPath());
  if (secret.length !== 32) throw new Error("invalid terminal-browser control key");
  return secret;
}

function line(socket: net.Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let value = "";
    const timer = setTimeout(() => finish(new Error("local IPC authentication timed out")), 2000);
    function finish(error?: Error) {
      clearTimeout(timer);
      socket.off("readable", read);
      socket.off("error", finish);
      socket.off("close", closed);
      if (error) reject(error);
      else resolve(value);
    }
    function closed() { finish(new Error("local IPC socket closed")); }
    function read() {
      for (;;) {
        const byte: Buffer | null = socket.read(1);
        if (!byte) return;
        if (byte[0] === 10) { finish(); return; }
        if (value.length >= 128) { finish(new Error("invalid local IPC authentication message")); return; }
        value += String.fromCharCode(byte[0]);
      }
    }
    socket.on("readable", read);
    socket.once("error", finish);
    socket.once("close", closed);
    read();
  });
}

const NONCE = /^[0-9a-f]{64}$/;
const nonce = () => crypto.randomBytes(32).toString("hex");
const signature = (secret: Buffer, role: string, challenge: string) =>
  crypto.createHmac("sha256", secret).update(`${role}:${challenge}`).digest("hex");

function verify(actual: string, expected: string): void {
  if (!NONCE.test(actual) || !crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"))) {
    throw new Error("local IPC authentication failed");
  }
}

async function accept(socket: net.Socket, secret: Buffer): Promise<void> {
  const request = await line(socket);
  if (!NONCE.test(request)) throw new Error("invalid local IPC challenge");
  const challenge = nonce();
  socket.write(`${challenge}${signature(secret, "server", request)}\n`);
  verify(await line(socket), signature(secret, "client", challenge));
}

export function localServer(handler: (socket: net.Socket) => void): net.Server {
  if (process.platform !== "win32") return net.createServer(handler);
  const secret = key();
  return net.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    void accept(socket, secret).then(() => {
      handler(socket);
      socket.resume();
    }).catch(() => socket.destroy());
  });
}

export function listenLocal(server: net.Server, endpoint: string): void {
  server.listen(address(endpoint));
}

export function removeLocal(endpoint: string): void {
  if (process.platform !== "win32") fs.rmSync(endpoint, { force: true });
}

export async function connectLocal(endpoint: string): Promise<net.Socket> {
  const secret = process.platform === "win32" ? key() : null;
  const socket = net.connect(address(endpoint));
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    if (secret) {
      const challenge = nonce();
      socket.write(`${challenge}\n`);
      const response = await line(socket);
      const request = response.slice(0, 64);
      if (!NONCE.test(request)) throw new Error("invalid local IPC server challenge");
      verify(response.slice(64), signature(secret, "server", challenge));
      socket.write(`${signature(secret, "client", request)}\n`);
    }
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
