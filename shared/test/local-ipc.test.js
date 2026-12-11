const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { test } = require("node:test");
const { promisify } = require("node:util");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tb-ipc-"));
if (process.platform === "win32") process.env.LOCALAPPDATA = tmp;
const modulePath = require.resolve("../dist/local-ipc.js");
const { connectLocal, listenLocal, localServer } = require(modulePath);

async function exercise(callback) {
  const socketPath = path.join(tmp, "echo.sock");
  let accepted = 0;
  const server = localServer((connection) => {
    accepted++;
    connection.once("data", (chunk) => connection.end(chunk));
  });
  try {
    listenLocal(server, socketPath);
    await once(server, "listening");
    await callback(socketPath, () => accepted);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("local IPC carries application bytes after connections are ready", async () => {
  await exercise(async (socketPath, accepted) => {
    const socket = await connectLocal(socketPath);
    const data = once(socket, "data");
    socket.resume();
    socket.write("request\n");
    assert.equal((await data)[0].toString(), "request\n");
    socket.destroy();
    assert.equal(accepted(), 1);
  });
});

test("Windows pipes reject peers with a different profile key", { skip: process.platform !== "win32" }, async () => {
  await exercise(async (socketPath, accepted) => {
    const run = promisify(execFile);
    const script = `require(process.argv[1]).connectLocal(process.argv[2]).then(socket => { socket.destroy(); process.exit(2); }, error => console.log(error.message))`;
    const { stdout } = await run(process.execPath, ["-e", script, modulePath, socketPath], {
      env: { ...process.env, LOCALAPPDATA: path.join(tmp, "other") },
    });
    assert.match(stdout, /authentication failed/);
    assert.equal(accepted(), 0);
  });
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
