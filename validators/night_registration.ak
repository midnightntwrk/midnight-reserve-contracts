use aiken/builtin
use aiken/collection/dict.{to_pairs}
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{PolicyId, to_dict}
use cardano/certificate.{
  DelegateBlockProduction, DelegateBoth, DelegateCredential,
  RegisterAndDelegateCredential, RegisterCredential,
}
use cardano/script_context.{
  Minting, Publishing, ScriptContext, Spending, Withdrawing,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use config
use registration/types.{
  CreateOneAnchor, CreateTwoAnchors, Deactivate, Init, Node, Registration,
  RegistrationAction, Reserved, Tail, Update,
}
use staking/script.{check_auth, no_script_output}
use utils.{foldr2, is_singleton, must_find}
use utils_v2.{find_key, has, has_key}

/// The registration set of NIGHT staking pools (MIP 421, rules 9 and 10): one script is the
/// nodes' address, the token's policy and the stake credential whose withdrawal checks
/// every transaction once, by the action its redeemer names (user decision, 11-17).
validator night_registration {
  else(ctx: ScriptContext) {
    let ScriptContext { transaction, redeemer, info } = ctx

    let Transaction {
      inputs,
      outputs,
      mint,
      extra_signatories,
      withdrawals,
      certificates,
      ..
    } = transaction

    when info is {
      // Gate.
      Minting(own_policy) -> has_key(withdrawals, Script(own_policy))

      // Gate.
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

        expect action: RegistrationAction = redeemer

        // Rule 9, Nodes: every input at the address is a node, so an input at the address
        // that is not a node cannot be spent (user decision, 11-16); at most two are
        // spent.
        let
          first,
          second,
        <-
          foldr2(
            inputs,
            None,
            None,
            fn(input, first, second, return) {
              if input.output.address.payment_credential == own_cred {
                expect is_singleton(input.output.value, own_hash, "")

                expect None = second

                return(Some(input.output), first)
              } else {
                return(first, second)
              }
            },
          )

        when action is {
          Init -> {
            let one_shot_ref =
              OutputReference(
                config.night_registration_one_shot_hash,
                config.night_registration_one_shot_index,
              )

            let Pair(_, tokens) =
              mint
                |> to_dict
                |> to_pairs
                |> must_find(fn(pair) { pair.1st == own_hash })

            // Rule 9, Nodes: the first outputs are the Reserved nodes in rising crch order,
            // then the Tail. The fold runs from the last output back, so `link` is the
            // prev_crch of the node to the right; an output left of or between the nodes
            // fails.
            let
              link,
              nodes,
            <-
              foldr2(
                outputs,
                #"",
                0,
                fn(output, link, nodes, return) {
                  if output.address.payment_credential == own_cred {
                    when node_output(output, own_hash) is {
                      Tail { prev_crch, prev_pool: #"" } -> {
                        expect nodes == 0

                        return(prev_crch, nodes + 1)
                      }

                      Reserved { crch, prev_crch } -> {
                        expect and {
                            crch == link,
                            crch_less(prev_crch, crch),
                          }

                        return(prev_crch, nodes + 1)
                      }

                      _ -> fail
                    }
                  } else {
                    // Not at the address, so only the token is left to refuse.
                    expect and {
                        nodes == 0,
                        find_key(output.value |> to_dict |> to_pairs, own_hash) == None,
                      }

                    return(link, nodes)
                  }
                },
              )

            expect _ =
              must_find(
                inputs,
                fn(input: Input) { input.output_reference == one_shot_ref },
              )

            and {
              // Touch cnight_policy so it contributes to the script hash
              own_hash != config.cnight_policy,
              // Rule 9, Nodes.
              first == None,
              to_pairs(tokens) == [Pair("", nodes)],
              link == #"",
            }
          }

          Update -> {
            expect Some(node) = first

            expect None = second

            expect Registration {
              active: True,
              crch,
              prev_crch,
              pool_id,
              prev_pool,
              owner,
              crch_signature,
              ..
            } = node_datum(node)

            expect [node_output_after, ..rest] = outputs

            // Rule 10, Changes: active, crch, prev_crch, pool_id, prev_pool and
            // crch_signature stay; the other fields may change.
            expect Registration {
              active: True,
              crch: crch_after,
              prev_crch: prev_crch_after,
              pool_id: pool_id_after,
              prev_pool: prev_pool_after,
              owner: new_owner,
              crch_signature: crch_signature_after,
              ..
            } = node_output(node_output_after, own_hash)

            // Rule 10, Changes.
            expect None = find_key(mint |> to_dict |> to_pairs, own_hash)

            expect and {
                no_script_output(rest, own_hash),
                crch_after == crch,
                prev_crch_after == prev_crch,
                pool_id_after == pool_id,
                prev_pool_after == prev_pool,
                crch_signature_after == crch_signature,
              }

            // Rule 10, Changes: the owner may not hand the node to a new owner.
            or {
              has(extra_signatories, pool_id),
              and {
                new_owner == owner,
                check_auth(owner, extra_signatories, withdrawals),
              },
            }
          }

          // The node and its pool anchor, spent in any order.
          Deactivate -> {
            expect Some(input_a) = first

            expect Some(input_b) = second

            expect [node_after, anchor_after, ..rest] = outputs

            let datum_a = node_datum(input_a)

            let datum_b = node_datum(input_b)

            // The node is the active Registration whose pool_id the other input's pool
            // link names; the other input is its pool anchor (rule 9, Nodes).
            let node_input, node, anchor_input, anchor_node <-
              fn(return) {
                let a_is_node =
                  when datum_a is {
                    Registration { active: True, pool_id, .. } ->
                      pool_link(datum_b) == pool_id
                    _ -> False
                  }

                if a_is_node {
                  return(input_a, datum_a, input_b, datum_b)
                } else {
                  expect Registration { active: True, pool_id, .. } = datum_b

                  expect pool_link(datum_a) == pool_id

                  return(input_b, datum_b, input_a, datum_a)
                }
              }

            expect Registration {
              active: True,
              crch,
              prev_crch,
              pool_id,
              prev_pool,
              ..
            } = node

            // Rule 10, Changes: a deactivated node leaves the pool list for good.
            expect None = find_key(mint |> to_dict |> to_pairs, own_hash)

            expect and {
                no_script_output(rest, own_hash),
                // The emptied node: its input with the cleared datum, matched as one Data
                // equality and not sized; its ADA may fall.
                replaced(
                  node_after,
                  node_input,
                  Registration {
                    active: False,
                    crch,
                    prev_crch,
                    pool_id: #"",
                    prev_pool: #"",
                    owner: VerificationKey(#""),
                    crch_signature: #"",
                    keys: builtin.map_data([]),
                    signatures: builtin.map_data([]),
                    reward_address: #"",
                    fixed_cost: 0,
                    attributes: builtin.map_data([]),
                  },
                  fn(_, _) { True },
                ),
                anchor_output(
                  anchor_after,
                  anchor_input,
                  with_prev_pool(anchor_node, prev_pool),
                ),
              }

            // Rule 10, Changes.
            has(extra_signatories, pool_id)
          }

          // CreateOneAnchor or CreateTwoAnchors. An or-pattern would compile this body
          // twice.
          _ -> {
            expect [new_output, crch_output, ..other_outputs] = outputs

            expect Registration {
              active: True,
              crch,
              prev_crch,
              pool_id,
              prev_pool,
              ..
            } = node_output(new_output, own_hash)

            // Rule 9, Nodes: a pool_id is set here and never changes while the node is
            // active.
            expect builtin.length_of_bytearray(pool_id) == 28

            let Pair(_, tokens) =
              mint
                |> to_dict
                |> to_pairs
                |> must_find(fn(pair) { pair.1st == own_hash })

            // Rule 10, Changes: in each list the new key sorts above the anchor's old link
            // and below the anchor's key, and the new node takes the old link, so every crch,
            // and every active pool_id, stays unique.
            let inserted =
              fn(crch_anchor: Node, pool_anchor: Node) {
                and {
                  crch_less(crch_link(crch_anchor), crch),
                  crch_below(crch, crch_anchor),
                  builtin.less_than_bytearray(pool_link(pool_anchor), pool_id),
                  pool_below(pool_id, pool_anchor),
                  prev_crch == crch_link(crch_anchor),
                  prev_pool == pool_link(pool_anchor),
                }
              }

            // Rule 10, Changes.
            expect _ =
              must_find(
                certificates,
                fn(certificate) {
                  let delegate =
                    when certificate is {
                      DelegateCredential { delegate, .. } -> Some(delegate)
                      RegisterAndDelegateCredential { delegate, .. } ->
                        Some(delegate)
                      _ -> None
                    }

                  when delegate is {
                    Some(DelegateBlockProduction { stake_pool }) ->
                      stake_pool == pool_id
                    Some(DelegateBoth { stake_pool, .. }) ->
                      stake_pool == pool_id
                    _ -> False
                  }
                },
              )

            and {
              // Rule 10, Changes.
              to_pairs(tokens) == [Pair("", 1)],
              // Rule 10, Changes.
              when action is {
                // One anchor in both lists (diagram 7b).
                CreateOneAnchor -> {
                  expect Some(anchor) = first

                  expect None = second

                  let anchor_node = node_datum(anchor)

                  and {
                    no_script_output(other_outputs, own_hash),
                    anchor_output(
                      crch_output,
                      anchor,
                      with_links(anchor_node, crch, pool_id),
                    ),
                    inserted(anchor_node, anchor_node),
                  }
                }

                // Two anchors, spent in any order (diagram 7a).
                CreateTwoAnchors -> {
                  expect Some(anchor_a) = first

                  expect Some(anchor_b) = second

                  expect [pool_output, ..rest] = other_outputs

                  let node_a = node_datum(anchor_a)

                  let node_b = node_datum(anchor_b)

                  // The crch anchor is the node whose crch link the new node takes: each node
                  // has its own link in the crch list.
                  let crch_input, crch_node, pool_input, pool_node <-
                    fn(return) {
                      if crch_link(node_a) == prev_crch {
                        return(anchor_a, node_a, anchor_b, node_b)
                      } else {
                        return(anchor_b, node_b, anchor_a, node_a)
                      }
                    }

                  and {
                    no_script_output(rest, own_hash),
                    anchor_output(
                      crch_output,
                      crch_input,
                      with_prev_crch(crch_node, crch),
                    ),
                    anchor_output(
                      pool_output,
                      pool_input,
                      with_prev_pool(pool_node, pool_id),
                    ),
                    inserted(crch_node, pool_node),
                  }
                }

                _ -> fail
              },
              // Rule 10, Changes.
              has(extra_signatories, pool_id),
            }
          }
        }
      }

      // Certificates: a registration of the credential, nothing else.
      Publishing { certificate: RegisterCredential { .. }, .. } -> True

      _ -> fail
    }
  }
}

/// 2^128 - 1, the largest fixed_cost (rule 9).
const max_fixed_cost = 340_282_366_920_938_463_463_374_607_431_768_211_455

/// Rule 9, Nodes: every node output is checked here.
fn node_output(output: Output, own_hash: PolicyId) -> Node {
  expect InlineDatum(datum) = output.datum

  expect node: Node = datum

  expect and {
      output.address == Address(Script(own_hash), None),
      output.reference_script == None,
      is_singleton(output.value, own_hash, ""),
      {
        let unlinked_datum: Data = unlinked(node)

        builtin.length_of_bytearray(builtin.serialise_data(unlinked_datum)) <= config.node_datum_max
      },
      when node is {
        Registration { active: True, owner, reward_address, fixed_cost, .. } ->
          and {
            builtin.length_of_bytearray(
              when owner is {
                VerificationKey(hash) -> hash
                Script(hash) -> hash
              },
            ) == 28,
            builtin.length_of_bytearray(reward_address) == 32,
            fixed_cost >= 0,
            fixed_cost <= max_fixed_cost,
          }
        _ -> True
      },
    }

  node
}

/// The Node of a spent node.
fn node_datum(output: Output) -> Node {
  expect InlineDatum(datum) = output.datum

  expect node: Node = datum

  node
}

/// An anchor's output: its input with the node's link changed and its ADA kept or raised.
/// The node's size and fields were checked when it was written, and the links are outside
/// NODE_DATUM_MAX, so an anchor output is never sized or checked again (R1, 12-09).
fn anchor_output(output: Output, input: Output, node: Node) -> Bool {
  replaced(
    output,
    input,
    node,
    fn(output_lovelace, input_lovelace) { output_lovelace >= input_lovelace },
  )
}

/// `output` is a spent node's `input` with its datum replaced by `node`, matched as one Data
/// equality in which only the value and the datum may differ; the input holds ADA and the
/// token only (rule 9), so the output's tokens equal the input's. `return` judges the
/// output's ADA against the input's.
fn replaced(
  output: Output,
  input: Output,
  node: Node,
  return: fn(Int, Int) -> Bool,
) -> Bool {
  expect [Pair(_, output_ada), ..output_tokens] =
    output.value |> to_dict |> to_pairs

  expect [Pair(_, input_ada), ..input_tokens] =
    input.value |> to_dict |> to_pairs

  expect [Pair(_, output_lovelace)] = to_pairs(output_ada)

  expect [Pair(_, input_lovelace)] = to_pairs(input_ada)

  and {
    output == Output { ..input, value: output.value, datum: InlineDatum(node) },
    as_data(output_tokens) == as_data(input_tokens),
    return(output_lovelace, input_lovelace),
  }
}

/// The order of the crch list: by length, then by bytes, so `#""` is the smallest key
/// (user decision, 11-18).
fn crch_less(a: ByteArray, b: ByteArray) -> Bool {
  let length_a = builtin.length_of_bytearray(a)

  let length_b = builtin.length_of_bytearray(b)

  if length_a == length_b {
    builtin.less_than_bytearray(a, b)
  } else {
    length_a < length_b
  }
}

/// A node's key in the crch list. The Tail has none and gives `#""`, which no other node
/// holds.
fn crch_key(node: Node) -> ByteArray {
  when node is {
    Tail { .. } -> #""
    Reserved { crch, .. } -> crch
    Registration { crch, .. } -> crch
  }
}

/// A node's link in the crch list.
fn crch_link(node: Node) -> ByteArray {
  when node is {
    Tail { prev_crch, .. } -> prev_crch
    Reserved { prev_crch, .. } -> prev_crch
    Registration { prev_crch, .. } -> prev_crch
  }
}

/// Whether `key` sorts below the node's key in the crch list; the Tail is above every key.
fn crch_below(key: ByteArray, node: Node) -> Bool {
  when node is {
    Tail { .. } -> True
    _ -> crch_less(key, crch_key(node))
  }
}

/// A node's link in the pool list. Reserved nodes and inactive Registrations are not in it.
fn pool_link(node: Node) -> ByteArray {
  when node is {
    Tail { prev_pool, .. } -> prev_pool
    Registration { active: True, prev_pool, .. } -> prev_pool
    _ -> fail
  }
}

/// Whether `key` sorts below the node's pool_id; the Tail is above every key. Only nodes of
/// the pool list, which `pool_link` accepts, come here.
fn pool_below(key: ByteArray, node: Node) -> Bool {
  when node is {
    Registration { pool_id, .. } -> builtin.less_than_bytearray(key, pool_id)
    _ -> True
  }
}

/// The node with its crch link set to `link`.
fn with_prev_crch(node: Node, link: ByteArray) -> Node {
  when node is {
    Tail { prev_pool, .. } -> Tail { prev_crch: link, prev_pool }
    Reserved { crch, .. } -> Reserved { crch, prev_crch: link }
    Registration {
      active,
      crch,
      pool_id,
      prev_pool,
      owner,
      crch_signature,
      keys,
      signatures,
      reward_address,
      fixed_cost,
      attributes,
      ..
    } ->
      Registration {
        active,
        crch,
        prev_crch: link,
        pool_id,
        prev_pool,
        owner,
        crch_signature,
        keys,
        signatures,
        reward_address,
        fixed_cost,
        attributes,
      }
  }
}

/// The node with its pool link set to `link`. A Reserved node has no pool link.
fn with_prev_pool(node: Node, link: ByteArray) -> Node {
  when node is {
    Tail { prev_crch, .. } -> Tail { prev_crch, prev_pool: link }
    Registration {
      active,
      crch,
      prev_crch,
      pool_id,
      owner,
      crch_signature,
      keys,
      signatures,
      reward_address,
      fixed_cost,
      attributes,
      ..
    } ->
      Registration {
        active,
        crch,
        prev_crch,
        pool_id,
        prev_pool: link,
        owner,
        crch_signature,
        keys,
        signatures,
        reward_address,
        fixed_cost,
        attributes,
      }
    _ -> fail
  }
}

/// The node with both links set; a Reserved node has no pool link.
fn with_links(node: Node, prev_crch: ByteArray, prev_pool: ByteArray) -> Node {
  when node is {
    Tail { .. } -> Tail { prev_crch, prev_pool }
    Registration {
      active,
      crch,
      pool_id,
      owner,
      crch_signature,
      keys,
      signatures,
      reward_address,
      fixed_cost,
      attributes,
      ..
    } ->
      Registration {
        active,
        crch,
        prev_crch,
        pool_id,
        prev_pool,
        owner,
        crch_signature,
        keys,
        signatures,
        reward_address,
        fixed_cost,
        attributes,
      }
    Reserved { .. } -> fail
  }
}

/// The node with both links `#""`: NODE_DATUM_MAX leaves the links out (rule 9).
fn unlinked(node: Node) -> Node {
  when node is {
    Reserved { crch, .. } -> Reserved { crch, prev_crch: #"" }
    _ -> with_links(node, #"", #"")
  }
}
