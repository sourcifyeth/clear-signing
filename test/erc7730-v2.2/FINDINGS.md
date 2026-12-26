# ERC-7730 2.2.0 prototype: what it showed about the spec

Implemented against the text of ethereum/ERCs PR 1925, with descriptors for
fifteen contract families run over mainnet transactions.

## Spec problems found, and how each was settled

1. **`format: enum` on an operation byte could hide a delegatecall**, because
   `cases` then compared the label. A path to an entry now reads the decoded
   value, whatever the `format` of the entry.
2. **The MultiSend example showed neither `to`, `value` nor `operation`.** It
   now shows the first two and requires `operation` to be `0`.
3. **A plain-`format` switch case could not reach a sibling value.** In such a
   case `~` now means what it means on the field that carries the `switch`.
4. **`~` inside a bundle hid the case payload.** Named fields are gone, so a
   path in a bundle now resolves as it does outside the bundle.
5. **The bundle example iterates over `bytes`.** `.[]` and `.[i]` now apply to
   `bytes`, one byte per element.
6. **A layout node as `switch.expression`:** the case now receives only the
   bytes after those the node read.
7. **Trailing bytes after a layout** now make the descriptor invalid for that
   input.
8. **Enum keys** now match by value, in decimal or hex, and two keys for one
   value are invalid.
9. **A field with no `format`** is now shown as `raw`.

10. **A `switch` could not match a `string`.** `cases` keys were hex only. A key
    for a `string` value is now the string itself.
11. **Bytes after the last member of a tuple case** were not mentioned. A tuple
    case now decodes as `abi.decode` in Solidity 0.9.0, which ignores them. The
    MetaSwap descriptor relies on that.

## Still open in the spec

In a nested `CALL`, `@.from` is the contract that is called now, unless the
field sets `spender`. That is wrong when a descriptor skips a call and shows a
later one:

- DelegationManager asks the delegator's account to make the call. Our
  descriptor shows only the call that the account makes, so `@.from` in it is
  DelegationManager. With one delegation in the usual encoding, the account is
  at `permissionContexts.[].[140:160]`. With more, its position varies.
- Zodiac Roles asks a Safe to make the call. The calldata does not name the
  Safe.

The spec does not say that such a descriptor has to set `spender`, or what to do
if it cannot name the caller.

## Delegatecalls

- An entry describes a delegatecall only if its `callTypes` says so. MultiSend
  lists only `DELEGATECALL`, because it reverts on a normal call.
  MultiSendCallOnly accepts both.
- `UNDESCRIBED_DELEGATECALL` marks a delegatecall that no descriptor allows. The
  wallet should reject signing. `HIDDEN_DELEGATECALL` marks one that the
  descriptor hides; the row is shown anyway.
- `multicall` and `sequence` delegatecall their own contract. That counts as a
  `CALL`, but the field has to set `operation`.
- The library does not detect proxies, so it cannot refuse a descriptor for a
  delegatecall to one.

## MetaMask MetaSwap and MetaBridge

Both were checked on 2,999 mainnet transactions each. All format without
warnings.

**MetaSwap** needs 2.2. A flag inside `data` says whether the fee is taken from
the input or the output token, and a `switch` picks the token by it. The
adapters are unverified. All ten ids seen are registered with the same
selector, so one layout covers them, and its meaning was inferred from calldata
and receipts:

- the fee plus the adapter's amount equals the amount sent when the fee is on
  the input, and the adapter's amount equals it otherwise, in every sample;
- in 196 receipts, the sender never received less of a token than the minimum,
  and token fees reached the fee wallet (one zero fee moved nothing). Amounts
  in ETH do not appear in logs and were not checked.

The `switch` on `aggregatorId` is not needed to decode. It makes the descriptor
reject an adapter that was not checked. The bytes passed to the underlying
exchange are not shown: their offset is counted from a word the router adds.

**MetaBridge** needs nothing from 2.2. The router always calls
`IAdapter.bridge`, so 2.1 byte slices read `data` for every bridge. The source
amount plus the fee equals the amount sent, except in 8 of 2,999 transactions,
all in ETH, which send more than that. The destination recipient sits in
bridge-specific bytes and is not shown.

## OKX DexRouter

Its token words carry flags in the upper bytes. A byte slice, `.[-20:]`, reads
the address, so the pool routing never has to be decoded.

The router takes a fee that the arguments do not mention. It reads words
appended after them, and in 624 of 1,811 sampled transactions the fee is
charged on top of the amount sent. The descriptor reads the rate from
`@.data.[-32:]`, and a second rate from `@.data.[-96:]` when there are two
recipients. All rates matched a separate decode of 1,586 transactions, and
amounts were checked against a sample of receipts.

- The router searches backwards for the fee word and skips words it does not
  know. A descriptor reads fixed positions, so a word appended after the fee
  hides the rate. The rows then say that up to 3% may still be charged, which
  is the contract's limit. This was found by reading the contract, not by
  sending such a transaction.
- With three or more recipients no rate is shown.
- The `unxswap` functions do not name the output token, so the minimum is a raw
  number. `uniswapV3SwapTo` and the wrap functions are not described.
- A label with `"intent": "warning"` is reported as `REJECTED_BY_DESCRIPTOR`,
  although the row is shown.

## SwapProxy, Zodiac Roles and Seaport

SwapProxy takes a router, a token and an amount, moves the tokens to the router
and runs Universal Router commands. It reuses the router's command table.

- The router's sender is then the proxy. Rows that say "you" for the sender are
  reworded, including the v4 take that would leave tokens in the proxy.
- The command layouts belong to one router, so `visible.mustMatch` refuses any
  other. That refused 2 of 997 sampled transactions.

Zodiac Roles needs only `calldata` with `operation`. The account that makes the
call is the Safe the module is attached to, which the calldata does not name.

Seaport has `fulfillAvailableAdvancedOrders` and `matchAdvancedOrders`, the two
functions the registry descriptor lacks. Each item switches on its own
`itemType`, inside a list of items inside a list of orders. The library did not
support a group inside a group, which it now does for calldata.

- Amounts are those written in each order. A partial fill is shown as a
  fraction, not applied to the amounts, and orders that are no longer available
  are skipped by the contract.
- Fulfillments, the pairing of one item with another, are not shown, and neither
  are totals.
- When no NFT is chosen by criteria, the list of chosen ids is an empty group
  with an `EMPTY_ARRAY` warning.

## Example descriptors

Both examples in `assets/erc-7730/` validate and run. The Universal Router one
handles two commands and rejects the rest, so it rejected 7225 of 7239 sampled
transactions. Both point `$schema` at `./erc7730-v2.schema.json`.

## What the descriptors leave out

- Universal Router 2.0 and 2.1 differ in command mask and struct layouts, so
  they are two descriptors.
- Where the calldata does not name a token (Metarouter output amounts, v4
  liquidity by position id), the amount is a raw number.
- Only `execTransaction` is described for Safe. The descriptor has to be bound
  to each proxy address, since the library does not resolve proxies.
- Commands absent from the sample are tested with generated input, and their
  struct layouts were compared with the verified sources by reading them.

## Library limits

- The new features work for calldata, not EIP-712.
- `interaction` does not take tuple arguments.
- `DisplayFieldGroup.fields` can now hold nested groups, a public type change.
- Truncated calldata was read as zeros before; it is now an error.
