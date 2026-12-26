// Reserve logic v2 transactions: the Cardano Reserve Release of PR 406
// (midnight-improvement-proposals) as change pmlmqpwo builds it, with the
// 11-12 decisions: no Merge, no Start, the staging NFT read by reference.
// `just tx-diagrams` renders one SVG per entry of `txs` into svg/.
#import "tx.typ": *

#set page(width: 102em, height: auto, margin: 1.5em, fill: white)
#set text(size: 10pt)
#let note = note.with(width: 96em)
#let vanilla_transaction = vanilla_transaction.with(inputWidth: 23em)

#let state_only_in(datum, forever: "reserve_forever") = (
  name: "Reserve state",
  address: [#raw(forever), no stake part],
  redeemer: [`0`, unread],
  value: (ada: [`f`], (forever + " token"): "1"),
  datum: datum,
)

#let reserve_in(datum, forever: "reserve_forever", night: "NIGHT", ada: [`a`], qty: [`n`, none if 0]) = (
  name: "Reserve",
  address: [#raw(forever), no stake part],
  redeemer: [`0`, unread],
  value: (ada: ada, (forever + " token"): "1", (night): qty),
  datum: datum,
)

#let reserve_out(datum, forever: "reserve_forever", night: "NIGHT", ada: [$>=$ `a`], qty: [`n`, none if 0]) = (
  name: "Reserve",
  address: [#raw(forever), no stake part],
  value: (ada: ada, (forever + " token"): "1", (night): qty),
  datum: datum,
  reference_script: "none",
)

#let state(c: [`c`], q: [`q`], s: [`s`], paused: [`p`]) = (
  "ReserveRewardState (inline)": "",
  "curve_remaining_star": c,
  "cumulative_released_star": q,
  "next_interval_start_ms": s,
  "paused": paused,
)

#let main_ref = (
  name: "Two-stage main",
  address: [`reserve_two_stage`],
  reference: true,
  value: (ada: "any", "reserve_two_stage \"main\"": "1"),
  datum: (
    "UpgradeState (inline)": "",
    "logic": [`reserve_logic_v2`],
    "mitigation_logic": [`ml` (`#""` today)],
    "auth": [`main_gov_auth`],
    "mitigation_auth": [`ma` (`#""` until freeze)],
  ),
)

#let gov_refs(threshold) = (
  (
    name: "Gov threshold",
    address: raw(threshold),
    reference: true,
    value: (ada: "any", (threshold + " token"): "1"),
    datum: ("MultisigThreshold (inline)": ""),
  ),
  (
    name: "Technical Authority",
    address: [`technical_authority_forever`],
    reference: true,
    value: (ada: "any", "technical_authority_forever token": "1"),
    datum: ("Versioned<Multisig> (inline)": ""),
  ),
  (
    name: "Council",
    address: [`council_forever`],
    reference: true,
    value: (ada: "any", "council_forever token": "1"),
    datum: ("Versioned<Multisig> (inline)": ""),
  ),
)

#let funding = (name: "Funding", address: "any wallet", value: (ada: "fee"))
#let change = (name: "Change", address: "any wallet", value: (ada: "rest"))
#let mitigation = [`ml`: 0, if `ml` $!=$ `#""`]

#let gov_mint = (
  "TA native script \"tech-auth-witness\"": (qty: 1, variables: (:)),
  "council native script \"council-auth-witness\"": (qty: 1, variables: (:)),
)
#let gov_signatures = ([Technical Authority keys, to the threshold], [Council keys, to the threshold])
#let gov_change = (
  name: "Change",
  address: "any wallet",
  value: (ada: "rest", "tech-auth-witness": "1", "council-auth-witness": "1"),
)

#let upgrade_state(name, token, redeemer: none, reference: false, datum) = (
  name: name,
  address: [`reserve_two_stage`],
  ..if redeemer != none { (redeemer: redeemer) },
  reference: reference,
  value: (ada: "any", ("reserve_two_stage \"" + token + "\""): "1"),
  datum: datum,
)

#let upgrade_datum(
  logic: [`l`],
  mitigation_logic: [`ml`],
  auth: [`a`],
  mitigation_auth: [`ma`],
  round: [`r`],
  logic_round: [`lr`],
) = (
  "UpgradeState (inline)": "",
  "logic": logic,
  "mitigation_logic": mitigation_logic,
  "auth": auth,
  "mitigation_auth": mitigation_auth,
  "round": round,
  "logic_round": logic_round,
)

#let council_main_ref = (
  name: "Council main",
  address: [`council_two_stage`],
  reference: true,
  value: (ada: "any", "council_two_stage \"main\"": "1"),
  datum: ("UpgradeState (inline)": "", "auth": [`main_gov_auth`]),
)

#let stage_tx(title, field, new_hash, staging_after, notes) = vanilla_transaction(
  title,
  inputs: (
    upgrade_state(
      "Staging",
      "staging",
      redeemer: [`Staging`],
      upgrade_datum(
        logic: [`ls`],
        mitigation_logic: [`mls`],
        auth: [`staging_gov_auth`],
        mitigation_auth: [`sma`],
        round: [`rs`],
        logic_round: [`lrs`],
      ),
    ),
    funding,
    upgrade_state("Main (m)", "main", reference: true, upgrade_datum(auth: [`main_gov_auth`])),
    ..gov_refs("staging_gov_threshold"),
    council_main_ref,
  ),
  outputs: (
    upgrade_state("Staging", "staging", staging_after),
    gov_change,
  ),
  mint: gov_mint,
  withdraws: (
    [`staging_gov_auth`: 0, redeemer unread],
    [`sma`: 0, if set and the field is not `MitigationAuth`],
  ),
  signatures: gov_signatures,
  notes: note[
    Redeemer: `TwoStageRedeemer [`#field`, Staging(m, `#new_hash`)]`, where
    `m` is the main UTxO's output reference. \ #notes \ #unordered
  ],
)

#let promote_tx(title, field, main_before, main_after, staging, notes) = vanilla_transaction(
  title,
  inputs: (
    upgrade_state("Main", "main", redeemer: [`Main`], main_before),
    funding,
    upgrade_state("Staging (st)", "staging", reference: true, staging),
    ..gov_refs("main_gov_threshold"),
  ),
  outputs: (
    upgrade_state("Main", "main", main_after),
    gov_change,
  ),
  mint: gov_mint,
  withdraws: ([`main_gov_auth`: 0, redeemer unread], [`ma`: 0, if `ma` $!=$ `#""`]),
  signatures: gov_signatures,
  notes: note[
    Redeemer: `TwoStageRedeemer [`#field`, Main(st)]`, where `st` is the
    staging UTxO's output reference. \ #notes \ #unordered
  ],
)

#let pause_tx(title, action, after) = vanilla_transaction(
  title,
  inputs: (reserve_in(state()), funding, main_ref, ..gov_refs("main_gov_threshold")),
  outputs: (reserve_out(state(paused: after)), gov_change),
  mint: gov_mint,
  withdraws: (
    [`reserve_logic_v2`: 0, #action],
    mitigation,
    [`main_gov_auth`: 0, redeemer unread],
    [`ma`: 0, if `ma` $!=$ `#""`],
  ),
  signatures: gov_signatures,
  notes: note[
    PR 406, Pause, upgrade, and freeze. Only `paused` changes; the Reserve
    UTxO's tokens (forever NFT and NIGHT) stay identical and no reserve NIGHT
    moves. The pause authority is the governance of reserve_logic_v2's track
    (user decision, 12-09): on the main track, drawn here, the reserve
    two-stage main state's `auth`, today main_gov_auth, with its
    `mitigation_auth` once that is set; on the staging track, the two-stage
    staging state's `auth`, staging_gov_auth, with its `mitigation_auth`, read
    from the staging UTxO among the reference inputs. Each runs through main's
    `validate_running`. A main_gov_auth withdrawal needs both native-script
    mints, as every governance change does. \
    Output order (user decision, 11-17): the contract checks that the Reserve
    output is outputs[0]; no later output may sit at reserve_forever. \
    Inputs and reference inputs appear in no particular order.
  ],
)

/// The pre-Init reserve NIGHT UTxO that Init spends and merges into the
/// forever-NFT UTxO: ADA and at least `release_initial_reserve_star` of NIGHT.
#let night_in(forever, night) = (
  name: "Reserve NIGHT",
  address: [#raw(forever), no stake part],
  redeemer: [`0`, unread],
  value: (ada: [`a`], (night): [`n` ($>=$ \ #h(3.2em) `release_initial_reserve_star`)]),
)

#let init_out = state(
  c: [`release_initial_reserve_star`],
  q: [0],
  s: [`release_anchor_posix_ms`],
  paused: [`False`],
)

#let init_checks = [
  Init checks: the pre-Init state input at the forever address holds ADA and
  the forever NFT alone (no NIGHT, no foreign tokens), and the one other input
  at the forever address holds ADA and NIGHT `n` $>=$ `release_initial_reserve_star`
  and nothing else; the first output merges both into one Reserve UTxO at the
  forever address holding the forever NFT, the same NIGHT `n`, at least
  `f + a` ADA, no reference script and `initial_state()`, whose
  `curve_remaining_star` is `release_initial_reserve_star` from aiken.toml
  (PR 406's `initial_reward_reserve`, user decision, 12-09). The Reserve
  UTxO's NIGHT never falls below `curve_remaining_star`, since each Release
  takes `Δ` from both, and NIGHT beyond the compiled amount is never released.
  An input of the forever script under any other address fails the
  transaction. Init burns the track's one-shot init token (`"main"` on the
  main track, `"staging"` on the staging track) with mint redeemer
  `BurnInitToken`, so Init can run at most once on each track in any
  environment. Init does not read the state input's datum: it writes
  `initial_state()` whatever was there (user decision, 11-17). Release, Pause
  and Unpause refuse a state input whose datum is not a `ReserveRewardState`,
  such as the deploy datum. The governance of the track authorizes Init, as it
  does a Pause (user decision, 12-09): main_gov_auth with its
  `mitigation_auth` on the main track, staging_gov_auth with its
  `mitigation_auth` on the staging track.
]

#let txs = (
  (
    "10-register-credential",
    vanilla_transaction(
      "Register reserve_logic_v2's credential and mint the init tokens",
      inputs: (
        (
          name: "Seed UTxO",
          address: "any wallet (one-shot ref)",
          value: (ada: [`keyDeposit` + min UTxO + fee]),
        ),
      ),
      outputs: (
        (
          name: "Init tokens",
          address: "deploying wallet",
          value: (ada: "min UTxO", "reserve_logic_v2 \"main\"": "1", "reserve_logic_v2 \"staging\"": "1"),
        ),
        change,
      ),
      mint: (
        "reserve_logic_v2 \"main\" (MintInitTokens)": (qty: 1, variables: (:)),
        "reserve_logic_v2 \"staging\" (MintInitTokens)": (qty: 1, variables: (:)),
      ),
      certificates: ([`RegisterCredential(` \ `  Script(reserve_logic_v2),` \ `  keyDeposit)`, redeemer unread],),
      signatures: ([the seed UTxO's key],),
      notes: note[
        Anyone holding the seed UTxO may submit this transaction, once per
        network, before reserve_logic_v2 is staged. The seed UTxO is
        `reserve_logic_v2_init_one_shot_hash` \#
        `reserve_logic_v2_init_one_shot_index` (aiken.toml), the repo's
        one-shot pattern (user decision, 11-13). The mint purpose, with
        redeemer `MintInitTokens` (user decision, 11-17), accepts
        exactly +1 `"main"` and +1 `"staging"`, nothing else under the
        policy, and only when the transaction spends the seed UTxO; the mint
        does not depend on the certificate. Spending the seed UTxO is possible
        once, so each token is minted once. The publish purpose accepts the
        registration and refuses every other certificate; there is no spend
        purpose. Init burns `"main"` on the main track (diagram 12a) and
        `"staging"` on the staging track (diagram 12b). The deploying wallet
        keeps both tokens, drawn in one UTxO (user decision, 11-14); the
        contract checks nothing about where they go (user decision, 11-17). \
        Already registered: anyone can register a script credential first
        with Conway's legacy certificate, which states no deposit and runs no
        script, and the ledger then refuses a second registration. In that
        case the deploy leaves the certificate out and only spends the seed
        UTxO and mints the two tokens; nothing else changes.
      ],
    ),
  ),
  (
    "11-staging-params",
    vanilla_transaction(
      "Mint the staging-track params",
      inputs: (
        (
          name: "Seed UTxO",
          address: "any wallet (one-shot ref)",
          value: (ada: "min UTxO + fee"),
        ),
      ),
      outputs: (
        (
          name: "Staging params",
          address: [`reserve_staging_params`, no stake part],
          value: (ada: "min UTxO", "reserve_staging_params token": "1"),
          datum: (
            "ReserveStagingParams (inline)": "",
            "cnight_test_policy": [28 bytes],
            "forever_script_hash": [28 bytes],
            "destination_hash": [28 bytes],
          ),
        ),
        change,
      ),
      mint: ("reserve_staging_params token (unread)": (qty: 1, variables: (:))),
      signatures: ([the seed UTxO's key],),
      notes: note[
        Staging track only. reserve_staging_params, a new test-only contract
        (user decision, 11-14), mints its own NFT with the repo's one-shot
        pattern, as the forevers do (`input_linked_mint`): its mint purpose
        accepts exactly one token with the empty name, only when the
        transaction spends the seed UTxO
        `reserve_staging_params_one_shot_hash` \#
        `reserve_staging_params_one_shot_index` (aiken.toml), and only when
        the token goes, alone with ADA, to reserve_staging_params's own
        address with no stake part and an inline `ReserveStagingParams` of
        three 28-byte hashes (user decision, 11-16). The deployer must choose
        a `destination_hash` different from `forever_script_hash`; the
        contract does not check it. reserve_logic_v2 mints no params token. \
        Output order (user decision, 11-17): the contract checks that the
        params output is outputs[0]. \
        Staging-track transactions read the params from the reference input
        that holds this NFT; reserve_logic_v2 compiles in its policy,
        `reserve_staging_params_hash` (aiken.toml). \
        reserve_staging_params is spendable with a staging_gov_auth withdrawal
        (diagram 11b, user decision, 11-14); the contract exists only to test
        reserve_logic_v2 on the staging track with fake tokens.
      ],
    ),
  ),
  (
    "11b-retire-staging-params",
    vanilla_transaction(
      "Spend the staging params (reserve_staging_params)",
      inputs: (
        (
          name: "Staging params",
          address: [`reserve_staging_params`, no stake part],
          redeemer: [`Void`, unread],
          value: (ada: "min UTxO", "reserve_staging_params token": "1"),
          datum: ("ReserveStagingParams (inline)": ""),
        ),
        funding,
        ..gov_refs("staging_gov_threshold"),
        council_main_ref,
      ),
      outputs: (
        (
          name: "Token out",
          address: "any address",
          value: (ada: "any", "reserve_staging_params token": "1"),
        ),
        gov_change,
      ),
      mint: gov_mint,
      withdraws: ([`staging_gov_auth`: 0, redeemer unread],),
      signatures: gov_signatures,
      notes: note[
        reserve_staging_params, spend purpose: a spend passes only with a
        staging_gov_auth withdrawal, which needs the Technical Authority and
        Council native-script mints to the staging threshold, as diagram 16
        does. Nothing else is checked: the staging params serve tests only,
        and the seed UTxO allows no second params NFT (user decision,
        11-14). \
        #unordered
      ],
    ),
  ),
  (
    "12a-init-main",
    vanilla_transaction(
      "Init on the main track: merge forever NFT and NIGHT into one Reserve UTxO",
      inputs: (
        state_only_in(("any datum, unread": [deploy datum \ #h(2.4em) `Constr 0 [0, 0]`])),
        night_in("reserve_forever", "NIGHT"),
        (
          name: "Init token",
          address: "any wallet",
          value: (ada: "fee", "reserve_logic_v2 \"main\"": "1"),
        ),
        main_ref,
        ..gov_refs("main_gov_threshold"),
      ),
      outputs: (
        reserve_out(init_out, ada: [$>=$ `f + a`], qty: [`n`]),
        gov_change,
      ),
      mint: gov_mint + ("reserve_logic_v2 \"main\" (BurnInitToken)": (qty: -1, variables: (:))),
      withdraws: (
        [`reserve_logic_v2`: 0, `Init`],
        mitigation,
        [`main_gov_auth`: 0, redeemer unread],
        [`ma`: 0, if `ma` $!=$ `#""`],
      ),
      signatures: gov_signatures,
      notes: note[
        PR 406, Backwards Compatibility: the migrated state. Init is its own
        redeemer (user decision, 11-13). On the main track (the main `logic`
        is reserve_logic_v2) Init runs after the promote (diagram 17), merging
        the pre-Init forever-NFT UTxO and reserve NIGHT UTxO into one Reserve
        UTxO. \
        Output order (user decision, 11-17): the contract checks that the
        merged Reserve output is outputs[0]; no later output may sit at
        reserve_forever. \
        #init_checks \
        Before the promote (diagram 17), the current reserve_logic's Merge
        must gather the reserve's NIGHT into the one UTxO Init merges. \
        Inputs and reference inputs appear in no particular order.
      ],
    ),
  ),
  (
    "12b-init-staging",
    vanilla_transaction(
      "Init on the staging track",
      inputs: (
        state_only_in(("any datum, unread": [deploy datum \ #h(2.4em) `Constr 0 [0, 0]`]), forever: "reserve_staging_forever"),
        night_in("reserve_staging_forever", "test NIGHT"),
        (
          name: "Init token",
          address: "any wallet",
          value: (ada: "fee", "reserve_logic_v2 \"staging\"": "1"),
        ),
        upgrade_state("Two-stage main", "main", reference: true, ("UpgradeState (inline)": "", "logic": [`reserve_logic`, not v2])),
        upgrade_state(
          "Two-stage staging",
          "staging",
          reference: true,
          (
            "UpgradeState (inline)": "",
            "logic": [`reserve_logic_v2`],
            "mitigation_logic": [`sml`],
            "auth": [`staging_gov_auth`],
            "mitigation_auth": [`sma`],
          ),
        ),
        (
          name: "Staging params",
          address: [`reserve_staging_params`, no stake part],
          reference: true,
          value: (ada: "min UTxO", "reserve_staging_params token": "1"),
          datum: ("ReserveStagingParams (inline)": ""),
        ),
        ..gov_refs("staging_gov_threshold"),
        council_main_ref,
      ),
      outputs: (
        reserve_out(init_out, forever: "reserve_staging_forever", night: "test NIGHT", ada: [$>=$ `f + a`], qty: [`n`]),
        gov_change,
      ),
      mint: gov_mint + ("reserve_logic_v2 \"staging\" (BurnInitToken)": (qty: -1, variables: (:))),
      withdraws: (
        [`reserve_logic_v2`: 0, `Init`],
        [`sml`: 0, if `sml` $!=$ `#""`],
        [`staging_gov_auth`: 0, redeemer unread],
        [`sma`: 0, if `sma` $!=$ `#""`],
      ),
      signatures: gov_signatures,
      notes: note[
        The same Init code as diagram 12a (user decision, 11-13). On the
        staging track (reserve_logic_v2 is staged, not yet on main) Init
        merges reserve_staging_forever's NFT and test NIGHT UTxO into one
        Reserve UTxO. reserve_staging_forever needs the withdrawals of the
        two-stage staging state's `logic` and `mitigation_logic`; the staging
        params of diagram 11 name the forever script, the NIGHT policy and the
        destination. The main UpgradeState shown carries the old `logic`,
        which tells reserve_logic_v2 it runs on the staging track. \
        Output order (user decision, 11-17): the contract checks that the
        merged Reserve output is outputs[0]; no later output may sit at
        reserve_staging_forever. \
        #init_checks \
        Inputs and reference inputs appear in no particular order.
      ],
    ),
  ),
  (
    "13-release",
    vanilla_transaction(
      "Release one interval to the ICS",
      inputs: (
        reserve_in(state(c: [`c` > 0], paused: [`False`]), qty: [`n` $>=$ `Δ`]),
        (name: "Funding", address: "any wallet", value: (ada: "min UTxO + fee")),
        main_ref,
      ),
      outputs: (
        (
          name: "ICS",
          address: [`ics_forever`, no stake part],
          value: (ada: "min UTxO", "NIGHT": [`Δ`]),
          datum: ("inline": [any]),
          reference_script: "none",
        ),
        reserve_out(
          state(
            c: [`c − Δ`],
            q: [`q + Δ`],
            s: [`s + release_interval_ms`],
            paused: [`False`],
          ),
          qty: [`n − Δ`, none if 0],
        ),
        change,
      ),
      withdraws: ([`reserve_logic_v2`: 0, `Release`], mitigation),
      validRange: (
        lower: [`s + release_interval_ms`],
        upper: [`U` ($<=$ lower + `release_max_validity_window_ms`)],
      ),
      notes: note[
        PR 406, rules 1-8. Anyone may submit a release.
        `Δ = min(c, ⌈c × release_factor_n / release_factor_d⌉)`, with the constants from
        aiken.toml. The transaction spends the single merged Reserve UTxO at
        reserve_forever (user decision, 12-09): it holds only ADA, the forever
        NFT and NIGHT (`cnight_policy`, `cnight_name`), and returns it with `Δ`
        less NIGHT (the forever NFT alone once NIGHT reaches 0). Any other
        input of the forever script fails the transaction. The transaction
        spends no ICS UTxO, so the ICS gains exactly `Δ`. Neither output
        carries a reference script (user decisions, 11-21 and 12-09). \
        Output order (user decision, 11-17): the contract checks the first two
        outputs by position: the ICS output, then the Reserve output; change
        and any other outputs follow, and none of them may sit at the ICS or
        at reserve_forever. \
        Staging track: reserve_staging_forever replaces reserve_forever, and
        the two-stage staging UTxO and the staging params of diagram 11 join
        the reference inputs. The staging params name the NIGHT policy, the
        forever script and the destination. \
        open: the ICS output's datum; PR 406 leaves its encoding to
        activation. \
        Inputs and reference inputs appear in no particular order.
      ],
    ),
  ),
  ("14-pause", pause_tx("Pause releases", [`Pause`], [`True`])),
  ("15-unpause", pause_tx("Unpause releases", [`Unpause`], [`False`])),
  (
    "16-stage-logic",
    stage_tx(
      "Stage reserve_logic_v2",
      "Logic",
      "reserve_logic_v2",
      upgrade_datum(
        logic: [`reserve_logic_v2`],
        mitigation_logic: [`mls`],
        auth: [`staging_gov_auth`],
        mitigation_auth: [`sma`],
        round: [`rs`],
        logic_round: [`lrs + 1`],
      ),
      [
        Two-stage upgrade, stage. The new hash is 28 bytes. Only `logic` and
        `logic_round` change. The staging output must be the first output at
        reserve_two_stage and keep its token; no script checks its ADA.
        Either the staging `auth` (staging_gov_auth, plus `sma` when set)
        runs, or the main `auth` and `mitigation_auth` run (the recovery
        path). staging_gov_auth checks staging_gov_threshold, or
        main_gov_threshold when staging_gov_auth is the `auth` on the
        council two-stage main UTxO.
      ],
    ),
  ),
  (
    "17-promote-logic",
    promote_tx(
      "Promote reserve_logic_v2 to main",
      "Logic",
      upgrade_datum(logic: [`reserve_logic`], auth: [`main_gov_auth`]),
      upgrade_datum(logic: [`reserve_logic_v2`], auth: [`main_gov_auth`], logic_round: [`lrs + 1`]),
      ("logic": [`reserve_logic_v2`], "logic_round": [`lrs + 1`]),
      [
        Two-stage upgrade, promote. main_gov_auth (the main `auth`) and the
        main `mitigation_auth` (when set) run. `logic` and `logic_round`
        come from the staging UTxO; every other field stays. The main output
        must be the first output at reserve_two_stage. After this promote,
        every spend of the reserve forever needs a reserve_logic_v2
        withdrawal, so reserve_logic stops; diagram 12a comes next.
      ],
    ),
  ),
  (
    "18-stage-freeze",
    stage_tx(
      "Stage the freeze",
      "MitigationAuth",
      "always_fails",
      upgrade_datum(
        logic: [`ls`],
        mitigation_logic: [`mls`],
        auth: [`staging_gov_auth`],
        mitigation_auth: [`always_fails`],
        round: [`rs + 1`],
        logic_round: [`lrs`],
      ),
      [
        PR 406, Freeze: within 90 days of `release_anchor_posix_ms`, the
        two-stage `mitigation_auth` must become always_fails. This stage
        runs only while the main `mitigation_auth` is `#""`, and on the
        staging branch needs staging_gov_auth alone. Only `mitigation_auth`
        and `round` change.
      ],
    ),
  ),
  (
    "19-promote-freeze",
    promote_tx(
      "Promote the freeze",
      "MitigationAuth",
      upgrade_datum(logic: [`reserve_logic_v2`], auth: [`main_gov_auth`], mitigation_auth: [`#""`]),
      upgrade_datum(logic: [`reserve_logic_v2`], auth: [`main_gov_auth`], mitigation_auth: [`always_fails`], round: [`rs + 1`]),
      ("mitigation_auth": [`always_fails`], "round": [`rs + 1`]),
      [
        PR 406, Freeze. This promote runs only while the main
        `mitigation_auth` is `#""`, so main_gov_auth alone runs. Afterwards
        every promote needs an always_fails withdrawal and fails, so the
        main logic is fixed for good. Every stage fails too. The staging
        branch needs the staging `mitigation_auth`, always_fails since
        diagram 18; a `MitigationAuth` stage skips that check but needs the
        main `mitigation_auth` still `#""`. The main branch needs the main
        `mitigation_auth`, now always_fails. Pause and unpause (diagrams 14
        and 15) need the main `mitigation_auth` too, through
        `validate_running`, so after the freeze no one can pause the reserve:
        once tested, the reserve logic is permanent and independent of
        governance, and a rogue governance session cannot stop releases (user
        decision, 11-17).
      ],
    ),
  ),
)

#metadata(txs.map(t => t.at(0))) <txs>

#let only = sys.inputs.at("tx", default: none)
#for (name, body) in txs {
  if only == none or only == name {
    body
    pagebreak(weak: true)
  }
}
