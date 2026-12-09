use aiken/builtin
use aiken/collection/dict.{to_pairs}
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Address, Script}
use cardano/assets.{PolicyId, to_dict}
use cardano/certificate.{RegisterCredential}
use cardano/script_context.{Minting, Publishing, ScriptInfo, Withdrawing}
use cardano/transaction.{
  InlineDatum, NoDatum, Output, OutputReference, Redeemer, Transaction, Withdraw,
}
use config
use logic/types_v2.{
  BurnInitMintMark, Init, InitTokenAction, MintInitTokens, Pause, Release,
  ReserveAction, ReserveRewardState, ReserveStagingParams, Unpause,
}
use upgradable/two_stage_upgrade.{validate_running}
use utils.{foldr2, get_input_state_by_policy, must_find}
use utils_v2.{find_key, foldr}

/// The state Init writes: PR 406, Backwards Compatibility, with the compiled initial
/// reserve (user decision, 12-09).
pub fn initial_state() -> ReserveRewardState {
  ReserveRewardState {
    curve_remaining_star: config.release_initial_reserve_star,
    cumulative_released_star: 0,
    next_interval_start_ms: config.release_anchor_posix_ms,
    paused: False,
  }
}

/// reserve_logic_v2: PR 406's Cardano Reserve Release, diagrams 10 and 12–15
/// (docs/transactions/reserve.typ). Mint, withdraw and publish; no spend.
pub fn reserve_release(
  transaction: Transaction,
  redeemer: Redeemer,
  info: ScriptInfo,
  two_stage_hash: ScriptHash,
  main_forever_hash: ScriptHash,
  main_destination_hash: ScriptHash,
  staging_params_policy: PolicyId,
  init_one_shot_ref: OutputReference,
) -> Bool {
  let Transaction {
    inputs,
    reference_inputs,
    outputs,
    mint,
    withdrawals,
    redeemers,
    validity_range,
    ..
  } = transaction

  when info is {
    Minting(own_policy) -> {
      expect action: InitTokenAction = redeemer

      let Pair(_, own_tokens) =
        mint
          |> to_dict
          |> to_pairs
          |> must_find(fn(pair) { pair.1st == own_policy })

      when action is {
        // Diagram 10: each token is minted once, against the seed UTxO.
        MintInitTokens -> {
          expect _ =
            must_find(
              inputs,
              fn(input) { input.output_reference == init_one_shot_ref },
            )

          ( own_tokens |> to_pairs ) == [Pair("main", 1), Pair("staging", 1)]
        }

        // Diagram 12: the withdrawal's Init checks exactly what is burned and minted.
        BurnInitMintMark -> {
          expect Some(withdraw_redeemer) =
            find_key(redeemers, Withdraw(Script(own_policy)))

          withdraw_redeemer == as_data(Init)
        }
      }
    }

    Withdrawing(Script(own_hash)) -> {
      expect action: ReserveAction = redeemer

      // The reserve two-stage main UTxO, read once: its logic decides the track,
      // and on the main track its auth and mitigation_auth are the governance.
      let main_nft = as_data([Pair(two_stage_hash, [Pair("main", 1)])])

      expect InlineDatum(main_datum) =
        must_find(
          reference_inputs,
          fn(input) {
            let Output { address, value, .. } = input.output

            and {
              address.payment_credential == Script(two_stage_hash),
              {
                expect [_, ..nft] = value |> to_dict |> to_pairs

                as_data(nft) == main_nft
              },
            }
          },
        ).output.datum

      expect [main_logic,
        _,
        main_auth,
        main_mitigation_auth, ..] = main_datum |> builtin.un_list_data

      // Everything that depends on the track, decided once. The main track has the
      // compiled hashes and the governance of the two-stage main UTxO; the staging
      // track diagram 11's params and the governance of the two-stage staging UTxO.
      // Each track's Init burns its init token and mints its mark, which then sits
      // on that track's one reserve NIGHT UTxO. The governance, with its
      // mitigation_auth once that is set, authorizes an Init, a Pause or an Unpause
      // (user decision, 12-09), and is read only when one of them runs.
      let
        forever,
        night_policy,
        destination,
        mark,
        init_mint,
        track_authorized,
      <-
        fn(callback) {
          if builtin.un_b_data(main_logic) == own_hash {
            callback(
              main_forever_hash,
              config.cnight_policy,
              main_destination_hash,
              "mark_main",
              [Pair("main", -1), Pair("mark_main", 1)],
              fn() {
                validate_running(
                  builtin.un_b_data(main_auth),
                  builtin.un_b_data(main_mitigation_auth),
                  withdrawals,
                )
              },
            )
          } else {
            expect ReserveStagingParams {
              cnight_test_policy,
              forever_script_hash,
              destination_hash,
            } =
              get_input_state_by_policy(reference_inputs, staging_params_policy)

            callback(
              forever_script_hash,
              cnight_test_policy,
              destination_hash,
              "mark_staging",
              [Pair("mark_staging", 1), Pair("staging", -1)],
              fn() {
                let staging_nft =
                  as_data([Pair(two_stage_hash, [Pair("staging", 1)])])

                expect InlineDatum(staging_datum) =
                  must_find(
                    reference_inputs,
                    fn(input) {
                      let Output { address, value, .. } = input.output

                      and {
                        address.payment_credential == Script(two_stage_hash),
                        {
                          expect [_, ..nft] = value |> to_dict |> to_pairs

                          as_data(nft) == staging_nft
                        },
                      }
                    },
                  ).output.datum

                expect [_,
                  _,
                  staging_auth,
                  staging_mitigation_auth, ..] =
                  staging_datum |> builtin.un_list_data

                validate_running(
                  builtin.un_b_data(staging_auth),
                  builtin.un_b_data(staging_mitigation_auth),
                  withdrawals,
                )
              },
            )
          }
        }

      // The one reserve address, where Midnight observes the Reserve: the forever
      // script with no stake part, matched by equality (user decision, 12-09).
      let forever_cred = Script(forever)

      let forever_address = Address(forever_cred, None)

      let destination_cred = Script(destination)

      let own_tokens = find_key(mint |> to_dict |> to_pairs, own_hash)

      let forever_nft = as_data([Pair(forever, [Pair("", 1)])])

      // The reserve NIGHT UTxO's tokens once marked: `night` NIGHT, none after the
      // release that empties it, and the track's mark, in policy order.
      let marked_night =
        fn(night) {
          let mark_tokens = Pair(own_hash, [Pair(mark, 1)])

          let night_tokens =
            Pair(night_policy, [Pair(config.cnight_name, night)])

          if night == 0 {
            as_data([mark_tokens])
          } else if builtin.less_than_bytearray(night_policy, own_hash) {
            as_data([night_tokens, mark_tokens])
          } else {
            as_data([mark_tokens, night_tokens])
          }
        }

      // At the forever address the transaction spends the state (only ADA and
      // the forever NFT) and at most one reserve NIGHT UTxO; an input of the
      // forever script under any other address fails the transaction (RV1).
      // Release spends nothing at the destination: PR 406 rule 5's ICS gains
      // exactly release_delta (Release only, user decision, 11-17). Each value is
      // read once: the state's ADA, and the NIGHT input's ADA and tokens.
      let
        state,
        night_in,
      <-
        foldr2(
          inputs,
          None,
          None,
          fn(input, found, night, return) {
            let Output { address, value, .. } = input.output

            if address == forever_address {
              expect [Pair(_, ada_tokens), ..tokens] =
                value |> to_dict |> to_pairs

              expect [Pair(_, lovelace)] = to_pairs(ada_tokens)

              if as_data(tokens) == forever_nft {
                expect None = found

                return(Some((input.output, lovelace)), night)
              } else {
                expect None = night

                return(found, Some((lovelace, tokens)))
              }
            } else if address.payment_credential == forever_cred {
              fail
            } else if address.payment_credential == destination_cred {
              expect action != Release

              return(found, night)
            } else {
              return(found, night)
            }
          },
        )

      expect Some((state_in, state_in_lovelace)) = state

      // The state output by position: third in Release (diagram 13), first
      // otherwise (diagrams 12, 14 and 15). The reserve NIGHT output is second
      // in Init and Release.
      let state_out, rest <-
        fn(callback) {
          when action is {
            Release -> {
              expect [_, _, state_out, ..rest] = outputs

              callback(state_out, rest)
            }

            Init -> {
              expect [state_out, _, ..rest] = outputs

              callback(state_out, rest)
            }

            _ -> {
              expect [state_out, ..rest] = outputs

              callback(state_out, rest)
            }
          }
        }

      // Init and Release: the reserve NIGHT output holds `night` NIGHT and the
      // mark, at the forever address, with at least the input's ADA (rule 8) and
      // no datum (rule 5).
      let night_out_holds =
        fn(night_in_lovelace, night) {
          expect [_, night_out, ..] = outputs

          expect [Pair(_, night_out_ada), ..night_out_tokens] =
            night_out.value |> to_dict |> to_pairs

          expect [Pair(_, night_out_lovelace)] = night_out_ada |> to_pairs

          and {
            as_data(night_out_tokens) == marked_night(night),
            night_out.address == forever_address,
            night_out.reference_script == None,
            night_out_lovelace >= night_in_lovelace,
            night_out.datum == NoDatum,
          }
        }

      expect [Pair(_, state_out_ada), ..state_out_tokens] =
        state_out.value |> to_dict |> to_pairs

      expect [Pair(_, state_out_lovelace)] = state_out_ada |> to_pairs

      // Each output is drawn: none after them at the forever script, and in
      // Release none at the destination.
      expect _ =
        foldr(
          rest,
          Void,
          fn(output, done) {
            let Output { address, .. } = output

            expect address.payment_credential != forever_cred

            if address.payment_credential == destination_cred {
              expect action != Release

              done
            } else {
              done
            }
          },
        )

      and {
        as_data(state_out_tokens) == forever_nft,
        state_out.address == forever_address,
        state_out.reference_script == None,
        state_out_lovelace >= state_in_lovelace,
        when action is {
          // Init ignores the state input's datum. It runs once per track
          // because its init token is one-shot and Init burns it, and only under
          // its track's governance. It marks the reserve NIGHT UTxO it spends,
          // which holds ADA and at least the compiled initial reserve of NIGHT and
          // nothing else, so the NIGHT of the marked UTxO never falls below
          // curve_remaining_star: Release takes release_delta from both (user
          // decision, 12-09).
          Init -> {
            expect Some(minted) = own_tokens

            expect Some((
              night_in_lovelace,
              [Pair(night_in_policy, night_in_assets)],
            )) = night_in

            expect [Pair(night_in_name, night)] = night_in_assets |> to_pairs

            and {
              track_authorized(),
              ( minted |> to_pairs ) == init_mint,
              night_in_policy == night_policy,
              night_in_name == config.cnight_name,
              night >= config.release_initial_reserve_star,
              night_out_holds(night_in_lovelace, night),
              state_out.datum == InlineDatum(initial_state()),
            }
          }

          Release -> {
            expect InlineDatum(state_datum) = state_in.datum

            expect None = own_tokens

            // Rule 1
            expect ReserveRewardState {
              curve_remaining_star,
              cumulative_released_star,
              next_interval_start_ms,
              paused: False,
            } = state_datum

            // Diagram 13: the ICS output, the reserve NIGHT output and the
            // state output come first, in this order.
            expect [destination_out, ..] = outputs

            // Rule 7: the NIGHT input is the marked one, which holds only ADA, the
            // compiled NIGHT and the mark.
            expect Some((night_in_lovelace, night_in_tokens)) = night_in

            expect Some(night_in_assets) =
              find_key(night_in_tokens, night_policy)

            expect [Pair(_, night)] = night_in_assets |> to_pairs

            expect [_, ..destination_tokens] =
              destination_out.value |> to_dict |> to_pairs

            expect InlineDatum(_) = destination_out.datum

            expect Finite(lower) = validity_range.lower_bound.bound_type

            expect Finite(upper) = validity_range.upper_bound.bound_type

            // Rule 4. Plutus integers are unbounded, so no step overflows.
            let release_delta = {
              let ceiling =
                (
                  curve_remaining_star * config.release_factor_n + config.release_factor_d - 1
                ) / config.release_factor_d

              if ceiling < curve_remaining_star {
                ceiling
              } else {
                curve_remaining_star
              }
            }

            and {
              // Rule 7
              as_data(night_in_tokens) == marked_night(night),
              // Rule 2
              curve_remaining_star > 0,
              // Rule 3
              upper - lower <= config.release_max_validity_window_ms,
              lower >= next_interval_start_ms + config.release_interval_ms,
              // Rules 5 and 8
              night_out_holds(night_in_lovelace, night - release_delta),
              // Rule 5, the ICS
              destination_out.address == Address(destination_cred, None),
              destination_out.reference_script == None,
              as_data(destination_tokens) == as_data(
                [Pair(night_policy, [Pair(config.cnight_name, release_delta)])],
              ),
              // Rule 6
              state_out.datum == InlineDatum(
                ReserveRewardState {
                  curve_remaining_star: curve_remaining_star - release_delta,
                  cumulative_released_star: cumulative_released_star + release_delta,
                  next_interval_start_ms: next_interval_start_ms + config.release_interval_ms,
                  paused: False,
                },
              ),
            }
          }

          Pause | Unpause -> {
            expect InlineDatum(state_datum) = state_in.datum

            expect None = own_tokens

            expect None = night_in

            expect ReserveRewardState {
              curve_remaining_star,
              cumulative_released_star,
              next_interval_start_ms,
              ..
            } = state_datum

            and {
              track_authorized(),
              state_out.datum == InlineDatum(
                ReserveRewardState {
                  curve_remaining_star,
                  cumulative_released_star,
                  next_interval_start_ms,
                  paused: action == Pause,
                },
              ),
            }
          }
        },
      }
    }

    // Diagram 10: registration only.
    Publishing { certificate: RegisterCredential { .. }, .. } -> True

    _ -> fail
  }
}
