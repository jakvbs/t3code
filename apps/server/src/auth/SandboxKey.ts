// The socket authenticates a Linux process via SO_PEERCRED.
import * as NodeNet from "node:net";

export const isSandboxKey = (name: string) =>
  name === "server-signing-key" ||
  name === "mcp-oauth-signing-key" ||
  name === "asset-access-signing-key";

export const readSandboxKey = (name: string, signal: AbortSignal) =>
  new Promise<Uint8Array>((resolve, reject) => {
    const socket = NodeNet.createConnection({ path: "/run/t3-keys.sock", signal });
    const bytes = new Uint8Array(32);
    let offset = 0;
    socket.setTimeout(5000, () => socket.destroy(new Error("Signing key timeout")));
    socket.once("connect", () => socket.write(name + "\n"));
    socket.on("data", (chunk: Uint8Array) => {
      if (offset + chunk.length > bytes.length) {
        socket.destroy(new Error("Invalid signing key length"));
        return;
      }
      bytes.set(chunk, offset);
      offset += chunk.length;
    });
    socket.once("error", reject);
    socket.once("close", () =>
      offset === bytes.length ? resolve(bytes) : reject(new Error("Signing key unavailable")),
    );
  });
