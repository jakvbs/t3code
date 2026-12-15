import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import type {
  ProviderConsumeResetCreditOutcome,
  ServerProviderResetCreditOption,
  ServerProviderResetCredits,
} from "@t3tools/contracts/providerUsageLimits";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Keychain service names hash CLAUDE_CONFIG_DIR with SHA-256.
import * as NodeCrypto from "node:crypto";

const API_BASE = "https://api.anthropic.com";
const PROGRAM = "cedar_ember";
const GRANT_ID = /^[a-z0-9_-]{1,40}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const COMPLETE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
const CLAUDE_KEYCHAIN_ACCOUNT_PATTERN = /^[a-zA-Z0-9._-]+$/;
const CLAUDE_KEYCHAIN_FALLBACK_ACCOUNT = "claude-code-user";
const CLAUDE_KEYCHAIN_TIMEOUT = "2 seconds";
const RATE_LIMIT_WAIT_FLOOR_MS = [5, 15, 30, 60].map((minutes) => minutes * 60_000);
const RATE_LIMIT_MAX_WAIT_MS = 60 * 60_000;

const Credentials = Schema.Struct({
  claudeAiOauth: Schema.optional(
    Schema.Struct({
      accessToken: Schema.optional(Schema.String),
      expiresAt: Schema.optional(Schema.Number),
    }),
  ),
});
const decodeCredentials = Schema.decodeUnknownOption(Schema.fromJsonString(Credentials));
const Config = Schema.Struct({
  oauthAccount: Schema.optional(
    Schema.Struct({
      organizationUuid: Schema.optional(Schema.String),
      accountUuid: Schema.optional(Schema.Unknown),
    }),
  ),
});
const Grant = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(GRANT_ID)),
  resets_left: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  ends_at: Schema.optional(Schema.NullOr(Schema.String)),
  paused: Schema.optional(Schema.Boolean),
  usable_now: Schema.optional(Schema.Boolean),
  clears: Schema.optional(Schema.Array(Schema.Unknown)),
  type: Schema.optional(Schema.Unknown),
  gives_back_weekly: Schema.optional(Schema.Boolean),
});
const decodeGrant = Schema.decodeUnknownOption(Grant);
const CedarEmber = Schema.Struct({
  eligible: Schema.Boolean,
  grants: Schema.optional(Schema.Array(Schema.Unknown)),
  next_grant_id: Schema.optional(Schema.NullOr(Schema.String)),
});
const RawOauthUsageBody = Schema.Record(Schema.String, Schema.Unknown);
const decodeCedarEmber = Schema.decodeUnknownOption(CedarEmber);
const ClaimResponse = Schema.Struct({
  result: Schema.Literals([
    "reset",
    "already_used",
    "not_limited",
    "cooldown",
    "ineligible",
    "unavailable",
  ]),
});

const RESET_CREDIT_FAILURES = {
  malformedCredit: "Claude returned a malformed reset credit.",
  loginUnreadable: "Claude could not read its login.",
  accountUnreadable: "Claude could not read its account.",
  signedOut: "Sign in to Claude again to redeem resets.",
  rateLimited: "Claude is rate limiting resets. Try again soon.",
  coolingDown: "Claude resets are cooling down. Try again later.",
  unconfirmed:
    "Claude could not confirm the reset. If you are still limited in a moment, try again.",
  requestFailed: "Claude could not redeem the reset.",
} as const;

class ClaudeResetCreditError extends Schema.TaggedError<ClaudeResetCreditError>()(
  "ClaudeResetCreditError",
  {
    reason: Schema.Literals(
      Object.keys(RESET_CREDIT_FAILURES) as Array<keyof typeof RESET_CREDIT_FAILURES>,
    ),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return RESET_CREDIT_FAILURES[this.reason];
  }
}

const isClaudeResetCreditError = Schema.is(ClaudeResetCreditError);

/** Retry unanswered or unconfirmed claims with the same request ID. */
export const isSettledClaudeResetCreditFailure = (error: unknown) =>
  isClaudeResetCreditError(error) &&
  error.reason !== "requestFailed" &&
  error.reason !== "unconfirmed";

const isFutureTimestamp = (value: string, nowMs: number) => {
  if (!COMPLETE_TIMESTAMP.test(value)) return false;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  return (
    Date.parse(value) > nowMs && Date.UTC(year!, month! - 1, day!) <= Date.UTC(year!, month!, 0)
  );
};

// Claude Code's own grouping: a grant that gives back weekly usage is a Fable reset, else its
// declared type, else what it clears.
const RESET_KINDS = {
  session: { label: "5-hour reset", description: "Refills your 5-hour limit." },
  weekly: { label: "Weekly reset", description: "Refills your weekly limit." },
  fable: {
    label: "Fable reset",
    description:
      "Refills your Fable allowance and gives back what Fable used on your weekly limit. It doesn't reset your whole week.",
  },
  full: { label: "Full reset", description: "Refills your 5-hour and weekly limits." },
} as const;
type ResetKind = keyof typeof RESET_KINDS;

const grantKind = (grant: typeof Grant.Type): ResetKind => {
  if (grant.gives_back_weekly) return "fable";
  if (grant.type === "session" || grant.type === "weekly" || grant.type === "full") {
    return grant.type;
  }
  const clears = grant.clears ?? [];
  const session = clears.includes("five_hour");
  const other = clears.some((limit) => limit !== "five_hour");
  return session && !other ? "session" : other && !session ? "weekly" : "full";
};

export function claudeResetCreditsToContract(
  block: unknown,
  nowMs: number,
): ServerProviderResetCredits | undefined {
  const parsed = decodeCedarEmber(block);
  if (Option.isNone(parsed) || !parsed.value.eligible) return undefined;
  const live = (parsed.value.grants ?? [])
    .flatMap((raw) => Option.toArray(decodeGrant(raw)))
    .filter(
      (grant) =>
        !grant.paused &&
        grant.usable_now &&
        (grant.ends_at == null || isFutureTimestamp(grant.ends_at, nowMs)),
    );
  const next = live.find((grant) => grant.id === parsed.value.next_grant_id);
  const expiresAt = (grant: typeof Grant.Type | undefined) => {
    const at = grant?.ends_at ? DateTime.make(grant.ends_at) : Option.none();
    return Option.isSome(at) ? DateTime.formatIso(at.value) : undefined;
  };
  const byKind = new Map<ResetKind, Array<typeof Grant.Type>>();
  for (const grant of live) {
    if (grant.resets_left === 0) continue;
    const kind = grantKind(grant);
    byKind.set(kind, [...(byKind.get(kind) ?? []), grant]);
  }
  const options = (Object.keys(RESET_KINDS) as Array<ResetKind>).flatMap(
    (kind): Array<ServerProviderResetCreditOption> => {
      const grants = byKind.get(kind);
      const target = grants?.[0];
      if (!grants || !target) return [];
      const optionExpiresAt = expiresAt(target);
      return [
        {
          creditId: target.id,
          ...RESET_KINDS[kind],
          availableCount: grants.reduce((sum, grant) => sum + grant.resets_left, 0),
          ...(optionExpiresAt ? { expiresAt: optionExpiresAt } : {}),
        },
      ];
    },
  );
  const nextExpiresAt = expiresAt(next);
  return {
    availableCount: next ? live.reduce((sum, grant) => sum + grant.resets_left, 0) : 0,
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
    ...(next ? { nextCreditId: next.id } : {}),
    ...(next ? { options } : {}),
  };
}

const readJson = Effect.fn("claudeResetCredits.readJson")(function* <S extends Schema.Top>(
  schema: S,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed("{}") : Effect.fail(error),
    }),
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(schema))),
  );
});

export interface ClaudeOauthKeychainOptions {
  readonly customConfigDir?: string | undefined;
  readonly secureStorageConfigDir?: string | undefined;
  readonly user?: string | undefined;
}

export interface ClaudeOauthRateLimitState {
  readonly untilMs: number;
  readonly strikes: number;
}

export const makeClaudeOauthRateLimitState = Ref.make<ClaudeOauthRateLimitState | undefined>(
  undefined,
);

export type ClaudeOauthUsageResult =
  | {
      readonly _tag: "ok";
      readonly checkedAt: string;
      readonly usage: Pick<SDKControlGetUsageResponse, "rate_limits_available" | "rate_limits">;
      readonly resetCredits: ServerProviderResetCredits | undefined;
    }
  | { readonly _tag: "rateLimited"; readonly untilMs: number }
  | { readonly _tag: "unavailable" };

/** Matches Claude Code's macOS Keychain naming: non-empty config dirs append 8 hex chars of NFC SHA-256. */
export function claudeKeychainService(options?: ClaudeOauthKeychainOptions): string {
  const dir =
    options?.secureStorageConfigDir !== undefined
      ? options.secureStorageConfigDir
      : options?.customConfigDir;
  const trimmed = dir?.trim();
  if (!trimmed) return CLAUDE_KEYCHAIN_SERVICE;
  const suffix = NodeCrypto.createHash("sha256")
    .update(trimmed.normalize("NFC"))
    .digest("hex")
    .slice(0, 8);
  return `${CLAUDE_KEYCHAIN_SERVICE}-${suffix}`;
}

export function claudeKeychainAccount(user?: string): string {
  const trimmed = user?.trim();
  return trimmed && CLAUDE_KEYCHAIN_ACCOUNT_PATTERN.test(trimmed)
    ? trimmed
    : CLAUDE_KEYCHAIN_FALLBACK_ACCOUNT;
}

function retryAfterMs(header: string | undefined, nowMs: number): number {
  if (!header) return 0;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(header);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - nowMs) : 0;
}

const runSecurityLookup = Effect.fn("claudeResetCredits.runSecurityLookup")(function* (
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("security", args, {
      stdin: "ignore",
      shell: false,
    }),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (Number(exitCode) !== 0) return undefined;
  return stdout.text.trim() || undefined;
});

const extractUsableToken = (
  credentials: typeof Credentials.Type,
  nowMs: number,
): string | undefined => {
  const oauth = credentials.claudeAiOauth;
  const token = oauth?.accessToken?.trim();
  if (!token) return undefined;
  if (
    typeof oauth?.expiresAt === "number" &&
    Number.isFinite(oauth.expiresAt) &&
    oauth.expiresAt <= nowMs
  ) {
    return undefined;
  }
  return token;
};

const readKeychainAccessToken = Effect.fn("claudeResetCredits.readKeychainAccessToken")(function* (
  options: ClaudeOauthKeychainOptions | undefined,
  nowMs: number,
) {
  const env = yield* HostProcess.Environment;
  const service = claudeKeychainService({
    customConfigDir: options?.customConfigDir,
    secureStorageConfigDir: options?.secureStorageConfigDir ?? env.CLAUDE_SECURESTORAGE_CONFIG_DIR,
  });
  const account = claudeKeychainAccount(options?.user ?? env.USER);
  const lookups: ReadonlyArray<ReadonlyArray<string>> = [
    ["find-generic-password", "-a", account, "-w", "-s", service],
    ["find-generic-password", "-w", "-s", service],
  ];
  for (const args of lookups) {
    const raw = yield* runSecurityLookup(args).pipe(
      Effect.scoped,
      Effect.timeout(CLAUDE_KEYCHAIN_TIMEOUT),
      Effect.orElseSucceed(() => undefined),
    );
    if (!raw) continue;
    const parsed = decodeCredentials(raw);
    if (Option.isNone(parsed)) continue;
    const token = extractUsableToken(parsed.value, nowMs);
    if (token) return token;
  }
  return undefined;
});

const readAccessToken = Effect.fn("claudeResetCredits.readAccessToken")(function* (
  configDir: string,
  options?: ClaudeOauthKeychainOptions,
) {
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  if ((yield* HostProcess.Platform) === "darwin") {
    const keychainToken = yield* readKeychainAccessToken(options, nowMs);
    if (keychainToken) return keychainToken;
  }
  const path = yield* Path.Path;
  const credentials = yield* readJson(Credentials, path.join(configDir, ".credentials.json"));
  return extractUsableToken(credentials, nowMs);
});

const withClaudeHeaders = (token: string, version: string) =>
  HttpClientRequest.setHeaders({
    authorization: `Bearer ${token}`,
    "anthropic-beta": "oauth-2025-04-20",
    "user-agent": `claude-cli/${version} (external, cli)`,
  });

const recordRateLimit = Effect.fn("claudeResetCredits.recordRateLimit")(function* (
  rateLimitState: Ref.Ref<ClaudeOauthRateLimitState | undefined> | undefined,
  retryAfterHeader: string | undefined,
  nowMs: number,
) {
  const previous = rateLimitState ? yield* Ref.get(rateLimitState) : undefined;
  const strikes = (previous?.strikes ?? 0) + 1;
  const floor = RATE_LIMIT_WAIT_FLOOR_MS[Math.min(strikes, RATE_LIMIT_WAIT_FLOOR_MS.length) - 1]!;
  const waitMs = Math.min(
    RATE_LIMIT_MAX_WAIT_MS,
    Math.max(floor, retryAfterMs(retryAfterHeader, nowMs)),
  );
  const untilMs = nowMs + waitMs;
  if (rateLimitState) {
    yield* Ref.set(rateLimitState, { untilMs, strikes });
  }
  return untilMs;
});

/** Single OAuth usage request returning both rate-limit windows and cedar_ember reset credits. */
export const readClaudeOauthUsage = Effect.fn("readClaudeOauthUsage")(function* (input: {
  readonly configDir: string;
  readonly version: string;
  readonly keychain?: ClaudeOauthKeychainOptions | undefined;
  readonly rateLimitState?: Ref.Ref<ClaudeOauthRateLimitState | undefined> | undefined;
}): Effect.fn.Return<
  ClaudeOauthUsageResult,
  never,
  | HttpClient.HttpClient
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
> {
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);
  const checkedAt = DateTime.formatIso(now);
  if (input.rateLimitState) {
    const wait = yield* Ref.get(input.rateLimitState);
    if (wait && wait.untilMs > nowMs) {
      return { _tag: "rateLimited", untilMs: wait.untilMs };
    }
  }
  const token = yield* readAccessToken(input.configDir, input.keychain).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (!token) return { _tag: "unavailable" };
  const client = yield* HttpClient.HttpClient;
  const response = yield* client
    .execute(
      HttpClientRequest.get(`${API_BASE}/api/oauth/usage`, {
        urlParams: { cedar_ember: "1" },
      }).pipe(withClaudeHeaders(token, input.version)),
    )
    .pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => undefined),
    );
  if (!response) return { _tag: "unavailable" };
  if (response.status === 429) {
    const untilMs = yield* recordRateLimit(
      input.rateLimitState,
      response.headers["retry-after"],
      nowMs,
    );
    return { _tag: "rateLimited", untilMs };
  }
  const body = yield* HttpClientResponse.filterStatusOk(response).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(RawOauthUsageBody)),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => undefined),
  );
  if (!body) return { _tag: "unavailable" };
  if (input.rateLimitState) {
    yield* Ref.set(input.rateLimitState, undefined);
  }
  return {
    _tag: "ok",
    checkedAt,
    usage: {
      rate_limits_available: true,
      rate_limits: body as NonNullable<SDKControlGetUsageResponse["rate_limits"]>,
    },
    resetCredits: claudeResetCreditsToContract(body.cedar_ember, nowMs),
  };
});

export const readClaudeOauthAccount = (accountConfigPath: string) =>
  readJson(Config, accountConfigPath).pipe(
    Effect.map((config) => config.oauthAccount),
    Effect.orElseSucceed(() => undefined),
  );

export const readClaudeOrganizationId = (accountConfigPath: string) =>
  readClaudeOauthAccount(accountConfigPath).pipe(
    Effect.map((account) => account?.organizationUuid?.trim() || undefined),
  );

export const claudeAccountConfigPath = Effect.fn("claudeAccountConfigPath")(function* (
  configDir: string | undefined,
) {
  const path = yield* Path.Path;
  return configDir
    ? path.join(configDir, ".claude.json")
    : path.join(yield* HostProcess.HomeDirectory, ".claude.json");
});

const CLAIM_OUTCOMES = {
  reset: "reset",
  not_limited: "nothingToReset",
  already_used: "alreadyRedeemed",
  ineligible: "noCredit",
} as const satisfies Record<string, ProviderConsumeResetCreditOutcome>;

/** requestId is the claim's idempotency key. */
export const consumeClaudeResetCredit = Effect.fn("consumeClaudeResetCredit")(function* (input: {
  readonly configDir: string;
  readonly accountConfigPath: string;
  readonly version: string;
  readonly grantId: string;
  readonly requestId: string;
  readonly keychain?: ClaudeOauthKeychainOptions | undefined;
}) {
  if (!GRANT_ID.test(input.grantId) || !REQUEST_ID.test(input.requestId)) {
    return yield* new ClaudeResetCreditError({ reason: "malformedCredit" });
  }
  const token = yield* readAccessToken(input.configDir, input.keychain).pipe(
    Effect.mapError((cause) => new ClaudeResetCreditError({ reason: "loginUnreadable", cause })),
  );
  const config = yield* readJson(Config, input.accountConfigPath).pipe(
    Effect.mapError((cause) => new ClaudeResetCreditError({ reason: "accountUnreadable", cause })),
  );
  const organization = config.oauthAccount?.organizationUuid?.trim();
  if (!token || !organization) {
    return yield* new ClaudeResetCreditError({ reason: "signedOut" });
  }
  const client = yield* HttpClient.HttpClient;
  const response = yield* client
    .execute(
      HttpClientRequest.post(
        new URL(
          `/api/organizations/${encodeURIComponent(organization)}/reset_rate_limits`,
          API_BASE,
        ),
      ).pipe(
        withClaudeHeaders(token, input.version),
        HttpClientRequest.bodyJsonUnsafe({
          program: PROGRAM,
          grant_id: input.grantId,
          request_id: input.requestId,
        }),
      ),
    )
    .pipe(
      Effect.timeout("25 seconds"),
      Effect.mapError((cause) => new ClaudeResetCreditError({ reason: "requestFailed", cause })),
    );
  if (response.status === 429) {
    return yield* new ClaudeResetCreditError({ reason: "rateLimited" });
  }
  if (response.status === 401 || response.status === 403) {
    return yield* new ClaudeResetCreditError({ reason: "signedOut" });
  }
  const body = yield* HttpClientResponse.filterStatusOk(response).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(ClaimResponse)),
    Effect.timeout("25 seconds"),
    Effect.mapError((cause) => new ClaudeResetCreditError({ reason: "requestFailed", cause })),
  );
  if (body.result === "cooldown") {
    return yield* new ClaudeResetCreditError({ reason: "coolingDown" });
  }
  // Unknown outcomes retain the request ID so retries address the same claim.
  if (body.result === "unavailable") {
    return yield* new ClaudeResetCreditError({ reason: "unconfirmed" });
  }
  return CLAIM_OUTCOMES[body.result];
});
