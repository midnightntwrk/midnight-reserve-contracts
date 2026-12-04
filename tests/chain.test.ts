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
import { Provider } from "../cli/chain";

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
              ConfigProvider.layer(ConfigProvider.fromUnknown({})),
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
