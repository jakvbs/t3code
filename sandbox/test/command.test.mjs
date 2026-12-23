import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeTest from "node:test";
import { startCommand } from "../command.mjs";

NodeTest.test(
  "a host command cannot leave a background pipe waiting after its shell exits",
  { timeout: 4000 },
  async () => {
    const { child, stop } = startCommand(["/bin/sh", "-c", "/bin/sleep 8 & echo visible; exit 17"]);
    const output = [];
    child.stdout.on("data", (chunk) => output.push(chunk));
    try {
      const [code] = await NodeEvents.once(child, "close");
      NodeAssert.equal(code, 17);
      NodeAssert.equal(Buffer.concat(output).toString(), "visible\n");
    } finally {
      stop();
    }
  },
);

NodeTest.test(
  "revoking a running host command stops the group, including child writers",
  { timeout: 4000 },
  async () => {
    const { child, stop } = startCommand(["/bin/sh", "-c", "/bin/sleep 8 & echo ready; wait"]);
    const closed = NodeEvents.once(child, "close");
    try {
      await NodeEvents.once(child.stdout, "data");
      stop();
      stop();
      NodeAssert.deepEqual(await closed, [null, "SIGKILL"]);
    } finally {
      stop();
    }
  },
);
