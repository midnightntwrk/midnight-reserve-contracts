# CLI UX Reference

Verbatim terminal outputs for all 24 subcommands of the Effect 4 CLI (`just cli <command>`), captured against Cardano `preview` via Demeter Kupo and Ogmios (`KUPO_HEADERS` + `OGMIOS_HEADERS` with `dmtr-api-key`). Includes both success transcripts (including live confirmed `sign-and-submit` transactions on `preview`) and real domain, auth, configuration, and on-chain lookup failures.

## Command Map (24 Subcommands)

| Group | Command | Success UX | Failure UX |
|---|---|---|---|
| **Inspection & Reports** | `info` | Table / JSON / `--save` markdown + JSON | Missing build blueprint, `emulator --save`, 401, wrong chain |
| | `verify` | 3-stage `PASS` checklist + saved report | `local`/`emulator`, wrong chain, hash/NFT/`UpgradeState` mismatch |
| | `dust-participants` | Policy/address header + participant table | Refuses `emulator`; Free-tier 429 on hundreds of unique datums |
| **Wallet & Keys** | `generate-key` | Copy-pasteable `.env` snippet | Invalid `--network` choice |
| | `simple-tx` | Summary + tx id + path | `--count 0`, script `--to`, insufficient ADA |
| | `mint-tcnight` | UPLC + chain eval + summary + next step | `mainnet` refused, unfunded address, `NightTooLow` |
| **Governance** | `change-terms` | Decoded state + UPLC + chain eval + tx id | Bad `--hash`, missing/non-hex keys, missing fee UTxO |
| | `change-council` | Decoded state + signer count + eval + tx id | Missing `COUNCIL_SIGNERS` (`ConfigError`) |
| | `change-tech-auth` | Decoded state + signer count + eval + tx id | Missing `TECH_AUTH_SIGNERS` (`ConfigError`) |
| | `change-federated-ops` | Decoded state + UPLC + chain eval + tx id | Missing fee UTxO (`UtxoNotFound`) |
| **Upgrades & Staging** | `stage-upgrade` | Stages logic hash + updates record | `LogicNotFound` with `just build` hint |
| | `promote-upgrade` | Promotes staged logic + updates record | Invalid `--validator` choice |
| | `migrate-federated-ops` | Migrates v1 → v2 datum | `LogicNotV2` refusal with next step |
| | `mint-staging-state` | Mints `StagingState` NFT | Missing v2 contract in blueprint / flag errors |
| **Stake Registrations** | `register-gov-auth` | UPLC + chain eval + tx id | Insufficient balance + labeled script traces |
| | `register-logic` | UPLC + chain eval + tx id | `BlueprintError` naming record & build path |
| | `register-cnight-mint-logic` | Registers cNIGHT mint logic stake cred | `BlueprintError` with `just build` hint |
| **Operations & Build** | `run-cnight-mint-mainnet` | Runs cNIGHT mint withdrawals | `BlueprintError` when undeployed |
| | `merge-utxos` | Merges 2 forever UTxOs | `UtxoNotFound` naming script address |
| | `deploy` | Builds chained deploy txs + updates record | Promoted validator refusal, spent one-shot, `--components` validation |
| | `deploy-staging-track` | Builds 6 staging-track txs + updates record | Missing staging validator / `--components` validation |
| | `build` | Compiles Aiken + refreshes hashes + bindings | Invalid `--trace` choice |
| **Submission** | `sign-and-submit` | Signs (unless `--no-sign-deployer`), submits & confirms | Verified live on `preview` |
| | `combine-signatures` | Merges offline witnesses, submits & confirms | See [cli/signing.ts](../../cli/signing.ts) |

---

## Global Error Patterns

The CLI produces two distinct error styles:

1. **Flag / argument parse errors** (`effect/cli`): prints the command's `DESCRIPTION` / `USAGE` / `FLAGS` followed by `ERROR` at the bottom, exit code `1`.
2. **Domain / runtime errors** (`CliError` via `Output.error`): prints a single `❌ <message>` line on stderr, exit code `1`. Secret URLs and header values are redacted.

### Provider, Auth, Address & Config Failures

```text
# Missing KUPO_URL
$ KUPO_URL="" just cli verify -n preview
❌ Invalid env KUPO_URL: required but not set

# Malformed KUPO_HEADERS JSON (secret value is never echoed)
$ KUPO_HEADERS="not-json-secret-token" just cli verify -n preview
❌ Invalid env KUPO_HEADERS: expected a JSON object of non-empty header names to string values (e.g. '{"Authorization":"Bearer ..."}')

# Wrong dmtr-api-key header (HTTP 401 from Kupo)
$ KUPO_HEADERS='{"dmtr-api-key":"invalid-secret-key"}' just cli verify -n preview
❌ Provider call 'GET /checkpoints' failed: Kupo answered 401

# Unreachable Ogmios WebSocket (Node 26, secret host never printed)
$ OGMIOS_URL="wss://secret-key-xyz.nonexistent.invalid" just cli verify -n preview
❌ Provider call 'Ogmios.new' failed: WebSocket connection failed (network error or rejected HTTP upgrade — check OGMIOS_URL and OGMIOS_HEADERS)

# Wrong-network Ogmios (preview endpoints with --network preprod)
$ just cli verify -n preprod
❌ Invalid env OGMIOS_URL: Ogmios is on networkMagic 2, testnet, started 2022-10-25T00:00:00Z; --network preprod needs networkMagic 1, testnet, started 2022-06-01T00:00:00Z

# Mainnet DEPLOYER_ADDRESS used on preview (network mismatch)
$ DEPLOYER_ADDRESS="addr1vxa4gmungksz0n996t6x8ls72ysrpfzvylgvdmqz7qzghlgfgut5s" just cli simple-tx -n preview
❌ Invalid env DEPLOYER_ADDRESS: 'addr1vxa4gmungksz0n996t6x8ls72ysrpfzvylgvdmqz7qzghlgfgut5s' is a Mainnet address; preview is on Testnet

# Corrupted bech32 checksum on DEPLOYER_ADDRESS
$ DEPLOYER_ADDRESS="addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjmg" just cli simple-tx -n preview
❌ Invalid env DEPLOYER_ADDRESS: 'addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjmg' is not a bech32 address: Invalid checksum in addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjmg: expected "fjkjv7"

# Invalid LOG_LEVEL
$ LOG_LEVEL=noisy just cli info -n preview
❌ Invalid env LOG_LEVEL: 'noisy' is not a log level (All, Fatal, Error, Warn, Info, Debug, Trace, None)
```

### Live Public-Network Lookup Failures (`preview`)

All examples below hit live `preview` Kupo + Ogmios endpoints, pass `verifyChain`, query on-chain UTxOs, and fail on the actual chain lookup:

```text
# 1. Live verify -n preview when deployed-scripts/preview/plutus.json has a mismatched validator hash
#    (hits live preview Kupo, queries all script addresses, catches all 5 mismatches)
$ just cli verify -n preview
Verifying the preview record against 26 unspent outputs at its scripts...

Check 1: each forever embeds its two-stage hash...
  FAIL: tech_auth_forever embeds tech_auth_two_stage_upgrade
  PASS: council_forever embeds council_two_stage_upgrade
  ...

Check 2: each NFT sits in one unspent output at its script...
  PASS: tech_auth_forever
  FAIL: tech_auth_two_stage_upgrade main
  FAIL: tech_auth_two_stage_upgrade staging
  ...

Check 3: each UpgradeState names an allowed logic and its gov auth...
  FAIL: tech_auth main
  FAIL: tech_auth staging
  ...

Report saved to .../release/preview/verification-report.md

❌ VERIFICATION FAILED: 5 check(s) failed.
```

Corresponding failure details written to `release/preview/verification-report.md`:

```text
**Result:** 5 CHECK(S) FAILED
**Summary:** 37 passed, 5 failed, 42 total

### [FAIL] tech_auth_forever embeds tech_auth_two_stage_upgrade
tech_auth_forever does not contain deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef

### [FAIL] tech_auth_two_stage_upgrade main
0 unspent output(s) at the script hold deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef.6d61696e

### [FAIL] tech_auth main
0 unspent outputs hold the main NFT
```

```text
# 2. Live preview: governance command reads all contract UTxOs on-chain, then fee UTxO index is not found
$ just cli change-terms -n preview --no-sign --hash 1111... --url https://example.com \
    --tx-hash ecd6b225e3354911aa435c50555afcd37336596449f427dd1df4aa95785bb74b --tx-index 99
Found contract UTxOs:
  Terms and conditions forever: 1
  Terms and conditions threshold: 1
  Council forever: 1
  Tech auth forever: 1
  Terms and conditions two stage: 2
...
Reading terms and conditions threshold...
❌ UTxO ecd6b225e3354911aa435c50555afcd37336596449f427dd1df4aa95785bb74b#99 not found at addr_test1vps65u0vnrd7vyflazh3vcyl2t894arpxa3sj5a3n5jezdsgpggk5

# 3. Live preview: merge-utxos reads reserve_forever (1 UTxO) and fails when requested UTxO ref isn't there
$ just cli merge-utxos -n preview --validator reserve \
    --utxo1-hash 0000... --utxo1-index 0 --utxo2-hash 1111... --utxo2-index 0 \
    --tx-hash ecd6b225... --tx-index 0
Found contract UTxOs:
  Forever: 1
  Two-stage: 2
❌ UTxO 0000000000000000000000000000000000000000000000000000000000000000#0 not found at addr_test1wzdpdpyev08npr3ktyy9dskvh2v9wk3vphamd6kk60qmjtgftyu2n

# 4. Live preview: mint-tcnight --burn against a fresh unfunded preview address (0 UTxOs on-chain)
$ just cli mint-tcnight -n preview --burn --amount 100 --user-address addr_test1vpeqz84uup6nspyfxw7p4ejnamrrsy8fqszxjztqj4lkqkqrrmf2w
Burning TCnight tokens on preview network
TCnight Policy ID: d2dbff622e509dda256fedbd31ef6e9fd98ed49ad91d5c0e07f68af1
❌ No UTxO at addr_test1vpeqz84uup6nspyfxw7p4ejnamrrsy8fqszxjztqj4lkqkqrrmf2w

# 5. Live preview: simple-tx with an unfunded DEPLOYER_ADDRESS (0 UTxOs on-chain)
$ DEPLOYER_ADDRESS="addr_test1vpeqz84..." just cli simple-tx -n preview --count 1 --amount 2000000
Building transaction...
❌ simple-tx: transaction build failed: UTxO Balance Insufficient
  Error: UTxO Balance Insufficient

# 6. Live preview: deploy-staging-track / mint-staging-state when v2/staging contracts aren't in build blueprint
$ just cli deploy-staging-track -n preview --components tech-auth
❌ Blueprint (build, preview): the staging forever validator of tech-auth is not in the blueprint

$ just cli mint-staging-state -n preview --no-sign --validator tech-auth
❌ Blueprint (build, preview): none of the contract classes PermissionedV2TechAuthLogicV2Else, PermissionedTechAuthLogicV2Else is in the blueprint
```

---

## 1. Inspection & Reports

### `info`

**Success (table):**
```text
$ just cli info -n preview --component tech-auth

Contract Information for preview network


=== TECH-AUTH ===
---------------------+----------------------------------------------------------+-----------------------------
 Name                | Script Hash                                              | Address
---------------------+----------------------------------------------------------+-----------------------------
 Tech Auth Forever   | 57827ae51eed76cef38c99bd2f97cdf0055ef714d6c9bdf3078a1b9f | addr_test1wptcy7...8c44v43j
 Tech Auth Two Stage | f63a7e9a8cf9b3fd33c28205037697a909fa7472f4c47be972845547 | addr_test1wrmr5l...3cct2xkc
 Tech Auth Logic     | a01b29b7b648247aeb4891ad59a1dd481b866ff67caac70d37931cfd | addr_test1wzspk2...lgzneem7
---------------------+----------------------------------------------------------+-----------------------------

Note: Use --format json for full addresses
```

**Success (`--save`):**
```text
$ just cli info -n preview --save --component tech-auth --release-dir ./release
Fetching on-chain data for 3 contracts on preview...
  Tech Auth Forever... 2.245510 ADA, 1 UTxO(s)
  Tech Auth Two Stage... 2.693750 ADA, 2 UTxO(s)
  Tech Auth Logic... 0.000000 ADA, 0 UTxO(s)

JSON saved to .../release/preview/info.json
Markdown report saved to .../release/preview/address-report.md
```

**Failures (missing build blueprint, `emulator --save`, wrong auth key, wrong chain):**
```text
# Missing build output (no plutus-local.json built yet)
$ just cli info -n local

Contract Information for local network

❌ Blueprint (build, local): no build output for local; build it first: just build local

# Refusing emulator on --save
$ just cli info -n emulator --save
❌ Invalid env --network: Cannot query on-chain data for environment 'emulator'. Use local or a public network like preview, preprod, or mainnet.

# Bad Kupo API key during --save
$ KUPO_HEADERS='{"dmtr-api-key":"wrong-key"}' just cli info -n preview --save --component tech-auth
❌ Provider call 'GET /checkpoints' failed: Kupo answered 401

# Chain mismatch during --save (preview Ogmios with --network preprod)
$ just cli info -n preprod --save --component tech-auth
❌ Invalid env OGMIOS_URL: Ogmios is on networkMagic 2, testnet, started 2022-10-25T00:00:00Z; --network preprod needs networkMagic 1, testnet, started 2022-06-01T00:00:00Z
```

*(Note: `info` offline and `info --save` read hashes/addresses from `deployed-scripts/<env>/` — or `plutus-<env>.json` with `--use-build` — and report whatever UTxOs sit at those script addresses. Cross-checking whether on-chain hashes/NFTs/datums actually match the deployed record is `verify`'s job below.)*

---

### `verify`

**Success:**
```text
$ just cli verify -n preview
Verifying the preview record against 28 unspent outputs at its scripts...

Check 1: each forever embeds its two-stage hash...
  PASS: tech_auth_forever embeds tech_auth_two_stage_upgrade
  PASS: council_forever embeds council_two_stage_upgrade
  ... (6 checks)

Check 2: each NFT sits in one unspent output at its script...
  PASS: tech_auth_forever
  PASS: tech_auth_two_stage_upgrade main
  PASS: tech_auth_two_stage_upgrade staging
  ... (24 checks)

Check 3: each UpgradeState names an allowed logic and its gov auth...
  PASS: tech_auth main
  PASS: tech_auth staging
  ... (12 checks)

Report saved to .../release/preview/verification-report.md

VERIFICATION PASSED: All checks passed.
```

**Failures (no record on `local`, wrong chain on `preprod`, and on-chain hash/NFT/UpgradeState mismatch):**
```text
# No deployed-scripts record for local
$ just cli verify -n local
❌ Invalid env --network: Cannot verify environment 'local': it keeps no deployed-scripts record. Use a public network like preview, preprod, or mainnet.

# Ogmios on wrong chain
$ just cli verify -n preprod
❌ Invalid env OGMIOS_URL: Ogmios is on networkMagic 2, testnet, started 2022-10-25T00:00:00Z; --network preprod needs networkMagic 1, testnet, started 2022-06-01T00:00:00Z
```
*(See **Live Public-Network Lookup Failures** above for the verbatim `FAIL:` output when on-chain hashes/NFTs/`UpgradeState` do not match the record.)*

---

### `dust-participants`

**Failure (`emulator` refused):**
```text
$ just cli dust-participants -n emulator
❌ Invalid env --network: Cannot query on-chain data for environment 'emulator'. Use local or a public network like preview, preprod, or mainnet.
```

*(On `preview` with Demeter Free tier, prints policy/address header and queries `cnight_generates_dust`; hundreds of unique datums can hit Demeter Free's 1 req/s rate limit with `❌ Provider call 'getUnspentOutputs' failed: Kupo answered 429`.)*

---

## 2. Wallet & Keys

### `generate-key`

**Success:**
```text
$ just cli generate-key -n preview
# Generated Cardano signing key and address
# Network: preview
# Add these to your .env file:

SIGNING_PRIVATE_KEY=<64-hex-throwaway-key>
DEPLOYER_ADDRESS=addr_test1vr9lrug4dmu37883qqhm48hkacreexhn4c5g8tuh6d50wcs5uefem

# Public key hash (for reference):
# PUBLIC_KEY_HASH=cbf1f1156ef91f1cf1002fba9ef6ee079c9af3ae2883af97d368f762
```

**Failure:**
```text
$ just cli generate-key -n bogus
[help block]
ERROR
  Invalid value for flag --network: "bogus". Expected: "local" | "emulator" | "preview" | "qanet" | "govnet" | "devnet" | "preprod" | "mainnet"
```

---

### `simple-tx`

**Success:**
```text
$ just cli simple-tx -n preview --output-file simple.json

Generating simple transaction on preview network
Creating 15 outputs of 20000000 lovelace each
Recipient: addr_test1vps65u0vnrd7vyflazh3vcyl2t894arpxa3sj5a3n5jezdsgpggk5

Building transaction...
✅ Transaction built: 527011bb4aa40c2002eaa75eb30e65576eb6dc325ef3f8482d7869f792ca0d40


Transaction details:
  - Outputs: 15
  - Amount per output: 20.000000 ADA
  - Total sent: 300.000000 ADA

Transaction written to .../deployments/preview/simple.json
```

**Failures (invalid `--count`, script address in `--to`, insufficient ADA balance):**
```text
# Zero outputs
$ just cli simple-tx -n preview --count 0
[help block]
ERROR
  Invalid value for flag --count: "0". Expected: '0' is not a positive base-10 integer

# Script address rejected for --to
$ just cli simple-tx -n preview --to addr_test1wq8a2escwvjp8rtu9s7mqn5qc8dr3g2ccgh84urf77ty88q4ffq77
[help block]
ERROR
  Invalid value for flag --to: "addr_test1wq8a2escwvjp8rtu9s7mqn5qc8dr3g2ccgh84urf77ty88q4ffq77". Expected: 'addr_test1wq8a2escwvjp8rtu9s7mqn5qc8dr3g2ccgh84urf77ty88q4ffq77' is a script address; a key address is required

# Insufficient ADA in deployer wallet
$ just cli simple-tx -n preview --count 1 --amount 999999999999999
Building transaction...
❌ simple-tx: transaction build failed: UTxO Balance Insufficient
  Error: UTxO Balance Insufficient
```

---

### `mint-tcnight`

**Success:**
```text
$ just cli mint-tcnight -n preview --amount 1000 --user-address addr_test1vps65... --output-file tcnight.json

Minting TCnight tokens on preview network
Amount: 1000
User address: addr_test1vps65u0vnrd7vyflazh3vcyl2t894arpxa3sj5a3n5jezdsgpggk5
Destination: addr_test1vps65u0vnrd7vyflazh3vcyl2t894arpxa3sj5a3n5jezdsgpggk5

TCnight Policy ID: d2dbff622e509dda256fedbd31ef6e9fd98ed49ad91d5c0e07f68af1
Found 502 UTxOs at user address

Building transaction...
  Testing transaction locally (UPLC)...
✅ Local UPLC test passed

  Evaluating transaction on the chain service...
✅ Chain evaluation passed

✅ Transaction built: af77e67007d2d2fa54ce90a51a6ef4f3cfe5ec65780ea7c1696a4acac4a680e9


Transaction details:
  - Action: Minting
  - Amount: 1000 NIGHT
  - Destination: addr_test1vps65u0vnrd7vyflazh3vcyl2t894arpxa3sj5a3n5jezdsgpggk5
Transaction written to .../deployments/preview/tcnight.json

Sign and submit with: just cli sign-and-submit -n preview .../deployments/preview/tcnight.json
```

**Failures (`mainnet` refused at flag boundary, and `NightTooLow` when burning more than held):**
```text
# Mainnet refused at flag boundary
$ just cli mint-tcnight -n mainnet --amount 1000 --user-address addr_test1vps65...
[help block]
ERROR
  Invalid value for flag --network: "mainnet". Expected: a test environment; mainnet is refused, this command runs only on a test environment

# Burning more TCnight than held at --user-address
$ just cli mint-tcnight -n preview --burn --amount 999999999999999999 --user-address addr_test1vps65...
Burning TCnight tokens on preview network
...
Found 504 UTxOs at user address
❌ mint-tcnight: Insufficient TCnight tokens. Found: 10000002, Required: 999999999999999999
```

---

## 3. Governance Commands

### `change-terms`

**Success:**
```text
$ just cli change-terms -n preview --no-sign --hash 1111...1111 --url https://example.com --tx-hash a4e9... --tx-index 1

Changing Terms and Conditions on preview network
Using UTxO: a4e93e7b8c94b8f73717b54aa4e84177a2ee25b49e0b306cfb9a5625e27d8117#1
New hash: 1111111111111111111111111111111111111111111111111111111111111111
New URL: https://example.com
  (hex: 68747470733a2f2f6578616d706c652e636f6d)
...
Required tech auth signers: 2/3
Required council signers: 2/3

Building transaction...
  Testing transaction locally (UPLC)...
✅ Local UPLC test passed

  Evaluating transaction on the chain service...
✅ Chain evaluation passed

✅ Transaction built: 567ea7794a2713ac49840d32a8c7746905ca654aa831c31cdb8347a1547e49de

Transaction written to .../deployments/preview/change-terms-tx.json

Transaction ID: 567ea7794a2713ac49840d32a8c7746905ca654aa831c31cdb8347a1547e49de
```

**Failures (bad `--hash`, missing signing keys without `--no-sign`, invalid key hex):**
```text
# Invalid hash length/hex
$ just cli change-terms -n preview --no-sign --hash not-hex --url https://example.com ...
[help block]
ERROR
  Invalid value for flag --hash: "not-hex". Expected: 'not-hex' must be 64 hex characters

# Missing TECH_AUTH_PRIVATE_KEYS when signing (no --no-sign)
$ TECH_AUTH_PRIVATE_KEYS="" just cli change-terms -n preview --hash 1111... --url https://example.com ...
❌ Invalid env TECH_AUTH_PRIVATE_KEYS: required but not set

# Non-hex signing key
$ TECH_AUTH_PRIVATE_KEYS="not-a-valid-hex-key" just cli change-terms -n preview --hash 1111... --url https://example.com ...
❌ Invalid env TECH_AUTH_PRIVATE_KEYS: a private key must be hex
```

---

### `change-council` & `change-tech-auth`

**Success (`change-council`):**
```text
$ COUNCIL_SIGNERS="..." just cli change-council -n preview --no-sign --tx-hash a4e9... --tx-index 1

Changing Council members on preview network
Using UTxO: a4e93e7b8c94b8f73717b54aa4e84177a2ee25b49e0b306cfb9a5625e27d8117#1

Council Forever Address: addr_test1wzy47zdsq22pg9l48c5v0f835ljdjzkz47sa5za9cehcejcw28k2d

Found contract UTxOs:
  primaryForever: 1
  primaryThreshold: 1
  secondaryForever: 1
  primaryTwoStage: 2
...
New council signers count: 3
  Unique payment hashes: 3

Required council signers: 2/3
Required tech auth signers: 2/3

Building transaction...
  Testing transaction locally (UPLC)...
✅ Local UPLC test passed

  Evaluating transaction on the chain service...
✅ Chain evaluation passed

✅ Transaction built: 9949e90f6448b4189ee7b7d9d8a2f8dea3f2509f4a97eb3db11e75201998610c

Transaction written to .../deployments/preview/change-council-tx.json
```

**Failures (missing signer env vars):**
```text
$ COUNCIL_SIGNERS="" just cli change-council -n preview --no-sign ...
❌ Invalid env COUNCIL_SIGNERS: required but not set

$ TECH_AUTH_SIGNERS="" just cli change-tech-auth -n preview --no-sign ...
❌ Invalid env TECH_AUTH_SIGNERS: required but not set
```

---

### `change-federated-ops`

**Success:**
```text
$ just cli change-federated-ops -n preview --no-sign --tx-hash a4e9... --tx-index 1
...
Required tech auth signers: 2/3
Required council signers: 2/3

Building transaction...
  Testing transaction locally (UPLC)...
✅ Local UPLC test passed

  Evaluating transaction on the chain service...
✅ Chain evaluation passed

✅ Transaction built: 4321943092881c3b7540c69b4ce591a8c3ee80f50597dc6738a8a91259899a18

Transaction written to .../deployments/preview/change-federated-ops-tx.json
```

**Failure (unknown fee UTxO):**
```text
$ just cli change-federated-ops -n preview --no-sign --tx-hash 0000...0000 --tx-index 0
❌ UTxO 0000000000000000000000000000000000000000000000000000000000000000#0 not found at addr_test1vps65u0vnrd7vyflazh3vcyl2t894arpxa3sj5a3n5jezdsgpggk5
```

---

## 4. Upgrades & Staging

### `stage-upgrade` & `promote-upgrade`

**Success (`promote-upgrade`):**
```text
$ just cli promote-upgrade -n preview --no-sign --validator tech-auth --tx-hash ecd6... --tx-index 0

Promoting staged upgrade to main for tech-auth on preview network
Using UTxO: ecd6b225e3354911aa435c50555afcd37336596449f427dd1df4aa95785bb74b#0

Two Stage Address: addr_test1wrmr5l563num8lfnc2pq2qmkj75sn7n5wt6vg7lfw2z923cct2xkc

Found contract UTxOs:
  Two stage: main and staging found
  Tech auth forever: 1
  Council forever: 1
  Main gov threshold: 1
...
Staged logic hash to promote: a01b29b7b648247aeb4891ad59a1dd481b866ff67caac70d37931cfd

Building transaction...
  Testing transaction locally (UPLC)...
✅ Local UPLC test passed

  Evaluating transaction on the chain service...
✅ Chain evaluation passed

✅ Transaction built: 21cc5e37849307f9cae2b73f7f4edfdf474e10258dc781a0181353af98f620ef

✅ Tracked tech_auth_logic as promoted in versions.json

Transaction written to .../deployments/preview/promote-upgrade-tx.json
```

**Failures:**
```text
$ just cli stage-upgrade -n preview --no-sign --validator tech-auth --new-logic-hash 0000...0000 --tx-hash a4e9... --tx-index 1
Staging upgrade for tech-auth on preview network
New logic hash: 00000000000000000000000000000000000000000000000000000000
❌ stage-upgrade: logic 00000000000000000000000000000000000000000000000000000000 is not in deployed-scripts/preview or in the preview build (.../plutus-preview.json); check the hash, or build first: just build preview

$ just cli promote-upgrade -n preview --no-sign --validator bogus --tx-hash a4e9... --tx-index 1
[help block]
ERROR
  Invalid value for flag --validator: "bogus". Expected: "tech-auth" | "council" | "reserve" | "ics" | "federated-ops" | "terms-and-conditions" | "cnight-minting"
```

---

### `migrate-federated-ops` & `mint-staging-state`

**Failures:**
```text
$ just cli migrate-federated-ops -n preview --tx-hash a4e9... --tx-index 1
Found contract UTxOs:
  Federated ops forever: 1
  Federated ops two stage: 2

Reading federated ops two-stage upgrade state...
  Logic hash: d505d291ae55e8bbbff2f839dc1b937936da94e5a9262393b4dea75f
  Mitigation logic hash: (empty)
❌ migrate-federated-ops: Active logic is still v1 (d505d291ae55e8bbbff2f839dc1b937936da94e5a9262393b4dea75f). Migration requires v2 logic to be promoted. Run promote-upgrade first.

$ just cli mint-staging-state -n preview --no-sign --validator tech-auth
Minting StagingState NFT for tech-auth on preview
❌ Blueprint (build, preview): none of the contract classes PermissionedV2TechAuthLogicV2Else, PermissionedTechAuthLogicV2Else is in the blueprint
```

---

## 5. Stake Registrations

### `register-gov-auth`

**Success:**
```text
$ just cli register-gov-auth -n preview

Registering Gov Auth scripts on preview network

Main Gov Auth script hash: bd114cbcd86f12a142ea2504d570c17e6cc7782c6f5c70d70081236b
Staging Gov Auth script hash: d0f5808d3a9ce17e72a69985aa37ba87b2479ccf72c5a1186b5f9bf6

Building transaction...
  Testing transaction locally (UPLC)...
✅ Local UPLC test passed

  Evaluating transaction on the chain service...
✅ Chain evaluation passed

✅ Transaction built: 13318bd70c82f09012e6bc75bc61a32e841457a1ae2df28b9eb0058da15e8b36

Transaction written to .../deployments/preview/register-gov-auth-tx.json
```

**Failure (shows labeled script traces on build failure):**
```text
$ just cli register-gov-auth -n emulator
Building transaction...
  Testing transaction locally (UPLC)...
❌ register-gov-auth: transaction build failed: UTxO Balance Insufficient
  cert[0] -> GovAuthMainGovAuthElse
  cert[1] -> GovAuthStagingGovAuthElse
  Error: UTxO Balance Insufficient
```

---

### `register-logic`

**Success:**
```text
$ just cli register-logic -n preview --logic-hash a01b29b7b648247aeb4891ad59a1dd481b866ff67caac70d37931cfd --tx-hash a4e9... --tx-index 1
...
✅ Local UPLC test passed
✅ Chain evaluation passed
✅ Transaction built: bb7c1f9ccddf049804374c43b3dd7a12f1b6776821a8e957f8c7dede1519f4cc
Transaction written to .../deployments/preview/register-logic-tx.json
```

**Failure:**
```text
$ just cli register-logic -n preview --logic-hash 0000...0000 --tx-hash a4e9... --tx-index 1
❌ Blueprint (build, preview): logic 00000000000000000000000000000000000000000000000000000000 is in neither the record of preview nor the preview build (.../plutus-preview.json)
```

---

### `register-cnight-mint-logic` & `run-cnight-mint-mainnet`

**Failures (not deployed/built on preview):**
```text
$ just cli register-cnight-mint-logic -n preview --tx-hash 0000...0000 --tx-index 0
❌ Blueprint (build, preview): cNIGHT mint logic contract not found in the record or the build; run 'just build preview' first

$ just cli run-cnight-mint-mainnet -n preview --tx-hash 0000...0000 --tx-index 0
❌ Blueprint (deployed, preview): cnight-minting contracts not found in the blueprint
```

---

## 6. Operations, Deploy & Build

### `merge-utxos`

**Failure:**
```text
$ just cli merge-utxos -n preview --validator ics --utxo1-hash 0000... --utxo1-index 0 --utxo2-hash 0000... --utxo2-index 1 --tx-hash a4e9... --tx-index 1

Merging UTxOs on preview network
Validator: ics
...
Found contract UTxOs:
  Forever: 5
  Two-stage: 2
❌ UTxO 0000000000000000000000000000000000000000000000000000000000000000#0 not found at addr_test1wzga9g4tw69twfvpjynyvdyzvpf5f0e88v6hnu9eh9qgdnqaw66xk
```

---

### `deploy` & `deploy-staging-track`

**Failures (already-promoted validator on `mainnet`, spent one-shots on `preview`, & `--components` validation):**
```text
# Mainnet refuses re-deploying already-promoted validators (before any chain read)
$ just cli deploy -n mainnet -p emulator --components tech-auth
===========================================
Generating deployment transactions for mainnet
===========================================
Min UTxO: calculated dynamically from protocol parameters
❌ deploy: mainnet has already promoted tech_auth_forever, tech_auth_logic, tech_auth_two_stage_upgrade; promoted validators are permanent

# One-shot UTxO already spent / missing at deployer address
$ just cli deploy -n preview
Generating deployment transactions for preview
===========================================
Min UTxO: calculated dynamically from protocol parameters

Total tech auth signers: 9
Number of tech auth signer pairs: 9
Total council signers: 1
Number of council signer pairs: 1
❌ UTxO b585c885339e8eee0fbebe6ae11c074c453ddef3c8e290393a63798b305958b4#15 not found at addr_test1vps65u0vnrd7vyflazh3vcyl2t894arpxa3sj5a3n5jezdsgpggk5

$ just cli deploy -n preview --components all,reserve
[help block]
ERROR
  Invalid value for flag --components: "all,reserve". Expected: unknown: all; valid: tech-auth, tech-auth-threshold, council, council-threshold, reserve, ics, main-gov, staging-gov, federated-ops, federated-ops-threshold, terms-and-conditions, terms-and-conditions-threshold, cnight-minting

$ just cli deploy-staging-track -n preview --components bogus
[help block]
ERROR
  Invalid value for flag --components: "bogus". Expected: unknown: bogus; valid: council, tech-auth, federated-ops, reserve, ics, terms-and-conditions
```

---

### `build`

**Failure:**
```text
$ just cli build --trace bogus
[help block]
ERROR
  Invalid value for flag --trace: "bogus". Expected: "silent" | "verbose" | "compact"
```

---

## 7. Submission Commands

### `sign-and-submit` *(live confirmed on `preview`)*

```text
$ just cli sign-and-submit -n preview deployments/preview/mint-tcnight-tx.json
⏳ Signing with deployer key from SIGNING_PRIVATE_KEY
⏳ Found 1 transactions to process
⏳ Submitting: Minting TCNight Transaction
✅ Submitted: Minting TCNight Transaction - cf7d50c1ac149a29bb39f18cea5a5f9ded6af97168bb551397017135d68d150d

⏳ 
Submitted 1/1 transactions. Awaiting confirmations...
✅ Confirmed: Minting TCNight Transaction - cf7d50c1ac149a29bb39f18cea5a5f9ded6af97168bb551397017135d68d150d


--- Summary ---

Successfully confirmed 1 transaction(s):
  cf7d50c1ac149a29bb39f18cea5a5f9ded6af97168bb551397017135d68d150d
```

### `combine-signatures`

See [cli/signing.ts](../../cli/signing.ts): reads `--tx <file>` + witness files (cardano-cli envelopes or CIP-30 CBOR hex), verifies each witness signature against the tx id, adds the deployer signature unless `--no-sign-deployer`, then submits and polls confirmation.

---

## Operator Notes

- **`verify` failure details**: In the terminal, failing checks print `  FAIL: <check name>`. Full per-check diagnostics (expected vs actual hashes, UTxO refs, `versions.json` status) are written to `release/<env>/verification-report.md`.
- **Blaze fee-padding notice**: On commands that use `--fee-padding`, `@blaze-cardano/tx` prints a notice on stdout during UPLC completion; this is upstream Blaze output and does not indicate a failure.
- **Secret redaction**: `KUPO_URL`, `OGMIOS_URL`, `KUPO_HEADERS`, `OGMIOS_HEADERS`, and private keys are `Redacted` and scrubbed from `ProviderError` / `ConfigError` output.
