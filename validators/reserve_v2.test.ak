use aiken/builtin
use aiken/collection/list
use aiken/interval
use cardano/address.{Address, Credential, Inline, Script, VerificationKey}
use cardano/assets.{Value, add, from_asset, from_lovelace}
use cardano/certificate.{
  AlwaysAbstain, DelegateCredential, DelegateVote, RegisterCredential,
  UnregisterCredential,
}
use cardano/script_context.{
  Minting, Publishing, ScriptContext, Spending, Withdrawing,
}
use cardano/transaction.{
  Datum, DatumHash, InlineDatum, Input, NoDatum, Output, OutputReference,
  Transaction, Withdraw, placeholder,
}
use config
use logic/reserve.{initial_state}
use logic/types_v2.{
  BurnInitToken, Init, InitTokenAction, MintInitTokens, Pause, Release,
  ReserveAction, ReserveRewardState, ReserveStagingParams, Unpause,
}
use reserve_v2
use upgradable/types.{UpgradeState}

/// The datum the deploy writes on a reserve forever NFT: `Constr 0 [0, 0]`.
/// Release and Pause must refuse it; Init ignores it.
const deploy_datum: Data =
  builtin.constr_data(0, [builtin.i_data(0), builtin.i_data(0)])

// -----------------------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------------------

/// reserve_logic_v2's own hash in these tests.
const logic_hash = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

/// The main logic while reserve_logic_v2 is only staged.
const old_logic = #"e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1"

/// The two-stage main `auth` (main_gov_auth).
const auth_hash = #"a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0"

/// The two-stage staging `auth` (staging_gov_auth).
const staging_auth_hash =
  #"a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2"

const other_hash = #"b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0"

const reserve = config.reserve_forever_hash

const ics = config.ics_forever_hash

const night = config.cnight_policy

const staging_reserve =
  #"c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1"

const staging_ics = #"c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2"

const test_night = #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const interval_ms = config.release_interval_ms

const window = config.release_max_validity_window_ms

/// The reserve's NIGHT in these tests, PR 406's provisional initial reward reserve, which
/// reserve_logic_v2 compiles in (user decision, 12-09).
const c0 = config.release_initial_reserve_star

/// min(c0, ceil(c0 × release_factor_n / release_factor_d)), computed off-chain.
const d0 = 345_205_479_507

const s0 =
  ReserveRewardState {
    curve_remaining_star: c0,
    cumulative_released_star: 0,
    next_interval_start_ms: config.release_anchor_posix_ms,
    paused: False,
  }

const s1 =
  ReserveRewardState {
    curve_remaining_star: c0 - d0,
    cumulative_released_star: d0,
    next_interval_start_ms: config.release_anchor_posix_ms + interval_ms,
    paused: False,
  }

/// The first moment the first interval may be released.
const t1 = config.release_anchor_posix_ms + interval_ms

const state_ada = 2_000_000

const night_ada = 5_000_000

const merged_ada = 7_000_000

fn at(hash: ByteArray) -> Address {
  Address(Script(hash), None)
}

fn staked(hash: ByteArray) -> Address {
  Address(Script(hash), Some(Inline(VerificationKey(other_hash))))
}

fn input(i: Int, output: Output) -> Input {
  Input(
    OutputReference(
      #"0000000000000000000000000000000000000000000000000000000000000000",
      i,
    ),
    output,
  )
}

/// The reserve two-stage main UTxO naming `logic` as the main logic.
fn two_stage_main(logic: ByteArray) -> Input {
  input(
    90,
    Output(
      at(config.reserve_two_stage_hash),
      from_lovelace(2_000_000) |> add(config.reserve_two_stage_hash, "main", 1),
      InlineDatum(UpgradeState(logic, "", auth_hash, "", 0, 0)),
      None,
    ),
  )
}

/// The reserve two-stage staging UTxO naming `logic` as the staged logic, with
/// staging_gov_auth and this `mitigation_auth`.
fn two_stage_staging(logic: ByteArray, mitigation_auth: ByteArray) -> Input {
  input(
    93,
    Output(
      at(config.reserve_two_stage_hash),
      from_lovelace(2_000_000)
        |> add(config.reserve_two_stage_hash, "staging", 1),
      InlineDatum(
        UpgradeState(logic, "", staging_auth_hash, mitigation_auth, 0, 0),
      ),
      None,
    ),
  )
}

/// Diagram 11's staging params UTxO, holding reserve_staging_params's NFT.
fn params_ref() -> Input {
  input(91, params_out(params))
}

/// Pre-Init state UTxO: forever NFT alone (no NIGHT).
fn state_only(forever: ByteArray, datum: Data) -> Output {
  Output(
    at(forever),
    from_lovelace(state_ada) |> add(forever, "", 1),
    InlineDatum(datum),
    None,
  )
}

/// Pre-Init reserve NIGHT UTxO at the forever address (no forever NFT).
fn night_only(forever: ByteArray, policy: ByteArray, qty: Int) -> Output {
  Output(
    at(forever),
    from_lovelace(night_ada) |> add(policy, config.cnight_name, qty),
    NoDatum,
    None,
  )
}

/// The single merged Reserve UTxO after Init: forever NFT, `qty` NIGHT (omitted
/// when 0) and inline `datum`.
fn reserve_utxo(
  forever: ByteArray,
  policy: ByteArray,
  qty: Int,
  datum: Data,
) -> Output {
  let base = from_lovelace(merged_ada) |> add(forever, "", 1)
  let value =
    if qty == 0 {
      base
    } else {
      base |> add(policy, config.cnight_name, qty)
    }
  Output(at(forever), value, InlineDatum(datum), None)
}

fn ics_out(destination: ByteArray, policy: ByteArray, qty: Int) -> Output {
  Output(
    at(destination),
    from_lovelace(2_000_000) |> add(policy, config.cnight_name, qty),
    InlineDatum(Void),
    None,
  )
}

fn wallet(value) -> Output {
  Output(Address(VerificationKey(other_hash), None), value, NoDatum, None)
}

fn withdraw(tx: Transaction, action: ReserveAction) -> Bool {
  reserve_v2.reserve_logic_v2.else(
    ScriptContext(tx, action, Withdrawing(Script(logic_hash))),
  )
}

fn mint_init(tx: Transaction, action: InitTokenAction) -> Bool {
  reserve_v2.reserve_logic_v2.else(
    ScriptContext(tx, action, Minting(logic_hash)),
  )
}

// -----------------------------------------------------------------------------
// Diagram 10: register the credential and mint the one-shot init tokens
// -----------------------------------------------------------------------------

fn mint_init_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input(
        OutputReference(
          config.reserve_logic_v2_init_one_shot_hash,
          config.reserve_logic_v2_init_one_shot_index,
        ),
        wallet(from_lovelace(10_000_000)),
      ),
    ],
    mint: from_asset(logic_hash, "main", 1) |> add(logic_hash, "staging", 1),
  }
}

test d10_publish_registration_ok() {
  reserve_v2.reserve_logic_v2.else(
    ScriptContext(
      placeholder,
      Void,
      Publishing(0, RegisterCredential(Script(logic_hash), Never)),
    ),
  )
}

test d10_publish_unregistration() fail {
  reserve_v2.reserve_logic_v2.else(
    ScriptContext(
      placeholder,
      Void,
      Publishing(0, UnregisterCredential(Script(logic_hash), Never)),
    ),
  )
}

test d10_publish_vote_delegation() fail {
  reserve_v2.reserve_logic_v2.else(
    ScriptContext(
      placeholder,
      Void,
      Publishing(
        0,
        DelegateCredential(Script(logic_hash), DelegateVote(AlwaysAbstain)),
      ),
    ),
  )
}

test d10_no_spend_purpose() fail {
  reserve_v2.reserve_logic_v2.else(
    ScriptContext(placeholder, Void, Spending(OutputReference(#"00", 0), None)),
  )
}

test d10_mint_init_tokens_ok() {
  mint_init(mint_init_tx(), MintInitTokens)
}

test d10_mint_init_tokens_without_seed() fail {
  mint_init(
    Transaction {
      ..mint_init_tx(),
      inputs: [input(1, wallet(from_lovelace(10_000_000)))],
    },
    MintInitTokens,
  )
}

test d10_mint_init_tokens_only_main() fail {
  mint_init(
    Transaction { ..mint_init_tx(), mint: from_asset(logic_hash, "main", 1) },
    MintInitTokens,
  )
}

test d10_mint_init_tokens_only_staging() fail {
  mint_init(
    Transaction { ..mint_init_tx(), mint: from_asset(logic_hash, "staging", 1) },
    MintInitTokens,
  )
}

test d10_mint_init_tokens_two_main() fail {
  mint_init(
    Transaction {
      ..mint_init_tx(),
      mint: from_asset(logic_hash, "main", 2) |> add(logic_hash, "staging", 1),
    },
    MintInitTokens,
  )
}

test d10_mint_init_tokens_extra_name() fail {
  mint_init(
    Transaction {
      ..mint_init_tx(),
      mint: mint_init_tx().mint |> add(logic_hash, "extra", 1),
    },
    MintInitTokens,
  )
}

test d10_burn_init_token_ok() {
  mint_init(
    Transaction {
      ..init_main_tx(),
      redeemers: [Pair(Withdraw(Script(logic_hash)), as_data(Init))],
    },
    BurnInitToken,
  )
}

test d10_burn_init_token_without_withdraw() fail {
  mint_init(init_main_tx(), BurnInitToken)
}

test d10_burn_init_token_during_release() fail {
  mint_init(
    Transaction {
      ..init_main_tx(),
      redeemers: [Pair(Withdraw(Script(logic_hash)), as_data(Release))],
    },
    BurnInitToken,
  )
}

test d10_burn_init_token_during_pause() fail {
  mint_init(
    Transaction {
      ..init_main_tx(),
      redeemers: [Pair(Withdraw(Script(logic_hash)), as_data(Pause))],
    },
    BurnInitToken,
  )
}

test d10_burn_init_token_during_unpause() fail {
  mint_init(
    Transaction {
      ..init_main_tx(),
      redeemers: [Pair(Withdraw(Script(logic_hash)), as_data(Unpause))],
    },
    BurnInitToken,
  )
}

// -----------------------------------------------------------------------------
// Diagram 11: reserve_staging_params mints its own NFT
// -----------------------------------------------------------------------------

const params_policy = config.reserve_staging_params_hash

const params =
  ReserveStagingParams {
    cnight_test_policy: test_night,
    forever_script_hash: staging_reserve,
    destination_hash: staging_ics,
  }

fn params_out(datum: ReserveStagingParams) -> Output {
  Output(
    at(params_policy),
    from_lovelace(2_000_000) |> add(params_policy, "", 1),
    InlineDatum(datum),
    None,
  )
}

fn params_tx(datum: ReserveStagingParams) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input(
        OutputReference(
          config.reserve_staging_params_one_shot_hash,
          config.reserve_staging_params_one_shot_index,
        ),
        wallet(from_lovelace(10_000_000)),
      ),
    ],
    outputs: [params_out(datum)],
    mint: from_asset(params_policy, "", 1),
  }
}

fn mint_params(tx: Transaction) -> Bool {
  reserve_v2.reserve_staging_params.else(
    ScriptContext(tx, Void, Minting(params_policy)),
  )
}

test d11_mint_params_ok() {
  mint_params(params_tx(params))
}

/// The seed UTxO can be spent once, so a second mint has no seed.
test d11_mint_params_without_seed() fail {
  mint_params(
    Transaction {
      ..params_tx(params),
      inputs: [input(1, wallet(from_lovelace(10_000_000)))],
    },
  )
}

test d11_mint_two_params_tokens() fail {
  mint_params(
    Transaction {
      ..params_tx(params),
      outputs: [
        params_out(params),
        wallet(from_lovelace(2_000_000) |> add(params_policy, "", 1)),
      ],
      mint: from_asset(params_policy, "", 2),
    },
  )
}

/// The mint names a token other than the empty one; the output check alone
/// would pass, so only the name check refuses it.
test d11_mint_params_wrong_name() fail {
  mint_params(
    Transaction {
      ..params_tx(params),
      mint: from_asset(params_policy, "other", 1),
    },
  )
}

test d11_mint_params_staked() fail {
  mint_params(
    Transaction {
      ..params_tx(params),
      outputs: [Output { ..params_out(params), address: staked(params_policy) }],
    },
  )
}

test d11_mint_params_elsewhere() fail {
  mint_params(
    Transaction {
      ..params_tx(params),
      outputs: [Output { ..params_out(params), address: at(other_hash) }],
    },
  )
}

/// Diagram 11: the params output comes first.
test d11_mint_params_not_first() fail {
  mint_params(
    Transaction {
      ..params_tx(params),
      outputs: [wallet(from_lovelace(3_000_000)), params_out(params)],
    },
  )
}

test d11_mint_params_extra_token() fail {
  mint_params(
    Transaction {
      ..params_tx(params),
      outputs: [
        Output {
          ..params_out(params),
          value: params_out(params).value |> add(other_hash, "", 1),
        },
      ],
    },
  )
}

test d11_mint_params_short_policy() fail {
  mint_params(
    params_tx(ReserveStagingParams { ..params, cnight_test_policy: #"a1" }),
  )
}

test d11_mint_params_short_forever() fail {
  mint_params(
    params_tx(ReserveStagingParams { ..params, forever_script_hash: #"c1" }),
  )
}

test d11_mint_params_short_destination() fail {
  mint_params(
    params_tx(ReserveStagingParams { ..params, destination_hash: #"c2" }),
  )
}

/// The params output with the given datum in place of the inline params.
fn params_tx_with_datum(datum: Datum) -> Transaction {
  Transaction {
    ..params_tx(params),
    outputs: [Output { ..params_out(params), datum }],
  }
}

test d11_mint_params_no_datum() fail {
  mint_params(params_tx_with_datum(NoDatum))
}

test d11_mint_params_datum_hash() fail {
  mint_params(params_tx_with_datum(DatumHash(#"00")))
}

test d11_mint_params_datum_not_params() fail {
  mint_params(params_tx_with_datum(InlineDatum(Void)))
}

test d11_mint_params_datum_extra_field() fail {
  mint_params(
    params_tx_with_datum(
      InlineDatum([test_night, staging_reserve, staging_ics, other_hash]),
    ),
  )
}

// -----------------------------------------------------------------------------
// Diagram 11b: spend the staging params
// -----------------------------------------------------------------------------

fn spend_params(withdrawals: Pairs<Credential, Int>) -> Bool {
  reserve_v2.reserve_staging_params.else(
    ScriptContext(
      Transaction { ..placeholder, inputs: [params_ref()], withdrawals },
      Void,
      Spending(params_ref().output_reference, Some(as_data(params))),
    ),
  )
}

test d11b_spend_params_ok() {
  spend_params([Pair(Script(config.staging_gov_auth_hash), 0)])
}

test d11b_spend_params_without_staging_gov_auth() fail {
  spend_params([])
}

test d11b_spend_params_with_main_gov_auth() fail {
  spend_params([Pair(Script(auth_hash), 0)])
}

test d11b_params_withdraw_purpose() fail {
  reserve_v2.reserve_staging_params.else(
    ScriptContext(
      Transaction {
        ..placeholder,
        withdrawals: [Pair(Script(config.staging_gov_auth_hash), 0)],
      },
      Void,
      Withdrawing(Script(params_policy)),
    ),
  )
}

// -----------------------------------------------------------------------------
// Diagram 12a and 12b: Init (merges forever NFT and reserve NIGHT into 1 UTxO)
// -----------------------------------------------------------------------------

fn init_main_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(1, state_only(reserve, deploy_datum)),
      input(2, night_only(reserve, night, c0)),
    ],
    outputs: [reserve_utxo(reserve, night, c0, initial_state())],
    mint: from_asset(logic_hash, "main", -1),
    reference_inputs: [two_stage_main(logic_hash)],
    withdrawals: [Pair(Script(auth_hash), 0)],
  }
}

fn init_staging_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(1, state_only(staging_reserve, deploy_datum)),
      input(2, night_only(staging_reserve, test_night, c0)),
    ],
    outputs: [reserve_utxo(staging_reserve, test_night, c0, initial_state())],
    mint: from_asset(logic_hash, "staging", -1),
    reference_inputs: [
      two_stage_main(old_logic),
      two_stage_staging(logic_hash, ""),
      params_ref(),
    ],
    withdrawals: [Pair(Script(staging_auth_hash), 0)],
  }
}

fn init_main_outputs(outputs: List<Output>) -> Bool {
  withdraw(Transaction { ..init_main_tx(), outputs }, Init)
}

fn init_main_night(night_in: Output, state_out: Output) -> Bool {
  withdraw(
    Transaction {
      ..init_main_tx(),
      inputs: [input(1, state_only(reserve, deploy_datum)), input(2, night_in)],
      outputs: [state_out],
    },
    Init,
  )
}

fn init_main_from(state_in: Output) -> Bool {
  withdraw(
    Transaction {
      ..init_main_tx(),
      inputs: [input(1, state_in), input(2, night_only(reserve, night, c0))],
    },
    Init,
  )
}

test d12a_init_main_ok() {
  withdraw(init_main_tx(), Init)
}

test d12a_init_with_change_ok() {
  init_main_outputs(
    [
      reserve_utxo(reserve, night, c0, initial_state()),
      wallet(from_lovelace(2_000_000)),
    ],
  )
}

/// Diagram 12a: the merged Reserve output comes first.
test d12a_init_state_not_first() fail {
  init_main_outputs(
    [
      wallet(from_lovelace(2_000_000)),
      reserve_utxo(reserve, night, c0, initial_state()),
    ],
  )
}

test d12b_init_staging_ok() {
  withdraw(init_staging_tx(), Init)
}

test d12a_init_main_without_burn() fail {
  withdraw(Transaction { ..init_main_tx(), mint: from_lovelace(0) }, Init)
}

test d12a_init_main_burns_staging_token() fail {
  withdraw(
    Transaction {
      ..init_main_tx(),
      mint: from_asset(logic_hash, "staging", -1),
    },
    Init,
  )
}

test d12a_init_main_burns_both_tokens() fail {
  withdraw(
    Transaction {
      ..init_main_tx(),
      mint: from_asset(logic_hash, "main", -1) |> add(logic_hash, "staging", -1),
    },
    Init,
  )
}

test d12a_init_main_mints_instead_of_burn() fail {
  withdraw(
    Transaction { ..init_main_tx(), mint: from_asset(logic_hash, "main", 1) },
    Init,
  )
}

test d12b_init_staging_without_burn() fail {
  withdraw(Transaction { ..init_staging_tx(), mint: from_lovelace(0) }, Init)
}

test d12b_init_staging_burns_main_token() fail {
  withdraw(
    Transaction {
      ..init_staging_tx(),
      mint: from_asset(logic_hash, "main", -1),
    },
    Init,
  )
}

/// Forever script hash sorts below NIGHT's policy: forever NFT comes first in
/// the merged Reserve UTxO's value.
test d12b_init_forever_sorts_first_ok() {
  let low_forever = #"00000000000000000000000000000000000000000000000000000000"
  let low_params =
    ReserveStagingParams { ..params, forever_script_hash: low_forever }
  withdraw(
    Transaction {
      ..init_staging_tx(),
      inputs: [
        input(1, state_only(low_forever, deploy_datum)),
        input(2, night_only(low_forever, test_night, c0)),
      ],
      outputs: [reserve_utxo(low_forever, test_night, c0, initial_state())],
      reference_inputs: [
        two_stage_main(old_logic),
        two_stage_staging(logic_hash, ""),
        input(91, params_out(low_params)),
      ],
    },
    Init,
  )
}

/// Init runs only under its track's governance (user decision, 12-09).
test d12a_init_main_without_auth() fail {
  withdraw(Transaction { ..init_main_tx(), withdrawals: [] }, Init)
}

test d12a_init_main_with_staging_auth() fail {
  withdraw(
    Transaction {
      ..init_main_tx(),
      withdrawals: [Pair(Script(staging_auth_hash), 0)],
    },
    Init,
  )
}

test d12a_init_main_with_mitigation_auth_ok() {
  withdraw(
    Transaction {
      ..init_main_tx(),
      reference_inputs: [two_stage_main_mitigated()],
      withdrawals: [Pair(Script(auth_hash), 0), Pair(Script(other_hash), 0)],
    },
    Init,
  )
}

test d12a_init_main_without_mitigation_auth() fail {
  withdraw(
    Transaction {
      ..init_main_tx(),
      reference_inputs: [two_stage_main_mitigated()],
    },
    Init,
  )
}

test d12b_init_staging_without_auth() fail {
  withdraw(Transaction { ..init_staging_tx(), withdrawals: [] }, Init)
}

/// The main track's governance does not authorize the staging track's Init.
test d12b_init_staging_with_main_auth() fail {
  withdraw(
    Transaction {
      ..init_staging_tx(),
      withdrawals: [Pair(Script(auth_hash), 0)],
    },
    Init,
  )
}

test d12b_init_staging_with_mitigation_auth_ok() {
  withdraw(
    Transaction {
      ..init_staging_tx(),
      reference_inputs: [
        two_stage_main(old_logic),
        two_stage_staging(logic_hash, other_hash),
        params_ref(),
      ],
      withdrawals: [
        Pair(Script(staging_auth_hash), 0),
        Pair(Script(other_hash), 0),
      ],
    },
    Init,
  )
}

test d12b_init_staging_without_mitigation_auth() fail {
  withdraw(
    Transaction {
      ..init_staging_tx(),
      reference_inputs: [
        two_stage_main(old_logic),
        two_stage_staging(logic_hash, other_hash),
        params_ref(),
      ],
    },
    Init,
  )
}

test d12b_init_staging_without_staging_utxo() fail {
  withdraw(
    Transaction {
      ..init_staging_tx(),
      reference_inputs: [two_stage_main(old_logic), params_ref()],
    },
    Init,
  )
}

test d12_init_ignores_initialized_state_ok() {
  init_main_from(state_only(reserve, initial_state()))
}

test d12_init_ignores_released_state_ok() {
  init_main_from(state_only(reserve, s1))
}

test d12_init_ignores_any_inline_datum_ok() {
  init_main_from(state_only(reserve, [#"ff", #"00"]))
}

test d12_init_ignores_no_datum_ok() {
  init_main_from(Output { ..state_only(reserve, Void), datum: NoDatum })
}

test d12_init_ignores_datum_hash_ok() {
  init_main_from(
    Output { ..state_only(reserve, Void), datum: DatumHash(#"00") },
  )
}

/// Once Init merges the NIGHT into the state UTxO, a second Init cannot run on
/// that merged UTxO because state_in must hold the forever NFT alone.
test d12_init_already_merged_state() fail {
  withdraw(
    Transaction {
      ..init_main_tx(),
      inputs: [
        input(1, reserve_utxo(reserve, night, c0 - d0, s1)),
        input(2, night_only(reserve, night, c0)),
      ],
      outputs: [reserve_utxo(reserve, night, c0, initial_state())],
    },
    Init,
  )
}

/// More NIGHT than the compiled initial reserve: Init merges all of it and still
/// writes the compiled amount, so the excess is never released.
test d12_init_more_night_ok() {
  init_main_night(
    night_only(reserve, night, c0 + 1),
    reserve_utxo(reserve, night, c0 + 1, initial_state()),
  )
}

test d12_init_less_night() fail {
  init_main_night(
    night_only(reserve, night, c0 - 1),
    reserve_utxo(reserve, night, c0 - 1, initial_state()),
  )
}

/// The output's curve_remaining_star is the NIGHT it merges, not the compiled
/// initial reserve.
test d12_init_writes_another_amount() fail {
  init_main_night(
    night_only(reserve, night, c0 + 1),
    reserve_utxo(
      reserve,
      night,
      c0 + 1,
      ReserveRewardState { ..initial_state(), curve_remaining_star: c0 + 1 },
    ),
  )
}

test d12_init_without_night_input() fail {
  withdraw(
    Transaction {
      ..init_main_tx(),
      inputs: [input(1, state_only(reserve, deploy_datum))],
    },
    Init,
  )
}

test d12_init_two_night_inputs() fail {
  withdraw(
    Transaction {
      ..init_main_tx(),
      inputs: list.concat(
        init_main_tx().inputs,
        [input(3, night_only(reserve, night, 1))],
      ),
    },
    Init,
  )
}

/// The NIGHT input sits at the destination, not the forever address.
test d12_init_night_input_elsewhere() fail {
  init_main_night(
    Output { ..night_only(reserve, night, c0), address: at(ics) },
    reserve_utxo(reserve, night, c0, initial_state()),
  )
}

/// RV1: the NIGHT input sits at the forever script with a stake part.
test d12_init_night_input_staked() fail {
  init_main_night(
    Output { ..night_only(reserve, night, c0), address: staked(reserve) },
    reserve_utxo(reserve, night, c0, initial_state()),
  )
}

/// RV1: the state input sits at the forever script with a stake part.
test d12_init_state_input_staked() fail {
  init_main_from(
    Output { ..state_only(reserve, deploy_datum), address: staked(reserve) },
  )
}

/// The NIGHT input holds test NIGHT; the output holds the compiled NIGHT, so only
/// the input's policy is wrong.
test d12a_init_main_test_night() fail {
  init_main_night(
    night_only(reserve, test_night, c0),
    reserve_utxo(reserve, night, c0, initial_state()),
  )
}

test d12_init_night_input_foreign_token() fail {
  init_main_night(
    Output {
      ..night_only(reserve, night, c0),
      value: night_only(reserve, night, c0).value |> add(other_hash, "", 1),
    },
    Output {
      ..reserve_utxo(reserve, night, c0, initial_state()),
      value: reserve_utxo(reserve, night, c0, initial_state()).value
        |> add(other_hash, "", 1),
    },
  )
}

/// The NIGHT input's asset name is not cnight_name.
test d12_init_night_input_wrong_name() fail {
  init_main_night(
    Output {
      ..night_only(reserve, night, c0),
      value: from_lovelace(night_ada) |> add(night, "other", c0),
    },
    reserve_utxo(reserve, night, c0, initial_state()),
  )
}

/// The merged output keeps less NIGHT than Init spent.
test d12_init_output_takes_some_night() fail {
  init_main_night(
    night_only(reserve, night, c0 + 1),
    reserve_utxo(reserve, night, c0, initial_state()),
  )
}

/// The NIGHT stays out of the state output and goes to a wallet.
test d12_init_takes_night() fail {
  init_main_outputs(
    [
      state_only(reserve, initial_state()),
      wallet(from_lovelace(night_ada) |> add(night, config.cnight_name, c0)),
    ],
  )
}

test d12_init_output_staked() fail {
  init_main_outputs(
    [
      Output {
        ..reserve_utxo(reserve, night, c0, initial_state()),
        address: staked(reserve),
      },
    ],
  )
}

/// The merged output must keep at least the combined ADA of both Reserve inputs.
test d12_init_output_ada_taken() fail {
  let out = reserve_utxo(reserve, night, c0, initial_state())
  init_main_outputs([Output { ..out, value: out.value |> add("", "", -1) }])
}

test d12_init_state_input_foreign_token() fail {
  init_main_from(
    Output {
      ..state_only(reserve, deploy_datum),
      value: state_only(reserve, deploy_datum).value |> add(other_hash, "", 1),
    },
  )
}

test d12_init_state_input_outside_forever() fail {
  init_main_from(
    Output { ..state_only(reserve, deploy_datum), address: at(other_hash) },
  )
}

test d12_init_state_output_foreign_token() fail {
  let out = reserve_utxo(reserve, night, c0, initial_state())
  init_main_outputs(
    [Output { ..out, value: out.value |> add(other_hash, "", 1) }],
  )
}

test d12_init_state_output_reference_script() fail {
  init_main_outputs(
    [
      Output {
        ..reserve_utxo(reserve, night, c0, initial_state()),
        reference_script: Some(other_hash),
      },
    ],
  )
}

/// The forever NFT goes to a wallet, and an ADA+NIGHT output takes its place.
test d12_init_state_output_to_wallet() fail {
  init_main_outputs(
    [
      Output {
        ..reserve_utxo(reserve, night, c0, initial_state()),
        value: from_lovelace(merged_ada) |> add(night, config.cnight_name, c0),
      },
      Output { ..state_only(reserve, initial_state()), address: at(other_hash) },
    ],
  )
}

test d12_init_wrong_state() fail {
  init_main_outputs(
    [
      reserve_utxo(
        reserve,
        night,
        c0,
        ReserveRewardState { ..initial_state(), paused: True },
      ),
    ],
  )
}

test d12_init_extra_forever_output() fail {
  init_main_outputs(
    [
      reserve_utxo(reserve, night, c0, initial_state()),
      night_only(reserve, night, 0),
    ],
  )
}

test d12_init_extra_staked_forever_output() fail {
  init_main_outputs(
    [
      reserve_utxo(reserve, night, c0, initial_state()),
      Output { ..night_only(reserve, night, 0), address: staked(reserve) },
    ],
  )
}

// -----------------------------------------------------------------------------
// Diagram 13: Release (PR 406 rules 1–8)
// -----------------------------------------------------------------------------

/// The first release on the main track, at the earliest moment it may run.
fn release_tx() -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(1, reserve_utxo(reserve, night, c0, s0))],
    outputs: [
      ics_out(ics, night, d0),
      reserve_utxo(reserve, night, c0 - d0, s1),
    ],
    reference_inputs: [two_stage_main(logic_hash)],
    validity_range: interval.between(t1, t1 + window),
  }
}

/// release_tx with these outputs in place of its two.
fn release_with(state_out: Output, ics_output: Output) -> Bool {
  withdraw(
    Transaction { ..release_tx(), outputs: [ics_output, state_out] },
    Release,
  )
}

/// release_tx from state `s`, releasing `delta` of reserve NIGHT `n`.
fn release_from(s: ReserveRewardState, n: Int, delta: Int) -> Bool {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [input(1, reserve_utxo(reserve, night, n, s))],
      outputs: [
        ics_out(ics, night, delta),
        reserve_utxo(
          reserve,
          night,
          n - delta,
          ReserveRewardState {
            curve_remaining_star: s.curve_remaining_star - delta,
            cumulative_released_star: s.cumulative_released_star + delta,
            next_interval_start_ms: s.next_interval_start_ms + interval_ms,
            paused: s.paused,
          },
        ),
      ],
      validity_range: interval.between(
        s.next_interval_start_ms + interval_ms,
        s.next_interval_start_ms + interval_ms + window,
      ),
    },
    Release,
  )
}

fn release_outputs(outputs: List<Output>) -> Bool {
  withdraw(Transaction { ..release_tx(), outputs }, Release)
}

test d13_release_ok() {
  withdraw(release_tx(), Release)
}

/// RV1: the Reserve input sits at the forever script with a stake part.
test d13_release_from_staked_reserve() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [
        input(
          1,
          Output {
            ..reserve_utxo(reserve, night, c0, s0),
            address: staked(reserve),
          },
        ),
      ],
    },
    Release,
  )
}

/// RV1: a Release that also spends a UTxO of the forever script with a stake part.
test d13_release_with_staked_forever_input() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: list.concat(
        release_tx().inputs,
        [
          input(
            2,
            Output { ..night_only(reserve, night, 1), address: staked(reserve) },
          ),
        ],
      ),
    },
    Release,
  )
}

/// Forever script hash sorts below NIGHT's policy: forever NFT comes first in
/// the merged Reserve UTxO's value.
test d13_release_forever_sorts_first_ok() {
  let low_forever = #"00000000000000000000000000000000000000000000000000000000"
  let low_params =
    ReserveStagingParams { ..params, forever_script_hash: low_forever }
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [input(1, reserve_utxo(low_forever, test_night, c0, s0))],
      outputs: [
        ics_out(staging_ics, test_night, d0),
        reserve_utxo(low_forever, test_night, c0 - d0, s1),
      ],
      reference_inputs: [
        two_stage_main(old_logic),
        input(91, params_out(low_params)),
      ],
    },
    Release,
  )
}

/// A Release that also spends a wallet input, the usual way to fund it.
test d13_release_with_fee_input_ok() {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: list.concat(
        release_tx().inputs,
        [input(2, wallet(from_lovelace(5_000_000)))],
      ),
    },
    Release,
  )
}

/// Diagram 13: the order is ICS, then Reserve; swapping them is refused.
test d13_release_order_ics_reserve_swapped() fail {
  release_outputs(
    [reserve_utxo(reserve, night, c0 - d0, s1), ics_out(ics, night, d0)],
  )
}

test d13_release_change_after_the_two_ok() {
  release_outputs(
    [
      ics_out(ics, night, d0),
      reserve_utxo(reserve, night, c0 - d0, s1),
      wallet(from_lovelace(3_000_000)),
    ],
  )
}

test d13_release_second_interval_ok() {
  release_from(s1, c0 - d0, 345_185_618_370)
}

test d13_release_last_star_ok() {
  release_from(ReserveRewardState { ..s1, curve_remaining_star: 1 }, 1, 1)
}

/// The last release empties the reserve's NIGHT; the output must then hold
/// ADA and the forever NFT only.
test d13_release_last_star_junk() fail {
  let empty =
    reserve_utxo(
      reserve,
      night,
      0,
      ReserveRewardState {
        curve_remaining_star: 0,
        cumulative_released_star: s1.cumulative_released_star + 1,
        next_interval_start_ms: s1.next_interval_start_ms + interval_ms,
        paused: False,
      },
    )
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [
        input(
          1,
          reserve_utxo(
            reserve,
            night,
            1,
            ReserveRewardState { ..s1, curve_remaining_star: 1 },
          ),
        ),
      ],
      outputs: [
        ics_out(ics, night, 1),
        Output { ..empty, value: empty.value |> add(other_hash, "", 1) },
      ],
      validity_range: interval.between(
        s1.next_interval_start_ms + interval_ms,
        s1.next_interval_start_ms + interval_ms + window,
      ),
    },
    Release,
  )
}

test d13_release_staging_track_ok() {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [input(1, reserve_utxo(staging_reserve, test_night, c0, s0))],
      outputs: [
        ics_out(staging_ics, test_night, d0),
        reserve_utxo(staging_reserve, test_night, c0 - d0, s1),
      ],
      reference_inputs: [two_stage_main(old_logic), params_ref()],
    },
    Release,
  )
}

test d13_release_staging_without_params() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [input(1, reserve_utxo(staging_reserve, test_night, c0, s0))],
      outputs: [
        ics_out(staging_ics, test_night, d0),
        reserve_utxo(staging_reserve, test_night, c0 - d0, s1),
      ],
      reference_inputs: [two_stage_main(old_logic)],
    },
    Release,
  )
}

/// A reference input at reserve_staging_params's address with the params
/// datum but not its NFT.
test d13_release_staging_params_lookalike() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [input(1, reserve_utxo(staging_reserve, test_night, c0, s0))],
      outputs: [
        ics_out(staging_ics, test_night, d0),
        reserve_utxo(staging_reserve, test_night, c0 - d0, s1),
      ],
      reference_inputs: [
        two_stage_main(old_logic),
        input(
          91,
          Output {
            ..params_out(params),
            value: from_lovelace(2_000_000) |> add(logic_hash, "", 1),
          },
        ),
      ],
    },
    Release,
  )
}

/// The real staging params NFT plus a junk token.
test d13_release_staging_params_foreign_token() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [input(1, reserve_utxo(staging_reserve, test_night, c0, s0))],
      outputs: [
        ics_out(staging_ics, test_night, d0),
        reserve_utxo(staging_reserve, test_night, c0 - d0, s1),
      ],
      reference_inputs: [
        two_stage_main(old_logic),
        input(
          91,
          Output {
            ..params_out(params),
            value: params_out(params).value |> add(other_hash, "", 1),
          },
        ),
      ],
    },
    Release,
  )
}

/// The params UTxO spent instead of read by reference.
test d13_release_staging_params_spent() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [
        input(1, reserve_utxo(staging_reserve, test_night, c0, s0)),
        params_ref(),
      ],
      outputs: [
        ics_out(staging_ics, test_night, d0),
        reserve_utxo(staging_reserve, test_night, c0 - d0, s1),
      ],
      reference_inputs: [two_stage_main(old_logic)],
    },
    Release,
  )
}

test d13_release_without_two_stage_main() fail {
  withdraw(Transaction { ..release_tx(), reference_inputs: [] }, Release)
}

test d13_release_from_deploy_datum() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [input(1, reserve_utxo(reserve, night, c0, deploy_datum))],
    },
    Release,
  )
}

/// Release refuses a stray NIGHT input at the forever address alongside the
/// Reserve UTxO.
test d13_release_extra_night_input() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [
        input(1, reserve_utxo(reserve, night, c0, s0)),
        input(2, night_only(reserve, night, 1)),
      ],
    },
    Release,
  )
}

/// Release refuses an NFT-only input (no NIGHT) even when an unmarked NIGHT
/// UTxO is present.
test d13_release_split_inputs() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [
        input(1, state_only(reserve, s0)),
        input(2, night_only(reserve, night, c0)),
      ],
    },
    Release,
  )
}

test d13_release_extra_forever_output() fail {
  release_outputs(
    [
      ics_out(ics, night, d0),
      reserve_utxo(reserve, night, c0 - d0, s1),
      night_only(reserve, night, 0),
    ],
  )
}

test d13_release_nft_leaves() fail {
  release_with(
    wallet(reserve_utxo(reserve, night, c0 - d0, s1).value),
    ics_out(ics, night, d0),
  )
}

test d13_release_two_state_inputs() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [
        input(1, reserve_utxo(reserve, night, c0, s0)),
        input(2, reserve_utxo(reserve, night, c0, s0)),
      ],
    },
    Release,
  )
}

test d13_release_two_state_outputs() fail {
  release_outputs(
    [
      ics_out(ics, night, d0),
      reserve_utxo(reserve, night, c0 - d0, s1),
      state_only(reserve, s1),
    ],
  )
}

// Rule 1
test d13_rule1_paused() fail {
  release_from(ReserveRewardState { ..s0, paused: True }, c0, d0)
}

/// A paused state cannot release by writing itself unpaused.
test d13_rule1_paused_release_unpauses() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [
        input(
          1,
          reserve_utxo(
            reserve,
            night,
            c0,
            ReserveRewardState { ..s0, paused: True },
          ),
        ),
      ],
    },
    Release,
  )
}

// Rule 2
test d13_rule2_curve_exhausted() fail {
  release_from(ReserveRewardState { ..s1, curve_remaining_star: 0 }, 5, 0)
}

// Rule 3
test d13_rule3_one_ms_early() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      validity_range: interval.between(t1 - 1, t1 - 1 + window),
    },
    Release,
  )
}

test d13_rule3_window_too_wide() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      validity_range: interval.between(t1, t1 + window + 1),
    },
    Release,
  )
}

test d13_rule3_without_upper_bound() fail {
  withdraw(
    Transaction { ..release_tx(), validity_range: interval.after(t1) },
    Release,
  )
}

test d13_rule3_without_lower_bound() fail {
  withdraw(
    Transaction { ..release_tx(), validity_range: interval.before(t1 + window) },
    Release,
  )
}

// Rule 4
test d13_rule4_delta_too_large() fail {
  release_from(s0, c0, d0 + 1)
}

test d13_rule4_delta_too_small() fail {
  release_from(s0, c0, d0 - 1)
}

// Rule 5
test d13_rule5_reserve_loses_too_much() fail {
  release_with(
    reserve_utxo(reserve, night, c0 - d0 - 1, s1),
    ics_out(ics, night, d0),
  )
}

test d13_rule5_ics_short() fail {
  release_with(
    reserve_utxo(reserve, night, c0 - d0, s1),
    ics_out(ics, night, d0 - 1),
  )
}

test d13_rule5_ics_foreign_token() fail {
  release_with(
    reserve_utxo(reserve, night, c0 - d0, s1),
    Output {
      ..ics_out(ics, night, d0),
      value: ics_out(ics, night, d0).value |> add(other_hash, "", 1),
    },
  )
}

test d13_rule5_ics_staked() fail {
  release_with(
    reserve_utxo(reserve, night, c0 - d0, s1),
    Output { ..ics_out(ics, night, d0), address: staked(ics) },
  )
}

/// The ICS output carries no reference script, as the Reserve output.
test d13_rule5_ics_reference_script() fail {
  release_with(
    reserve_utxo(reserve, night, c0 - d0, s1),
    Output { ..ics_out(ics, night, d0), reference_script: Some(other_hash) },
  )
}

test d13_rule5_ics_without_inline_datum() fail {
  release_with(
    reserve_utxo(reserve, night, c0 - d0, s1),
    Output { ..ics_out(ics, night, d0), datum: NoDatum },
  )
}

test d13_rule5_two_ics_outputs() fail {
  release_outputs(
    [
      ics_out(ics, night, d0),
      reserve_utxo(reserve, night, c0 - d0, s1),
      ics_out(ics, night, 0),
    ],
  )
}

test d13_rule5_spends_ics() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [
        input(1, reserve_utxo(reserve, night, c0, s0)),
        input(2, ics_out(ics, night, 0)),
      ],
    },
    Release,
  )
}

/// The submitter spends an ICS UTxO of delta NIGHT, recreates it, and takes the
/// reserve's delta: the ICS gains nothing.
test d13_rule5_recreates_ics_utxo() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [
        input(1, reserve_utxo(reserve, night, c0, s0)),
        input(2, ics_out(ics, night, d0)),
      ],
      outputs: [
        ics_out(ics, night, d0),
        reserve_utxo(reserve, night, c0 - d0, s1),
        wallet(from_lovelace(2_000_000) |> add(night, config.cnight_name, d0)),
      ],
    },
    Release,
  )
}

// Rule 6
test d13_rule6_curve_not_reduced() fail {
  release_with(
    reserve_utxo(
      reserve,
      night,
      c0 - d0,
      ReserveRewardState { ..s1, curve_remaining_star: c0 },
    ),
    ics_out(ics, night, d0),
  )
}

test d13_rule6_cumulative_not_raised() fail {
  release_with(
    reserve_utxo(
      reserve,
      night,
      c0 - d0,
      ReserveRewardState { ..s1, cumulative_released_star: 0 },
    ),
    ics_out(ics, night, d0),
  )
}

test d13_rule6_next_not_advanced() fail {
  release_with(
    reserve_utxo(
      reserve,
      night,
      c0 - d0,
      ReserveRewardState {
        ..s1,
        next_interval_start_ms: config.release_anchor_posix_ms,
      },
    ),
    ics_out(ics, night, d0),
  )
}

test d13_rule6_pauses_itself() fail {
  release_with(
    reserve_utxo(
      reserve,
      night,
      c0 - d0,
      ReserveRewardState { ..s1, paused: True },
    ),
    ics_out(ics, night, d0),
  )
}

// Rule 7
fn release_reserve_in(value: Value) -> Bool {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [
        input(1, Output { ..reserve_utxo(reserve, night, c0, s0), value }),
      ],
    },
    Release,
  )
}

/// Junk in the Reserve input, with a policy that sorts before NIGHT's.
test d13_rule7_input_early_junk() fail {
  release_reserve_in(
    reserve_utxo(reserve, night, c0, s0).value |> add(other_hash, "", 1),
  )
}

/// Junk in the Reserve input, with a policy that sorts after the forever NFT.
test d13_rule7_input_late_junk() fail {
  release_reserve_in(
    reserve_utxo(reserve, night, c0, s0).value
      |> add(#"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff", "", 1),
  )
}

/// A second asset name under the NIGHT policy.
test d13_rule7_input_second_name() fail {
  release_reserve_in(
    reserve_utxo(reserve, night, c0, s0).value |> add(night, "other", 1),
  )
}

/// The Reserve input has NIGHT but not the forever NFT.
test d13_rule7_input_without_nft() fail {
  release_reserve_in(
    from_lovelace(merged_ada) |> add(night, config.cnight_name, c0),
  )
}

test d13_rule7_input_wrong_policy() fail {
  release_reserve_in(
    from_lovelace(merged_ada)
      |> add(reserve, "", 1)
      |> add(test_night, config.cnight_name, c0),
  )
}

test d13_rule7_input_wrong_name() fail {
  release_reserve_in(
    from_lovelace(merged_ada)
      |> add(reserve, "", 1)
      |> add(night, "other", c0),
  )
}

test d13_rule7_test_night_on_main() fail {
  withdraw(
    Transaction {
      ..release_tx(),
      inputs: [input(1, reserve_utxo(reserve, test_night, c0, s0))],
      outputs: [
        ics_out(ics, test_night, d0),
        reserve_utxo(reserve, test_night, c0 - d0, s1),
      ],
    },
    Release,
  )
}

// Rule 8
test d13_rule8_state_output_staked() fail {
  release_with(
    Output {
      ..reserve_utxo(reserve, night, c0 - d0, s1),
      address: staked(reserve),
    },
    ics_out(ics, night, d0),
  )
}

test d13_rule8_state_ada_taken() fail {
  let out = reserve_utxo(reserve, night, c0 - d0, s1)
  release_with(
    Output { ..out, value: out.value |> add("", "", -1) },
    ics_out(ics, night, d0),
  )
}

test d13_rule8_state_output_foreign_token() fail {
  let out = reserve_utxo(reserve, night, c0 - d0, s1)
  release_with(
    Output { ..out, value: out.value |> add(other_hash, "", 1) },
    ics_out(ics, night, d0),
  )
}

test d13_rule8_state_output_reference_script() fail {
  release_with(
    Output {
      ..reserve_utxo(reserve, night, c0 - d0, s1),
      reference_script: Some(other_hash),
    },
    ics_out(ics, night, d0),
  )
}

/// The forever NFT goes to a wallet, and a NIGHT-only output with the state
/// datum takes its place.
test d13_release_state_output_to_wallet() fail {
  release_outputs(
    [
      ics_out(ics, night, d0),
      Output {
        ..reserve_utxo(reserve, night, c0 - d0, s1),
        value: from_lovelace(merged_ada)
          |> add(night, config.cnight_name, c0 - d0),
      },
      Output { ..state_only(reserve, s1), address: at(other_hash) },
    ],
  )
}

// -----------------------------------------------------------------------------
// Diagrams 14 and 15: Pause and Unpause
// -----------------------------------------------------------------------------

fn pause_tx(before: Bool, after: Bool) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(
        1,
        reserve_utxo(
          reserve,
          night,
          c0 - d0,
          ReserveRewardState { ..s1, paused: before },
        ),
      ),
    ],
    outputs: [
      reserve_utxo(
        reserve,
        night,
        c0 - d0,
        ReserveRewardState { ..s1, paused: after },
      ),
    ],
    reference_inputs: [two_stage_main(logic_hash)],
    withdrawals: [Pair(Script(auth_hash), 0)],
  }
}

test d14_pause_ok() {
  withdraw(pause_tx(False, True), Pause)
}

/// Pause and Unpause also work after the curve empties the Reserve (0 NIGHT,
/// forever NFT alone).
test d14_pause_exhausted_no_night_ok() {
  let exhausted = ReserveRewardState { ..s1, curve_remaining_star: 0 }
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      inputs: [
        input(
          1,
          reserve_utxo(
            reserve,
            night,
            0,
            ReserveRewardState { ..exhausted, paused: False },
          ),
        ),
      ],
      outputs: [
        reserve_utxo(
          reserve,
          night,
          0,
          ReserveRewardState { ..exhausted, paused: True },
        ),
      ],
    },
    Pause,
  )
}

test d15_unpause_exhausted_no_night_ok() {
  let exhausted = ReserveRewardState { ..s1, curve_remaining_star: 0 }
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      inputs: [
        input(
          1,
          reserve_utxo(
            reserve,
            night,
            0,
            ReserveRewardState { ..exhausted, paused: True },
          ),
        ),
      ],
      outputs: [
        reserve_utxo(
          reserve,
          night,
          0,
          ReserveRewardState { ..exhausted, paused: False },
        ),
      ],
    },
    Unpause,
  )
}

/// A Pause on the staging track, under the staging track's governance.
fn pause_staging_tx(main: Input) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(
        1,
        reserve_utxo(
          staging_reserve,
          test_night,
          c0 - d0,
          ReserveRewardState { ..s1, paused: False },
        ),
      ),
    ],
    outputs: [
      reserve_utxo(
        staging_reserve,
        test_night,
        c0 - d0,
        ReserveRewardState { ..s1, paused: True },
      ),
    ],
    reference_inputs: [main, two_stage_staging(logic_hash, ""), params_ref()],
    withdrawals: [Pair(Script(staging_auth_hash), 0)],
  }
}

test d14_pause_staging_ok() {
  withdraw(pause_staging_tx(two_stage_main(old_logic)), Pause)
}

test d14_pause_staging_with_main_auth() fail {
  withdraw(
    Transaction {
      ..pause_staging_tx(two_stage_main(old_logic)),
      withdrawals: [Pair(Script(auth_hash), 0)],
    },
    Pause,
  )
}

/// The main track is frozen (its mitigation_auth cannot be withdrawn); the staging
/// track's governance still pauses the staging track.
test d14_pause_staging_while_main_frozen_ok() {
  withdraw(
    pause_staging_tx(
      input(
        90,
        Output(
          at(config.reserve_two_stage_hash),
          from_lovelace(2_000_000)
            |> add(config.reserve_two_stage_hash, "main", 1),
          InlineDatum(UpgradeState(old_logic, "", auth_hash, other_hash, 0, 0)),
          None,
        ),
      ),
    ),
    Pause,
  )
}

/// On the main track the main governance pauses; the staging one does not.
test d14_pause_main_with_staging_auth() fail {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      withdrawals: [Pair(Script(staging_auth_hash), 0)],
    },
    Pause,
  )
}

test d14_pause_state_output_reference_script() fail {
  let tx = pause_tx(False, True)
  expect [state_out] = tx.outputs
  withdraw(
    Transaction {
      ..tx,
      outputs: [Output { ..state_out, reference_script: Some(other_hash) }],
    },
    Pause,
  )
}

/// Diagram 14: the Reserve output comes first.
test d14_pause_state_not_first() fail {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      outputs: [
        wallet(from_lovelace(2_000_000)),
        reserve_utxo(
          reserve,
          night,
          c0 - d0,
          ReserveRewardState { ..s1, paused: True },
        ),
      ],
    },
    Pause,
  )
}

test d14_pause_ada_taken() fail {
  let tx = pause_tx(False, True)
  expect [state_out] = tx.outputs
  withdraw(
    Transaction {
      ..tx,
      outputs: [
        Output { ..state_out, value: state_out.value |> add("", "", -1) },
      ],
    },
    Pause,
  )
}

/// Pause cannot reduce the Reserve's NIGHT.
test d14_pause_loses_night() fail {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      outputs: [
        reserve_utxo(
          reserve,
          night,
          c0 - d0 - 1,
          ReserveRewardState { ..s1, paused: True },
        ),
      ],
    },
    Pause,
  )
}

// -----------------------------------------------------------------------------
// Each redeemer refuses the other redeemers' valid transactions
// -----------------------------------------------------------------------------

test init_redeemer_on_release_tx() fail {
  withdraw(release_tx(), Init)
}

test init_redeemer_on_pause_tx() fail {
  withdraw(pause_tx(False, True), Init)
}

test init_redeemer_on_unpause_tx() fail {
  withdraw(pause_tx(True, False), Init)
}

test release_redeemer_on_init_tx() fail {
  withdraw(init_main_tx(), Release)
}

test release_redeemer_on_pause_tx() fail {
  withdraw(pause_tx(False, True), Release)
}

test release_redeemer_on_unpause_tx() fail {
  withdraw(pause_tx(True, False), Release)
}

test pause_redeemer_on_init_tx() fail {
  withdraw(init_main_tx(), Pause)
}

test pause_redeemer_on_release_tx() fail {
  withdraw(release_tx(), Pause)
}

test pause_redeemer_on_unpause_tx() fail {
  withdraw(pause_tx(True, False), Pause)
}

test unpause_redeemer_on_init_tx() fail {
  withdraw(init_main_tx(), Unpause)
}

test unpause_redeemer_on_release_tx() fail {
  withdraw(release_tx(), Unpause)
}

test unpause_redeemer_on_pause_tx() fail {
  withdraw(pause_tx(False, True), Unpause)
}

test d15_unpause_ok() {
  withdraw(pause_tx(True, False), Unpause)
}

/// The Reserve input holds a junk token alongside the forever NFT and NIGHT.
test d14_pause_state_input_foreign_token() fail {
  let tx = pause_tx(False, True)
  expect [Input { output, .. }] = tx.inputs
  let bad = Output { ..output, value: output.value |> add(other_hash, "", 1) }
  withdraw(Transaction { ..tx, inputs: [input(1, bad)], outputs: [bad] }, Pause)
}

test d15_unpause_state_input_foreign_token() fail {
  let tx = pause_tx(True, False)
  expect [Input { output, .. }] = tx.inputs
  let bad = Output { ..output, value: output.value |> add(other_hash, "", 1) }
  withdraw(
    Transaction { ..tx, inputs: [input(1, bad)], outputs: [bad] },
    Unpause,
  )
}

test d15_unpause_state_output_foreign_token() fail {
  let tx = pause_tx(True, False)
  expect [out] = tx.outputs
  withdraw(
    Transaction {
      ..tx,
      outputs: [Output { ..out, value: out.value |> add(other_hash, "", 1) }],
    },
    Unpause,
  )
}

/// The reserve two-stage main UTxO with `mitigation_auth` set.
fn two_stage_main_mitigated() -> Input {
  input(
    90,
    Output(
      at(config.reserve_two_stage_hash),
      from_lovelace(2_000_000) |> add(config.reserve_two_stage_hash, "main", 1),
      InlineDatum(UpgradeState(logic_hash, "", auth_hash, other_hash, 0, 0)),
      None,
    ),
  )
}

/// Pause follows main's validate_running: once `mitigation_auth` is set, it
/// must withdraw too.
test d14_pause_with_mitigation_auth_ok() {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      reference_inputs: [two_stage_main_mitigated()],
      withdrawals: [Pair(Script(auth_hash), 0), Pair(Script(other_hash), 0)],
    },
    Pause,
  )
}

test d14_pause_without_mitigation_auth() fail {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      reference_inputs: [two_stage_main_mitigated()],
    },
    Pause,
  )
}

/// Release reads no auth: with `mitigation_auth` set (after the freeze,
/// always_fails) and no withdrawal but its own, it still passes.
test d13_release_after_freeze_ok() {
  withdraw(
    Transaction {
      ..release_tx(),
      reference_inputs: [two_stage_main_mitigated()],
    },
    Release,
  )
}

test d15_unpause_sets_paused() fail {
  withdraw(pause_tx(True, True), Unpause)
}

test d14_pause_without_auth() fail {
  withdraw(Transaction { ..pause_tx(False, True), withdrawals: [] }, Pause)
}

test d14_pause_with_other_withdrawal() fail {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      withdrawals: [Pair(Script(other_hash), 0)],
    },
    Pause,
  )
}

test d14_pause_from_deploy_datum() fail {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      inputs: [input(1, reserve_utxo(reserve, night, c0, deploy_datum))],
    },
    Pause,
  )
}

test d14_pause_rewrites_curve() fail {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      outputs: [
        reserve_utxo(
          reserve,
          night,
          c0 - d0,
          ReserveRewardState { ..s0, paused: True },
        ),
      ],
    },
    Pause,
  )
}

test d14_pause_takes_extra_night() fail {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      inputs: list.concat(
        pause_tx(False, True).inputs,
        [input(2, night_only(reserve, night, c0))],
      ),
      outputs: list.concat(
        pause_tx(False, True).outputs,
        [wallet(from_lovelace(night_ada) |> add(night, config.cnight_name, c0))],
      ),
    },
    Pause,
  )
}

test d14_pause_extra_forever_output() fail {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      outputs: list.concat(
        pause_tx(False, True).outputs,
        [night_only(reserve, night, 0)],
      ),
    },
    Pause,
  )
}

test d14_pause_state_output_foreign_token() fail {
  let tx = pause_tx(False, True)
  expect [out] = tx.outputs
  withdraw(
    Transaction {
      ..tx,
      outputs: [Output { ..out, value: out.value |> add(other_hash, "", 1) }],
    },
    Pause,
  )
}

test d14_pause_state_output_to_wallet() fail {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      outputs: [
        Output {
          ..reserve_utxo(
            reserve,
            night,
            c0 - d0,
            ReserveRewardState { ..s1, paused: True },
          ),
          value: from_lovelace(merged_ada)
            |> add(night, config.cnight_name, c0 - d0),
        },
        Output {
          ..state_only(reserve, ReserveRewardState { ..s1, paused: True }),
          address: at(other_hash),
        },
      ],
    },
    Pause,
  )
}

// -----------------------------------------------------------------------------
// Unpause: the same one-off failures as Pause
// -----------------------------------------------------------------------------

/// Diagram 15: the Reserve output comes first.
test d15_unpause_state_not_first() fail {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      outputs: [
        wallet(from_lovelace(2_000_000)),
        reserve_utxo(
          reserve,
          night,
          c0 - d0,
          ReserveRewardState { ..s1, paused: False },
        ),
      ],
    },
    Unpause,
  )
}

test d15_unpause_with_mitigation_auth_ok() {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      reference_inputs: [two_stage_main_mitigated()],
      withdrawals: [Pair(Script(auth_hash), 0), Pair(Script(other_hash), 0)],
    },
    Unpause,
  )
}

test d15_unpause_without_mitigation_auth() fail {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      reference_inputs: [two_stage_main_mitigated()],
    },
    Unpause,
  )
}

test d15_unpause_without_auth() fail {
  withdraw(Transaction { ..pause_tx(True, False), withdrawals: [] }, Unpause)
}

test d15_unpause_with_other_withdrawal() fail {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      withdrawals: [Pair(Script(other_hash), 0)],
    },
    Unpause,
  )
}

test d15_unpause_from_deploy_datum() fail {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      inputs: [input(1, reserve_utxo(reserve, night, c0, deploy_datum))],
    },
    Unpause,
  )
}

test d15_unpause_rewrites_curve() fail {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      outputs: [
        reserve_utxo(
          reserve,
          night,
          c0 - d0,
          ReserveRewardState { ..s0, paused: False },
        ),
      ],
    },
    Unpause,
  )
}

test d15_unpause_loses_night() fail {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      outputs: [
        reserve_utxo(
          reserve,
          night,
          c0 - d0 - 1,
          ReserveRewardState { ..s1, paused: False },
        ),
      ],
    },
    Unpause,
  )
}

test d15_unpause_takes_extra_night() fail {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      inputs: list.concat(
        pause_tx(True, False).inputs,
        [input(2, night_only(reserve, night, c0))],
      ),
      outputs: list.concat(
        pause_tx(True, False).outputs,
        [wallet(from_lovelace(night_ada) |> add(night, config.cnight_name, c0))],
      ),
    },
    Unpause,
  )
}

test d15_unpause_extra_forever_output() fail {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      outputs: list.concat(
        pause_tx(True, False).outputs,
        [night_only(reserve, night, 0)],
      ),
    },
    Unpause,
  )
}

test d15_unpause_state_output_to_wallet() fail {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      outputs: [
        Output {
          ..reserve_utxo(
            reserve,
            night,
            c0 - d0,
            ReserveRewardState { ..s1, paused: False },
          ),
          value: from_lovelace(merged_ada)
            |> add(night, config.cnight_name, c0 - d0),
        },
        Output {
          ..state_only(reserve, ReserveRewardState { ..s1, paused: False }),
          address: at(other_hash),
        },
      ],
    },
    Unpause,
  )
}

// -----------------------------------------------------------------------------
// Each selector picks its own candidate, not the first: a decoy sorts first
// -----------------------------------------------------------------------------

/// A reference input that sorts first, holding an UpgradeState that names
/// the attacker as auth; only the attacker withdraws.
fn decoy_main() -> Input {
  input(
    80,
    Output(
      at(other_hash),
      from_lovelace(2_000_000) |> add(other_hash, "main", 1),
      InlineDatum(UpgradeState(logic_hash, "", other_hash, "", 0, 0)),
      None,
    ),
  )
}

test d14_pause_decoy_main_first() fail {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      reference_inputs: [decoy_main(), two_stage_main(logic_hash)],
      withdrawals: [Pair(Script(other_hash), 0)],
    },
    Pause,
  )
}

test d15_unpause_decoy_main_first() fail {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      reference_inputs: [decoy_main(), two_stage_main(logic_hash)],
      withdrawals: [Pair(Script(other_hash), 0)],
    },
    Unpause,
  )
}

// -----------------------------------------------------------------------------
// The ICS rule is Release's only (user decision): Init, Pause and Unpause
// accept an ICS input or output; Release refuses them (d13_rule5_spends_ics,
// d13_rule5_two_ics_outputs)
// -----------------------------------------------------------------------------

fn ics_utxo() -> Input {
  input(60, ics_out(ics, night, 5))
}

test d12a_init_with_ics_input_ok() {
  withdraw(
    Transaction {
      ..init_main_tx(),
      inputs: list.concat(init_main_tx().inputs, [ics_utxo()]),
    },
    Init,
  )
}

test d12a_init_with_ics_output_ok() {
  withdraw(
    Transaction {
      ..init_main_tx(),
      outputs: list.concat(init_main_tx().outputs, [ics_out(ics, night, 5)]),
    },
    Init,
  )
}

test d14_pause_with_ics_input_ok() {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      inputs: list.concat(pause_tx(False, True).inputs, [ics_utxo()]),
    },
    Pause,
  )
}

test d14_pause_with_ics_output_ok() {
  withdraw(
    Transaction {
      ..pause_tx(False, True),
      outputs: list.concat(
        pause_tx(False, True).outputs,
        [ics_out(ics, night, 5)],
      ),
    },
    Pause,
  )
}

test d15_unpause_with_ics_input_ok() {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      inputs: list.concat(pause_tx(True, False).inputs, [ics_utxo()]),
    },
    Unpause,
  )
}

test d15_unpause_with_ics_output_ok() {
  withdraw(
    Transaction {
      ..pause_tx(True, False),
      outputs: list.concat(
        pause_tx(True, False).outputs,
        [ics_out(ics, night, 5)],
      ),
    },
    Unpause,
  )
}
