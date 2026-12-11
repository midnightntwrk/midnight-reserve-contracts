/** Console output: the only place text reaches the user. */
import { Console, Context, Effect, Layer } from "effect";

/** Console output service: the sole path for CLI stdout and stderr messages. */
export class Output extends Context.Service<
  Output,
  {
    /** A plain line. */
    readonly log: (line: string) => Effect.Effect<void>;
    /** A line with the error marker, on stderr. */
    readonly error: (message: string) => Effect.Effect<void>;
    /** A plain line on stderr. */
    readonly stderr: (line: string) => Effect.Effect<void>;
    /** A line with the success marker. */
    readonly success: (message: string) => Effect.Effect<void>;
    /** A line with the info marker. */
    readonly info: (message: string) => Effect.Effect<void>;
    /** A line with the progress marker. */
    readonly progress: (message: string) => Effect.Effect<void>;
  }
>()("cli/Output") {
  /** Output through Console. */
  static readonly layer = Layer.succeed(this, {
    log: (line) => Console.log(line),
    error: (message) => Console.error(`❌ ${message}\n`),
    stderr: (line) => Console.error(line),
    success: (message) => Console.log(`✅ ${message}\n`),
    info: (message) => Console.log(`ℹ️  ${message}`),
    progress: (message) => Console.log(`⏳ ${message}`),
  });
}

/** Lovelace as ADA with six decimals. */
export const formatLovelaceToAda = (lovelace: bigint): string => {
  const sign = lovelace < 0n ? "-" : "";
  const abs = lovelace < 0n ? -lovelace : lovelace;
  return `${sign}${abs / 1_000_000n}.${(abs % 1_000_000n).toString().padStart(6, "0")}`;
};
