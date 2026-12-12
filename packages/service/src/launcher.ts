import { once } from "node:events";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";

// Keep a second Finder launch out of the database. Opening the local socket
// asks the original process to open a tab. No URL or token crosses the socket.
export async function claimLauncher(root: string, reopen: () => void) {
  const path = join(root, ".duet.sock");
  if (Buffer.byteLength(path) > 103) throw new Error("DUET_LAUNCHER_PATH_TOO_LONG");
  const owner = createServer((socket) => {
    socket.end();
    reopen();
  });
  try {
    await once(owner.listen(path), "listening");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    const prior = lstatSync(path);
    if (!prior.isSocket() || prior.uid !== process.getuid?.()) throw error;
    try {
      const socket = createConnection(path);
      await once(socket, "connect");
      socket.end();
      return null;
    } catch (connection) {
      // A crash can leave an unused Unix socket. Never remove another file.
      if ((connection as NodeJS.ErrnoException).code !== "ECONNREFUSED" || lstatSync(path).ino !== prior.ino)
        throw connection;
      unlinkSync(path);
      await once(owner.listen(path), "listening");
    }
  }
  chmodSync(path, 0o600);
  return owner;
}
