/** Every command: its flags, parsed at the boundary, and the program it runs. */
import { Effect, Layer, Option, Result } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { Provider, PROVIDERS, type ProviderType } from "./chain";
import {
  DeployerAddress,
  type Environment,
  ENVIRONMENTS,
  Profile,
  PROFILES,
} from "./config";
import { buildProgram, TRACE_LEVELS } from "./contracts/build";
import {
  DEPLOY_THRESHOLDS,
  deployProgram,
  deployStagingTrackProgram,
  STAGING_TRACK_COMPONENTS,
} from "./deploy";
import {
  ContractResolver,
  DEPLOY_COMPONENTS,
  UPGRADABLE_VALIDATORS,
} from "./contracts/resolver";
import {
  registerCnightMintLogicProgram,
  runCnightMintProgram,
} from "./governance/cnight";
import {
  federatedOpsChangeProgram,
  termsChangeProgram,
} from "./governance/forever";
import { multisigChangeProgram, parseThreshold } from "./governance/multisig";
import {
  migrateFederatedOpsProgram,
  mintStagingStateProgram,
  V2_TRACK_VALIDATORS,
} from "./governance/staging";
import {
  promoteUpgradeProgram,
  registerGovAuthProgram,
  registerLogicProgram,
  stageUpgradeProgram,
} from "./governance/two-stage";
import {
  parseBech32Address,
  parseComponentList,
  parseHash32,
  parseKeyAddress,
  parseNameList,
  parseNonNegativeInteger,
  parsePositiveBigInt,
  parsePositiveInteger,
  parseScriptHash,
  parseTxHash,
  parseTxIndex,
} from "./input";
import {
  dustParticipantsProgram,
  FORMATS,
  INFO_COMPONENT_CHOICES,
  infoDisplayProgram,
  infoSaveProgram,
  requireOnChainNetwork,
  requireRecordedNetwork,
  verifyProgram,
} from "./report";
import { combineSignaturesProgram, signAndSubmitProgram } from "./signing";
import {
  generateKeyProgram,
  mergeUtxosProgram,
  mintTcnightProgram,
  simpleTxProgram,
} from "./wallet";

const network = Flag.Literals("network", ENVIRONMENTS).pipe(
  Flag.withAlias("n"),
  Flag.withDescription("The environment (default: local)"),
  Flag.withDefault("local"),
);

const provider = Flag.Literals("provider", PROVIDERS).pipe(
  Flag.withAlias("p"),
  Flag.withDescription("The chain provider (default: the environment's)"),
  Flag.optional,
);

/** Run a command on the Provider of its --network and --provider. */
const withProvider = <
  const Name extends string,
  Input extends {
    readonly network: Environment;
    readonly provider: Option.Option<ProviderType>;
  },
  ContextInput,
  E,
  R,
>(
  command: Command.Command<Name, Input, ContextInput, E, R>,
) =>
  Command.provide(command, (input: Input) =>
    Provider.layer(input.network, Option.getOrUndefined(input.provider)),
  );

/** Run a command on the Provider, ContractResolver, Profile and DeployerAddress of its --network and --provider. */
const withServices = <
  const Name extends string,
  Input extends {
    readonly network: Environment;
    readonly provider: Option.Option<ProviderType>;
  },
  ContextInput,
  E,
  R,
>(
  command: Command.Command<Name, Input, ContextInput, E, R>,
) =>
  Command.provide(command, (input: Input) =>
    Layer.mergeAll(
      Provider.layer(input.network, Option.getOrUndefined(input.provider)),
      ContractResolver.layer(input.network),
      Profile.layer(input.network),
      DeployerAddress.layer(input.network),
    ),
  );

/** Run an on-chain report command guarded by `check` before connecting to Provider, supplying only Provider and ContractResolver. */
const withReportServices =
  <EGuard>(check: (network: Environment) => Effect.Effect<void, EGuard>) =>
  <
    const Name extends string,
    Input extends {
      readonly network: Environment;
      readonly provider: Option.Option<ProviderType>;
    },
    ContextInput,
    E,
    R,
  >(
    command: Command.Command<Name, Input, ContextInput, E, R>,
  ) =>
    Command.provide(command, (input: Input) =>
      Layer.unwrap(
        Effect.as(
          check(input.network),
          Layer.mergeAll(
            Provider.layer(
              input.network,
              Option.getOrUndefined(input.provider),
            ),
            ContractResolver.layer(input.network),
          ),
        ),
      ),
    );

/** A flag whose text `parse` turns into its value; a refused text is an invalid value naming the reason. */
const parsed = <A>(
  name: string,
  parse: (text: string) => Effect.Effect<A, string>,
) =>
  Flag.String(name).pipe(
    Flag.mapEffect((text) =>
      Effect.mapError(
        parse(text),
        (expected) =>
          new CliError.InvalidValue({
            option: name,
            value: text,
            expected,
            kind: "flag",
          }),
      ),
    ),
  );

/** A flag whose text a pure Result parser turns into its value. */
const parsedResult = <A>(
  name: string,
  parse: (text: string) => Result.Result<A, string>,
) => parsed(name, (text) => Effect.fromResult(parse(text)));

/** -o/--output: the directory the environment's files go under. */
const outputDir = Flag.String("output").pipe(
  Flag.withAlias("o"),
  Flag.withDescription("Output directory (default: ./deployments)"),
  Flag.withDefault("./deployments"),
);

/** --output-file: the transaction file's name. */
const outputFile = (fallback: string) =>
  Flag.String("output-file").pipe(
    Flag.withDescription(`Output file name (default: ${fallback})`),
    Flag.withDefault(fallback),
  );

const format = Flag.Literals("format", FORMATS).pipe(
  Flag.withDescription("Output format (default: table)"),
  Flag.withDefault("table"),
);

/** --signing-key and --no-sign-deployer: the deployer's signature at submit. */
const deployerSigning = {
  signingKey: Flag.String("signing-key").pipe(
    Flag.withDescription(
      "Environment variable with the deployer key (default: SIGNING_PRIVATE_KEY)",
    ),
    Flag.withDefault("SIGNING_PRIVATE_KEY"),
  ),
  signDeployer: Flag.Boolean("no-sign-deployer").pipe(
    Flag.withDescription("Do not sign with the deployer key"),
    Flag.withDefault(false),
    Flag.map((unsigned) => !unsigned),
  ),
};

const generateKey = Command.make(
  "generate-key",
  { network },
  generateKeyProgram,
).pipe(
  Command.withDescription("Generate a new signing key and Cardano address"),
);

const build = Command.make(
  "build",
  {
    network: Flag.Literals("network", PROFILES).pipe(
      Flag.withAlias("n"),
      Flag.withDescription("The aiken.toml profile (default: default)"),
      Flag.withDefault("default"),
    ),
    trace: Flag.Literals("trace", TRACE_LEVELS).pipe(
      Flag.withDescription("Aiken trace level (default: verbose)"),
      Flag.withDefault("verbose"),
    ),
    fromDeployed: Flag.Boolean("from-deployed").pipe(
      Flag.withDescription(
        "Compile against the hashes in deployed-scripts/<env>/plutus.json",
      ),
      Flag.withDefault(false),
    ),
    components: parsedResult(
      "components",
      parseNameList(DEPLOY_COMPONENTS),
    ).pipe(
      Flag.withDescription(
        "With --from-deployed: components to compile from new, named as in deploy --components",
      ),
      Flag.optional,
    ),
  },
  buildProgram,
).pipe(
  Command.withDescription(
    "Compile Aiken contracts and generate TypeScript bindings",
  ),
);

const signAndSubmit = Command.make(
  "sign-and-submit",
  {
    network,
    provider,
    ...deployerSigning,
    jsonFile: Argument.String("json-file").pipe(
      Argument.withDescription(
        "Path to the JSON file containing transaction(s)",
      ),
    ),
  },
  signAndSubmitProgram,
).pipe(
  Command.withDescription("Sign and submit transactions from a JSON file"),
  withProvider,
);

const combineSignatures = Command.make(
  "combine-signatures",
  {
    network,
    provider,
    ...deployerSigning,
    tx: Flag.String("tx").pipe(
      Flag.withDescription("Transaction file that holds one transaction"),
    ),
    witnessFiles: Argument.String("witness-file").pipe(
      Argument.withDescription(
        "Witness files: cardano-cli key witnesses or CIP-30 witness sets",
      ),
      Argument.atLeast(1),
    ),
  },
  combineSignaturesProgram,
).pipe(
  Command.withDescription(
    "Combine wallet signatures into a single transaction and submit",
  ),
  withProvider,
);

const info = Command.make(
  "info",
  {
    network,
    provider,
    useBuild: Flag.Boolean("use-build").pipe(
      Flag.withDescription("Use build output instead of deployed blueprint"),
      Flag.withDefault(false),
    ),
    format,
    component: Flag.Literals("component", INFO_COMPONENT_CHOICES).pipe(
      Flag.withDescription("Filter by component (default: all)"),
      Flag.withDefault("all"),
    ),
    save: Flag.Boolean("save").pipe(
      Flag.withDescription(
        "Fetch on-chain data and save the report to the release directory",
      ),
      Flag.withDefault(false),
    ),
    releaseDir: Flag.String("release-dir").pipe(
      Flag.withDescription(
        "Base directory for --save output (default: ./release)",
      ),
      Flag.withDefault("./release"),
    ),
  },
  (input) =>
    input.save
      ? requireOnChainNetwork(input.network).pipe(
          Effect.andThen(
            Effect.provide(
              infoSaveProgram(input),
              Provider.layer(
                input.network,
                Option.getOrUndefined(input.provider),
              ),
            ),
          ),
        )
      : infoDisplayProgram(input),
).pipe(
  Command.withDescription("Display contract information"),
  Command.provide((input) => ContractResolver.layer(input.network)),
);

const verify = Command.make(
  "verify",
  { network, provider },
  verifyProgram,
).pipe(
  Command.withDescription("Verify the deployed record against the chain"),
  withReportServices(requireRecordedNetwork),
);

const dustParticipants = Command.make(
  "dust-participants",
  { network, provider, format },
  dustParticipantsProgram,
).pipe(
  Command.withDescription("Count registered dust participants"),
  withReportServices(requireOnChainNetwork),
);

const simpleTx = Command.make(
  "simple-tx",
  {
    network,
    provider,
    outputDir,
    count: parsedResult("count", parsePositiveInteger).pipe(
      Flag.withAlias("c"),
      Flag.withDescription(
        "Number of outputs to create (default: SIMPLE_TX_COUNT, else 16)",
      ),
      Flag.optional,
    ),
    amount: parsedResult("amount", parsePositiveBigInt).pipe(
      Flag.withDescription(
        "Lovelace per output (default: SIMPLE_TX_AMOUNT, else 20 ADA)",
      ),
      Flag.optional,
    ),
    to: parsed("to", parseKeyAddress).pipe(
      Flag.withDescription(
        "Recipient key address, not a script (default: DEPLOYER_ADDRESS)",
      ),
      Flag.optional,
    ),
    outputFile: outputFile("simple-tx.json"),
  },
  simpleTxProgram,
).pipe(
  Command.withDescription("Create simple transactions for testing"),
  withServices,
);

const mintTcnight = Command.make(
  "mint-tcnight",
  {
    network: network.pipe(
      Flag.withDescription(
        "The test environment (default: local; mainnet is refused)",
      ),
      Flag.mapEffect((environment) =>
        environment === "mainnet"
          ? Effect.fail(
              new CliError.InvalidValue({
                option: "network",
                value: environment,
                expected:
                  "a test environment; mainnet is refused, this command runs only on a test environment",
                kind: "flag",
              }),
            )
          : Effect.succeed(environment),
      ),
    ),
    provider,
    outputDir,
    amount: parsedResult("amount", parsePositiveBigInt).pipe(
      Flag.withDescription("Amount of NIGHT tokens to mint or burn"),
    ),
    userAddress: parsed("user-address", parseBech32Address).pipe(
      Flag.withAlias("u"),
      Flag.withDescription("User address (wallet for signing and burn source)"),
    ),
    destination: parsed("destination", parseBech32Address).pipe(
      Flag.withAlias("d"),
      Flag.withDescription(
        "Destination address, mint only (default: user address)",
      ),
      Flag.optional,
    ),
    burn: Flag.Boolean("burn").pipe(
      Flag.withAlias("b"),
      Flag.withDescription("Burn tokens instead of minting"),
      Flag.withDefault(false),
    ),
    outputFile: outputFile("mint-tcnight-tx.json"),
  },
  mintTcnightProgram,
).pipe(
  Command.withDescription("Mint or burn TCnight tokens (non-mainnet only)"),
  withServices,
);

const txHashFlag = (name: string, description: string) =>
  parsedResult(name, parseTxHash).pipe(Flag.withDescription(description));

const txIndexFlag = (name: string, description: string) =>
  parsedResult(name, parseTxIndex).pipe(Flag.withDescription(description));

/** --tx-hash, --tx-index and --fee-padding: the deployer UTxO that pays the fee. */
const feeUtxo = {
  txHash: txHashFlag("tx-hash", "Transaction hash for the fee-paying UTxO"),
  txIndex: txIndexFlag("tx-index", "Transaction index for the fee-paying UTxO"),
  feePadding: parsedResult("fee-padding", (text) =>
    Result.map(parseNonNegativeInteger(text), (n) => BigInt(n)),
  ).pipe(
    Flag.withDescription(
      "Fee padding in lovelace, 0 or greater (default: 50000)",
    ),
    Flag.withDefault(50_000n),
  ),
};

/** --no-sign: leave the transaction unsigned; the value is whether to sign, which reads the `keys` variables. */
const sign = (keys: string) =>
  Flag.Boolean("no-sign").pipe(
    Flag.withDescription(
      `Leave the transaction unsigned (signing reads ${keys})`,
    ),
    Flag.withDefault(false),
    Flag.map((unsigned) => !unsigned),
  );

/** The leading flags of every transaction command. */
const txHead = { network, provider, outputDir };

/** The trailing signing and output-file flags of a two-authority governance transaction. */
const governanceTail = (name: string) => ({
  sign: sign("TECH_AUTH_PRIVATE_KEYS and COUNCIL_PRIVATE_KEYS"),
  outputFile: outputFile(`${name}-tx.json`),
});

/** A standard two-authority governance transaction's flags. */
const governanceTxFlags = (name: string) => ({
  ...txHead,
  ...feeUtxo,
  ...governanceTail(name),
});

/** An unsigned transaction paid from the fee UTxO. */
const feeTxFlags = (name: string) => ({
  ...txHead,
  ...feeUtxo,
  outputFile: outputFile(`${name}-tx.json`),
});

const changeCouncil = Command.make(
  "change-council",
  governanceTxFlags("change-council"),
  (input) => multisigChangeProgram("council", input),
).pipe(
  Command.withDescription("Update council multisig members"),
  withServices,
);

const changeTechAuth = Command.make(
  "change-tech-auth",
  governanceTxFlags("change-tech-auth"),
  (input) => multisigChangeProgram("tech-auth", input),
).pipe(
  Command.withDescription("Update tech auth multisig members"),
  withServices,
);

const changeFederatedOps = Command.make(
  "change-federated-ops",
  governanceTxFlags("change-federated-ops"),
  federatedOpsChangeProgram,
).pipe(Command.withDescription("Update federated ops members"), withServices);

/** A deploy threshold flag: numerator/denominator, else its environment variable, else its fallback. */
const deployThreshold = (
  name: string,
  what: string,
  setting: (typeof DEPLOY_THRESHOLDS)[keyof typeof DEPLOY_THRESHOLDS],
) =>
  parsedResult(name, parseThreshold).pipe(
    Flag.withDescription(
      `${what} threshold as numerator/denominator, e.g. 2/3 (default: ${setting.variable}, else ${setting.fallback[0]}/${setting.fallback[1]})`,
    ),
    Flag.optional,
  );

/** --components: names from `all`, comma-separated, or `"all"` alone (None, selecting the full default set). */
const componentsFlag = <const Name extends string>(
  all: readonly Name[],
  defaults: string,
) =>
  parsedResult("components", parseComponentList(all)).pipe(
    Flag.withDescription(
      `Components, comma-separated, or 'all' (default: ${defaults}): ${all.join(", ")}`,
    ),
    Flag.optional,
    Flag.map(Option.flatten),
  );

// The contracts a deploy creates come from the build (ContractResolver "creates").
const deploy = Command.make(
  "deploy",
  {
    network,
    provider,
    outputDir,
    techAuthThreshold: deployThreshold(
      "tech-auth-threshold",
      "Tech auth",
      DEPLOY_THRESHOLDS.techAuth,
    ),
    councilThreshold: deployThreshold(
      "council-threshold",
      "Council",
      DEPLOY_THRESHOLDS.council,
    ),
    councilStagingThreshold: deployThreshold(
      "council-staging-threshold",
      "Council staging",
      DEPLOY_THRESHOLDS.councilStaging,
    ),
    techAuthStagingThreshold: deployThreshold(
      "tech-auth-staging-threshold",
      "Tech auth staging",
      DEPLOY_THRESHOLDS.techAuthStaging,
    ),
    components: componentsFlag(DEPLOY_COMPONENTS, "all but cnight-minting"),
    outputFile: outputFile("deployment-transactions.json"),
  },
  deployProgram,
).pipe(
  Command.withDescription("Generate deployment transactions"),
  withServices,
);

const deployStagingTrack = Command.make(
  "deploy-staging-track",
  {
    network,
    provider,
    outputDir,
    components: componentsFlag(STAGING_TRACK_COMPONENTS, "all"),
    outputFile: outputFile("staging-track-deployment-transactions.json"),
  },
  deployStagingTrackProgram,
).pipe(
  Command.withDescription("Generate staging track deployment transactions"),
  withServices,
);

const upgradeValidator = (what: string) =>
  Flag.Literals("validator", UPGRADABLE_VALIDATORS).pipe(
    Flag.withAlias("v"),
    Flag.withDescription(`Validator to ${what}`),
  );

// The validator's contracts, the forevers, the threshold and gov auth come from the record; the logic from the record, else the build.
const stageUpgrade = Command.make(
  "stage-upgrade",
  {
    ...txHead,
    validator: upgradeValidator("upgrade"),
    newLogicHash: parsedResult("new-logic-hash", parseScriptHash).pipe(
      Flag.withDescription(
        "New logic script hash to stage (56 hex chars, 28 bytes)",
      ),
    ),
    ...feeUtxo,
    ...governanceTail("stage-upgrade"),
  },
  stageUpgradeProgram,
).pipe(
  Command.withDescription(
    "Stage a new logic hash for a two-stage upgrade validator",
  ),
  withServices,
);

const promoteUpgrade = Command.make(
  "promote-upgrade",
  {
    ...txHead,
    validator: upgradeValidator("promote"),
    ...feeUtxo,
    ...governanceTail("promote-upgrade"),
  },
  promoteUpgradeProgram,
).pipe(
  Command.withDescription(
    "Promote staged logic to main for a two-stage upgrade validator",
  ),
  withServices,
);

const migrateFederatedOps = Command.make(
  "migrate-federated-ops",
  feeTxFlags("migrate-federated-ops"),
  migrateFederatedOpsProgram,
).pipe(
  Command.withDescription("Migrate federated ops datum from v1 to v2"),
  withServices,
);

// The v2 logic and the staging forever come from the build (ContractResolver "creates").
const mintStagingState = Command.make(
  "mint-staging-state",
  {
    network,
    provider,
    outputDir,
    validator: Flag.Literals("validator", V2_TRACK_VALIDATORS).pipe(
      Flag.withAlias("v"),
      Flag.withDescription("Validator to mint StagingState NFT for"),
    ),
    feePadding: feeUtxo.feePadding,
    sign: sign("TECH_AUTH_PRIVATE_KEYS"),
    outputFile: outputFile("mint-staging-state-tx.json"),
  },
  mintStagingStateProgram,
).pipe(
  Command.withDescription("Mint StagingState NFT for a v2 logic contract"),
  withServices,
);

const registerGovAuth = Command.make(
  "register-gov-auth",
  {
    network,
    provider,
    outputDir,
    outputFile: outputFile("register-gov-auth-tx.json"),
  },
  registerGovAuthProgram,
).pipe(
  Command.withDescription(
    "Register main and staging gov auth scripts as stake credentials",
  ),
  withServices,
);

const registerCnightMintLogic = Command.make(
  "register-cnight-mint-logic",
  feeTxFlags("register-cnight-mint-logic"),
  registerCnightMintLogicProgram,
).pipe(
  Command.withDescription(
    "Register cNIGHT mint logic script as a stake credential",
  ),
  withServices,
);

const registerLogic = Command.make(
  "register-logic",
  {
    ...txHead,
    ...feeUtxo,
    logicHash: parsedResult("logic-hash", parseScriptHash).pipe(
      Flag.withDescription(
        "Logic script hash to register (56 hex chars, 28 bytes), e.g. the staged logic before promote-upgrade",
      ),
    ),
    outputFile: outputFile("register-logic-tx.json"),
  },
  registerLogicProgram,
).pipe(
  Command.withDescription(
    "Register a logic script as a stake credential, by its hash",
  ),
  withServices,
);

const runCnightMintMainnet = Command.make(
  "run-cnight-mint-mainnet",
  feeTxFlags("run-cnight-mint-mainnet"),
  runCnightMintProgram,
).pipe(
  Command.withDescription("Run the cNIGHT mint forever and logic withdrawals"),
  withServices,
);

const changeTerms = Command.make(
  "change-terms",
  {
    ...txHead,
    ...feeUtxo,
    hash: parsedResult("hash", parseHash32).pipe(
      Flag.withDescription(
        "New terms and conditions hash (64 hex chars, 32 bytes SHA-256)",
      ),
    ),
    url: Flag.String("url").pipe(
      Flag.withDescription("New terms and conditions URL (plain text)"),
    ),
    ...governanceTail("change-terms"),
  },
  termsChangeProgram,
).pipe(
  Command.withDescription("Change terms and conditions hash and URL"),
  withServices,
);

const mergeUtxos = Command.make(
  "merge-utxos",
  {
    network,
    provider,
    outputDir,
    validator: Flag.Literals("validator", ["reserve", "ics"]).pipe(
      Flag.withDescription("Forever validator family: reserve or ics"),
    ),
    utxo1Hash: txHashFlag(
      "utxo1-hash",
      "Transaction hash of the first UTxO to merge",
    ),
    utxo1Index: txIndexFlag(
      "utxo1-index",
      "Output index of the first UTxO to merge",
    ),
    utxo2Hash: txHashFlag(
      "utxo2-hash",
      "Transaction hash of the second UTxO to merge",
    ),
    utxo2Index: txIndexFlag(
      "utxo2-index",
      "Output index of the second UTxO to merge",
    ),
    ...feeUtxo,
    outputFile: outputFile("merge-utxos-tx.json"),
  },
  mergeUtxosProgram,
).pipe(
  Command.withDescription(
    "Merge two value-holding UTxOs at a forever validator into one",
  ),
  withServices,
);

/** Every command, in the order `--help` lists them. */
export const commands = [
  deploy,
  deployStagingTrack,
  changeCouncil,
  changeTechAuth,
  changeFederatedOps,
  migrateFederatedOps,
  mintStagingState,
  simpleTx,
  info,
  verify,
  stageUpgrade,
  promoteUpgrade,
  registerGovAuth,
  registerCnightMintLogic,
  registerLogic,
  runCnightMintMainnet,
  generateKey,
  signAndSubmit,
  combineSignatures,
  mintTcnight,
  changeTerms,
  dustParticipants,
  mergeUtxos,
  build,
] as const;
