import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Result, Schema } from "effect";
import {
  decodeJson,
  parseCandidates,
  parseComponentList,
  parseKeyAddress,
  parseNonNegativeInteger,
  parseSigners,
  parseTxHash,
  parseTxIndex,
} from "../cli/input";

describe("parseTxHash", () => {
  it("takes exactly 64 hex characters, lower-cased", () => {
    const hex = "aB".repeat(32);
    expect(parseTxHash(hex)).toEqual(Result.succeed("ab".repeat(32)));
    expect(parseTxHash("ab")).toEqual(
      Result.fail("'ab' must be 64 hex characters"),
    );
    expect(parseTxHash(hex + "ab")).toEqual(
      Result.fail(`'${hex}ab' must be 64 hex characters`),
    );
    const bad = "zz".repeat(32);
    expect(parseTxHash(bad)).toEqual(
      Result.fail(`'${bad}' must contain only hex characters`),
    );
  });
});

describe("parseNonNegativeInteger (aiken.toml indexes)", () => {
  it("takes base-10 digits from 0", () => {
    expect(parseNonNegativeInteger("0")).toEqual(Result.succeed(0));
    expect(parseTxIndex("16")).toEqual(Result.succeed(16));
  });

  it.each(["-1", "1.5", "abc", "1e3", "", " 1", "9007199254740992"])(
    "rejects '%s'",
    (text) => {
      expect(parseNonNegativeInteger(text)).toEqual(
        Result.fail(`'${text}' is not a non-negative base-10 integer`),
      );
    },
  );
});

describe("decodeJson", () => {
  const decode = decodeJson(Schema.Struct({ title: Schema.String }));

  it("decodes JSON text through the schema", () => {
    expect(decode('{"title":"t","extra":1}')).toEqual(
      Result.succeed({ title: "t" }),
    );
  });

  it("names the field that does not match, and refuses text that is not JSON", () => {
    expect(Result.getOrThrow(Result.flip(decode('{"title":1}')))).toContain(
      '["title"]',
    );
    expect(Result.isFailure(decode("{"))).toBe(true);
  });
});

describe("boundary hex & structure validation", () => {
  it("parseSigners refuses odd-length sr25519 keys", () => {
    const hash = "aa".repeat(28);
    expect(parseSigners("COUNCIL_SIGNERS", `${hash}:abc`)).toMatchObject(
      Result.fail({ _tag: "InputParseError", source: "COUNCIL_SIGNERS" }),
    );
  });

  it("parseCandidates refuses unknown fields, empty values, odd hex, and stray characters", () => {
    const valid =
      "sidechain_pub_key:AA, aura_pub_key:BB, grandpa_pub_key:CC, beefy_pub_key:DD";
    expect(parseCandidates(`[ { ${valid} } ]`)).toEqual(
      Result.succeed([
        {
          sidechain_pub_key: "aa",
          aura_pub_key: "bb",
          grandpa_pub_key: "cc",
          beefy_pub_key: "dd",
        },
      ]),
    );
    for (const bad of [
      `[ { ${valid}, babe_pubkey: 01 } ]`,
      `[ { ${valid}, babe_pub_key: } ]`,
      `[ { ${valid}, babe_pub_key: 012 } ]`,
      `[ { ${valid} } } { ]`,
      `[ { ${valid} } garbage ]`,
    ]) {
      expect(Result.isFailure(parseCandidates(bad))).toBe(true);
    }
  });

  it.live("parseKeyAddress refuses script and reward addresses", () =>
    Effect.gen(function* () {
      // Mainnet script address (gov auth) and stake address
      const script =
        "addr1wyqdjt64c47km90cvvsz3p08vvzwdmuhqanjf9qn2cdj38qx3fetj";
      const reward =
        "stake1u9ylzcr9slj7l989v9n26j402l5f58565r4s99p8v879h8q83z0a2";
      expect(yield* Effect.flip(parseKeyAddress(script))).toContain(
        "script address",
      );
      expect(yield* Effect.flip(parseKeyAddress(reward))).toContain(
        "not a bech32 address",
      );
    }),
  );

  it("parseComponentList accepts 'all' as None, valid lists as Some, and rejects mixed 'all'", () => {
    const parse = parseComponentList(["reserve", "ics"] as const);
    expect(parse("all")).toEqual(Result.succeed(Option.none()));
    expect(parse(" all ")).toEqual(Result.succeed(Option.none()));
    expect(parse("reserve, ics")).toEqual(
      Result.succeed(Option.some(["reserve", "ics"])),
    );
    expect(Result.isFailure(parse("all,reserve"))).toBe(true);
    expect(Result.isFailure(parse(""))).toBe(true);
  });
});
