import { randomBytes, timingSafeEqual } from "node:crypto";
import net from "node:net";

export interface WindowsTerminal {
  socket: string;
  cols: number;
  rows: number;
  close(): void;
}

export async function windowsTerminal(): Promise<WindowsTerminal> {
  const input = process.stdin;
  const output = process.stdout;
  const relayed = /^(\d+)x(\d+)$/.exec(process.env.TERMINAL_BROWSER_WIN_CONSOLE ?? "");
  if (!relayed && (!input.isTTY || !output.isTTY)) throw new Error("not running on a Windows terminal");
  const token = Buffer.from(randomBytes(32).toString("hex"));
  const candidates = new Set<net.Socket>();
  const wasRaw = input.isRaw;
  let active: net.Socket | undefined;
  const cols = Number(relayed?.[1]) || output.columns || 80;
  const rows = Number(relayed?.[2]) || output.rows || 24;
  const read = (data: Buffer) => {
    if (active && !active.write(data)) input.pause();
  };
  const resize = () => {
    if (active && output.rows && output.columns) active.write(`\x1b[48;${output.rows};${output.columns};0;0t`);
  };
  const cleanup = () => {
    input.off("data", read);
    output.off("resize", resize);
    if (active && !relayed) input.setRawMode(wasRaw);
    input.pause();
    active = undefined;
  };
  const server = net.createServer((socket) => {
    if (active || candidates.size >= 4) { socket.destroy(); return; }
    candidates.add(socket);
    socket.setTimeout(2000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      candidates.delete(socket);
      if (active === socket) cleanup();
    });
    let supplied = Buffer.alloc(0);
    const authenticate = (data: Buffer) => {
      const needed = token.length - supplied.length;
      supplied = Buffer.concat([supplied, data.subarray(0, needed)]);
      if (supplied.length < token.length) return;
      if (active || !timingSafeEqual(token, supplied)) { socket.destroy(); return; }
      active = socket;
      socket.off("data", authenticate);
      socket.setTimeout(0);
      socket.setNoDelay(true);
      for (const other of candidates) if (other !== socket) other.destroy();
      const paint = (bytes: Buffer) => {
        if (!output.write(bytes)) {
          socket.pause();
          output.once("drain", () => socket.resume());
        }
      };
      socket.on("data", paint);
      socket.on("drain", () => input.resume());
      if (!relayed) input.setRawMode(true);
      input.on("data", read);
      output.on("resize", resize);
      resize();
      paint(data.subarray(needed));
    };
    socket.on("data", authenticate);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no terminal stream address");
  return {
    socket: `${address.port}/${token.toString()}`,
    cols,
    rows,
    close() {
      cleanup();
      server.close();
      for (const socket of candidates) socket.destroy();
    },
  };
}
