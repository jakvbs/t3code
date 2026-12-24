import * as NodeNet from "node:net";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const unavailableReason = Schema.optionalKey(Schema.Literals(["unassigned", "transferred"]));
export class WorkspaceUnavailable extends Schema.TaggedError<WorkspaceUnavailable>()(
  "WorkspaceUnavailable",
  { message: Schema.String, cause: Schema.optional(Schema.Unknown), reason: unavailableReason },
) {}
const isWorkspaceUnavailable = Schema.is(WorkspaceUnavailable);
const directory = "/run/t3-workspaces";
const Reply = Schema.Struct({ error: Schema.optional(Schema.String), reason: unavailableReason });
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Reply));

export const workspaceCommand = (input: Record<string, string>) =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<string>((resolve, reject) => {
        const connection = NodeNet.createConnection({ path: directory + "/control.sock", signal });
        let result = "";
        connection.on("error", reject);
        connection.setTimeout(250000, () =>
          connection.destroy(new WorkspaceUnavailable({ message: "Workspace manager timed out" })),
        );
        connection.on("data", (chunk: Buffer) => {
          result += chunk.toString();
          if (result.length > 65536)
            connection.destroy(new WorkspaceUnavailable({ message: "Invalid workspace response" }));
        });
        connection.on("end", () => {
          try {
            const value = decode(result);
            if (value.error !== undefined)
              reject(
                new WorkspaceUnavailable({
                  message: "Workspace manager rejected request",
                  cause: value.error,
                  ...(value.reason === undefined ? {} : { reason: value.reason }),
                }),
              );
            else resolve(result);
          } catch (error) {
            reject(error);
          }
        });
        connection.end(JSON.stringify(input) + "\n");
      }),
    catch: (cause) =>
      isWorkspaceUnavailable(cause)
        ? cause
        : new WorkspaceUnavailable({ message: "Linux workspace not available", cause }),
  });

// An address for durable checkpoint scopes, even before the first turn creates a volume.
export const ownerHome = (owner: string) => directory + "/" + owner + "/home";
