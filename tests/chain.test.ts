import {
  type Transaction,
  TransactionId,
  TransactionInput,
  TransactionOutput,
  TransactionUnspentOutput,
  Value,
} from "@blaze-cardano/core";
import { Emulator, EmulatorProvider } from "@blaze-cardano/emulator";
import type { Unwrapped } from "@blaze-cardano/ogmios";
import { Kupmios } from "@blaze-cardano/query";
import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { collateralAmong, Provider } from "../cli/chain";
import type { Environment, NetworkConfig } from "../cli/config";
import { renderError } from "../cli/errors";
import { parseTxHash, parseTxIndex } from "../cli/input";
import { Result } from "effect";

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
  const ogmios = {
    url: "ws://ogmios.invalid",
    queryNetworkGenesisConfiguration: async () => {
      calls.push("genesis");
      return genesis;
    },
    findIntersection: async (points: { id: string }[]) => {
      calls.push("findIntersection");
      if (points.some((point) => point.id === onOgmios)) return {};
      throw Object.assign(new Error("IntersectionNotFound"), { code: 1000 });
    },
  } as unknown as Unwrapped.Ogmios;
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
      Provider.kupmios(environment, new Kupmios("http://kupo.invalid", ogmios)),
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
        const ogmios = {
          url: "ws://ogmios.invalid",
          queryNetworkGenesisConfiguration: async () => GENESIS.preview,
          findIntersection: async () => ({}),
        } as unknown as Unwrapped.Ogmios;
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
            Provider.kupmios(
              "preview",
              new Kupmios("http://kupo.invalid///", ogmios),
            ),
            kupo,
          ),
        );
        expect(urls).toEqual(["http://kupo.invalid/checkpoints"]);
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

describe("Provider reads through Blaze", () => {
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
    "Kupmios secret endpoint URLs are scrubbed from ProviderError messages",
    () =>
      Effect.gen(function* () {
        const secretKupo = "https://dmtr_kupo_secret_key.preview.kupo.invalid";
        const secretOgmios =
          "wss://dmtr_ogmios_secret_key.preview.ogmios.invalid";
        const ogmios = {
          url: secretOgmios,
          queryLedgerStateProtocolParameters: async () => {
            throw Object.assign(
              new Error(
                `Kupo request ${secretKupo}/matches/x failed with status 401`,
              ),
              { status: 401 },
            );
          },
        } as unknown as Unwrapped.Ogmios;
        const error = yield* Effect.flip(
          Effect.provide(
            Effect.flatMap(Provider, (p) => p.parameters),
            Provider.over(new Kupmios(secretKupo, ogmios)),
          ),
        );
        const rendered = renderError(error);
        expect(rendered).not.toContain("dmtr_kupo_secret_key");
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
