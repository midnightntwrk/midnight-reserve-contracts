/**
 * The chain: the Provider service over Kupmios (Ogmios and Kupo) or an
 * emulator, with its named reads, submit and isConfirmed. ProviderConfig,
 * the endpoints it connects to, stays inside this module.
 */
import {
  Address,
  addressFromValidator,
  CredentialType,
  type NetworkId,
  type ProtocolParameters,
  type RewardAccount,
  type Script,
  type Transaction,
  type TransactionId,
  type TransactionUnspentOutput,
} from "@blaze-cardano/core";
import { Emulator, EmulatorProvider } from "@blaze-cardano/emulator";
import { Unwrapped } from "@blaze-cardano/ogmios";
import { Kupmios, type Provider as BlazeProvider } from "@blaze-cardano/query";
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
  StakeNotRegistered,
  UtxoNotFound,
} from "./errors";
import type { TxHash, TxIndex } from "./input";
import {
  createRewardAccount,
  ESTIMATED_MAX_FEE,
  type NamedContract,
  type PlanningContext,
  requiredCollateral,
} from "./tx";

/** The chain providers, as `--provider` takes them. */
export const PROVIDERS = ["emulator", "kupmios"] as const;

export type ProviderType = (typeof PROVIDERS)[number];

/** The provider endpoints, read from the environment when asked; secret, because a hosted endpoint may carry its API key in the URL. */
const ProviderConfig = {
  kupmios: Effect.all({
    kupoUrl: requiredSecret("KUPO_URL"),
    ogmiosUrl: requiredSecret("OGMIOS_URL"),
  }),
};

/** How long one provider call may take. */
const PROVIDER_TIMEOUT = Duration.seconds(30);

/** How long one address read may take, all its pages included (Blaze reads them one at a time). */
const ADDRESS_READ_TIMEOUT = Duration.minutes(5);

/** A call is tried this many times in all; a read's delay doubles from READ_RETRY_DELAY. */
export const ATTEMPTS = 3;
const READ_RETRY_DELAY = Duration.millis(250);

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

/**
 * A Blaze provider failure as a ProviderError. An HTTP status (Blaze sets
 * `status` on the error) is retryable on 429 and 5xx; a transport failure
 * (a `code` on the error or its cause) is retryable; anything else is not.
 */
const blazeFailure = (op: string, cause: unknown): ProviderError => {
  const status = fieldOf(cause, "status", "number") as number | undefined;
  if (status !== undefined) {
    return new ProviderError({
      op,
      cause,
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
    ) !== undefined;
  return new ProviderError({
    op,
    cause,
    retryable: transport,
    ...(transport ? { reason: "Transport" as const } : {}),
  });
};

/** The service over a connected Blaze provider; one connection for the run: the emulator keeps its ledger, Kupmios keeps one Ogmios socket. */
const make = (provider: BlazeProvider) => {
  /** One call on the provider under `timeout`, retried by `retry`. */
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
        catch: (cause) => blazeFailure(op, cause),
      }).pipe(timeoutAfter(op, timeout)),
    );

  return {
    parameters: call("getParameters", (p) => p.getParameters()),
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
    rewardAccountRegistered: (rewardAccount: RewardAccount) => {
      if (!(provider instanceof Kupmios)) return Effect.succeedNone;
      const credential = Address.fromBech32(rewardAccount)
        .asReward()!
        .getPaymentCredential();
      const op = "queryLedgerState/rewardAccountSummaries";
      // Ogmios answers a summary for a registered account only.
      return Effect.map(
        call(
          op,
          () =>
            provider.ogmios.queryLedgerStateRewardAccountSummaries(
              credential.type === CredentialType.ScriptHash
                ? { scripts: [credential.hash] }
                : { keys: [credential.hash] },
            ),
          PROVIDER_TIMEOUT,
          retryRead(op, (error) => error.retryable),
        ),
        (summaries) => Option.some(summaries.length > 0),
      );
    },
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

/** Kupo's sample of its checkpoints, most recent first (GET /checkpoints). */
const KupoCheckpoints = Schema.Array(
  Schema.Struct({ slot_no: Schema.Number, header_hash: Schema.String }),
);

/** How many of Kupo's most recent checkpoints Ogmios is asked for: any one on its chain proves the two share it, while the newest may not have reached Ogmios's node yet. */
const KUPO_POINTS = 10;

/**
 * Refuse Kupmios endpoints on another chain than `environment`'s, before a
 * command reads, builds, signs or submits anything. Ogmios's Shelley genesis
 * must be the environment's chain (CHAINS); then one of Kupo's recent
 * checkpoints must lie on Ogmios's chain. The hostnames and the address
 * network tag prove nothing.
 */
const verifyChain = (environment: Environment, kupmios: Kupmios) =>
  Effect.gen(function* () {
    const ogmios = <A>(op: string, run: () => Promise<A>) =>
      Effect.tryPromise({
        try: run,
        catch: (cause) => blazeFailure(op, cause),
      }).pipe(timeoutAfter(op, PROVIDER_TIMEOUT));

    const genesis = yield* ogmios("queryNetwork/genesisConfiguration", () =>
      kupmios.ogmios.queryNetworkGenesisConfiguration({ era: "shelley" }),
    );
    if (!("era" in genesis) || genesis.era !== "shelley") {
      return yield* new ProviderError({
        op: "queryNetwork/genesisConfiguration",
        cause: new Error("Ogmios answered no Shelley genesis"),
        retryable: false,
        reason: "Decode",
      });
    }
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

    // One GET; the request, with any key in its URL, stays out of every error.
    const op = "GET /checkpoints";
    const client = yield* HttpClient.HttpClient;
    const response = yield* client
      .execute(HttpClientRequest.get(`${kupmios.kupoUrl}/checkpoints`))
      .pipe(
        Effect.mapError(
          (error) =>
            new ProviderError({
              op,
              cause:
                "cause" in error.reason && error.reason.cause !== undefined
                  ? error.reason.cause
                  : new Error(error.reason._tag),
              retryable: error.reason._tag === "TransportError",
              ...(error.reason._tag === "TransportError"
                ? { reason: "Transport" as const }
                : {}),
            }),
        ),
        timeoutAfter(op, PROVIDER_TIMEOUT),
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
    const checkpoints = yield* response.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(KupoCheckpoints)),
      Effect.mapError(
        (cause) =>
          new ProviderError({
            op,
            cause: new Error(`invalid Kupo checkpoints: ${cause.message}`),
            retryable: false,
            reason: "Decode",
          }),
      ),
    );
    if (checkpoints.length === 0) {
      return yield* new ProviderError({
        op,
        cause: new Error("Kupo has no checkpoint yet"),
        retryable: false,
      });
    }
    yield* ogmios("findIntersection", () =>
      kupmios.ogmios.findIntersection(
        checkpoints
          .slice(0, KUPO_POINTS)
          .map((point) => ({ slot: point.slot_no, id: point.header_hash })),
      ),
    ).pipe(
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
    /** Whether Ogmios reports the reward account registered, on Kupmios; None on the emulator. */
    readonly rewardAccountRegistered: (
      rewardAccount: RewardAccount,
    ) => Effect.Effect<Option.Option<boolean>, ConfigError | ProviderError>;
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
   * layer.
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
          return make(new EmulatorProvider(new Emulator([])));
        }
        const { kupoUrl, ogmiosUrl } = yield* ProviderConfig.kupmios;
        const ogmios = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => Unwrapped.Ogmios.new(Redacted.value(ogmiosUrl)),
            // A failed connect is final: the run keeps one connection, so a retry would see the same failure.
            catch: (cause) =>
              new ProviderError({
                op: "Ogmios.new",
                cause,
                retryable: false,
              }),
          }),
          // kill() closes the socket and resolves on its close event. An Ogmios that never answers the close frame leaves ws's 30 s close timer running, which keeps the process alive, so after 5 s the socket is terminated.
          (client) =>
            Effect.tryPromise(() => client.kill()).pipe(
              Effect.orDie,
              Effect.timeoutOrElse({
                duration: Duration.seconds(5),
                orElse: () => Effect.sync(() => client.connect().terminate()),
              }),
            ),
        );
        const kupmios = new Kupmios(Redacted.value(kupoUrl), ogmios);
        yield* verifyChain(environment, kupmios);
        return make(kupmios);
      }),
    );

  /** The service over a Kupmios that `verifyChain` accepts for `environment`; tests pass one over a fake Ogmios. */
  static readonly kupmios = (environment: Environment, kupmios: Kupmios) =>
    Layer.effect(
      this,
      Effect.as(verifyChain(environment, kupmios), make(kupmios)),
    );

  /** The service over a given Blaze provider, unchecked: an emulator, or a Kupmios over a fake Ogmios in tests. */
  static readonly over = (provider: BlazeProvider) =>
    Layer.succeed(this)(make(provider));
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
        { concurrency: "unbounded" },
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

/** Every script's reward account must be registered on chain (local and the emulator count as registered); the failure lists the ones that are not. */
export const ensureRegistered = (
  environment: Environment,
  scripts: readonly { readonly label: string; readonly scriptHash: string }[],
) =>
  Effect.gen(function* () {
    const provider = yield* Provider;
    const { networkId } = environmentOf(environment);
    const accounts = scripts.map((script) => ({
      ...script,
      rewardAccount: createRewardAccount(script.scriptHash, networkId),
    }));
    const unregistered = yield* Effect.filter(
      accounts,
      ({ rewardAccount }) =>
        Effect.map(
          provider.rewardAccountRegistered(rewardAccount),
          (registered) => !Option.getOrElse(registered, () => true),
        ),
      { concurrency: "unbounded" },
    );
    if (unregistered.length > 0) {
      return yield* new StakeNotRegistered({
        environment,
        accounts: unregistered,
      });
    }
  });

/** A registration command refuses a script whose reward account is already registered on chain (the emulator cannot tell, and builds). */
export const refuseRegistered = (
  command: string,
  environment: Environment,
  scripts: readonly { readonly label: string; readonly scriptHash: string }[],
) =>
  Effect.gen(function* () {
    const provider = yield* Provider;
    const { networkId } = environmentOf(environment);
    const registered = yield* Effect.filter(
      scripts,
      ({ scriptHash }) =>
        Effect.map(
          provider.rewardAccountRegistered(
            createRewardAccount(scriptHash, networkId),
          ),
          (registered) => Option.getOrElse(registered, () => false),
        ),
      { concurrency: "unbounded" },
    );
    if (registered.length > 0) {
      return yield* new PreconditionFailed({
        command,
        refusal: {
          _tag: "AlreadyRegistered",
          environment,
          scripts: registered,
        },
      });
    }
  });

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
