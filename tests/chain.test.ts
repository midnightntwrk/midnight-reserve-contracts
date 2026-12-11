import {
  AssetId,
  PlutusData,
  type Transaction,
  TransactionId,
  TransactionInput,
  TransactionOutput,
  TransactionUnspentOutput,
  Value,
} from "@blaze-cardano/core";
import { Emulator, EmulatorProvider } from "@blaze-cardano/emulator";
import { describe, expect, it } from "@effect/vitest";
import {
  ConfigProvider,
  Effect,
  Layer,
  Option,
  Redacted,
  Result,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import {
  collateralAmong,
  type OgmiosClient,
  parseHeaders,
  parseJsonWithBigInt,
  Provider,
  serializeAdditionalUtxos,
  stringifyJsonWithBigInt,
} from "../cli/chain";
import type { Environment, NetworkConfig } from "../cli/config";
import { ProviderError, renderError } from "../cli/errors";
import { parseTxHash, parseTxIndex } from "../cli/input";

it.live("a public network connects through Kupmios: KUPO_URL must be set", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      Effect.provide(
        Effect.flatMap(Provider, () => Effect.void),
        Layer.provide(
          Provider.layer("preview"),
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromUnknown({})),
            Layer.succeed(HttpClient.HttpClient)(
              HttpClient.make(() => Effect.die("no HTTP in this test")),
            ),
          ),
        ),
      ),
    );
    expect(error).toMatchObject({
      _tag: "ConfigError",
      key: "KUPO_URL",
      reason: "required but not set",
    });
  }),
);

/** The Shelley genesis of each public chain, as Ogmios answers it. */
const GENESIS = {
  mainnet: {
    era: "shelley",
    networkMagic: 764824073,
    network: "mainnet",
    startTime: "2017-09-23T21:44:51Z",
  },
  preprod: {
    era: "shelley",
    networkMagic: 1,
    network: "testnet",
    startTime: "2022-06-01T00:00:00Z",
  },
  preview: {
    era: "shelley",
    networkMagic: 2,
    network: "testnet",
    startTime: "2022-10-25T00:00:00Z",
  },
};

/** Kupo's checkpoints, most recent first. */
const KUPO_POINTS = [
  { slot_no: 300, header_hash: "cc".repeat(32) },
  { slot_no: 200, header_hash: "bb".repeat(32) },
] as const;

/** Build a typed fake OgmiosClient from a method handler. */
const fakeOgmios = (
  url: string,
  handle: (
    method: string,
    params: Record<string, unknown>,
  ) => Effect.Effect<unknown, ProviderError>,
): OgmiosClient => ({
  url,
  request: handle,
});

/**
 * Endpoints for `environment`: an Ogmios whose Shelley genesis is `genesis`
 * and whose chain holds the block `onOgmios`, and a Kupo whose checkpoints
 * are KUPO_POINTS. `calls` records each request; `signed` is set by the
 * stand-in command, which runs only once the Provider is built.
 */
const connect = (
  environment: Environment,
  genesis: object,
  onOgmios: string = KUPO_POINTS[1].header_hash,
) => {
  const calls: string[] = [];
  const ogmios = fakeOgmios("ws://ogmios.invalid", (method, params) => {
    if (method === "queryNetwork/genesisConfiguration") {
      calls.push("genesis");
      return Effect.succeed(genesis);
    }
    if (method === "findIntersection") {
      calls.push("findIntersection");
      const points = (params.points ?? []) as { id: string }[];
      if (points.some((point) => point.id === onOgmios)) {
        return Effect.succeed({});
      }
      return Effect.fail(
        new ProviderError({
          op: method,
          cause: Object.assign(new Error("IntersectionNotFound"), {
            code: 1000,
          }),
          retryable: false,
        }),
      );
    }
    return Effect.die(`unexpected Ogmios method: ${method}`);
  });
  const kupo = Layer.succeed(HttpClient.HttpClient)(
    HttpClient.make((request) => {
      calls.push(request.url);
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(KUPO_POINTS), { status: 200 }),
        ),
      );
    }),
  );
  let signed = false;
  const run = Effect.provide(
    Effect.flatMap(Provider, () =>
      Effect.sync(() => {
        signed = true;
      }),
    ),
    Layer.provide(
      Provider.kupmios(environment, "http://kupo.invalid", ogmios),
      kupo,
    ),
  );
  return { calls, run, signed: () => signed };
};

describe("the endpoints' chain must be --network's", () => {
  it.live("Ogmios and Kupo on qanet's chain, preview, pass", () =>
    Effect.gen(function* () {
      const { calls, run, signed } = connect("qanet", GENESIS.preview);
      yield* run;
      expect(signed()).toBe(true);
      expect(calls).toEqual([
        "genesis",
        "http://kupo.invalid/checkpoints",
        "findIntersection",
      ]);
    }),
  );

  it.live(
    "preview endpoints with --network preprod are refused before the command runs, so nothing is signed",
    () =>
      Effect.gen(function* () {
        const { calls, run, signed } = connect("preprod", GENESIS.preview);
        expect(yield* Effect.flip(run)).toMatchObject({
          _tag: "ConfigError",
          key: "OGMIOS_URL",
          reason:
            "Ogmios is on networkMagic 2, testnet, started 2022-10-25T00:00:00Z; --network preprod needs networkMagic 1, testnet, started 2022-06-01T00:00:00Z",
        });
        expect(signed()).toBe(false);
        expect(calls).toEqual(["genesis"]);
      }),
  );

  it.live.each(["preview", "qanet", "preprod", "local"] as const)(
    "mainnet endpoints with --network %s are refused",
    (environment) =>
      Effect.gen(function* () {
        const { run, signed } = connect(environment, GENESIS.mainnet);
        expect(yield* Effect.flip(run)).toMatchObject({
          _tag: "ConfigError",
          key: "OGMIOS_URL",
        });
        expect(signed()).toBe(false);
      }),
  );

  it.live("a chain with preview's magic but another start is refused", () =>
    Effect.gen(function* () {
      const { run } = connect("preview", {
        ...GENESIS.preview,
        startTime: "2024-01-01T00:00:00Z",
      });
      expect(yield* Effect.flip(run)).toMatchObject({
        _tag: "ConfigError",
        key: "OGMIOS_URL",
      });
    }),
  );

  it.live("local-env's chain, magic 42 with any start, passes on local", () =>
    Effect.gen(function* () {
      const { run, signed } = connect("local", {
        ...GENESIS.preview,
        networkMagic: 42,
        startTime: "2026-12-01T00:00:00Z",
      });
      yield* run;
      expect(signed()).toBe(true);
    }),
  );

  it.live("another private testnet is refused on local", () =>
    Effect.gen(function* () {
      const { calls, run, signed } = connect("local", {
        ...GENESIS.preview,
        networkMagic: 43,
        startTime: "2026-12-01T00:00:00Z",
      });
      expect(yield* Effect.flip(run)).toMatchObject({
        _tag: "ConfigError",
        key: "OGMIOS_URL",
        reason:
          "Ogmios is on networkMagic 43, testnet, started 2026-12-01T00:00:00Z; --network local needs networkMagic 42, testnet, any start",
      });
      expect(signed()).toBe(false);
      expect(calls).toEqual(["genesis"]);
    }),
  );

  it.live(
    "a Kupo none of whose checkpoints is on Ogmios's chain is refused",
    () =>
      Effect.gen(function* () {
        const { run, signed } = connect(
          "preview",
          GENESIS.preview,
          "dd".repeat(32),
        );
        expect(yield* Effect.flip(run)).toMatchObject({
          _tag: "ConfigError",
          key: "KUPO_URL",
        });
        expect(signed()).toBe(false);
      }),
  );

  it.live(
    "trailing slashes on KUPO_URL are stripped before querying /checkpoints",
    () =>
      Effect.gen(function* () {
        const urls: string[] = [];
        const ogmios = fakeOgmios("ws://ogmios.invalid", (method) =>
          method === "queryNetwork/genesisConfiguration"
            ? Effect.succeed(GENESIS.preview)
            : Effect.succeed({}),
        );
        const kupo = Layer.succeed(HttpClient.HttpClient)(
          HttpClient.make((request) => {
            urls.push(request.url);
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(KUPO_POINTS), { status: 200 }),
              ),
            );
          }),
        );
        yield* Effect.provide(
          Effect.flatMap(Provider, () => Effect.void),
          Layer.provide(
            Provider.kupmios("preview", "http://kupo.invalid///", ogmios),
            kupo,
          ),
        );
        expect(urls).toEqual(["http://kupo.invalid/checkpoints"]);
      }),
  );

  it.live(
    "when /checkpoints returns 404 (MiniKupo/Demeter), verifyChain falls back to /health and Ogmios queryNetwork/tip",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const ogmios = fakeOgmios("ws://ogmios.invalid", (method) => {
          calls.push(method);
          if (method === "queryNetwork/genesisConfiguration") {
            return Effect.succeed(GENESIS.preview);
          }
          if (method === "queryNetwork/tip") {
            return Effect.succeed({ slot: 130_346_737, id: "aa".repeat(32) });
          }
          return Effect.die(`unexpected Ogmios method: ${method}`);
        });
        const kupo = (slot: number) =>
          Layer.succeed(HttpClient.HttpClient)(
            HttpClient.make((request) => {
              calls.push(request.url);
              if (request.url.endsWith("/checkpoints")) {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("", { status: 404 }),
                  ),
                );
              }
              if (request.url.endsWith("/health")) {
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response(
                      JSON.stringify({ most_recent_checkpoint: slot }),
                      { status: 200 },
                    ),
                  ),
                );
              }
              return Effect.die(`unexpected Kupo URL: ${request.url}`);
            }),
          );

        yield* Effect.provide(
          Effect.flatMap(Provider, () => Effect.void),
          Layer.provide(
            Provider.kupmios("preview", "https://kupo.invalid", ogmios),
            kupo(130_346_700),
          ),
        );
        expect(calls).toEqual([
          "queryNetwork/genesisConfiguration",
          "https://kupo.invalid/checkpoints",
          "https://kupo.invalid/health",
          "queryNetwork/tip",
        ]);

        const drifted = yield* Effect.flip(
          Effect.provide(
            Effect.flatMap(Provider, () => Effect.void),
            Layer.provide(
              Provider.kupmios("preview", "https://kupo.invalid", ogmios),
              kupo(140_500_000),
            ),
          ),
        );
        expect(drifted).toMatchObject({
          _tag: "ConfigError",
          key: "KUPO_URL",
        });
      }),
  );
});

describe("Kupmios custom headers, confirmation, and bigint JSON", () => {
  it.live(
    "parseHeaders accepts a JSON string map and rejects invalid values without echoing secrets",
    () =>
      Effect.gen(function* () {
        expect(yield* parseHeaders("KUPO_HEADERS", Option.none())).toEqual({});
        expect(
          yield* parseHeaders(
            "KUPO_HEADERS",
            Option.some(
              Redacted.make('{"dmtr-api-key":"secret123","X-Test":"ok"}'),
            ),
          ),
        ).toEqual({ "dmtr-api-key": "secret123", "X-Test": "ok" });

        for (const bad of [
          "not-json-secret-token",
          '["secret-token"]',
          '{"Authorization":123}',
          '{"":"secret-token"}',
        ]) {
          const error = yield* Effect.flip(
            parseHeaders("KUPO_HEADERS", Option.some(Redacted.make(bad))),
          );
          expect(error).toMatchObject({
            _tag: "ConfigError",
            key: "KUPO_HEADERS",
          });
          expect(renderError(error)).not.toContain("secret-token");
        }
      }),
  );

  it.live(
    "Kupmios forwards custom headers, decodes > 2^53 asset quantities, resolves inline datums, and confirms via *@txId",
    () =>
      Effect.gen(function* () {
        const address = yield* Effect.promise(() =>
          new Emulator([]).addressOf("alice"),
        );
        const txHash = "ab".repeat(32);
        const policyId = "11".repeat(28);
        const datumHash = "22".repeat(32);
        const inlineDatum = PlutusData.newInteger(42n);
        const bigSupply = 24_000_000_000_000_001n;

        const seenHeaders: Record<string, string | undefined>[] = [];
        const seenUrls: string[] = [];

        const ogmios = fakeOgmios("ws://ogmios.invalid", (method) =>
          method === "queryNetwork/genesisConfiguration"
            ? Effect.succeed(GENESIS.preview)
            : Effect.succeed({}),
        );

        const kupo = Layer.succeed(HttpClient.HttpClient)(
          HttpClient.make((request) => {
            seenUrls.push(request.url);
            seenHeaders.push({
              auth: request.headers["authorization"],
              dmtr: request.headers["dmtr-api-key"],
            });
            if (request.url.endsWith("/checkpoints")) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify(KUPO_POINTS), { status: 200 }),
                ),
              );
            }
            if (
              request.url.includes(`/matches/${address.toBech32()}?unspent`)
            ) {
              // Raw JSON with an integer literal exceeding Number.MAX_SAFE_INTEGER.
              const body = `[{"transaction_id":"${txHash}","output_index":1,"address":"${address.toBech32()}","value":{"coins":5000000,"assets":{"${policyId}.634e49474854":${bigSupply.toString()}}},"datum_hash":"${datumHash}","datum_type":"inline","script_hash":null}]`;
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(body, { status: 200 }),
                ),
              );
            }
            if (request.url.endsWith(`/datums/${datumHash}`)) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    JSON.stringify({ datum: inlineDatum.toCbor() }),
                    {
                      status: 200,
                    },
                  ),
                ),
              );
            }
            if (request.url.endsWith(`/matches/*@${txHash}`)) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    JSON.stringify([
                      { transaction_id: txHash, output_index: 2 },
                    ]),
                    { status: 200 },
                  ),
                ),
              );
            }
            return Effect.die(`unexpected Kupo URL: ${request.url}`);
          }),
        );

        const { utxos, confirmed } = yield* Effect.provide(
          Effect.gen(function* () {
            const provider = yield* Provider;
            return {
              utxos: yield* provider.unspentOutputs(address),
              confirmed: yield* provider.isConfirmed(TransactionId(txHash)),
            };
          }),
          Layer.provide(
            Provider.kupmios("preview", "https://kupo.invalid", ogmios, {
              kupoHeaders: {
                Authorization: "Bearer top-secret-bearer",
                "dmtr-api-key": "dmtr-secret-header",
              },
            }),
            kupo,
          ),
        );

        expect(confirmed).toBe(true);
        expect(seenUrls).toContain(`https://kupo.invalid/matches/*@${txHash}`);
        for (const h of seenHeaders) {
          expect(h).toEqual({
            auth: "Bearer top-secret-bearer",
            dmtr: "dmtr-secret-header",
          });
        }
        expect(utxos).toHaveLength(1);
        const utxo = utxos[0]!;
        expect(utxo.input().index()).toBe(1n);
        expect(utxo.output().amount().coin()).toBe(5_000_000n);
        expect(
          utxo
            .output()
            .amount()
            .multiasset()
            ?.get(AssetId(`${policyId}634e49474854`)),
        ).toBe(bigSupply);
        expect(utxo.output().datum()?.asInlineData()?.toCbor()).toBe(
          inlineDatum.toCbor(),
        );
      }),
  );

  it.live(
    "stringifyJsonWithBigInt and parseJsonWithBigInt preserve > 2^53 integers in additionalUtxo",
    () =>
      Effect.gen(function* () {
        const address = yield* Effect.promise(() =>
          new Emulator([]).addressOf("alice"),
        );
        const huge = 24_000_000_000_000_001n;
        const policyId = "aa".repeat(28);
        const utxo = new TransactionUnspentOutput(
          new TransactionInput(TransactionId("bb".repeat(32)), 0n),
          new TransactionOutput(
            address,
            new Value(2_000_000n, new Map([[AssetId(`${policyId}01`), huge]])),
          ),
        );
        const serialized = stringifyJsonWithBigInt(
          serializeAdditionalUtxos([utxo]),
        );
        expect(serialized).toContain(`"01":${huge.toString()}`);
        const roundTripped = parseJsonWithBigInt(serialized) as {
          value: Record<string, Record<string, number | bigint>>;
        }[];
        expect(roundTripped[0]?.value[policyId]?.["01"]).toBe(huge);
      }),
  );

  it.live(
    "Kupmios decodes Ogmios protocolParameters and submits transactions through OgmiosClient",
    () =>
      Effect.gen(function* () {
        const emulator = new Emulator([]);
        yield* Effect.promise(() =>
          emulator.register("alice", new Value(100_000_000n)),
        );
        const tx = yield* Effect.promise(() =>
          emulator.as("alice", async (blaze, address) =>
            blaze.signTransaction(
              await blaze
                .newTransaction()
                .payLovelace(address, 5_000_000n)
                .complete(),
            ),
          ),
        );
        const ogmios = fakeOgmios("ws://ogmios.invalid", (method, params) => {
          if (method === "queryNetwork/genesisConfiguration") {
            return Effect.succeed(GENESIS.preview);
          }
          if (method === "findIntersection") {
            return Effect.succeed({});
          }
          if (method === "queryLedgerState/protocolParameters") {
            return Effect.succeed({
              minUtxoDepositCoefficient: 4310,
              maxTransactionSize: { bytes: 16384 },
              minFeeCoefficient: 44,
              minFeeConstant: { ada: { lovelace: 155381 } },
              maxBlockBodySize: { bytes: 90112 },
              maxBlockHeaderSize: { bytes: 1100 },
              stakeCredentialDeposit: { ada: { lovelace: 2000000 } },
              stakePoolDeposit: { ada: { lovelace: 500000000 } },
              stakePoolRetirementEpochBound: 18,
              desiredNumberOfStakePools: 500,
              stakePoolPledgeInfluence: "3/10",
              monetaryExpansion: "3/1000",
              treasuryExpansion: "1/5",
              minStakePoolCost: { ada: { lovelace: 170000000 } },
              version: { major: 10, minor: 0 },
              maxValueSize: { bytes: 5000 },
              collateralPercentage: 150,
              maxCollateralInputs: 3,
              plutusCostModels: { "plutus:v3": [1, 2, 3] },
              scriptExecutionPrices: {
                cpu: "721/10000000",
                memory: "577/10000",
              },
              maxExecutionUnitsPerTransaction: {
                cpu: 10000000000,
                memory: 14000000,
              },
              maxExecutionUnitsPerBlock: {
                cpu: 20000000000,
                memory: 62000000,
              },
              minFeeReferenceScripts: {
                base: 15,
                range: 25600,
                multiplier: 1.2,
              },
            });
          }
          if (method === "submitTransaction") {
            expect(params).toEqual({ transaction: { cbor: tx.toCbor() } });
            return Effect.succeed({ transaction: { id: tx.getId() } });
          }
          return Effect.die(`unexpected Ogmios method: ${method}`);
        });
        const kupo = Layer.succeed(HttpClient.HttpClient)(
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(KUPO_POINTS), { status: 200 }),
              ),
            ),
          ),
        );
        const { params, submitted } = yield* Effect.provide(
          Effect.gen(function* () {
            const provider = yield* Provider;
            return {
              params: yield* provider.parameters,
              submitted: yield* provider.submit(tx),
            };
          }),
          Layer.provide(
            Provider.kupmios("preview", "https://kupo.invalid", ogmios),
            kupo,
          ),
        );
        expect(params.coinsPerUtxoByte).toBe(4310);
        expect(params.prices.memory).toBeCloseTo(0.0577);
        expect(params.costModels.get(2)).toEqual([1, 2, 3]);
        expect(params.minFeeReferenceScripts).toEqual({
          base: 15,
          range: 25600,
          multiplier: 1.2,
        });
        expect(submitted).toBe(tx.getId());
      }),
  );
});

/** An emulator whose address reads fail with `failures` in turn before they answer. */
class FailingReads extends EmulatorProvider {
  calls = 0;
  constructor(private readonly failures: readonly unknown[]) {
    super(new Emulator([]));
  }
  override getUnspentOutputs(
    ...args: Parameters<EmulatorProvider["getUnspentOutputs"]>
  ): Promise<TransactionUnspentOutput[]> {
    const failure = this.failures[this.calls++];
    return failure === undefined
      ? super.getUnspentOutputs(...args)
      : Promise.reject(failure);
  }
}

/** The deployer's UTxOs read through the Provider over `provider`. */
const readAddress = (provider: FailingReads) =>
  Effect.provide(
    Effect.flatMap(Provider, (p) =>
      Effect.flatMap(
        Effect.promise(() =>
          new Emulator([]).register("reader", new Value(5_000_000n)),
        ),
        (address) => p.unspentOutputs(address),
      ),
    ),
    Provider.over(provider),
  );

const statusError = (status: number) =>
  Object.assign(new Error(`request failed with status ${status}`), { status });

describe("Provider reads", () => {
  it.live("a 503 and a transport failure are retried", () =>
    Effect.gen(function* () {
      const provider = new FailingReads([
        statusError(503),
        Object.assign(new Error("fetch failed"), {
          cause: { code: "ECONNRESET" },
        }),
      ]);
      expect(yield* readAddress(provider)).toEqual([]);
      expect(provider.calls).toBe(3);
    }),
  );

  it.live("a 401 fails at once", () =>
    Effect.gen(function* () {
      const provider = new FailingReads([statusError(401)]);
      const error = yield* Effect.flip(readAddress(provider));
      expect(provider.calls).toBe(1);
      expect(error).toMatchObject({
        _tag: "ProviderError",
        status: 401,
        retryable: false,
      });
    }),
  );

  it.live(
    "WebSocket closed and not-open failures are classified as retryable Transport errors",
    () =>
      Effect.gen(function* () {
        for (const msg of [
          "WebSocket connection closed",
          "WebSocket connection not open",
        ]) {
          const provider = new FailingReads([
            new Error(msg),
            new Error(msg),
            new Error(msg),
          ]);
          const error = yield* Effect.flip(readAddress(provider));
          expect(provider.calls).toBe(3);
          expect(error).toMatchObject({
            _tag: "ProviderError",
            retryable: true,
            reason: "Transport",
          });
        }
      }),
  );

  it.live(
    "Kupmios secret endpoint URLs and auth header values are scrubbed from ProviderError messages",
    () =>
      Effect.gen(function* () {
        const secretKupo = "https://dmtr_kupo_secret_key.preview.kupo.invalid";
        const secretOgmios =
          "wss://dmtr_ogmios_secret_key.preview.ogmios.invalid";
        const secretHeader = "Bearer super_secret_token_value";
        const ogmios = fakeOgmios(secretOgmios, (method) => {
          if (method === "queryNetwork/genesisConfiguration") {
            return Effect.succeed(GENESIS.preview);
          }
          if (method === "findIntersection") {
            return Effect.succeed({});
          }
          return Effect.fail(
            new ProviderError({
              op: "getParameters",
              cause: new Error(
                `Ogmios ${secretOgmios} rejected header ${secretHeader} near ${secretKupo}`,
              ),
              retryable: false,
              status: 401,
              reason: "StatusCode",
            }),
          );
        });
        const kupo = Layer.succeed(HttpClient.HttpClient)(
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(KUPO_POINTS), { status: 200 }),
              ),
            ),
          ),
        );
        const error = yield* Effect.flip(
          Effect.provide(
            Effect.flatMap(Provider, (p) => p.parameters),
            Layer.provide(
              Provider.kupmios("preview", secretKupo, ogmios, {
                ogmiosHeaders: { Authorization: secretHeader },
              }),
              kupo,
            ),
          ),
        );
        const rendered = renderError(error);
        expect(rendered).not.toContain("dmtr_kupo_secret_key");
        expect(rendered).not.toContain("dmtr_ogmios_secret_key");
        expect(rendered).not.toContain("super_secret_token_value");
        expect(rendered).toContain("<redacted>");
      }),
  );

  it.live(
    "collateralAmong refuses a collateral UTxO below the required minimum",
    () =>
      Effect.gen(function* () {
        const hash = Result.getOrThrow(parseTxHash("aa".repeat(32)));
        const index = Result.getOrThrow(parseTxIndex("0"));
        const address = yield* Effect.promise(() =>
          new Emulator([]).addressOf("alice"),
        );
        const small = new TransactionUnspentOutput(
          new TransactionInput(TransactionId(hash), 0n),
          new TransactionOutput(address, new Value(1_000_000n)),
        );
        const config = {
          collateral_utxo_hash: hash,
          collateral_utxo_index: index,
        } as NetworkConfig;
        const result = collateralAmong("deploy", config, 150, {
          address,
          utxos: [small],
        });
        expect(result).toMatchObject(
          Result.fail({
            _tag: "PreconditionFailed",
            command: "deploy",
            refusal: { _tag: "CollateralTooSmall", lovelace: 1_000_000n },
          }),
        );
      }),
  );
});

describe("submission on the emulator", () => {
  /** An emulator with a funded wallet, the Provider over it, and a transaction paying 5 ADA back to the wallet, signed or not. */
  const setup = Effect.promise(async () => {
    const emulator = new Emulator([]);
    await emulator.register("alice", new Value(100_000_000n));
    const transaction = (sign: boolean) =>
      emulator.as("alice", async (blaze, address): Promise<Transaction> => {
        const tx = await blaze
          .newTransaction()
          .payLovelace(address, 5_000_000n)
          .complete();
        return sign ? blaze.signTransaction(tx) : tx;
      });
    return {
      layer: Provider.over(new EmulatorProvider(emulator)),
      signed: await transaction(true),
      unsigned: await transaction(false),
    };
  });

  it.live("a signed transaction is submitted and then on chain", () =>
    Effect.gen(function* () {
      const { layer, signed } = yield* setup;
      const onChain = yield* Effect.provide(
        Effect.gen(function* () {
          const provider = yield* Provider;
          expect(yield* provider.isConfirmed(signed.getId())).toBe(false);
          expect(yield* provider.submit(signed)).toBe(signed.getId());
          return yield* provider.isConfirmed(signed.getId());
        }),
        layer,
      );
      expect(onChain).toBe(true);
    }),
  );

  it.live(
    "an unsigned transaction is refused and never counts as on chain",
    () =>
      Effect.gen(function* () {
        const { layer, unsigned } = yield* setup;
        const { error, onChain } = yield* Effect.provide(
          Effect.gen(function* () {
            const provider = yield* Provider;
            return {
              error: yield* Effect.flip(provider.submit(unsigned)),
              onChain: yield* provider.isConfirmed(unsigned.getId()),
            };
          }),
          layer,
        );
        expect(error).toMatchObject({
          _tag: "ProviderError",
          op: "postTransactionToChain",
          retryable: false,
        });
        expect(onChain).toBe(false);
      }),
  );
});
