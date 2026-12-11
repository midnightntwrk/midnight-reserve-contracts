use aiken/builtin
use aiken/collection/dict.{to_pairs}
use aiken/interval.{Finite}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{PolicyId, Value, to_dict}
use cardano/certificate.{RegisterCredential}
use cardano/script_context.{
  Minting, Publishing, ScriptContext, Spending, Withdrawing,
}
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use config
use registration/types.{Node, Registration}
use staking/script.{check_auth, no_script_output}
use utils.{is_singleton, must_find}
use utils_v2.{find_key, foldr, has_key}

/// The inline datum of a delegation lock.
pub type DelegationLock {
  /// The key or script that authorizes every action (rule 5); never changed.
  owner: Credential,
  /// The id of the pool the cNIGHT backs.
  pool_id: ByteArray,
  /// The Midnight address that claims the rewards.
  reward_address: ByteArray,
  /// The Cardano address that receives the cNIGHT at an Unlock (rule 4). Its payment
  /// credential may also authorize an Unbond, an Unlock, and an Update that changes only
  /// return_address (rule 5).
  return_address: Address,
  /// The POSIX time of the unbond in milliseconds; None while the lock stakes.
  unbond_at: Option<Int>,
  /// Open map for Midnight; the contract does not read it. Typed as Data, so the datum cast
  /// walks none of its entries.
  attributes: Data,
}

/// The redeemer of night_staking's withdrawal: the action, each with one transaction shape
/// (user decision, 11-17).
pub type StakingAction {
  Lock
  Update
  Unbond
  Unlock
}

/// NIGHT staking (MIP 421, rules 1 to 8): one script is the lock token's policy, the locks'
/// address and the stake credential whose withdrawal checks every lock transaction once,
/// by the action its redeemer names.
validator night_staking {
  else(ctx: ScriptContext) {
    let ScriptContext { transaction, redeemer, info } = ctx

    let Transaction {
      inputs,
      outputs,
      mint,
      reference_inputs,
      withdrawals,
      extra_signatories,
      validity_range,
      ..
    } = transaction

    when info is {
      // Rule 6, Gate.
      Minting(own_policy) -> has_key(withdrawals, Script(own_policy))

      // Rule 6, Gate.
      Spending { output, .. } -> {
        let own_input =
          must_find(
            inputs,
            fn(input: Input) { input.output_reference == output },
          )

        let own_cred = own_input.output.address.payment_credential

        has_key(withdrawals, own_cred)
      }

      Withdrawing(own_cred) -> {
        expect Script(own_hash) = own_cred

        expect action: StakingAction = redeemer

        // Rule 7, Withdrawal: at most one input at the address.
        let spent =
          foldr(
            inputs,
            None,
            fn(input, spent) {
              if input.output.address.payment_credential == own_cred {
                expect None = spent

                Some(input.output)
              } else {
                spent
              }
            },
          )

        when action is {
          Lock -> {
            expect None = spent

            expect [output, ..rest] = outputs

            let Pair(_, tokens) =
              mint
                |> to_dict
                |> to_pairs
                |> must_find(fn(pair) { pair.1st == own_hash })

            // Rule 1, Mint.
            expect [Pair("", 1)] = to_pairs(tokens)

            expect InlineDatum(datum) = output.datum

            expect lock: DelegationLock = datum

            // Rule 2, Output: attributes is a map; none of its entries is read.
            expect _ = lock.attributes |> builtin.un_map_data

            let ada, _ <- lock_value(output.value, own_hash)

            // Rule 7, Withdrawal: the lock is the first output. Rule 2, Output: a new
            // lock is not unbonding, and it reads its pool's node.
            expect and {
                output.address == Address(own_cred, None),
                no_script_output(rest, own_hash),
                output.reference_script == None,
                ada >= config.lock_deposit_lovelace,
                builtin.length_of_bytearray(
                  when lock.owner is {
                    VerificationKey(hash) -> hash
                    Script(hash) -> hash
                  },
                ) == 28,
                builtin.length_of_bytearray(lock.reward_address) == 32,
                return_hash_28(lock.return_address),
                lock.unbond_at == None,
                builtin.length_of_bytearray(lock.pool_id) == 28,
                pool_registered(reference_inputs, lock.pool_id),
              }

            // Rule 5, Owner authorization.
            check_auth(lock.owner, extra_signatories, withdrawals)
          }

          Update -> {
            expect Some(input) = spent

            expect [output, ..rest] = outputs

            // Rule 7, Withdrawal: the new lock is the first output, and nothing is
            // minted. The output keeps the input's address and reference script, which
            // the Lock checked.
            expect None = find_key(mint |> to_dict |> to_pairs, own_hash)

            expect and {
                output.address == input.address,
                output.reference_script == None,
                no_script_output(rest, own_hash),
              }

            expect InlineDatum(datum) = input.datum

            expect before: DelegationLock = datum

            expect InlineDatum(after_datum) = output.datum

            expect after: DelegationLock = after_datum

            // Rule 2, Output: attributes is a map.
            expect _ = after.attributes |> builtin.un_map_data

            let _, cnight_before <- lock_value(input.value, own_hash)

            let ada_after, cnight_after <- lock_value(output.value, own_hash)

            // Rule 3, Output. Rule 2, Output, for what may change: the ADA, and a new
            // return_address.
            expect and {
                before.unbond_at == None,
                after.unbond_at == None,
                after.owner == before.owner,
                ada_after >= config.lock_deposit_lovelace,
                or {
                  after.return_address == before.return_address,
                  return_hash_28(after.return_address),
                },
              }

            // Rule 5, Owner authorization.
            or {
              // The owner may re-point the lock, add cNIGHT and change reward_address
              // and attributes; return_address changes only if its payment credential
              // authorizes too.
              and {
                check_auth(before.owner, extra_signatories, withdrawals),
                // A lock without cNIGHT gets none (user decision, 12-08).
                if cnight_before == 0 {
                  cnight_after == 0
                } else {
                  cnight_after >= cnight_before
                },
                or {
                  after.return_address == before.return_address,
                  check_auth(
                    before.return_address.payment_credential,
                    extra_signatories,
                    withdrawals,
                  ),
                },
                builtin.length_of_bytearray(after.reward_address) == 32,
                // Rule 3, Output: only a change of pool_id reads a pool's node; an
                // unchanged pool_id was checked when it was set.
                or {
                  after.pool_id == before.pool_id,
                  and {
                    builtin.length_of_bytearray(after.pool_id) == 28,
                    pool_registered(reference_inputs, after.pool_id),
                  },
                },
              },
              // The return address's payment credential alone rotates return_address and
              // changes nothing else.
              and {
                check_auth(
                  before.return_address.payment_credential,
                  extra_signatories,
                  withdrawals,
                ),
                after == DelegationLock {
                  ..before,
                  return_address: after.return_address,
                },
                cnight_after == cnight_before,
              },
            }
          }

          Unbond -> {
            expect Some(input) = spent

            expect [output, ..rest] = outputs

            // Rule 7, Withdrawal: the unbonding lock is the first output, and nothing
            // is minted.
            expect None = find_key(mint |> to_dict |> to_pairs, own_hash)

            expect InlineDatum(datum) = input.datum

            expect before: DelegationLock = datum

            expect Finite(upper) = validity_range.upper_bound.bound_type

            expect [Pair(_, output_ada), ..output_tokens] =
              output.value |> to_dict |> to_pairs

            // Rule 2, Output: the input is a lock, holding the token (rule 7); the
            // output's tokens equal it.
            let _, _ <- lock_value(input.value, own_hash)

            expect [_, ..input_tokens] = input.value |> to_dict |> to_pairs

            expect [Pair(_, output_lovelace)] = to_pairs(output_ada)

            // Rule 3, Output: the output is its input with unbond_at set to the upper
            // bound, matched as one Data equality; only the ADA may change, and it keeps
            // at least lock_deposit_lovelace, as at an Update.
            expect and {
                before.unbond_at == None,
                no_script_output(rest, own_hash),
                output == Output {
                  ..input,
                  value: output.value,
                  datum: InlineDatum(
                    DelegationLock { ..before, unbond_at: Some(upper) },
                  ),
                },
                as_data(output_tokens) == as_data(input_tokens),
                output_lovelace >= config.lock_deposit_lovelace,
              }

            // Rule 5, Owner authorization: the owner or the return address's payment
            // credential.
            or {
              check_auth(before.owner, extra_signatories, withdrawals),
              check_auth(
                before.return_address.payment_credential,
                extra_signatories,
                withdrawals,
              ),
            }
          }

          Unlock -> {
            expect Some(input) = spent

            let Pair(_, tokens) =
              mint
                |> to_dict
                |> to_pairs
                |> must_find(fn(pair) { pair.1st == own_hash })

            // Rule 7, Withdrawal: no output stays at the address.
            expect no_script_output(outputs, own_hash)

            expect InlineDatum(datum) = input.datum

            expect before: DelegationLock = datum

            let _, cnight_before <- lock_value(input.value, own_hash)

            // Rule 4, Burn.
            expect to_pairs(tokens) == [Pair("", -1)]

            // Rule 4: a lock without cNIGHT unlocks at once; one with cNIGHT after the
            // delay, paying it in the first output.
            expect or {
                cnight_before == 0,
                and {
                  when before.unbond_at is {
                    Some(t) ->
                      when validity_range.lower_bound.bound_type is {
                        Finite(lower) -> t <= lower - config.unbonding_delay_ms
                        _ -> False
                      }
                    None -> False
                  },
                  {
                    expect [Output { address, value, .. }, ..] = outputs

                    expect [Pair("", _),
                      Pair(cnight_policy, cnight_tokens)] =
                      value |> to_dict |> to_pairs

                    expect [Pair(cnight_name, cnight)] = to_pairs(cnight_tokens)

                    and {
                      address == before.return_address,
                      cnight_policy == config.cnight_policy,
                      cnight_name == config.cnight_name,
                      cnight >= cnight_before,
                    }
                  },
                },
              }

            // Rule 5, Owner authorization: the owner or the return address's payment
            // credential.
            or {
              check_auth(before.owner, extra_signatories, withdrawals),
              check_auth(
                before.return_address.payment_credential,
                extra_signatories,
                withdrawals,
              ),
            }
          }
        }
      }

      // Rule 8, Certificates.
      Publishing { certificate: RegisterCredential { .. }, .. } -> True

      // Rule 8, Certificates.
      _ -> fail
    }
  }
}

/// Rule 2, Output: the payment credential of a return address holds a 28-byte hash.
fn return_hash_28(return_address: Address) -> Bool {
  builtin.length_of_bytearray(
    when return_address.payment_credential is {
      VerificationKey(hash) -> hash
      Script(hash) -> hash
    },
  ) == 28
}

/// Rule 2, Output: a lock holds ADA, the token and cNIGHT, nothing else. Returns the ADA and
/// the cNIGHT.
fn lock_value(
  value: Value,
  own_hash: PolicyId,
  return: fn(Int, Int) -> result,
) -> result {
  expect [Pair("", ada_tokens), ..pairs] = value |> to_dict |> to_pairs

  expect [Pair(_, ada)] = to_pairs(ada_tokens)

  when pairs is {
    [Pair(token_policy, token)] -> {
      expect token_policy == own_hash

      expect [Pair("", 1)] = to_pairs(token)

      return(ada, 0)
    }

    // The token's policy and cNIGHT's sort either way.
    [Pair(policy_a, tokens_a), Pair(policy_b, tokens_b)] -> {
      let token, cnight_policy, cnight_tokens <-
        fn(return) {
          if policy_a == own_hash {
            return(tokens_a, policy_b, tokens_b)
          } else {
            expect policy_b == own_hash

            return(tokens_b, policy_a, tokens_a)
          }
        }

      expect [Pair("", 1)] = to_pairs(token)

      expect [Pair(cnight_name, cnight)] = to_pairs(cnight_tokens)

      expect and {
          cnight_policy == config.cnight_policy,
          cnight_name == config.cnight_name,
        }

      return(ada, cnight)
    }

    _ -> fail
  }
}

/// Rule 2, Output: a reference input is an active Registration node of the pool.
fn pool_registered(reference_inputs: List<Input>, pool_id: ByteArray) -> Bool {
  expect _ =
    must_find(
      reference_inputs,
      fn(input) {
        let Output { address, value, datum, .. } = input.output

        and {
          address.payment_credential == Script(config.night_registration_hash),
          is_singleton(value, config.night_registration_hash, ""),
          {
            expect InlineDatum(datum) = datum

            expect node: Node = datum

            when node is {
              Registration { active, pool_id: registered, .. } -> and {
                  active,
                  registered == pool_id,
                }
              _ -> False
            }
          },
        }
      },
    )

  True
}
