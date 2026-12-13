# ERC-7730 2.2.0 prototype: what it showed about the spec

Implemented against the text of ethereum/ERCs PR 1925, with descriptors for
nine contract families run over mainnet transactions from a 1500-block sample.

## Spec problems found, and how each was settled

1. **`format: enum` on an operation byte could hide a delegatecall**, because
   `cases` then compared the label. A path `expression` of a `switch` or an
   `operation` now MUST NOT read an entry or named field with `format: enum`.
2. **The MultiSend example showed neither `to`, `value` nor `operation`.** It
   now shows the first two and requires `operation` to be `0`.
3. **A plain-`format` switch case could not reach a sibling value.** In such a
   case `~` now means what it means on the field that carries the `switch`.
4. **`~` inside a bundle hid the case payload.** `~.name` now reads a named
   field of the bundle; every other path resolves as outside the bundle.
5. **The bundle example iterates over `bytes`.** `.[]` and `.[i]` now apply to
   `bytes`, one byte per element.
6. **A layout node as `switch.expression`:** the case now receives only the
   bytes after those the node read.
7. **Trailing bytes after a layout** now make the descriptor invalid for that
   input.
8. **Enum keys** now match by value, in decimal or hex, and two keys for one
   value are invalid.
9. **A field with no `format`** is now shown as `raw`.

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
