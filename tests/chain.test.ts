import {
  CredentialType,
  Hash28ByteBase16,
  NetworkId,
  RewardAccount,
  type Transaction,
  type TransactionUnspentOutput,
  Value,
} from "@blaze-cardano/core";
import { Emulator, EmulatorProvider } from "@blaze-cardano/emulator";
import type { Unwrapped } from "@blaze-cardano/ogmios";
import { Kupmios } from "@blaze-cardano/query";
import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Provider } from "../cli/chain";
import type { Environment } from "../cli/config";

const HASH = "ab".repeat(28);
const accountOf = (type: CredentialType) =>
  RewardAccount.fromCredential(
    { type, hash: Hash28ByteBase16(HASH) },
    NetworkId.Testnet,
  );

/** A Kupmios over an Ogmios whose reward-account query records its params and gives the answers in order, the last one again once they run out. */
const fakeOgmios = (answers: readonly (unknown[] | Error)[]) => {
  const queries: unknown[] = [];
  const ogmios = {
    url: "ws://ogmios.invalid",
    queryLedgerStateRewardAccountSummaries: async (params: unknown) => {
      queries.push(params);
      const answer = answers[Math.min(queries.length, answers.length) - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as Unwrapped.Ogmios;
  return {
    queries,
    layer: Provider.over(new Kupmios("http://kupo.invalid", ogmios)),
  };
};

const registered = (account: RewardAccount) =>
  Effect.flatMap(Provider, (provider) =>
    provider.rewardAccountRegistered(account),
  );

describe("Ogmios reward-account read", () => {
  it.live("asks for a script under scripts and a key under keys", () =>
    Effect.gen(function* () {
      const { queries, layer } = fakeOgmios([[{ credential: HASH }]]);
      for (const type of [CredentialType.ScriptHash, CredentialType.KeyHash]) {
        expect(
          yield* Effect.provide(registered(accountOf(type)), layer),
        ).toEqual(Option.some(true));
      }
      expect(queries).toEqual([{ scripts: [HASH] }, { keys: [HASH] }]);
    }),
  );

  it.live("no summary is an account that is not registered", () =>
    Effect.gen(function* () {
      const { layer } = fakeOgmios([[]]);
      expect(
        yield* Effect.provide(
          registered(accountOf(CredentialType.ScriptHash)),
          layer,
        ),
      ).toEqual(Option.some(false));
    }),
  );

  it.live("a transport failure is retried, three tries in all", () =>
    Effect.gen(function* () {
      const { queries, layer } = fakeOgmios([
        Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      ]);
      const error = yield* Effect.flip(
        Effect.provide(registered(accountOf(CredentialType.ScriptHash)), layer),
      );
      expect(queries).toHaveLength(3);
      expect(error).toMatchObject({
        _tag: "ProviderError",
        reason: "Transport",
        retryable: true,
      });
    }),
  );

  it.live("the emulator has no registration to read", () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.provide(
          registered(accountOf(CredentialType.ScriptHash)),
          Provider.over(new EmulatorProvider(new Emulator([]))),
        ),
      ).toEqual(Option.none());
    }),
  );

  it.live(
    "a public network connects through Kupmios: KUPO_URL must be set",
    () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(
          Effect.provide(
            registered(accountOf(CredentialType.ScriptHash)),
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
});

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
];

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
