use aiken/builtin
use aiken/collection/dict.{to_pairs}
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Address, Script}
use cardano/assets.{PolicyId, to_dict}
use cardano/certificate.{RegisterCredential}
use cardano/script_context.{Minting, Publishing, ScriptInfo, Withdrawing}
use cardano/transaction.{
  InlineDatum, Output, OutputReference, Redeemer, Transaction, Withdraw,
}
use config
use logic/types_v2.{
  BurnInitToken, Init, InitTokenAction, MintInitTokens, Pause, Release,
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
/// Each track's Init burns its one-shot init token ("main" or "staging") and
/// merges the forever NFT and reserve NIGHT into one UTxO; every Release, Pause
/// and Unpause spends and returns that single UTxO.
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

      when action is {
        // Diagram 10: each track's init token is minted once, against the seed UTxO.
        MintInitTokens -> {
          let Pair(_, own_tokens) =
            mint
              |> to_dict
              |> to_pairs
              |> must_find(fn(pair) { pair.1st == own_policy })

          expect _ =
            must_find(
              inputs,
              fn(input) { input.output_reference == init_one_shot_ref },
            )

          ( own_tokens |> to_pairs ) == [Pair("main", 1), Pair("staging", 1)]
        }

        // Diagram 12: the withdrawal's Init checks that its track's init token is burned.
        BurnInitToken -> {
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
      // The governance, with its mitigation_auth once that is set, authorizes an
      // Init, a Pause or an Unpause (user decision, 12-09), and is read only when
      // one of them runs.
      let forever, night_policy, destination, init_token, track_authorized <-
        fn(callback) {
          if builtin.un_b_data(main_logic) == own_hash {
            callback(
              main_forever_hash,
              config.cnight_policy,
              main_destination_hash,
              "main",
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
              "staging",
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

      let forever_nft_pair = Pair(forever, [Pair("", 1)])

      let forever_nft = as_data([forever_nft_pair])

      // The single Reserve UTxO's tokens once initialized: the forever NFT and
      // `night` NIGHT (none after the release that empties it), in policy order.
      let reserve_tokens =
        fn(night) {
          if night == 0 {
            forever_nft
          } else {
            let night_tokens =
              Pair(night_policy, [Pair(config.cnight_name, night)])

            if builtin.less_than_bytearray(night_policy, forever) {
              as_data([night_tokens, forever_nft_pair])
            } else {
              as_data([forever_nft_pair, night_tokens])
            }
          }
        }

      // At the forever address the transaction spends the state UTxO (carrying the
      // forever NFT) and, in Init only, one pre-Init reserve NIGHT UTxO; an input
      // of the forever script under any other address fails the transaction (RV1).
      // Release spends nothing at the destination: PR 406 rule 5's ICS gains
      // exactly release_delta (Release only, user decision, 11-17). Each value is
      // read once.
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

              if find_key(tokens, forever) != None {
                expect None = found

                return(Some((input.output, lovelace, tokens)), night)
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

      expect Some((state_in, state_in_lovelace, state_in_tokens)) = state

      // The reserve output by position: second in Release (after the ICS output,
      // diagram 13), first otherwise (diagrams 12, 14 and 15).
      let state_out, rest <-
        fn(callback) {
          when action is {
            Release -> {
              expect [_, state_out, ..rest] = outputs

              callback(state_out, rest)
            }

            _ -> {
              expect [state_out, ..rest] = outputs

              callback(state_out, rest)
            }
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
        state_out.address == forever_address,
        state_out.reference_script == None,
        when action is {
          // Init ignores the state input's datum. Under its track's governance,
          // it burns the track's one-shot init token ("main" or "staging") and
          // merges the pre-Init forever-NFT UTxO (no NIGHT) and the reserve NIGHT
          // UTxO (at least the compiled initial reserve) into one Reserve UTxO
          // holding the forever NFT, the NIGHT and initial_state().
          Init -> {
            let Pair(_, own_tokens) =
              mint
                |> to_dict
                |> to_pairs
                |> must_find(fn(pair) { pair.1st == own_hash })

            expect Some((
              night_in_lovelace,
              [Pair(night_in_policy, night_in_assets)],
            )) = night_in

            expect [Pair(night_in_name, night)] = night_in_assets |> to_pairs

            and {
              track_authorized(),
              ( own_tokens |> to_pairs ) == [Pair(init_token, -1)],
              as_data(state_in_tokens) == forever_nft,
              night_in_policy == night_policy,
              night_in_name == config.cnight_name,
              night >= config.release_initial_reserve_star,
              state_out_lovelace >= state_in_lovelace + night_in_lovelace,
              as_data(state_out_tokens) == reserve_tokens(night),
              state_out.datum == InlineDatum(initial_state()),
            }
          }

          Release -> {
            expect None = night_in

            expect InlineDatum(state_datum) = state_in.datum

            // Rule 1
            expect ReserveRewardState {
              curve_remaining_star,
              cumulative_released_star,
              next_interval_start_ms,
              paused: False,
            } = state_datum

            // Diagram 13: the ICS output and the reserve output come first, in
            // this order.
            expect [destination_out, ..] = outputs

            // Rule 7: the single Reserve input holds ADA, the forever NFT and the
            // compiled NIGHT, nothing else.
            expect Some(night_in_assets) =
              find_key(state_in_tokens, night_policy)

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
              as_data(state_in_tokens) == reserve_tokens(night),
              // Rule 2
              curve_remaining_star > 0,
              // Rule 3
              upper - lower <= config.release_max_validity_window_ms,
              lower >= next_interval_start_ms + config.release_interval_ms,
              // Rules 5 and 8
              state_out_lovelace >= state_in_lovelace,
              as_data(state_out_tokens) == reserve_tokens(night - release_delta),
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
            expect None = night_in

            expect InlineDatum(state_datum) = state_in.datum

            expect ReserveRewardState {
              curve_remaining_star,
              cumulative_released_star,
              next_interval_start_ms,
              ..
            } = state_datum

            let valid_reserve_in =
              when find_key(state_in_tokens, night_policy) is {
                None -> as_data(state_in_tokens) == forever_nft
                Some(night_assets) -> {
                  expect [Pair(_, night)] = night_assets |> to_pairs

                  as_data(state_in_tokens) == reserve_tokens(night)
                }
              }

            and {
              track_authorized(),
              valid_reserve_in,
              state_out_lovelace >= state_in_lovelace,
              as_data(state_out_tokens) == as_data(state_in_tokens),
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
