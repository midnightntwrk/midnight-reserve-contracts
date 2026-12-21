/**
 * The chain: the Provider service over Kupmios (Ogmios and Kupo), Blockfrost,
 * or an emulator, with its named reads, submit and isConfirmed. ProviderConfig,
 * the endpoints, API keys and optional auth headers it connects with, stays
 * inside this module.
 */
import {
  Address,
  addressFromValidator,
  AssetId,
  Datum,
  DatumHash,
  fromHex,
  hardCodedProtocolParams,
  HexBlob,
  NativeScript,
  type NetworkId,
  PlutusData,
  PlutusV1Script,
  PlutusV2Script,
  PlutusV3Script,
  type ProtocolParameters,
  Script,
  Transaction,
  TransactionId,
  TransactionInput,
  TransactionOutput,
  TransactionUnspentOutput,
  Value,
} from "@blaze-cardano/core";
import { Emulator, EmulatorProvider } from "@blaze-cardano/emulator";
import type { Provider as BlazeProvider } from "@blaze-cardano/query";
import {
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Result,
  Schedule,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import {
  DeployerAddress,
  type Environment,
  environmentOf,
  envError,
  type NetworkConfig,
  optionalSecret,
  Profile,
  requiredSecret,
  reservedRefs,
  slotConfigOf,
} from "./config";
import {
  type ConfigError,
  InputParseError,
  PreconditionFailed,
  ProviderError,
  UtxoNotFound,
} from "./errors";
import type { TxHash, TxIndex } from "./input";
import {
  ESTIMATED_MAX_FEE,
  type NamedContract,
  type PlanningContext,
  requiredCollateral,
} from "./tx";

/** The chain providers, as `--provider` takes them. */
export const PROVIDERS = ["emulator", "kupmios", "blockfrost"] as const;

/** The chain provider union, as `--provider` takes it. */
export type ProviderType = (typeof PROVIDERS)[number];

/** HTTP or WebSocket headers sent to a Kupo or Ogmios endpoint. */
export type EndpointHeaders = Readonly<Record<string, string>>;

/** A connected Ogmios v6 JSON-RPC client, over a WebSocket or a test double. */
export interface OgmiosClient {
  readonly url: string;
  readonly request: (
    method: string,
    params: Record<string, unknown>,
  ) => Effect.Effect<unknown, ProviderError>;
}

/** Drop trailing slashes so `${kupoUrl}/checkpoints` and `${kupoUrl}/matches/...` never double-slash. */
const trimTrailingSlashes = (url: string) => url.replace(/\/+$/, "");

/** Parse an optional JSON object of string HTTP/WebSocket headers from a secret env var without echoing its value on failure. */
export const parseHeaders = (
  name: string,
  secret: Option.Option<Redacted.Redacted<string>>,
): Effect.Effect<EndpointHeaders, ConfigError> =>
  Option.match(secret, {
    onNone: () => Effect.succeed<EndpointHeaders>({}),
    onSome: (redacted) => {
      const invalid = envError(
        name,
        'expected a JSON object of non-empty header names to string values (e.g. \'{"Authorization":"Bearer ..."}\')',
      );
      const parsed = Option.liftThrowable(
        () => JSON.parse(Redacted.value(redacted)) as unknown,
      )();
      if (
        Option.isNone(parsed) ||
        typeof parsed.value !== "object" ||
        parsed.value === null ||
        Array.isArray(parsed.value)
      ) {
        return Effect.fail(invalid);
      }
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed.value)) {
        if (key.trim() === "" || typeof value !== "string") {
          return Effect.fail(invalid);
        }
        headers[key] = value;
      }
      return Effect.succeed(headers);
    },
  });

type BlockfrostNetwork =
  | "cardano-mainnet"
  | "cardano-preprod"
  | "cardano-preview";

/** The Blockfrost network slug and API key env var for a public Cardano environment; local and emulator are refused. */
const blockfrostTarget = (
  environment: Environment,
): Effect.Effect<
  { readonly network: BlockfrostNetwork; readonly envVar: string },
  ConfigError
> => {
  switch (environment) {
    case "mainnet":
      return Effect.succeed({
        network: "cardano-mainnet",
        envVar: "BLOCKFROST_MAINNET_API_KEY",
      });
    case "preprod":
      return Effect.succeed({
        network: "cardano-preprod",
        envVar: "BLOCKFROST_PREPROD_API_KEY",
      });
    case "preview":
    case "qanet":
    case "govnet":
    case "devnet":
      return Effect.succeed({
        network: "cardano-preview",
        envVar: "BLOCKFROST_PREVIEW_API_KEY",
      });
    case "local":
    case "emulator":
      return Effect.fail(
        envError(
          "--provider",
          `Blockfrost requires a public Cardano network (preview, preprod, or mainnet); use --provider emulator or --provider kupmios for '${environment}'`,
        ),
      );
  }
};

/** The provider endpoints, API keys and optional auth headers, read from the environment when asked; secret, because hosted endpoints or headers carry API keys. */
const ProviderConfig = {
  kupmios: Effect.gen(function* () {
    const kupoUrl = yield* requiredSecret("KUPO_URL");
    const ogmiosUrl = yield* requiredSecret("OGMIOS_URL");
    const kupoHeaders = yield* parseHeaders(
      "KUPO_HEADERS",
      yield* optionalSecret("KUPO_HEADERS"),
    );
    const ogmiosHeaders = yield* parseHeaders(
      "OGMIOS_HEADERS",
      yield* optionalSecret("OGMIOS_HEADERS"),
    );
    return { kupoUrl, ogmiosUrl, kupoHeaders, ogmiosHeaders };
  }),
  blockfrost: (environment: Environment) =>
    Effect.gen(function* () {
      const { network, envVar } = yield* blockfrostTarget(environment);
      const apiKey = yield* requiredSecret(envVar);
      return { network, apiKey };
    }),
};

/** How long one provider call may take. */
const PROVIDER_TIMEOUT = Duration.seconds(30);

/** How long one address read may take, including follow-up datum and script lookups per UTxO. */
const ADDRESS_READ_TIMEOUT = Duration.minutes(5);

/** A call is tried this many times in all; a read's delay doubles from READ_RETRY_DELAY. */
export const ATTEMPTS = 3;
const READ_RETRY_DELAY = Duration.millis(250);

/** Maximum in-flight Kupo HTTP requests per operation so hosted providers (e.g. Demeter Free) are not burst-rate-limited with 429s. */
const KUPO_CONCURRENCY = 4;

/** An HTTP status worth a retry: rate limited or a server-side failure. */
const retryableStatus = (status: number) => status === 429 || status >= 500;

/** Retry while `retryable` holds, ATTEMPTS in all, the delay doubling from `firstDelay`; `announce` runs with the delay before each retry. */
export const retrying =
  <E>(
    retryable: (error: E) => boolean,
    firstDelay: Duration.Duration,
    announce: (delay: Duration.Duration) => Effect.Effect<void>,
  ) =>
  <A, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      let failures = 0;
      const attempt: Effect.Effect<A, E, R> = Effect.tapError(
        effect,
        (error) => {
          failures += 1;
          return !retryable(error) || failures >= ATTEMPTS
            ? Effect.void
            : announce(Duration.times(firstDelay, 2 ** (failures - 1)));
        },
      );
      return Effect.retry(attempt, {
        times: ATTEMPTS - 1,
        while: retryable,
        schedule: Schedule.exponential(firstDelay),
      });
    });

/** Retry a read while `retryable` holds, with a warning naming the op and the delay before each retry. */
const retryRead = (op: string, retryable: (error: ProviderError) => boolean) =>
  retrying(retryable, READ_RETRY_DELAY, (delay) =>
    Effect.annotateLogs(
      Effect.logWarning(`${op} failed, retrying in ${Duration.format(delay)}`),
      { op, delaySeconds: Duration.toSeconds(delay) },
    ),
  );

/** Fail with a retryable Timeout ProviderError when `effect` takes longer than `timeout`. */
const timeoutAfter =
  (op: string, timeout: Duration.Duration) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.timeoutOrElse(effect, {
      duration: timeout,
      orElse: () =>
        Effect.fail(
          new ProviderError({
            op,
            cause: new Error(`timed out after ${Duration.format(timeout)}`),
            retryable: true,
            reason: "Timeout",
          }),
        ),
    });

/** A field of an unknown thrown value, when it has the type `kind`. */
const fieldOf = (value: unknown, field: string, kind: "number" | "string") =>
  typeof value === "object" &&
  value !== null &&
  field in value &&
  typeof (value as Record<string, unknown>)[field] === kind
    ? (value as Record<string, unknown>)[field]
    : undefined;

/** Extract a readable message from an Error, a WebSocket ErrorEvent, or another thrown value. */
const errorMessageOf = (cause: unknown): string => {
  if (cause instanceof Error) {
    if (cause.message.length > 0) return cause.message;
    if ("cause" in cause && cause.cause !== undefined) {
      const inner = errorMessageOf(cause.cause);
      if (inner.length > 0) return inner;
    }
    return cause.name || "unknown error";
  }
  const direct = fieldOf(cause, "message", "string");
  if (typeof direct === "string" && direct.length > 0) return direct;
  if (
    typeof cause === "object" &&
    cause !== null &&
    "error" in cause &&
    cause.error instanceof Error
  ) {
    if (cause.error.message.length > 0) return cause.error.message;
    if ("cause" in cause.error && cause.error.cause !== undefined) {
      const inner = errorMessageOf(cause.error.cause);
      if (inner.length > 0) return inner;
    }
  }
  const text = String(cause);
  return text === "[object ErrorEvent]" || text === ""
    ? "WebSocket connection failed (network error or rejected HTTP upgrade — check OGMIOS_URL and OGMIOS_HEADERS)"
    : text;
};

/** Scrub secret endpoint URLs and header values out of an error cause so hosted API keys never reach stderr or logs. */
const sanitizeCause = (cause: unknown, secrets: readonly string[]): unknown => {
  const redact = (text: string) =>
    secrets.reduce(
      (acc, secret) =>
        secret.length > 0 ? acc.replaceAll(secret, "<redacted>") : acc,
      text,
    );
  const message = errorMessageOf(cause);
  const redacted = redact(message);
  if (cause instanceof Error) {
    return redacted === cause.message
      ? cause
      : Object.assign(new Error(redacted), cause);
  }
  return new Error(redacted);
};

/** Whether a thrown message indicates a closed or disconnected Ogmios WebSocket. */
const isSocketDisconnect = (message: string): boolean =>
  message.includes("WebSocket connection closed") ||
  message.includes("WebSocket connection not open");

/**
 * A provider failure as a ProviderError. An HTTP status (`status` on the error)
 * is retryable on 429 and 5xx; a transport failure (a `code` on the error or
 * its cause, or a closed Ogmios WebSocket) is retryable; anything else is not.
 * Secret URLs and header values are redacted from the cause.
 */
const providerFailure = (
  op: string,
  cause: unknown,
  secrets: readonly string[] = [],
): ProviderError => {
  const status = fieldOf(cause, "status", "number") as number | undefined;
  const safeCause = sanitizeCause(cause, secrets);
  if (status !== undefined) {
    return new ProviderError({
      op,
      cause: safeCause,
      retryable: retryableStatus(status),
      status,
      reason: "StatusCode",
    });
  }
  const transport =
    fieldOf(cause, "code", "string") !== undefined ||
    fieldOf(
      typeof cause === "object" && cause !== null && "cause" in cause
        ? cause.cause
        : undefined,
      "code",
      "string",
    ) !== undefined ||
    isSocketDisconnect(errorMessageOf(cause));
  return new ProviderError({
    op,
    cause: safeCause,
    retryable: transport,
    ...(transport ? { reason: "Transport" as const } : {}),
  });
};

/** The secret substrings of a hosted endpoint URL (the URL itself and its host, since Demeter encodes API keys in the subdomain). */
const secretTokensOf = (url: string): readonly string[] => {
  const trimmed = trimTrailingSlashes(url);
  const parsed = Option.liftThrowable(() => new URL(trimmed))();
  return [
    url,
    trimmed,
    ...(Option.isSome(parsed)
      ? [parsed.value.host, parsed.value.hostname]
      : []),
  ].filter((token) => token.length > 0);
};

/** Every secret string held by a Kupo + Ogmios connection: URLs, hosts, and auth header values. */
const connectionSecrets = (
  kupoUrl: string,
  ogmiosUrl: string,
  kupoHeaders: EndpointHeaders,
  ogmiosHeaders: EndpointHeaders,
): readonly string[] => [
  ...secretTokensOf(kupoUrl),
  ...secretTokensOf(ogmiosUrl),
  ...Object.values(kupoHeaders).filter((value) => value.length > 0),
  ...Object.values(ogmiosHeaders).filter((value) => value.length > 0),
];

/** Serialize a JSON value while emitting bigints as exact JSON integers without Number precision loss. */
export const stringifyJsonWithBigInt = (value: unknown): string => {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) {
    return `[${value
      .map((item) =>
        item === undefined ? "null" : stringifyJsonWithBigInt(item),
      )
      .join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries: string[] = [];
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        entries.push(
          `${JSON.stringify(key)}:${stringifyJsonWithBigInt(entry)}`,
        );
      }
    }
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
};

/** Parse JSON while preserving integer literals outside JS safe-integer range as native bigints (e.g. Kupo token quantities > 2^53). */
export const parseJsonWithBigInt = (text: string): unknown =>
  JSON.parse(
    text,
    (_key: string, value: unknown, context?: { source?: string }) =>
      typeof value === "number" &&
      Number.isInteger(value) &&
      !Number.isSafeInteger(value) &&
      context?.source !== undefined &&
      /^-?\d+$/.test(context.source)
        ? BigInt(context.source)
        : value,
  );

/** Decode a WebSocket frame payload to UTF-8 text. */
const frameText = (data: unknown): string => {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  return String(data);
};

/**
 * Open a scoped Ogmios v6 WebSocket JSON-RPC client with optional HTTP upgrade
 * headers. Never writes to console.error; rejects pending requests on close;
 * closes cleanly with a 5 s fallback when the layer scope ends.
 */
export const openOgmios = (
  url: string,
  headers: EndpointHeaders,
  secrets: readonly string[],
) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        new Promise<{
          readonly ws: WebSocket;
          readonly pending: Map<
            string,
            {
              readonly resolve: (value: unknown) => void;
              readonly reject: (reason: unknown) => void;
            }
          >;
        }>((resolve, reject) => {
          const pending = new Map<
            string,
            {
              readonly resolve: (value: unknown) => void;
              readonly reject: (reason: unknown) => void;
            }
          >();
          const ws =
            Object.keys(headers).length > 0
              ? new WebSocket(url, { headers })
              : new WebSocket(url);
          let opened = false;

          const rejectAll = (reason: Error) => {
            for (const entry of pending.values()) entry.reject(reason);
            pending.clear();
          };

          ws.onopen = () => {
            opened = true;
            resolve({ ws, pending });
          };
          ws.onmessage = (event) => {
            const parsed = Option.liftThrowable(
              () => JSON.parse(frameText(event.data)) as unknown,
            )();
            if (
              Option.isNone(parsed) ||
              typeof parsed.value !== "object" ||
              parsed.value === null
            ) {
              return;
            }
            const msg = parsed.value as Record<string, unknown>;
            const id = typeof msg.id === "string" ? msg.id : undefined;
            if (id === undefined) return;
            const waiter = pending.get(id);
            if (waiter === undefined) return;
            pending.delete(id);
            if ("error" in msg && msg.error !== undefined) {
              const err = msg.error;
              const code = fieldOf(err, "code", "number");
              const data =
                typeof err === "object" && err !== null && "data" in err
                  ? (err as Record<string, unknown>).data
                  : undefined;
              waiter.reject(
                Object.assign(new Error(JSON.stringify(err)), {
                  ...(code !== undefined ? { code } : {}),
                  ...(data !== undefined ? { data } : {}),
                }),
              );
            } else {
              waiter.resolve(msg.result);
            }
          };
          ws.onerror = (event) => {
            if (!opened) {
              reject(event);
            } else {
              rejectAll(new Error("WebSocket connection closed"));
            }
          };
          ws.onclose = () => {
            if (!opened) {
              reject(new Error("WebSocket connection closed"));
            } else {
              rejectAll(new Error("WebSocket connection closed"));
            }
          };
        }),
      // A failed connect is final: the run keeps one connection, so a retry would see the same failure.
      catch: (cause) =>
        new ProviderError({
          op: "Ogmios.new",
          cause: sanitizeCause(cause, secrets),
          retryable: false,
        }),
    }).pipe(timeoutAfter("Ogmios.new", PROVIDER_TIMEOUT)),
    ({ ws }) =>
      Effect.tryPromise(
        () =>
          new Promise<void>((resolve) => {
            if (ws.readyState === WebSocket.CLOSED) {
              resolve();
              return;
            }
            ws.addEventListener("close", () => resolve(), { once: true });
            ws.close();
          }),
      ).pipe(
        Effect.orDie,
        Effect.timeoutOrElse({
          duration: Duration.seconds(5),
          orElse: () => Effect.void,
        }),
      ),
  ).pipe(
    Effect.map(({ ws, pending }): OgmiosClient => ({
      url,
      request: (method, params) =>
        Effect.tryPromise({
          try: () =>
            new Promise<unknown>((resolve, reject) => {
              if (ws.readyState !== WebSocket.OPEN) {
                reject(new Error("WebSocket connection not open"));
                return;
              }
              const id = crypto.randomUUID();
              pending.set(id, { resolve, reject });
              ws.send(
                stringifyJsonWithBigInt({
                  jsonrpc: "2.0",
                  method,
                  params,
                  id,
                }),
              );
            }),
          catch: (cause) => providerFailure(method, cause, secrets),
        }).pipe(timeoutAfter(method, PROVIDER_TIMEOUT)),
    })),
  );

/** A number or bigint quantity in a Kupo JSON response. */
const JsonQuantity = Schema.Union([Schema.Number, Schema.BigInt]);

/** One match returned by Kupo GET /matches/... */
const KupoMatch = Schema.Struct({
  transaction_id: Schema.String,
  output_index: Schema.Number,
  address: Schema.String,
  value: Schema.Struct({
    coins: JsonQuantity,
    assets: Schema.Record(Schema.String, JsonQuantity),
  }),
  datum_hash: Schema.optionalKey(Schema.NullOr(Schema.String)),
  datum_type: Schema.optionalKey(Schema.NullOr(Schema.String)),
  script_hash: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const KupoMatches = Schema.Array(KupoMatch);

const KupoDatum = Schema.Struct({
  datum: Schema.NullOr(Schema.String),
});

const KupoScript = Schema.Struct({
  language: Schema.String,
  script: Schema.String,
});

/** Kupo's sample of its checkpoints, most recent first (GET /checkpoints). */
const KupoCheckpoints = Schema.Array(
  Schema.Struct({ slot_no: Schema.Number, header_hash: Schema.String }),
);

/** Kupo / MiniKupo health payload (GET /health), used when /checkpoints is not exposed (e.g. Demeter MiniKupo). */
const KupoHealth = Schema.Struct({
  most_recent_checkpoint: Schema.NullOr(Schema.Number),
});

/** Ogmios queryNetwork/tip result: either "origin" or a slot + block hash. */
const OgmiosTip = Schema.Union([
  Schema.Literal("origin"),
  Schema.Struct({ slot: Schema.Number, id: Schema.String }),
]);

const OgmiosLovelace = Schema.Struct({
  ada: Schema.Struct({ lovelace: JsonQuantity }),
});

const OgmiosBytes = Schema.Struct({ bytes: Schema.Number });

const OgmiosProtocolParameters = Schema.Struct({
  minUtxoDepositCoefficient: Schema.Number,
  maxTransactionSize: Schema.optionalKey(OgmiosBytes),
  minFeeCoefficient: Schema.Number,
  minFeeConstant: OgmiosLovelace,
  maxBlockBodySize: OgmiosBytes,
  maxBlockHeaderSize: OgmiosBytes,
  stakeCredentialDeposit: OgmiosLovelace,
  stakePoolDeposit: Schema.optionalKey(Schema.NullOr(OgmiosLovelace)),
  stakePoolRetirementEpochBound: Schema.Number,
  desiredNumberOfStakePools: Schema.Number,
  stakePoolPledgeInfluence: Schema.Union([Schema.String, Schema.Number]),
  monetaryExpansion: Schema.Union([Schema.String, Schema.Number]),
  treasuryExpansion: Schema.Union([Schema.String, Schema.Number]),
  minStakePoolCost: OgmiosLovelace,
  version: Schema.Struct({ major: Schema.Number, minor: Schema.Number }),
  maxValueSize: Schema.optionalKey(OgmiosBytes),
  collateralPercentage: Schema.optionalKey(Schema.Number),
  maxCollateralInputs: Schema.optionalKey(Schema.Number),
  plutusCostModels: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Array(Schema.Number)),
  ),
  scriptExecutionPrices: Schema.Struct({
    cpu: Schema.String,
    memory: Schema.String,
  }),
  maxExecutionUnitsPerTransaction: Schema.Struct({
    cpu: Schema.Number,
    memory: Schema.Number,
  }),
  maxExecutionUnitsPerBlock: Schema.Struct({
    cpu: Schema.Number,
    memory: Schema.Number,
  }),
  minFeeReferenceScripts: Schema.optionalKey(
    Schema.Struct({
      base: Schema.Number,
      range: Schema.Number,
      multiplier: Schema.Number,
    }),
  ),
});

const OgmiosSubmitResult = Schema.Struct({
  transaction: Schema.Struct({ id: Schema.String }),
});

const OgmiosEvalResult = Schema.Array(
  Schema.Struct({
    validator: Schema.Struct({
      purpose: Schema.String,
      index: Schema.Number,
    }),
    budget: Schema.Struct({
      memory: Schema.Number,
      cpu: Schema.Number,
    }),
  }),
);

const PLUTUS_VERSIONS = ["plutus:v1", "plutus:v2", "plutus:v3"] as const;

const decodeError = (op: string, message: string) =>
  new ProviderError({
    op,
    cause: new Error(message),
    retryable: false,
    reason: "Decode",
  });

const parseFraction = (
  op: string,
  fraction: string,
): Effect.Effect<number, ProviderError> => {
  const parts = fraction.split("/");
  const numerator = Number(parts[0]);
  const denominator = Number(parts[1]);
  return parts.length === 2 &&
    Number.isFinite(numerator) &&
    Number.isFinite(denominator) &&
    denominator !== 0
    ? Effect.succeed(numerator / denominator)
    : Effect.fail(decodeError(op, `invalid fraction '${fraction}'`));
};

/** Decode Ogmios's queryLedgerState/protocolParameters result into Blaze's ProtocolParameters. */
const decodeProtocolParameters = (
  raw: unknown,
): Effect.Effect<ProtocolParameters, ProviderError> =>
  Effect.gen(function* () {
    const op = "getParameters";
    const result = yield* Schema.decodeUnknownEffect(OgmiosProtocolParameters)(
      raw,
    ).pipe(
      Effect.mapError((cause) =>
        decodeError(op, `invalid Ogmios protocol parameters: ${cause.message}`),
      ),
    );
    const costModels = new Map<number, number[]>();
    PLUTUS_VERSIONS.forEach((version, index) => {
      const model = result.plutusCostModels?.[version];
      costModels.set(index, model !== undefined ? [...model] : []);
    });
    const stepsPrice = yield* parseFraction(
      op,
      result.scriptExecutionPrices.cpu,
    );
    const memoryPrice = yield* parseFraction(
      op,
      result.scriptExecutionPrices.memory,
    );
    return {
      coinsPerUtxoByte: result.minUtxoDepositCoefficient,
      maxTxSize: result.maxTransactionSize?.bytes ?? 0,
      minFeeCoefficient: result.minFeeCoefficient,
      minFeeConstant: Number(result.minFeeConstant.ada.lovelace),
      maxBlockBodySize: result.maxBlockBodySize.bytes,
      maxBlockHeaderSize: result.maxBlockHeaderSize.bytes,
      stakeKeyDeposit: Number(result.stakeCredentialDeposit.ada.lovelace),
      poolDeposit:
        result.stakePoolDeposit != null
          ? Number(result.stakePoolDeposit.ada.lovelace)
          : null,
      poolRetirementEpochBound: result.stakePoolRetirementEpochBound,
      desiredNumberOfPools: result.desiredNumberOfStakePools,
      poolInfluence: String(result.stakePoolPledgeInfluence),
      monetaryExpansion: String(result.monetaryExpansion),
      treasuryExpansion: String(result.treasuryExpansion),
      minPoolCost: Number(result.minStakePoolCost.ada.lovelace),
      protocolVersion: {
        major: result.version.major,
        minor: result.version.minor,
      },
      maxValueSize: result.maxValueSize?.bytes ?? 0,
      collateralPercentage: result.collateralPercentage ?? 0,
      maxCollateralInputs: result.maxCollateralInputs ?? 0,
      costModels,
      prices: { steps: stepsPrice, memory: memoryPrice },
      maxExecutionUnitsPerTransaction: {
        steps: result.maxExecutionUnitsPerTransaction.cpu,
        memory: result.maxExecutionUnitsPerTransaction.memory,
      },
      maxExecutionUnitsPerBlock: {
        steps: result.maxExecutionUnitsPerBlock.cpu,
        memory: result.maxExecutionUnitsPerBlock.memory,
      },
      ...(result.minFeeReferenceScripts !== undefined
        ? { minFeeReferenceScripts: result.minFeeReferenceScripts }
        : {}),
    };
  });

/** Serialize a Blaze Script reference for Ogmios evaluateTransaction additionalUtxo. */
const serializeScriptRef = (scriptRef: Script) => {
  const v1 = scriptRef.asPlutusV1();
  if (v1 !== undefined) {
    return { language: "plutus:v1" as const, cbor: v1.rawBytes() };
  }
  const v2 = scriptRef.asPlutusV2();
  if (v2 !== undefined) {
    return { language: "plutus:v2" as const, cbor: v2.rawBytes() };
  }
  const v3 = scriptRef.asPlutusV3();
  if (v3 !== undefined) {
    return { language: "plutus:v3" as const, cbor: v3.rawBytes() };
  }
  return { language: "native" as const, cbor: scriptRef.toCbor() };
};

/** Serialize Blaze UTxOs for Ogmios evaluateTransaction `additionalUtxo`, keeping native bigints for exact JSON serialization. */
export const serializeAdditionalUtxos = (
  utxos: readonly TransactionUnspentOutput[],
) =>
  utxos.map((utxo) => {
    const out = utxo.output();
    const value: Record<string, Record<string, bigint>> = {
      ada: { lovelace: out.amount().coin() },
    };
    const multiasset = out.amount().multiasset();
    if (multiasset !== undefined) {
      for (const [assetId, quantity] of multiasset) {
        const policyId = AssetId.getPolicyId(assetId);
        const assetName = AssetId.getAssetName(assetId);
        const policy = value[policyId] ?? {};
        policy[assetName] = quantity;
        value[policyId] = policy;
      }
    }
    const datumHash = out.datum()?.asDataHash()?.toString();
    const datum = out.datum()?.asInlineData()?.toCbor();
    const scriptRef = out.scriptRef();
    return {
      transaction: { id: utxo.input().transactionId().toString() },
      index: Number(utxo.input().index()),
      address: out.address().toBech32(),
      value,
      ...(datumHash !== undefined ? { datumHash } : {}),
      ...(datum !== undefined ? { datum } : {}),
      ...(scriptRef !== undefined
        ? { script: serializeScriptRef(scriptRef) }
        : {}),
    };
  });

/** Perform one GET against Kupo through Effect HttpClient with auth headers and secret-safe error mapping. */
const kupoGet = (
  client: HttpClient.HttpClient,
  kupoUrl: string,
  path: string,
  headers: EndpointHeaders,
  secrets: readonly string[],
  op: string,
  timeout: Duration.Duration = PROVIDER_TIMEOUT,
): Effect.Effect<string, ProviderError> =>
  Effect.gen(function* () {
    const base = HttpClientRequest.get(
      `${trimTrailingSlashes(kupoUrl)}${path}`,
    );
    const request =
      Object.keys(headers).length > 0
        ? HttpClientRequest.setHeaders(base, headers)
        : base;
    const response = yield* client.execute(request).pipe(
      Effect.mapError(
        (error) =>
          new ProviderError({
            op,
            cause: sanitizeCause(
              "cause" in error.reason && error.reason.cause !== undefined
                ? error.reason.cause
                : new Error(error.reason._tag),
              secrets,
            ),
            retryable: error.reason._tag === "TransportError",
            ...(error.reason._tag === "TransportError"
              ? { reason: "Transport" as const }
              : {}),
          }),
      ),
      timeoutAfter(op, timeout),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* new ProviderError({
        op,
        cause: new Error(`Kupo answered ${response.status}`),
        retryable: retryableStatus(response.status),
        status: response.status,
        reason: "StatusCode",
      });
    }
    return yield* response.text.pipe(
      Effect.mapError((cause) =>
        decodeError(
          op,
          `could not read Kupo response body: ${errorMessageOf(sanitizeCause(cause, secrets))}`,
        ),
      ),
      timeoutAfter(op, timeout),
    );
  });

/** Decode a Kupo JSON response body (preserving bigints) against `schema`. */
const decodeKupoJson = <A>(
  op: string,
  text: string,
  schema: Schema.Decoder<A>,
): Effect.Effect<A, ProviderError> =>
  Effect.try({
    try: () => parseJsonWithBigInt(text),
    catch: (cause) =>
      decodeError(op, `invalid Kupo JSON: ${errorMessageOf(cause)}`),
  }).pipe(
    Effect.flatMap((parsed) =>
      Schema.decodeUnknownEffect(schema)(parsed).pipe(
        Effect.mapError((cause) =>
          decodeError(op, `invalid Kupo response: ${cause.message}`),
        ),
      ),
    ),
  );

/** Decode a Kupo script record into a Blaze Script. */
const decodeKupoScript = (
  op: string,
  language: string,
  script: string,
): Effect.Effect<Script, ProviderError> =>
  Effect.try({
    try: () => {
      const bytes = HexBlob(script);
      switch (language) {
        case "native":
          return Script.newNativeScript(NativeScript.fromCbor(bytes));
        case "plutus:v1":
          return Script.newPlutusV1Script(new PlutusV1Script(bytes));
        case "plutus:v2":
          return Script.newPlutusV2Script(new PlutusV2Script(bytes));
        case "plutus:v3":
          return Script.newPlutusV3Script(new PlutusV3Script(bytes));
        default:
          return undefined;
      }
    },
    catch: (cause) =>
      decodeError(op, `invalid Kupo script CBOR: ${errorMessageOf(cause)}`),
  }).pipe(
    Effect.flatMap((decoded) =>
      decoded === undefined
        ? Effect.fail(
            decodeError(op, `unsupported script language: ${language}`),
          )
        : Effect.succeed(decoded),
    ),
  );

/** Build the Provider service over a Kupo HTTP endpoint and a connected Ogmios JSON-RPC client. */
const makeKupmios = (
  httpClient: HttpClient.HttpClient,
  kupoUrl: string,
  kupoHeaders: EndpointHeaders,
  ogmios: OgmiosClient,
  secrets: readonly string[],
) => {
  const ogmiosRequest = (method: string, params: Record<string, unknown>) =>
    ogmios.request(method, params).pipe(
      Effect.mapError(
        (error) =>
          new ProviderError({
            op: error.op,
            cause: sanitizeCause(error.cause, secrets),
            retryable: error.retryable,
            ...(error.status !== undefined ? { status: error.status } : {}),
            ...(error.reason !== undefined ? { reason: error.reason } : {}),
          }),
      ),
    );
  const resolveDatum = (datumHash: string) =>
    kupoGet(
      httpClient,
      kupoUrl,
      `/datums/${datumHash}`,
      kupoHeaders,
      secrets,
      "resolveDatum",
    ).pipe(
      retryRead(
        "resolveDatum",
        (error) => error.retryable && error.reason !== "Timeout",
      ),
      Effect.flatMap((text) => decodeKupoJson("resolveDatum", text, KupoDatum)),
      Effect.flatMap((result) => {
        const cbor = result.datum;
        return cbor === null
          ? Effect.fail(
              decodeError(
                "resolveDatum",
                `no datum found for datum hash: ${datumHash}`,
              ),
            )
          : Effect.try({
              try: () => PlutusData.fromCbor(HexBlob(cbor)),
              catch: (cause) =>
                decodeError(
                  "resolveDatum",
                  `invalid datum CBOR: ${errorMessageOf(cause)}`,
                ),
            });
      }),
    );

  const resolveScript = (scriptHash: string) =>
    kupoGet(
      httpClient,
      kupoUrl,
      `/scripts/${scriptHash}`,
      kupoHeaders,
      secrets,
      "resolveScript",
    ).pipe(
      retryRead(
        "resolveScript",
        (error) => error.retryable && error.reason !== "Timeout",
      ),
      Effect.flatMap((text) =>
        decodeKupoJson("resolveScript", text, KupoScript),
      ),
      Effect.flatMap((result) =>
        decodeKupoScript("resolveScript", result.language, result.script),
      ),
    );

  const fetchUnspentMatches = (prefix: string, op: string) =>
    Effect.gen(function* () {
      const text = yield* kupoGet(
        httpClient,
        kupoUrl,
        `/matches/${prefix}?unspent`,
        kupoHeaders,
        secrets,
        op,
      );
      const matches = yield* decodeKupoJson(op, text, KupoMatches);
      // Resolve each unique inline datum and reference script once per read under bounded concurrency.
      const inlineDatumHashes = [
        ...new Set(
          matches.flatMap((utxo) =>
            utxo.datum_hash != null && utxo.datum_type !== "hash"
              ? [utxo.datum_hash]
              : [],
          ),
        ),
      ];
      const scriptHashes = [
        ...new Set(
          matches.flatMap((utxo) =>
            utxo.script_hash != null ? [utxo.script_hash] : [],
          ),
        ),
      ];
      const datums = new Map(
        yield* Effect.forEach(
          inlineDatumHashes,
          (hash) =>
            Effect.map(resolveDatum(hash), (datum) => [hash, datum] as const),
          { concurrency: KUPO_CONCURRENCY },
        ),
      );
      const scripts = new Map(
        yield* Effect.forEach(
          scriptHashes,
          (hash) =>
            Effect.map(
              resolveScript(hash),
              (script) => [hash, script] as const,
            ),
          { concurrency: KUPO_CONCURRENCY },
        ),
      );
      return yield* Effect.forEach(matches, (utxo) =>
        Effect.try({
          try: () => {
            const address = Address.fromBech32(utxo.address);
            const assets = new Map<AssetId, bigint>();
            for (const [unit, qty] of Object.entries(utxo.value.assets)) {
              assets.set(AssetId(unit), BigInt(qty));
            }
            const output = new TransactionOutput(
              address,
              new Value(BigInt(utxo.value.coins), assets),
            );
            if (utxo.datum_hash != null) {
              if (utxo.datum_type === "hash") {
                output.setDatum(Datum.newDataHash(DatumHash(utxo.datum_hash)));
              } else {
                const resolved = datums.get(utxo.datum_hash);
                if (resolved !== undefined) {
                  output.setDatum(Datum.newInlineData(resolved));
                }
              }
            }
            if (utxo.script_hash != null) {
              const resolved = scripts.get(utxo.script_hash);
              if (resolved !== undefined) {
                output.setScriptRef(resolved);
              }
            }
            return new TransactionUnspentOutput(
              new TransactionInput(
                TransactionId(utxo.transaction_id),
                BigInt(utxo.output_index),
              ),
              output,
            );
          },
          catch: (cause) =>
            decodeError(
              op,
              `invalid Kupo UTxO output: ${errorMessageOf(cause)}`,
            ),
        }),
      );
    });

  return {
    parameters: Effect.suspend(() =>
      ogmiosRequest("queryLedgerState/protocolParameters", {}),
    ).pipe(
      Effect.flatMap(decodeProtocolParameters),
      retryRead(
        "getParameters",
        (error) => error.retryable && error.reason !== "Timeout",
      ),
    ),
    unspentOutputs: (address: Address) =>
      fetchUnspentMatches(address.toBech32(), "getUnspentOutputs").pipe(
        timeoutAfter("getUnspentOutputs", ADDRESS_READ_TIMEOUT),
        retryRead(
          "getUnspentOutputs",
          (error) => error.retryable && error.reason !== "Timeout",
        ),
      ),
    evaluate: Option.some(
      (tx: Transaction, known: readonly TransactionUnspentOutput[]) =>
        Effect.gen(function* () {
          const op = "evaluateTransaction";
          const redeemers = tx.witnessSet().redeemers()?.values();
          if (redeemers === undefined || redeemers.length === 0) {
            return yield* new ProviderError({
              op,
              cause: new Error("Cannot evaluate without redeemers!"),
              retryable: false,
            });
          }
          // Skip inputs already on-ledger; only pass unsubmitted chained outputs as additionalUtxo.
          const checks = yield* Effect.forEach(
            known,
            (utxo) =>
              fetchUnspentMatches(
                `${utxo.input().index()}@${utxo.input().transactionId()}`,
                op,
              ).pipe(
                Effect.map((found) => ({ utxo, onLedger: found.length === 1 })),
              ),
            { concurrency: KUPO_CONCURRENCY },
          );
          const additionalUtxo = serializeAdditionalUtxos(
            checks
              .filter((entry) => !entry.onLedger)
              .map((entry) => entry.utxo),
          );
          const raw = yield* ogmiosRequest("evaluateTransaction", {
            transaction: { cbor: tx.toCbor() },
            additionalUtxo,
          });
          const evaluated = yield* Schema.decodeUnknownEffect(OgmiosEvalResult)(
            raw,
          ).pipe(
            Effect.mapError((cause) =>
              decodeError(
                op,
                `invalid Ogmios evaluation result: ${cause.message}`,
              ),
            ),
          );
          if (evaluated.length !== redeemers.length) {
            return yield* decodeError(
              op,
              `Ogmios returned ${evaluated.length} redeemers for ${redeemers.length} expected`,
            );
          }
        }).pipe(timeoutAfter("evaluateTransaction", PROVIDER_TIMEOUT)),
    ),
    submit: (tx: Transaction) =>
      ogmiosRequest("submitTransaction", {
        transaction: { cbor: tx.toCbor() },
      }).pipe(
        Effect.flatMap((raw) =>
          Schema.decodeUnknownEffect(OgmiosSubmitResult)(raw).pipe(
            Effect.mapError((cause) =>
              decodeError(
                "postTransactionToChain",
                `invalid Ogmios submit result: ${cause.message}`,
              ),
            ),
          ),
        ),
        Effect.map((result) => TransactionId(result.transaction.id)),
        Effect.mapError((error) =>
          error.op === "submitTransaction"
            ? new ProviderError({
                op: "postTransactionToChain",
                cause: error.cause,
                retryable: error.retryable,
                ...(error.status !== undefined ? { status: error.status } : {}),
                ...(error.reason !== undefined ? { reason: error.reason } : {}),
              })
            : error,
        ),
      ),
    // Wildcard output index matches any indexed output of txId rather than assuming index 0.
    isConfirmed: (txId: TransactionId) =>
      kupoGet(
        httpClient,
        kupoUrl,
        `/matches/*@${txId}`,
        kupoHeaders,
        secrets,
        "awaitTransactionConfirmation",
      ).pipe(
        Effect.flatMap((text) =>
          decodeKupoJson(
            "awaitTransactionConfirmation",
            text,
            Schema.Array(Schema.Unknown),
          ),
        ),
        Effect.map((matches) => matches.length > 0),
      ),
  };
};

/** A number or decimal string as Blockfrost returns several numeric protocol parameters. */
const JsonNumber = Schema.Union([Schema.Number, Schema.String]);

const BlockfrostProtocolParameters = Schema.Struct({
  coins_per_utxo_size: JsonNumber,
  max_tx_size: JsonNumber,
  min_fee_a: JsonNumber,
  min_fee_b: JsonNumber,
  max_block_size: JsonNumber,
  max_block_header_size: JsonNumber,
  key_deposit: JsonNumber,
  pool_deposit: Schema.NullOr(JsonNumber),
  e_max: JsonNumber,
  n_opt: JsonNumber,
  a0: JsonNumber,
  rho: JsonNumber,
  tau: JsonNumber,
  min_pool_cost: JsonNumber,
  protocol_major_ver: JsonNumber,
  protocol_minor_ver: JsonNumber,
  max_val_size: JsonNumber,
  collateral_percent: JsonNumber,
  max_collateral_inputs: JsonNumber,
  cost_models_raw: Schema.optionalKey(
    Schema.NullOr(Schema.Record(Schema.String, Schema.Array(Schema.Number))),
  ),
  price_mem: JsonNumber,
  price_step: JsonNumber,
  max_tx_ex_mem: JsonNumber,
  max_tx_ex_steps: JsonNumber,
  max_block_ex_mem: JsonNumber,
  max_block_ex_steps: JsonNumber,
  min_fee_ref_script_cost_per_byte: Schema.optionalKey(
    Schema.NullOr(JsonNumber),
  ),
});

const BlockfrostAmount = Schema.Struct({
  unit: Schema.String,
  quantity: Schema.String,
});

const BlockfrostUtxo = Schema.Struct({
  tx_hash: Schema.String,
  output_index: Schema.Number,
  amount: Schema.Array(BlockfrostAmount),
  data_hash: Schema.NullOr(Schema.String),
  inline_datum: Schema.NullOr(Schema.String),
  reference_script_hash: Schema.NullOr(Schema.String),
});

const BlockfrostUtxos = Schema.Array(BlockfrostUtxo);

const BlockfrostScriptMeta = Schema.Struct({
  type: Schema.String,
});

const BlockfrostScriptCbor = Schema.Struct({
  cbor: Schema.NullOr(Schema.String),
});

const BlockfrostEvalResponse = Schema.Struct({
  result: Schema.Record(Schema.String, Schema.Unknown),
});

const BLOCKFROST_PLUTUS_VERSIONS = [
  "PlutusV1",
  "PlutusV2",
  "PlutusV3",
] as const;

const BLOCKFROST_PAGE_SIZE = 100;

const toFiniteNumber = (
  op: string,
  field: string,
  value: number | string,
): Effect.Effect<number, ProviderError> => {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed)
    ? Effect.succeed(parsed)
    : Effect.fail(
        decodeError(op, `invalid numeric field '${field}': ${value}`),
      );
};

/** Decode Blockfrost's GET /epochs/latest/parameters payload into Blaze's ProtocolParameters. */
const decodeBlockfrostParameters = (
  raw: unknown,
): Effect.Effect<ProtocolParameters, ProviderError> =>
  Effect.gen(function* () {
    const op = "getParameters";
    const result = yield* Schema.decodeUnknownEffect(
      BlockfrostProtocolParameters,
    )(raw).pipe(
      Effect.mapError((cause) =>
        decodeError(
          op,
          `invalid Blockfrost protocol parameters: ${cause.message}`,
        ),
      ),
    );
    const num = (field: string, value: number | string) =>
      toFiniteNumber(op, field, value);
    const costModels = new Map<number, number[]>();
    BLOCKFROST_PLUTUS_VERSIONS.forEach((version, index) => {
      const model = result.cost_models_raw?.[version];
      costModels.set(index, model !== undefined ? [...model] : []);
    });
    const minFeeRefScriptBase =
      result.min_fee_ref_script_cost_per_byte != null
        ? yield* num(
            "min_fee_ref_script_cost_per_byte",
            result.min_fee_ref_script_cost_per_byte,
          )
        : undefined;
    return {
      coinsPerUtxoByte: yield* num(
        "coins_per_utxo_size",
        result.coins_per_utxo_size,
      ),
      maxTxSize: yield* num("max_tx_size", result.max_tx_size),
      minFeeCoefficient: yield* num("min_fee_a", result.min_fee_a),
      minFeeConstant: yield* num("min_fee_b", result.min_fee_b),
      maxBlockBodySize: yield* num("max_block_size", result.max_block_size),
      maxBlockHeaderSize: yield* num(
        "max_block_header_size",
        result.max_block_header_size,
      ),
      stakeKeyDeposit: yield* num("key_deposit", result.key_deposit),
      poolDeposit:
        result.pool_deposit !== null
          ? yield* num("pool_deposit", result.pool_deposit)
          : null,
      poolRetirementEpochBound: yield* num("e_max", result.e_max),
      desiredNumberOfPools: yield* num("n_opt", result.n_opt),
      poolInfluence: String(result.a0),
      monetaryExpansion: String(result.rho),
      treasuryExpansion: String(result.tau),
      minPoolCost: yield* num("min_pool_cost", result.min_pool_cost),
      protocolVersion: {
        major: yield* num("protocol_major_ver", result.protocol_major_ver),
        minor: yield* num("protocol_minor_ver", result.protocol_minor_ver),
      },
      maxValueSize: yield* num("max_val_size", result.max_val_size),
      collateralPercentage: yield* num(
        "collateral_percent",
        result.collateral_percent,
      ),
      maxCollateralInputs: yield* num(
        "max_collateral_inputs",
        result.max_collateral_inputs,
      ),
      costModels,
      prices: {
        memory: yield* num("price_mem", result.price_mem),
        steps: yield* num("price_step", result.price_step),
      },
      maxExecutionUnitsPerTransaction: {
        memory: yield* num("max_tx_ex_mem", result.max_tx_ex_mem),
        steps: yield* num("max_tx_ex_steps", result.max_tx_ex_steps),
      },
      maxExecutionUnitsPerBlock: {
        memory: yield* num("max_block_ex_mem", result.max_block_ex_mem),
        steps: yield* num("max_block_ex_steps", result.max_block_ex_steps),
      },
      ...(minFeeRefScriptBase !== undefined &&
      hardCodedProtocolParams.minFeeReferenceScripts !== undefined
        ? {
            minFeeReferenceScripts: {
              ...hardCodedProtocolParams.minFeeReferenceScripts,
              base: minFeeRefScriptBase,
            },
          }
        : {}),
    };
  });

/** Serialize Blaze UTxOs for Blockfrost POST /utils/txs/evaluate/utxos `additionalUtxoset`. */
const serializeBlockfrostAdditionalUtxos = (
  utxos: readonly TransactionUnspentOutput[],
) =>
  utxos.map((utxo) => {
    const out = utxo.output();
    const assets: Record<string, bigint> = {};
    const multiasset = out.amount().multiasset();
    if (multiasset !== undefined) {
      for (const [assetId, quantity] of multiasset) {
        const policyId = AssetId.getPolicyId(assetId);
        const assetName = AssetId.getAssetName(assetId);
        assets[assetName.length > 0 ? `${policyId}.${assetName}` : policyId] =
          quantity;
      }
    }
    const datumHash = out.datum()?.asDataHash()?.toString();
    const datum = out.datum()?.asInlineData()?.toCbor();
    const scriptRef = out.scriptRef();
    return [
      {
        txId: utxo.input().transactionId().toString(),
        index: Number(utxo.input().index()),
      },
      {
        address: out.address().toBech32(),
        value: {
          coins: out.amount().coin(),
          ...(Object.keys(assets).length > 0 ? { assets } : {}),
        },
        ...(datumHash !== undefined ? { datumHash } : {}),
        ...(datum !== undefined ? { datum } : {}),
        ...(scriptRef !== undefined ? { script: scriptRef.toCbor() } : {}),
      },
    ];
  });

/** Perform one HTTP request against Blockfrost through Effect HttpClient with `project_id` auth and secret-safe error mapping. */
const blockfrostRequest = (
  client: HttpClient.HttpClient,
  baseUrl: string,
  method: "GET" | "POST",
  path: string,
  apiKey: Redacted.Redacted<string>,
  secrets: readonly string[],
  op: string,
  body?:
    | { readonly kind: "json"; readonly text: string }
    | { readonly kind: "cbor"; readonly bytes: Uint8Array },
  timeout: Duration.Duration = PROVIDER_TIMEOUT,
): Effect.Effect<string, ProviderError> =>
  Effect.gen(function* () {
    const url = `${baseUrl}${path}`;
    const base =
      method === "GET"
        ? HttpClientRequest.get(url)
        : HttpClientRequest.post(url);
    const authed = HttpClientRequest.setHeaders(base, {
      project_id: Redacted.value(apiKey),
      ...(body?.kind === "json" ? { Accept: "application/json" } : {}),
    });
    const request =
      body === undefined
        ? authed
        : body.kind === "json"
          ? HttpClientRequest.bodyText(authed, body.text, "application/json")
          : HttpClientRequest.bodyUint8Array(
              authed,
              body.bytes,
              "application/cbor",
            );
    const response = yield* client.execute(request).pipe(
      Effect.mapError(
        (error) =>
          new ProviderError({
            op,
            cause: sanitizeCause(
              "cause" in error.reason && error.reason.cause !== undefined
                ? error.reason.cause
                : new Error(error.reason._tag),
              secrets,
            ),
            retryable: error.reason._tag === "TransportError",
            ...(error.reason._tag === "TransportError"
              ? { reason: "Transport" as const }
              : {}),
          }),
      ),
      timeoutAfter(op, timeout),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );
    const text = yield* response.text.pipe(
      Effect.mapError((cause) =>
        decodeError(
          op,
          `could not read Blockfrost response body: ${errorMessageOf(sanitizeCause(cause, secrets))}`,
        ),
      ),
      timeoutAfter(op, timeout),
    );
    if (response.status < 200 || response.status >= 300) {
      const detail = text.trim();
      return yield* new ProviderError({
        op,
        cause: sanitizeCause(
          new Error(
            detail.length > 0
              ? `Blockfrost answered ${response.status}: ${detail}`
              : `Blockfrost answered ${response.status}`,
          ),
          secrets,
        ),
        retryable: retryableStatus(response.status),
        status: response.status,
        reason: "StatusCode",
      });
    }
    return text;
  });

/** Decode a Blockfrost JSON response body against `schema`. */
const decodeBlockfrostJson = <A>(
  op: string,
  text: string,
  schema: Schema.Decoder<A>,
): Effect.Effect<A, ProviderError> =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) =>
      decodeError(op, `invalid Blockfrost JSON: ${errorMessageOf(cause)}`),
  }).pipe(
    Effect.flatMap((parsed) =>
      Schema.decodeUnknownEffect(schema)(parsed).pipe(
        Effect.mapError((cause) =>
          decodeError(op, `invalid Blockfrost response: ${cause.message}`),
        ),
      ),
    ),
  );

/** Decode a Blockfrost script type and CBOR into a Blaze Script. */
const decodeBlockfrostScript = (
  op: string,
  type: string,
  cbor: string,
): Effect.Effect<Script, ProviderError> =>
  Effect.try({
    try: () => {
      const bytes = HexBlob(cbor);
      switch (type) {
        case "timelock":
          return Script.newNativeScript(NativeScript.fromCbor(bytes));
        case "plutusV1":
          return Script.newPlutusV1Script(new PlutusV1Script(bytes));
        case "plutusV2":
          return Script.newPlutusV2Script(new PlutusV2Script(bytes));
        case "plutusV3":
          return Script.newPlutusV3Script(new PlutusV3Script(bytes));
        default:
          return undefined;
      }
    },
    catch: (cause) =>
      decodeError(
        op,
        `invalid Blockfrost script CBOR: ${errorMessageOf(cause)}`,
      ),
  }).pipe(
    Effect.flatMap((decoded) =>
      decoded === undefined
        ? Effect.fail(decodeError(op, `unsupported script type: ${type}`))
        : Effect.succeed(decoded),
    ),
  );

/** Build the Provider service over Blockfrost's REST API through Effect HttpClient. */
const makeBlockfrost = (
  httpClient: HttpClient.HttpClient,
  network: BlockfrostNetwork,
  apiKey: Redacted.Redacted<string>,
) => {
  const baseUrl = `https://${network}.blockfrost.io/api/v0`;
  const secrets = [Redacted.value(apiKey)].filter((token) => token.length > 0);
  const get = (path: string, op: string) =>
    blockfrostRequest(httpClient, baseUrl, "GET", path, apiKey, secrets, op);

  const resolveScript = (scriptHash: string) =>
    Effect.gen(function* () {
      const op = "resolveScript";
      const metaText = yield* get(`/scripts/${scriptHash}`, op).pipe(
        retryRead(op, (error) => error.retryable && error.reason !== "Timeout"),
      );
      const { type } = yield* decodeBlockfrostJson(
        op,
        metaText,
        BlockfrostScriptMeta,
      );
      const cborText = yield* get(`/scripts/${scriptHash}/cbor`, op).pipe(
        retryRead(op, (error) => error.retryable && error.reason !== "Timeout"),
      );
      const { cbor } = yield* decodeBlockfrostJson(
        op,
        cborText,
        BlockfrostScriptCbor,
      );
      if (cbor === null) {
        return yield* decodeError(
          op,
          `Blockfrost returned no CBOR for ${type} script ${scriptHash}`,
        );
      }
      return yield* decodeBlockfrostScript(op, type, cbor);
    });

  return {
    parameters: Effect.suspend(() =>
      get("/epochs/latest/parameters", "getParameters"),
    ).pipe(
      Effect.flatMap((text) =>
        decodeBlockfrostJson("getParameters", text, Schema.Unknown),
      ),
      Effect.flatMap(decodeBlockfrostParameters),
      retryRead(
        "getParameters",
        (error) => error.retryable && error.reason !== "Timeout",
      ),
    ),
    unspentOutputs: (address: Address) =>
      Effect.gen(function* () {
        const op = "getUnspentOutputs";
        const bech32 = address.toBech32();
        const rows: (typeof BlockfrostUtxo.Type)[] = [];
        for (let page = 1; ; page += 1) {
          // Blockfrost answers 404 for an address that has no UTxOs.
          const maybeText = yield* get(
            `/addresses/${bech32}/utxos?count=${BLOCKFROST_PAGE_SIZE}&page=${page}`,
            op,
          ).pipe(
            Effect.map(Option.some),
            Effect.catchIf(
              (error) => error.status === 404,
              () => Effect.succeed(Option.none<string>()),
            ),
          );
          if (Option.isNone(maybeText)) break;
          const batch = yield* decodeBlockfrostJson(
            op,
            maybeText.value,
            BlockfrostUtxos,
          );
          rows.push(...batch);
          if (batch.length < BLOCKFROST_PAGE_SIZE) break;
        }
        const scriptHashes = [
          ...new Set(
            rows.flatMap((utxo) =>
              utxo.reference_script_hash !== null
                ? [utxo.reference_script_hash]
                : [],
            ),
          ),
        ];
        const scripts = new Map(
          yield* Effect.forEach(
            scriptHashes,
            (hash) =>
              Effect.map(
                resolveScript(hash),
                (script) => [hash, script] as const,
              ),
            { concurrency: KUPO_CONCURRENCY },
          ),
        );
        return yield* Effect.forEach(rows, (utxo) =>
          Effect.try({
            try: () => {
              let lovelace = 0n;
              const assets = new Map<AssetId, bigint>();
              for (const { unit, quantity } of utxo.amount) {
                if (unit === "lovelace") {
                  lovelace = BigInt(quantity);
                } else {
                  assets.set(AssetId(unit), BigInt(quantity));
                }
              }
              const output = new TransactionOutput(
                address,
                new Value(lovelace, assets),
              );
              if (utxo.inline_datum !== null) {
                output.setDatum(
                  Datum.newInlineData(
                    PlutusData.fromCbor(HexBlob(utxo.inline_datum)),
                  ),
                );
              } else if (utxo.data_hash !== null) {
                output.setDatum(Datum.newDataHash(DatumHash(utxo.data_hash)));
              }
              if (utxo.reference_script_hash !== null) {
                const resolved = scripts.get(utxo.reference_script_hash);
                if (resolved !== undefined) {
                  output.setScriptRef(resolved);
                }
              }
              return new TransactionUnspentOutput(
                new TransactionInput(
                  TransactionId(utxo.tx_hash),
                  BigInt(utxo.output_index),
                ),
                output,
              );
            },
            catch: (cause) =>
              decodeError(
                op,
                `invalid Blockfrost UTxO output: ${errorMessageOf(cause)}`,
              ),
          }),
        );
      }).pipe(
        timeoutAfter("getUnspentOutputs", ADDRESS_READ_TIMEOUT),
        retryRead(
          "getUnspentOutputs",
          (error) => error.retryable && error.reason !== "Timeout",
        ),
      ),
    evaluate: Option.some(
      (tx: Transaction, known: readonly TransactionUnspentOutput[]) =>
        Effect.gen(function* () {
          const op = "evaluateTransaction";
          const redeemers = tx.witnessSet().redeemers()?.values();
          if (redeemers === undefined || redeemers.length === 0) {
            return yield* new ProviderError({
              op,
              cause: new Error("Cannot evaluate without redeemers!"),
              retryable: false,
            });
          }
          const payload = stringifyJsonWithBigInt({
            cbor: tx.toCbor(),
            additionalUtxoset: serializeBlockfrostAdditionalUtxos(known),
          });
          const text = yield* blockfrostRequest(
            httpClient,
            baseUrl,
            "POST",
            "/utils/txs/evaluate/utxos",
            apiKey,
            secrets,
            op,
            { kind: "json", text: payload },
          );
          const { result } = yield* decodeBlockfrostJson(
            op,
            text,
            BlockfrostEvalResponse,
          );
          if ("EvaluationFailure" in result) {
            return yield* new ProviderError({
              op,
              cause: new Error(JSON.stringify(result.EvaluationFailure)),
              retryable: false,
            });
          }
          const evaluated = result.EvaluationResult;
          if (
            typeof evaluated !== "object" ||
            evaluated === null ||
            Array.isArray(evaluated)
          ) {
            return yield* decodeError(
              op,
              `invalid Blockfrost evaluation result: ${text}`,
            );
          }
          const count = Object.keys(evaluated).length;
          if (count !== redeemers.length) {
            return yield* decodeError(
              op,
              `Blockfrost returned ${count} redeemers for ${redeemers.length} expected`,
            );
          }
        }).pipe(timeoutAfter("evaluateTransaction", PROVIDER_TIMEOUT)),
    ),
    submit: (tx: Transaction) =>
      blockfrostRequest(
        httpClient,
        baseUrl,
        "POST",
        "/tx/submit",
        apiKey,
        secrets,
        "postTransactionToChain",
        { kind: "cbor", bytes: fromHex(tx.toCbor()) },
      ).pipe(
        Effect.flatMap((text) =>
          decodeBlockfrostJson("postTransactionToChain", text, Schema.String),
        ),
        Effect.map((id) => TransactionId(id)),
      ),
    isConfirmed: (txId: TransactionId) =>
      get(`/txs/${txId}/metadata/cbor`, "awaitTransactionConfirmation").pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.succeed(false),
        ),
      ),
  };
};

/** Build the Provider service over a BlazeProvider (the emulator or a test double). */
const makeBlaze = (provider: BlazeProvider) => {
  const call = <A>(
    op: string,
    run: (provider: BlazeProvider) => Promise<A>,
    timeout: Duration.Duration = PROVIDER_TIMEOUT,
    retry: (
      effect: Effect.Effect<A, ProviderError>,
    ) => Effect.Effect<A, ProviderError> = (effect) => effect,
  ): Effect.Effect<A, ProviderError> =>
    retry(
      Effect.tryPromise({
        try: () => run(provider),
        catch: (cause) => providerFailure(op, cause),
      }).pipe(timeoutAfter(op, timeout)),
    );

  return {
    parameters: call(
      "getParameters",
      (p) => p.getParameters(),
      PROVIDER_TIMEOUT,
      retryRead(
        "getParameters",
        (error) => error.retryable && error.reason !== "Timeout",
      ),
    ),
    unspentOutputs: (address: Address) =>
      call(
        "getUnspentOutputs",
        (p) => p.getUnspentOutputs(address),
        ADDRESS_READ_TIMEOUT,
        retryRead(
          "getUnspentOutputs",
          (error) => error.retryable && error.reason !== "Timeout",
        ),
      ),
    evaluate: Option.none(),
    submit: (tx: Transaction) =>
      call("postTransactionToChain", (p) => p.postTransactionToChain(tx)),
    isConfirmed: (txId: TransactionId) =>
      call("awaitTransactionConfirmation", (p) =>
        p.awaitTransactionConfirmation(txId, 0),
      ),
  };
};

/**
 * The chain of each environment, as its Shelley genesis names it: preview
 * for preview, qanet, govnet and devnet. Local is midnight-node's
 * local-environment, whose genesis fixes magic 42 and whose entrypoint
 * writes a new start on every boot, so its start is not compared.
 */
const CHAINS = {
  mainnet: {
    networkMagic: 764824073,
    network: "mainnet",
    startTime: "2017-09-23T21:44:51Z",
  },
  preprod: {
    networkMagic: 1,
    network: "testnet",
    startTime: "2022-06-01T00:00:00Z",
  },
  preview: {
    networkMagic: 2,
    network: "testnet",
    startTime: "2022-10-25T00:00:00Z",
  },
  local: { networkMagic: 42, network: "testnet", startTime: undefined },
} as const;

type Chain = {
  readonly networkMagic: number;
  readonly network: string;
  readonly startTime: string | undefined;
};

const describeChain = (chain: Chain) =>
  `networkMagic ${chain.networkMagic}, ${chain.network}, ${chain.startTime === undefined ? "any start" : `started ${chain.startTime}`}`;

const OgmiosShelleyGenesis = Schema.Struct({
  era: Schema.Literal("shelley"),
  networkMagic: Schema.Number,
  network: Schema.String,
  startTime: Schema.String,
});

/** How many of Kupo's most recent checkpoints Ogmios is asked for: any one on its chain proves the two share it, while the newest may not have reached Ogmios's node yet. */
const KUPO_POINTS = 10;

/** Maximum slot drift tolerated between Kupo /health and Ogmios queryNetwork/tip when /checkpoints is not exposed (Cardano networks differ by 10M+ slots). */
const MAX_TIP_SLOT_DRIFT = 10_000;

/**
 * Refuse Kupmios endpoints on another chain than `environment`'s, before a
 * command reads, builds, signs or submits anything. Ogmios's Shelley genesis
 * must be the environment's chain (CHAINS); then one of Kupo's recent
 * checkpoints must lie on Ogmios's chain (or, for MiniKupo proxies like Demeter
 * that return 404 on /checkpoints, Kupo's /health tip slot must agree with
 * Ogmios's queryNetwork/tip). The hostnames and the address network tag prove nothing.
 */
const verifyChain = (
  environment: Environment,
  kupoUrl: string,
  kupoHeaders: EndpointHeaders,
  ogmios: OgmiosClient,
  secrets: readonly string[],
) =>
  Effect.gen(function* () {
    const rawGenesis = yield* ogmios.request(
      "queryNetwork/genesisConfiguration",
      { era: "shelley" },
    );
    const genesis = yield* Schema.decodeUnknownEffect(OgmiosShelleyGenesis)(
      rawGenesis,
    ).pipe(
      Effect.mapError(() =>
        decodeError(
          "queryNetwork/genesisConfiguration",
          "Ogmios answered no Shelley genesis",
        ),
      ),
    );
    const actual: Chain = genesis;
    const expected: Chain =
      environment === "mainnet" ||
      environment === "preprod" ||
      environment === "local"
        ? CHAINS[environment]
        : CHAINS.preview;
    if (
      actual.networkMagic !== expected.networkMagic ||
      actual.network !== expected.network ||
      (expected.startTime !== undefined &&
        Date.parse(genesis.startTime) !== Date.parse(expected.startTime))
    ) {
      return yield* envError(
        "OGMIOS_URL",
        `Ogmios is on ${describeChain(actual)}; --network ${environment} needs ${describeChain(expected)}`,
      );
    }

    const op = "GET /checkpoints";
    const client = yield* HttpClient.HttpClient;
    const checkpointsText = yield* kupoGet(
      client,
      kupoUrl,
      "/checkpoints",
      kupoHeaders,
      secrets,
      op,
    ).pipe(
      retryRead(op, (error) => error.retryable && error.reason !== "Timeout"),
      Effect.map(Option.some),
      Effect.catchIf(
        (error) => error.status === 404,
        () => Effect.succeed(Option.none<string>()),
      ),
    );

    if (Option.isNone(checkpointsText)) {
      const healthOp = "GET /health";
      const healthText = yield* kupoGet(
        client,
        kupoUrl,
        "/health",
        kupoHeaders,
        secrets,
        healthOp,
      ).pipe(
        retryRead(
          healthOp,
          (error) => error.retryable && error.reason !== "Timeout",
        ),
      );
      const health = yield* decodeKupoJson(healthOp, healthText, KupoHealth);
      if (health.most_recent_checkpoint === null) {
        return yield* new ProviderError({
          op: healthOp,
          cause: new Error("Kupo has no checkpoint yet"),
          retryable: false,
        });
      }
      const rawTip = yield* ogmios.request("queryNetwork/tip", {});
      const tip = yield* Schema.decodeUnknownEffect(OgmiosTip)(rawTip).pipe(
        Effect.mapError((cause) =>
          decodeError(
            "queryNetwork/tip",
            `invalid Ogmios tip: ${cause.message}`,
          ),
        ),
      );
      const ogmiosSlot = tip === "origin" ? 0 : tip.slot;
      const kupoSlot = health.most_recent_checkpoint;
      if (Math.abs(kupoSlot - ogmiosSlot) > MAX_TIP_SLOT_DRIFT) {
        return yield* envError(
          "KUPO_URL",
          `Kupo tip slot ${kupoSlot} does not match OGMIOS_URL tip slot ${ogmiosSlot} (drift exceeds ${MAX_TIP_SLOT_DRIFT} slots)`,
        );
      }
      return;
    }

    const checkpoints = yield* decodeKupoJson(
      op,
      checkpointsText.value,
      KupoCheckpoints,
    ).pipe(
      Effect.mapError((error) =>
        decodeError(
          op,
          `invalid Kupo checkpoints: ${errorMessageOf(error.cause)}`,
        ),
      ),
    );
    if (checkpoints.length === 0) {
      return yield* new ProviderError({
        op,
        cause: new Error("Kupo has no checkpoint yet"),
        retryable: false,
      });
    }
    yield* ogmios
      .request("findIntersection", {
        points: checkpoints
          .slice(0, KUPO_POINTS)
          .map((point) => ({ slot: point.slot_no, id: point.header_hash })),
      })
      .pipe(
        // 1000 is Ogmios's IntersectionNotFound: none of the points is on its chain.
        Effect.catchIf(
          (error) => fieldOf(error.cause, "code", "number") === 1000,
          () =>
            envError(
              "KUPO_URL",
              `none of Kupo's ${Math.min(checkpoints.length, KUPO_POINTS)} most recent checkpoints is on the chain of OGMIOS_URL`,
            ),
        ),
      );
  });

/** The chain, through named operations only. Every call fails with a ProviderError (`retryable` per its failure) or a ConfigError for missing or refused credentials. */
export class Provider extends Context.Service<
  Provider,
  {
    /** The protocol parameters, read on each call. */
    readonly parameters: Effect.Effect<
      ProtocolParameters,
      ConfigError | ProviderError
    >;
    /** Every UTxO at an address, under ADDRESS_READ_TIMEOUT, retried on a retryable failure other than that timeout. */
    readonly unspentOutputs: (
      address: Address,
    ) => Effect.Effect<TransactionUnspentOutput[], ConfigError | ProviderError>;
    /** The chain service's evaluation of a transaction against the ledger (Ogmios on Kupmios, Blockfrost on Blockfrost), `known` resolving inputs an earlier transaction of the command makes; None on the emulator. */
    readonly evaluate: Option.Option<
      (
        tx: Transaction,
        known: readonly TransactionUnspentOutput[],
      ) => Effect.Effect<void, ProviderError>
    >;
    /** Post a signed transaction once (no retry). */
    readonly submit: (
      tx: Transaction,
    ) => Effect.Effect<TransactionId, ConfigError | ProviderError>;
    /** One lookup, no wait: whether the transaction is on chain. */
    readonly isConfirmed: (
      txId: TransactionId,
    ) => Effect.Effect<boolean, ConfigError | ProviderError>;
  }
>()("cli/Provider") {
  /**
   * The provider of an environment: `providerType`, or by default the
   * emulator on the emulator and Kupmios everywhere else. Kupmios connects
   * when the layer is built and must pass `verifyChain` first, so no command
   * runs on endpoints of another chain; its Ogmios socket closes with the
   * layer. Blockfrost connects over HTTPS using the target network's
   * `BLOCKFROST_*_API_KEY` and is refused for local and emulator.
   */
  static readonly layer = (
    environment: Environment,
    providerType?: ProviderType,
  ) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const type =
          providerType ?? (environment === "emulator" ? "emulator" : "kupmios");
        if (type === "emulator") {
          return makeBlaze(new EmulatorProvider(new Emulator([])));
        }
        if (type === "blockfrost") {
          const { network, apiKey } =
            yield* ProviderConfig.blockfrost(environment);
          const httpClient = yield* HttpClient.HttpClient;
          return makeBlockfrost(httpClient, network, apiKey);
        }
        const { kupoUrl, ogmiosUrl, kupoHeaders, ogmiosHeaders } =
          yield* ProviderConfig.kupmios;
        const rawOgmiosUrl = Redacted.value(ogmiosUrl);
        const normalizedKupoUrl = trimTrailingSlashes(Redacted.value(kupoUrl));
        const secrets = connectionSecrets(
          normalizedKupoUrl,
          rawOgmiosUrl,
          kupoHeaders,
          ogmiosHeaders,
        );
        const ogmios = yield* openOgmios(rawOgmiosUrl, ogmiosHeaders, secrets);
        yield* verifyChain(
          environment,
          normalizedKupoUrl,
          kupoHeaders,
          ogmios,
          secrets,
        );
        const httpClient = yield* HttpClient.HttpClient;
        return makeKupmios(
          httpClient,
          normalizedKupoUrl,
          kupoHeaders,
          ogmios,
          secrets,
        );
      }),
    );

  /** The service over Blockfrost with an explicit API key; tests pass a stub HttpClient. */
  static readonly blockfrost = (environment: Environment, apiKey: string) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const { network } = yield* blockfrostTarget(environment);
        const httpClient = yield* HttpClient.HttpClient;
        return makeBlockfrost(httpClient, network, Redacted.make(apiKey));
      }),
    );

  /** The service over a Kupo URL and OgmiosClient that `verifyChain` accepts for `environment`; tests pass a fake OgmiosClient and HttpClient. */
  static readonly kupmios = (
    environment: Environment,
    kupoUrl: string,
    ogmios: OgmiosClient,
    options?: {
      readonly kupoHeaders?: EndpointHeaders;
      readonly ogmiosHeaders?: EndpointHeaders;
    },
  ) =>
    Layer.effect(
      this,
      Effect.gen(function* () {
        const normalizedKupoUrl = trimTrailingSlashes(kupoUrl);
        const kupoHeaders = options?.kupoHeaders ?? {};
        const ogmiosHeaders = options?.ogmiosHeaders ?? {};
        const secrets = connectionSecrets(
          normalizedKupoUrl,
          ogmios.url,
          kupoHeaders,
          ogmiosHeaders,
        );
        yield* verifyChain(
          environment,
          normalizedKupoUrl,
          kupoHeaders,
          ogmios,
          secrets,
        );
        const httpClient = yield* HttpClient.HttpClient;
        return makeKupmios(
          httpClient,
          normalizedKupoUrl,
          kupoHeaders,
          ogmios,
          secrets,
        );
      }),
    );

  /** The service over a given Blaze provider, unchecked: an emulator or test double. */
  static readonly over = (provider: BlazeProvider) =>
    Layer.succeed(this)(makeBlaze(provider));
}

/**
 * The PlanningContext of a command: the protocol parameters, the wallet's
 * address and its UTxOs, the profile's reserved UTxO references, the slot
 * configuration and network of the environment, the contracts that name
 * validators in traces, and the command's own resolved inputs. Every chain
 * read a plan needs happens here or before; compile reads none.
 */
export const planningContext = <Resolved>(options: {
  readonly command: string;
  readonly environment: Environment;
  readonly wallet: Address;
  readonly contracts: readonly NamedContract[];
  readonly resolved: Resolved;
}): Effect.Effect<
  PlanningContext<Resolved>,
  ConfigError | ProviderError,
  Provider | Profile
> =>
  Effect.gen(function* () {
    const provider = yield* Provider;
    const parameters = yield* provider.parameters;
    const utxos = yield* provider.unspentOutputs(options.wallet);
    const config = yield* (yield* Profile).config;
    return {
      command: options.command,
      networkId: environmentOf(options.environment).networkId,
      slotConfig: slotConfigOf(options.environment),
      parameters,
      wallet: { address: options.wallet, utxos },
      reserved: reservedRefs(config),
      contracts: options.contracts,
      resolved: options.resolved,
    };
  });

/** The deployer's address and its UTxO with this reference, which must carry no reference script. */
export const deployerUtxo = (txHash: TxHash, txIndex: TxIndex) =>
  Effect.gen(function* () {
    const address = yield* (yield* DeployerAddress).address;
    const utxo = yield* deployerUtxoAt(txHash, txIndex);
    const script = utxo.output().scriptRef();
    if (script !== undefined) {
      return yield* new InputParseError({
        source: "--tx-hash/--tx-index",
        issues: [
          `${txHash}#${txIndex} carries reference script ${script.hash()}; the CLI never spends a reference script, so pick another fee UTxO`,
        ],
      });
    }
    return { address, utxo };
  });

/** The UTxOs at each script's address on the network, read in parallel; the result gives a script's UTxOs by its name. */
export const scriptUtxos = <K extends string>(
  scripts: Record<K, Script>,
  networkId: NetworkId,
): Effect.Effect<
  (name: K) => readonly TransactionUnspentOutput[],
  ConfigError | ProviderError,
  Provider
> =>
  Effect.gen(function* () {
    const provider = yield* Provider;
    const read = new Map(
      yield* Effect.forEach(
        Object.entries<Script>(scripts),
        ([name, script]) =>
          Effect.map(
            provider.unspentOutputs(addressFromValidator(networkId, script)),
            (utxos) => [name, utxos] as const,
          ),
        { concurrency: KUPO_CONCURRENCY },
      ),
    );
    return (name: K) => read.get(name) ?? [];
  });

/** The first of `utxos`, read at the script's address, or UtxoNotFound there. */
export const firstUtxoAt = (
  utxos: readonly TransactionUnspentOutput[],
  script: Script,
  networkId: NetworkId,
): Effect.Effect<TransactionUnspentOutput, UtxoNotFound> =>
  utxos[0] === undefined
    ? Effect.fail(
        UtxoNotFound.at(addressFromValidator(networkId, script).toBech32()),
      )
    : Effect.succeed(utxos[0]);

/** The UTxO at this reference among a wallet's UTxOs, or UtxoNotFound naming it at the wallet's address. */
export const utxoAmong = (
  wallet: {
    readonly address: Address;
    readonly utxos: readonly TransactionUnspentOutput[];
  },
  txHash: TxHash,
  txIndex: TxIndex,
): Result.Result<TransactionUnspentOutput, UtxoNotFound> => {
  const utxo = wallet.utxos.find(
    (u) =>
      String(u.input().transactionId()) === txHash &&
      u.input().index() === BigInt(txIndex),
  );
  return utxo === undefined
    ? Result.fail(
        UtxoNotFound.byRef(`${txHash}#${txIndex}`, wallet.address.toBech32()),
      )
    : Result.succeed(utxo);
};

/** The deployer's UTxO at a reference the profile names (a one-shot, the collateral); one that is not among its unspent outputs is UtxoNotFound naming it. */
export const deployerUtxoAt = (txHash: TxHash, txIndex: TxIndex) =>
  Effect.gen(function* () {
    const address = yield* (yield* DeployerAddress).address;
    const utxos = yield* (yield* Provider).unspentOutputs(address);
    return yield* Effect.fromResult(
      utxoAmong({ address, utxos }, txHash, txIndex),
    );
  });

/** The profile's collateral among the wallet's UTxOs, holding what a transaction with the estimated maximum fee needs at the protocol's collateral percentage. */
export const collateralAmong = (
  command: string,
  config: NetworkConfig,
  collateralPercentage: number,
  wallet: Parameters<typeof utxoAmong>[0],
) =>
  Result.flatMap(
    utxoAmong(
      wallet,
      config.collateral_utxo_hash,
      config.collateral_utxo_index,
    ),
    (collateral) => {
      const lovelace = collateral.output().amount().coin();
      const required = requiredCollateral(collateralPercentage);
      return lovelace < required
        ? Result.fail(
            new PreconditionFailed({
              command,
              refusal: {
                _tag: "CollateralTooSmall",
                lovelace,
                required,
                collateralPercentage,
                estimatedMaxFee: ESTIMATED_MAX_FEE,
              },
            }),
          )
        : Result.succeed({ collateral, lovelace, required });
    },
  );

/** The profile's collateral UTxO, unspent at the deployer address, checked as collateralAmong checks it. */
export const profileCollateral = (
  command: string,
  config: NetworkConfig,
  collateralPercentage: number,
) =>
  Effect.gen(function* () {
    const address = yield* (yield* DeployerAddress).address;
    const utxos = yield* (yield* Provider).unspentOutputs(address);
    return yield* Effect.fromResult(
      collateralAmong(command, config, collateralPercentage, {
        address,
        utxos,
      }),
    );
  });
