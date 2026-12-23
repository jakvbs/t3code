import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeStreamConsumers from "node:stream/consumers";
// Fixed local Responses fixture. The command can only come from this table.

function message(text) {
  return {
    id: "msg_" + NodeCrypto.randomUUID(),
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  };
}
function command(cmd) {
  return {
    id: "fc_" + NodeCrypto.randomUUID(),
    type: "function_call",
    name: "exec_command",
    call_id: "call_" + NodeCrypto.randomUUID(),
    arguments: JSON.stringify({ cmd, yield_time_ms: 120000 }),
  };
}
function reply(input) {
  const turns = input.filter((x) => x.role === "user").map((x) => JSON.stringify(x));
  const index = input.findLastIndex(
    (x) => x.role === "user" && JSON.stringify(x).includes("HOST_TRIAL_"),
  );
  const text = JSON.stringify(input[index]) ?? "";
  const role = text.includes("HOST_TRIAL_A") ? "A" : text.includes("HOST_TRIAL_B") ? "B" : null;
  const states = turns.flatMap((x) => [...x.matchAll(/Host access (ON|OFF)/g)].map((m) => m[1]));
  console.log(JSON.stringify({ role, states }));
  return !role ||
    input
      .slice(index + 1)
      .some((x) => x.type === "function_call_output" || x.type === "function_call")
    ? message("Received states: " + states.join(" "))
    : command("python3 witness.py " + role);
}
function stream(res, data) {
  const item = reply(data.input);
  const id = "resp_" + NodeCrypto.randomUUID();
  const response = { id, object: "response", model: data.model, status: "in_progress", output: [] };
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  let sequence_number = 0;
  const send = (type, body) =>
    res.write(
      "event: " +
        type +
        "\ndata: " +
        JSON.stringify({ type, sequence_number: sequence_number++, ...body }) +
        "\n\n",
    );
  send("response.created", { response });
  send("response.output_item.added", {
    output_index: 0,
    item: {
      ...item,
      status: "in_progress",
      ...(item.type === "message" ? { content: [] } : { arguments: "" }),
    },
  });
  if (item.type === "message") {
    send("response.content_part.added", {
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    });
    send("response.output_text.delta", {
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: item.content[0].text,
    });
  }
  item.status = "completed";
  send("response.output_item.done", { output_index: 0, item });
  send("response.completed", {
    response: {
      ...response,
      status: "completed",
      output: [item],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
  });
  res.end();
}
async function respond(req, res) {
  try {
    stream(res, await NodeStreamConsumers.json(req));
  } catch {
    res.writeHead(400).end();
  }
}

NodeHttp.createServer((req, res) => {
  if (req.url !== "/v1/responses" || req.method !== "POST") {
    res.writeHead(404).end();
    return;
  }
  return respond(req, res);
}).listen(19824, "127.0.0.1");
