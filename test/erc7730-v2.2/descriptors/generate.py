"""Writes the ERC-7730 2.2.0 descriptors next to this script.

Command tables and structs follow the verified sources on Sourcify.
Run: python3 -I generate.py && npx prettier --write "*.json"
"""
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
SCHEMA = "https://eips.ethereum.org/assets/eip-7730/erc7730-v2.2.0.schema.json"

ZERO = "0x0000000000000000000000000000000000000000"
MSG_SENDER = "0x0000000000000000000000000000000000000001"
BALANCE = "0x8" + "0" * 63  # ActionConstants.CONTRACT_BALANCE
MAX160 = "0x" + "f" * 40
MAX256 = "0x" + "f" * 64
# How `multicall` runs the functions of its own contract.
SELF_DELEGATECALL = {"calleePath": "@.to", "operation": "DELEGATECALL"}


def write(name, owner, contract, deployments, formats, metadata=None):
    doc = {
        "$schema": SCHEMA,
        "context": {
            "$id": contract,
            "contract": {
                "deployments": [{"chainId": 1, "address": a} for a in deployments]
            },
        },
        "metadata": {"owner": owner, "contractName": contract, **(metadata or {})},
        "display": {"formats": formats},
    }
    with open(os.path.join(HERE, name), "w") as f:
        json.dump(doc, f, indent=2)
        f.write("\n")


# ---- field helpers ----------------------------------------------------------

def field(path, label, fmt="raw", params=None, **rest):
    out = {"path": path, "label": label, "format": fmt, **rest}
    if params:
        out["params"] = params
    return out


def token(path, label, token_path, **params):
    return field(path, label, "tokenAmount",
                 {"tokenPath": token_path, "nativeCurrencyAddress": [ZERO], **params})


def address(path, label, **params):
    return field(path, label, "addressName", params or None)


def date(path, label):
    return field(path, label, "date", {"encoding": "timestamp"})


def switch(path, label, expression, cases, **rest):
    return {"path": path, "label": label,
            "switch": {"expression": expression, "cases": cases}, **rest}


def abi(path, label, tuple_case):
    (types, spec), = tuple_case.items()
    return field(path, label, "abi", {"type": types, **spec})


def fmt_case(f):
    """The `format` case equivalent to a field."""
    out = {"format": f["format"]}
    if "params" in f:
        out["params"] = f["params"]
    return out


def sentinel(f, key, text):
    """`f`, except that the magic value `key` is shown as `text`."""
    return switch(f["path"], f["label"], f["path"],
                  {key: {"label": text}, "$default": fmt_case(f)})


def recipient(path, label="Recipient"):
    f = address(path, label, senderAddress=[MSG_SENDER])
    return sentinel(f, "0x02", "Router (kept for a later step)")


def tup(types, intent, fields):
    return {types: {"intent": intent, "fields": fields}}


# ---- Uniswap Universal Router ----------------------------------------------

POOL_KEY = ("(address currency0,address currency1,uint24 fee,int24 tickSpacing,"
            "address hooks) poolKey")
PATH_KEY = ("(address intermediateCurrency,uint24 fee,int24 tickSpacing,"
            "address hooks,bytes hookData)[] path")


def hooks(path):
    return field(path, "Pool hooks", "addressName", visible={"ifNotIn": [ZERO]})


def v4_swap_cases(v21):
    """V4Router actions. 2.1 routers add per-hop price limits."""
    single_extra = "uint256 minHopPriceX36," if v21 else ""
    multi_extra = "uint256[] minHopPriceX36," if v21 else ""

    def by_direction(path, label, when_true, when_false, open_text=None):
        inner = {
            "expression": "~.swap.zeroForOne",
            "cases": {
                "0x01": fmt_case(token(path, label, when_true)),
                "0x00": fmt_case(token(path, label, when_false)),
            },
        }
        if open_text:
            inner = {"expression": path, "cases": {
                "0x00": {"label": open_text}, "$default": {"switch": inner}}}
        return {"path": path, "label": label, "switch": inner}

    c0, c1 = "~.swap.poolKey.currency0", "~.swap.poolKey.currency1"
    out_token = "~.swap.path.[-1].intermediateCurrency"
    in_token = "~.swap.path.[0].intermediateCurrency"
    return {
        "0x06": tup(
            f"(({POOL_KEY},bool zeroForOne,uint128 amountIn,"
            f"uint128 amountOutMinimum,{single_extra}bytes hookData) swap)",
            "Swap exact input",
            [
                by_direction("~.swap.amountIn", "Amount in", c0, c1,
                             "Entire open credit"),
                by_direction("~.swap.amountOutMinimum", "Minimum out", c1, c0),
                hooks("~.swap.poolKey.hooks"),
            ]),
        "0x07": tup(
            f"((address currencyIn,{PATH_KEY},{multi_extra}uint128 amountIn,"
            "uint128 amountOutMinimum) swap)",
            "Swap exact input (multi-hop)",
            [
                sentinel(token("~.swap.amountIn", "Amount in", "~.swap.currencyIn"),
                         "0x00", "Entire open credit"),
                token("~.swap.amountOutMinimum", "Minimum out", out_token),
                field("~.swap.path.[].hooks", "Pool hooks", "addressName",
                      visible={"ifNotIn": [ZERO]}),
            ]),
        "0x08": tup(
            f"(({POOL_KEY},bool zeroForOne,uint128 amountOut,"
            f"uint128 amountInMaximum,{single_extra}bytes hookData) swap)",
            "Swap exact output",
            [
                by_direction("~.swap.amountOut", "Amount out", c1, c0,
                             "Entire open debt"),
                by_direction("~.swap.amountInMaximum", "Maximum in", c0, c1),
                hooks("~.swap.poolKey.hooks"),
            ]),
        "0x09": tup(
            f"((address currencyOut,{PATH_KEY},{multi_extra}uint128 amountOut,"
            "uint128 amountInMaximum) swap)",
            "Swap exact output (multi-hop)",
            [
                sentinel(token("~.swap.amountOut", "Amount out",
                               "~.swap.currencyOut"), "0x00", "Entire open debt"),
                token("~.swap.amountInMaximum", "Maximum in", in_token),
                field("~.swap.path.[].hooks", "Pool hooks", "addressName",
                      visible={"ifNotIn": [ZERO]}),
            ]),
        "0x0b": tup(
            "(address currency,uint256 amount,bool payerIsUser)", "Pay into pool",
            [
                switch("~.amount", "Amount", "~.amount", {
                    "0x00": {"label": "Entire open debt"},
                    BALANCE: {"label": "Router's entire balance"},
                    "$default": fmt_case(token("~.amount", "Amount", "~.currency")),
                }),
                field("~.currency", "Token", "addressName"),
                field("~.payerIsUser", "Paid by you"),
            ]),
        "0x0c": tup("(address currency,uint256 maxAmount)", "Pay what is owed", [
            token("~.maxAmount", "At most", "~.currency", threshold=MAX160)]),
        "0x0e": tup(
            "(address currency,address recipient,uint256 amount)",
            "Withdraw from pool",
            [
                sentinel(token("~.amount", "Amount", "~.currency"), "0x00",
                         "Entire open credit"),
                field("~.currency", "Token", "addressName"),
                recipient("~.recipient"),
            ]),
        "0x0f": tup("(address currency,uint256 minAmount)", "Receive what is owed",
                    [token("~.minAmount", "At least", "~.currency")]),
        "0x10": tup(
            "(address currency,address recipient,uint256 bips)",
            "Pay a portion (fee)",
            [
                field("~.bips", "Share", "unit", {"base": "%", "decimals": 2}),
                field("~.currency", "Token", "addressName"),
                recipient("~.recipient"),
            ]),
        "$default": "reject",
    }


def actions_tuple(intent, cases):
    """`abi.encode(bytes actions, bytes[] params)`, as used by v4 routers."""
    return tup("(bytes actions,bytes[] params)", intent, [
        {"path": "~.params.[]", "label": "Action",
         "switch": {"expression": "~.actions.[]", "cases": cases}},
    ])


def router_commands(v21, mask):
    min_hop = ",uint256[] minHopPriceX36" if v21 else ""

    def v2(out):
        first, last = "~.path.[0]", "~.path.[-1]"
        amounts = (
            [token("~.amountOut", "Amount out", last),
             token("~.amountInMax", "Maximum in", first)] if out else
            [sentinel(token("~.amountIn", "Amount in", first), BALANCE,
                      "Router's entire balance"),
             token("~.amountOutMin", "Minimum out", last)])
        names = ("uint256 amountOut,uint256 amountInMax" if out
                 else "uint256 amountIn,uint256 amountOutMin")
        return tup(
            f"(address recipient,{names},address[] path,bool payerIsUser{min_hop})",
            "V2 swap exact " + ("output" if out else "input"),
            amounts + [recipient("~.recipient"),
                       field("~.payerIsUser", "Paid by you")])

    def v3(out):
        # An exact-output path is encoded backwards: output token first.
        head, tail = "~.path.[0:20]", "~.path.[-20:]"
        amounts = (
            [token("~.amountOut", "Amount out", head),
             token("~.amountInMax", "Maximum in", tail)] if out else
            [sentinel(token("~.amountIn", "Amount in", head), BALANCE,
                      "Router's entire balance"),
             token("~.amountOutMin", "Minimum out", tail)])
        names = ("uint256 amountOut,uint256 amountInMax" if out
                 else "uint256 amountIn,uint256 amountOutMin")
        return tup(
            f"(address recipient,{names},bytes path,bool payerIsUser{min_hop})",
            "V3 swap exact " + ("output" if out else "input"),
            amounts + [recipient("~.recipient"),
                       field("~.payerIsUser", "Paid by you")])

    def payment(extra_type, intent, extra_field):
        return tup(f"(address token,address recipient,{extra_type})", intent, [
            extra_field, address("~.token", "Token"), recipient("~.recipient")])

    def wrapped(name, intent):
        f = field(f"~.{name}", "Amount" if name == "amount" else "At least", "amount")
        return tup(f"(address recipient,uint256 {name})", intent, [
            sentinel(f, BALANCE, "Router's entire balance"),
            recipient("~.recipient")])

    def forwarded(intent, callee):
        return {"format": "calldata", "params": {"callee": callee}}

    details = ("(address token,uint160 amount,uint48 expiration,uint48 nonce)")
    cases = {
        "0x00": v3(False),
        "0x01": v3(True),
        "0x02": payment("uint160 amount", "Transfer through Permit2",
                        token("~.amount", "Amount", "~.token")),
        "0x03": tup(
            f"(({details}[] details,address spender,uint256 sigDeadline) permit,"
            "bytes signature)", "Permit2 batch approval", [
                token("~.permit.details.[].amount", "Allowance",
                      "~.permit.details.[].token", threshold=MAX160),
                date("~.permit.details.[].expiration", "Approval expires"),
                address("~.permit.spender", "Spender"),
            ]),
        "0x04": payment("uint160 amountMin", "Sweep remaining balance",
                        token("~.amountMin", "At least", "~.token")),
        "0x05": payment("uint256 value", "Transfer", sentinel(
            token("~.value", "Amount", "~.token"), BALANCE,
            "Router's entire balance")),
        "0x06": payment("uint256 bips", "Pay a portion (fee)", field(
            "~.bips", "Share", "unit", {"base": "%", "decimals": 2})),
        "0x08": v2(False),
        "0x09": v2(True),
        "0x0a": tup(
            f"(({details} details,address spender,uint256 sigDeadline) permit,"
            "bytes signature)", "Permit2 approval", [
                token("~.permit.details.amount", "Allowance",
                      "~.permit.details.token", threshold=MAX160),
                address("~.permit.spender", "Spender"),
                date("~.permit.details.expiration", "Approval expires"),
            ]),
        "0x0b": wrapped("amount", "Wrap ETH"),
        "0x0c": wrapped("amountMin", "Unwrap WETH"),
        "0x0d": tup(
            "((address from,address to,uint160 amount,address token)[] transfers)",
            "Batch transfer through Permit2", [
                token("~.transfers.[].amount", "Amount", "~.transfers.[].token"),
                address("~.transfers.[].from", "From"),
                recipient("~.transfers.[].to", "To"),
            ]),
        "0x0e": tup("(address owner,address token,uint256 minBalance)",
                    "Require a minimum balance", [
                        token("~.minBalance", "At least", "~.token"),
                        recipient("~.owner", "Holder")]),
        "0x10": actions_tuple("Uniswap v4 swap", v4_swap_cases(v21)),
        "0x11": forwarded("v3 position permit",
                          "0xC36442b4a4522E871399CD717aBDD847Ab11FE88"),
        "0x12": forwarded("v3 position call",
                          "0xC36442b4a4522E871399CD717aBDD847Ab11FE88"),
        "0x13": tup(
            "((address currency0,address currency1,uint24 fee,int24 tickSpacing,"
            "address hooks) key,uint160 sqrtPriceX96)", "Create v4 pool", [
                address("~.key.currency0", "Token 0"),
                address("~.key.currency1", "Token 1"),
                hooks("~.key.hooks"),
                field("~.sqrtPriceX96", "Initial price (sqrt X96)"),
            ]),
        "0x14": forwarded("v4 position call",
                          "0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e"),
        # The payload is the arguments of execute(bytes,bytes[]).
        "0x21": {"format": "calldata",
                 "params": {"calleePath": "@.to", "selector": "0x24856bc3"}},
        "$default": "reject",
    }
    if v21:
        cases["0x07"] = payment(
            "uint256 portion", "Pay a portion (fee)", field(
                "~.portion", "Share", "unit", {"base": "%", "decimals": 16}))
        cases["0x40"] = tup(
            "((address depositor,address recipient,address inputToken,"
            "address outputToken,uint256 inputAmount,uint256 outputAmount,"
            "uint256 destinationChainId,address exclusiveRelayer,"
            "uint32 quoteTimestamp,uint32 fillDeadline,uint32 exclusivityDeadline,"
            "bytes message,bool useNative) bridge)", "Bridge with Across", [
                sentinel(token("~.bridge.inputAmount", "Send",
                               "~.bridge.inputToken"), BALANCE,
                         "Router's entire balance"),
                token("~.bridge.outputAmount", "Receive on destination",
                      "~.bridge.outputToken",
                      chainIdPath="~.bridge.destinationChainId"),
                field("~.bridge.destinationChainId", "Destination chain", "chainId"),
                address("~.bridge.recipient", "Recipient on destination"),
                address("~.bridge.depositor", "Refunds to"),
                field("~.bridge.message", "Destination call data",
                      visible={"ifNotIn": ["0x"]}),
            ])
    return {
        "iteration": "bundled",
        "fields": [
            field("commands.[]", "May fail", "enum",
                  {"$ref": "$.metadata.enums.allowRevert", "mask": "0x80"}),
            {"path": "inputs.[]", "label": "Command",
             "switch": {
                 "expression": {"path": "commands.[]", "mask": mask},
                 "cases": cases}},
        ],
    }


ALLOW_REVERT = {"enums": {"allowRevert": {"0x00": "no", "0x80": "yes"}}}


def universal_router(name, deployments, v21, mask):
    commands = router_commands(v21, mask)
    deadline = date("deadline", "Valid until")
    formats = {
        "execute(bytes commands,bytes[] inputs,uint256 deadline)": {
            "intent": "Universal Router", "fields": [commands, deadline]},
        "execute(bytes commands,bytes[] inputs)": {
            "intent": "Universal Router", "fields": [commands]},
    }
    if v21:
        formats["executeSigned(bytes commands,bytes[] inputs,bytes32 intent,"
                "bytes32 data,bool verifySender,bytes32 nonce,bytes signature,"
                "uint256 deadline)"] = {
            "intent": "Universal Router (signed route)",
            "fields": [commands, deadline,
                       field("intent", "Signed intent"),
                       field("verifySender", "Bound to sender")]}
    write(name, "Uniswap", "UniversalRouter", deployments, formats, ALLOW_REVERT)


universal_router("universal-router-v2.0.json",
                 ["0x66a9893cC07D91D95644AEDD05D03f95e1dBA8Af"], False, "0x3f")
universal_router("universal-router-v2.1.json",
                 ["0x23617e59a5925b2a4bf75d73ff6711cd0b29de85",
                  "0x4c82d1fbfe28c977cbb58d8c7ff8fcf9f70a2cca"], True, "0x7f")


# ---- Uniswap v4 PositionManager ---------------------------------------------

def position_actions():
    def limits(kind):  # "Max" or "Min"; the position does not name its tokens
        word = "Maximum" if kind == "Max" else "Minimum"
        return [field(f"~.amount{i}{kind}", f"{word} token {i}") for i in (0, 1)]
    token_id = field("~.tokenId", "Position", "raw")
    mint_key = [address("~.poolKey.currency0", "Token 0"),
                address("~.poolKey.currency1", "Token 1"),
                hooks("~.poolKey.hooks")]
    ticks = [field("~.tickLower", "Lower tick"), field("~.tickUpper", "Upper tick")]
    maxima = [token("~.amount0Max", "Maximum token 0", "~.poolKey.currency0"),
              token("~.amount1Max", "Maximum token 1", "~.poolKey.currency1")]
    owner = recipient("~.owner", "Position owner")
    hook_data = "bytes hookData"
    modify = f"(uint256 tokenId,uint256 liquidity,uint128 {{0}},uint128 {{1}},{hook_data})"
    cases = v4_swap_cases(False)
    keep = {k: cases[k] for k in ("0x0b", "0x0e")}
    return {
        "0x00": tup(modify.format("amount0Max", "amount1Max"), "Add liquidity",
                    [token_id, field("~.liquidity", "Liquidity")]
                    + limits("Max")),
        "0x01": tup(modify.format("amount0Min", "amount1Min"), "Remove liquidity",
                    [token_id, field("~.liquidity", "Liquidity")]
                    + limits("Min")),
        "0x02": tup(
            f"({POOL_KEY},int24 tickLower,int24 tickUpper,uint256 liquidity,"
            f"uint128 amount0Max,uint128 amount1Max,address owner,{hook_data})",
            "Mint position",
            maxima + mint_key + ticks
            + [field("~.liquidity", "Liquidity"), owner]),
        "0x03": tup(
            f"(uint256 tokenId,uint128 amount0Min,uint128 amount1Min,{hook_data})",
            "Burn position", [token_id] + limits("Min")),
        "0x04": tup(
            f"(uint256 tokenId,uint128 amount0Max,uint128 amount1Max,{hook_data})",
            "Add liquidity from open credit",
            [token_id] + limits("Max")),
        "0x05": tup(
            f"({POOL_KEY},int24 tickLower,int24 tickUpper,uint128 amount0Max,"
            f"uint128 amount1Max,address owner,{hook_data})",
            "Mint position from open credit",
            maxima + mint_key + ticks + [owner]),
        **keep,
        "0x0d": tup("(address currency0,address currency1)", "Pay both tokens", [
            address("~.currency0", "Token 0"), address("~.currency1", "Token 1")]),
        "0x11": tup("(address currency0,address currency1,address recipient)",
                    "Withdraw both tokens", [
                        address("~.currency0", "Token 0"),
                        address("~.currency1", "Token 1"),
                        recipient("~.recipient")]),
        "0x12": tup("(address currency)", "Settle or withdraw the balance",
                    [address("~.currency", "Token")]),
        "0x13": tup("(address currency,uint256 amountMax)",
                    "Forfeit dust or withdraw", [
                        token("~.amountMax", "Forfeit at most", "~.currency")]),
        "0x14": tup("(address currency,address to)", "Sweep leftover balance", [
            address("~.currency", "Token"), recipient("~.to", "To")]),
        "0x15": tup("(uint256 amount)", "Wrap ETH",
                    [field("~.amount", "Amount", "amount")]),
        "0x16": tup("(uint256 amount)", "Unwrap WETH",
                    [field("~.amount", "Amount", "amount")]),
        "$default": "reject",
    }


permit_details = "(address token,uint160 amount,uint48 expiration,uint48 nonce)"
write("v4-position-manager.json", "Uniswap", "v4 PositionManager",
      ["0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e"], {
          "modifyLiquidities(bytes unlockData,uint256 deadline)": {
              "intent": "Manage liquidity",
              "fields": [
                  abi("unlockData", "Actions",
                      actions_tuple("Uniswap v4", position_actions())),
                  date("deadline", "Valid until"),
              ]},
          "multicall(bytes[] data)": {
              "intent": "Multiple calls",
              "fields": [field("data.[]", "Call", "calldata", SELF_DELEGATECALL)]},
          "initializePool((address currency0,address currency1,uint24 fee,"
          "int24 tickSpacing,address hooks) key,uint160 sqrtPriceX96)": {
              "intent": "Create v4 pool",
              "fields": [address("key.currency0", "Token 0"),
                         address("key.currency1", "Token 1"),
                         hooks("key.hooks"),
                         field("sqrtPriceX96", "Initial price (sqrt X96)")]},
          f"permitBatch(address owner,({permit_details}[] details,address spender,"
          "uint256 sigDeadline) _permitBatch,bytes signature)": {
              "intent": "Permit2 batch approval",
              "fields": [
                  token("_permitBatch.details.[].amount", "Allowance",
                        "_permitBatch.details.[].token", threshold=MAX160),
                  address("_permitBatch.spender", "Spender"),
                  date("_permitBatch.details.[].expiration", "Approval expires")]},
          f"permit(address owner,({permit_details} details,address spender,"
          "uint256 sigDeadline) permitSingle,bytes signature)": {
              "intent": "Permit2 approval",
              "fields": [
                  token("permitSingle.details.amount", "Allowance",
                        "permitSingle.details.token", threshold=MAX160),
                  address("permitSingle.spender", "Spender")]},
          "permit(address spender,uint256 tokenId,uint256 deadline,uint256 nonce,"
          "bytes signature)": {
              "intent": "Permit position",
              "fields": [address("spender", "Spender"),
                         field("tokenId", "Position"),
                         date("deadline", "Valid until")]},
          "safeTransferFrom(address from,address to,uint256 id,bytes data)": {
              "intent": "Transfer position",
              "fields": [field("id", "Position"), address("from", "From"),
                         address("to", "To"),
                         field("data", "Data for recipient",
                               visible={"ifNotIn": ["0x"]})]},
          "permitForAll(address owner,address operator,bool approved,"
          "uint256 deadline,uint256 nonce,bytes signature)": {
              "intent": "Approve all positions",
              "fields": [address("operator", "Operator"),
                         field("approved", "Allowed"),
                         date("deadline", "Valid until")]},
          "revokeNonce(uint256 nonce)": {
              "intent": "Revoke a permit nonce",
              "fields": [field("nonce", "Nonce")]},
          "subscribe(uint256 tokenId,address newSubscriber,bytes data)": {
              "intent": "Subscribe position",
              "fields": [field("tokenId", "Position"),
                         address("newSubscriber", "Subscriber")]},
          "unsubscribe(uint256 tokenId)": {
              "intent": "Unsubscribe position",
              "fields": [field("tokenId", "Position")]},
          "approve(address spender,uint256 id)": {
              "intent": "Approve position",
              "fields": [address("spender", "Spender"), field("id", "Position")]},
          "setApprovalForAll(address operator,bool approved)": {
              "intent": "Approve all positions",
              "fields": [address("operator", "Operator"), field("approved", "Allowed")]},
          "safeTransferFrom(address from,address to,uint256 id)": {
              "intent": "Transfer position",
              "fields": [field("id", "Position"), address("from", "From"),
                         address("to", "To")]},
          "transferFrom(address from,address to,uint256 id)": {
              "intent": "Transfer position",
              "fields": [field("id", "Position"), address("from", "From"),
                         address("to", "To")]},
      })


# ---- MetricOmm router -------------------------------------------------------

def metric_swap(name, kind):
    single = kind.endswith("single")
    exact_in = kind.startswith("in")
    head = ("address pool,address tokenIn,address tokenOut,bool zeroForOne" if single
            else "address[] tokens,address[] pools,bytes[] extensionDatas,"
                 "uint256 zeroForOneBitMap")
    amounts = ("uint128 amountIn,uint128 amountOutMinimum" if exact_in
               else "uint128 amountOut,uint128 amountInMaximum")
    tail = ",uint128 priceLimitX64,bytes extensionData" if single else ""
    signature = f"{name}(({head},{amounts},address recipient,uint256 deadline{tail}) params)"
    first = "params.tokenIn" if single else "params.tokens.[0]"
    last = "params.tokenOut" if single else "params.tokens.[-1]"
    rows = ([token("params.amountIn", "Send", first),
             token("params.amountOutMinimum", "Receive at least", last)] if exact_in
            else [token("params.amountInMaximum", "Send at most", first),
                  token("params.amountOut", "Receive", last)])
    return signature, {
        "intent": "Swap",
        "fields": rows + [address("params.recipient", "Recipient"),
                          date("params.deadline", "Valid until")]}


metric = dict([
    metric_swap("exactInputSingle", "in_single"),
    metric_swap("exactInput", "in"),
    metric_swap("exactOutputSingle", "out_single"),
    metric_swap("exactOutput", "out"),
])
metric.update({
    "multicall(bytes[] data)": {
        "intent": "Multiple calls",
        "fields": [field("data.[]", "Call", "calldata", SELF_DELEGATECALL)]},
    "sequence((bytes data,uint8 onSuccess,uint8 onFailure)[] calls)": {
        "intent": "Sequence of calls",
        "fields": [{"iteration": "bundled", "label": "Steps", "fields": [
            field("calls.[].data", "Call", "calldata", SELF_DELEGATECALL,
                  separator="Step {index}"),
            field("calls.[].onSuccess", "If it succeeds", "enum",
                  {"$ref": "$.metadata.enums.onSuccess"}),
            field("calls.[].onFailure", "If it fails", "enum",
                  {"$ref": "$.metadata.enums.onFailure"})]}]},
    "externalSwap(address executor,bool payerIsRouter,bool refundAsNative,"
    "(address tokenIn,address tokenOut,uint128 amountInMaximum,"
    "uint128 amountOutMinimum,address externalRouter,bytes externalRouterCalldata,"
    "address recipient,uint256 deadline) params)": {
        "intent": "Swap on an external router",
        "fields": [
            token("params.amountInMaximum", "Send at most", "params.tokenIn"),
            token("params.amountOutMinimum", "Receive at least", "params.tokenOut"),
            address("params.recipient", "Recipient"),
            address("params.externalRouter", "Through"),
            address("executor", "Executor"),
            field("params.externalRouterCalldata", "Router call", "calldata",
                  {"calleePath": "params.externalRouter"}),
            date("params.deadline", "Valid until")]},
    "refundETH()": {"intent": "Refund unused ETH", "fields": []},
    "unwrapWETH9(uint256 amountMinimum,address recipient)": {
        "intent": "Unwrap WETH",
        "fields": [field("amountMinimum", "At least", "amount"),
                   address("recipient", "Recipient")]},
    "sweepToken(address token,uint256 amountMinimum,address recipient)": {
        "intent": "Sweep token",
        "fields": [token("amountMinimum", "At least", "token"),
                   address("recipient", "Recipient")]},
})
for permit in ("selfPermit", "selfPermitIfNecessary"):
    metric[f"{permit}(address token,uint256 value,uint256 deadline,uint8 v,"
           "bytes32 r,bytes32 s)"] = {
        "intent": "Permit the router",
        "fields": [token("value", "Allowance", "token", threshold=MAX256),
                   date("deadline", "Valid until")]}
write("metric-omm-router.json", "Metric", "MetricOmmSimpleRouter",
      ["0x02201e6f13c41506c7bb635d7543f98826229ab7"], metric, {"enums": {
          "onSuccess": {"0": "Continue", "1": "Stop"},
          "onFailure": {"0": "Continue", "1": "Stop", "2": "Revert all"}}})


# ---- Metarouter -------------------------------------------------------------

SPEND = "(uint8 mode,uint256 value)"


def spend(name, label, token_path=None, native=False):
    """A BalanceSpend: an amount (mode 0) or a share of the balance (mode 1)."""
    value = f"~.{name}.value"
    if native:
        amount = field(value, label, "amount")
    elif token_path:
        amount = token(value, label, token_path)
    else:
        amount = field(value, label)
    share = field(value, label, "unit", {"base": "% of balance", "decimals": 4})
    return switch(value, label, f"~.{name}.mode",
                  {"0x00": fmt_case(amount), "0x01": fmt_case(share)})


def to(path="~.recipient", label="Recipient"):
    return address(path, label)


def one(types, intent, fields):
    return tup(f"(({types}) p)", intent, fields)


def metarouter_cases():
    swap_in = (f"address[] pools,address tokenIn,{SPEND} amountIn,"
               "bool payerIsUser,uint256 minAmountOut,address recipient")
    swap_out = ("address[] pools,address tokenIn,uint256 amountOut,"
                "bool payerIsUser,uint256 maxAmountIn,address recipient")
    pools = address("~.p.pools.[]", "Pool")

    def exact_in(kind):
        return one(swap_in, f"{kind} swap exact input", [
            spend("p.amountIn", "Amount in", "~.p.tokenIn"),
            field("~.p.minAmountOut", "Minimum out (output token units)"),
            to("~.p.recipient"), pools, field("~.p.payerIsUser", "Paid by you")])

    def exact_out(kind):
        return one(swap_out, f"{kind} swap exact output", [
            token("~.p.maxAmountIn", "Maximum in", "~.p.tokenIn"),
            field("~.p.amountOut", "Amount out (output token units)"),
            to("~.p.recipient"), pools, field("~.p.payerIsUser", "Paid by you")])

    ica = "(address router,address ism) icaConfig"
    nft = [field("~.tokenId", "Position"), address("~.collection", "Collection")]
    return {
        "0x00": exact_in("CL"),
        "0x01": exact_out("CL"),
        "0x08": exact_in("V2"),
        "0x09": exact_out("V2"),
        "0x04": tup("(address token,address recipient,uint256 minAmount)",
                    "Sweep remaining balance", [
                        token("~.minAmount", "At least", "~.token"), to()]),
        "0x05": tup(f"(address token,address recipient,{SPEND} spend)",
                    "Transfer", [spend("spend", "Amount", "~.token"),
                                 address("~.token", "Token"), to()]),
        "0x0b": tup(f"({SPEND} spend)", "Wrap ETH",
                    [spend("spend", "Amount", native=True)]),
        "0x0c": tup(f"(address recipient,{SPEND} spend)", "Unwrap WETH",
                    [spend("spend", "Amount", native=True), to()]),
        "0x0e": tup("(address asset,address owner,uint256 minBalance)",
                    "Require a minimum balance", [
                        token("~.minBalance", "At least", "~.asset"),
                        address("~.owner", "Holder")]),
        "0x0f": tup(f"(address token,{SPEND} spend)", "Pull tokens from you",
                    [spend("spend", "Amount", "~.token"),
                     address("~.token", "Token")]),
        "0x34": tup("(address collection,uint256 tokenId,address recipient)",
                    "Transfer NFT", nft + [to()]),
        "0x22": one(
            f"address factory,address tokenA,address tokenB,bool createPool,"
            f"{SPEND} spendA,{SPEND} spendB,bool payerAIsUser,bool payerBIsUser,"
            "uint256 amountAMin,uint256 amountBMin,address recipient,"
            "uint256 liquidityMin", "Add liquidity", [
                spend("p.spendA", "Deposit A", "~.p.tokenA"),
                spend("p.spendB", "Deposit B", "~.p.tokenB"),
                token("~.p.amountAMin", "Minimum A", "~.p.tokenA"),
                token("~.p.amountBMin", "Minimum B", "~.p.tokenB"),
                to("~.p.recipient"), address("~.p.factory", "Factory")]),
        "0x23": one(
            f"address pool,{SPEND} lpSpend,bool payerIsUser,uint256 amount0Min,"
            "uint256 amount1Min,address recipient", "Remove liquidity", [
                spend("p.lpSpend", "LP tokens", "~.p.pool"),
                field("~.p.amount0Min", "Minimum token 0"),
                field("~.p.amount1Min", "Minimum token 1"),
                address("~.p.pool", "Pool"), to("~.p.recipient")]),
        "0x24": one(
            "address factory,address token0,address token1,int24 tickSpacing,"
            f"int24 tickLower,int24 tickUpper,{SPEND} spend0,{SPEND} spend1,"
            "bool payerIsUser0,bool payerIsUser1,uint256 amount0Min,"
            "uint256 amount1Min,address recipient,uint160 sqrtPriceX96,"
            "uint256 deadline", "Mint CL position", [
                spend("p.spend0", "Deposit 0", "~.p.token0"),
                spend("p.spend1", "Deposit 1", "~.p.token1"),
                token("~.p.amount0Min", "Minimum 0", "~.p.token0"),
                token("~.p.amount1Min", "Minimum 1", "~.p.token1"),
                field("~.p.tickLower", "Lower tick"),
                field("~.p.tickUpper", "Upper tick"),
                to("~.p.recipient"), date("~.p.deadline", "Valid until")]),
        "0x25": one(
            f"address factory,uint256 tokenId,{SPEND} spend0,{SPEND} spend1,"
            "bool payerIsUser0,bool payerIsUser1,uint256 amount0Min,"
            "uint256 amount1Min,uint256 deadline", "Increase CL liquidity", [
                field("~.p.tokenId", "Position"),
                spend("p.spend0", "Deposit 0"), spend("p.spend1", "Deposit 1"),
                field("~.p.amount0Min", "Minimum token 0"),
                field("~.p.amount1Min", "Minimum token 1"),
                date("~.p.deadline", "Valid until")]),
        "0x26": tup(
            "(address factory,(uint256 tokenId,uint128 liquidity,uint256 amount0Min,"
            "uint256 amount1Min,uint256 deadline) p,bool decreaseAll)",
            "Decrease CL liquidity", [
                field("~.p.tokenId", "Position"),
                switch("~.p.liquidity", "Liquidity", "~.decreaseAll",
                       {"0x01": {"label": "All of it"},
                        "0x00": {"format": "raw"}}),
                field("~.p.amount0Min", "Minimum token 0"),
                field("~.p.amount1Min", "Minimum token 1")]),
        "0x27": tup(
            "(address factory,(uint256 tokenId,address recipient,uint128 amount0Max,"
            "uint128 amount1Max) p)", "Collect CL fees", [
                field("~.p.tokenId", "Position"), to("~.p.recipient")]),
        "0x28": tup("(address factory,uint256 tokenId)", "Burn CL position",
                    [field("~.tokenId", "Position")]),
        "0x29": tup("(address gauge,bytes payload)", "Stake in gauge", [
            address("~.gauge", "Gauge"),
            field("~.payload", "Position or amount (encoded)")]),
        "0x2a": tup("(address gauge,bytes payload,bool allowPenalty)",
                    "Unstake from gauge", [
                        address("~.gauge", "Gauge"),
                        field("~.payload", "Position or amount (encoded)"),
                        field("~.allowPenalty", "Accept penalty")]),
        "0x2d": tup(
            "(address gauge,address recipient,uint256[] tokenIds,bool allowPenalty)",
            "Claim gauge rewards", [
                address("~.gauge", "Gauge"), to(),
                field("~.tokenIds.[]", "Position"),
                field("~.allowPenalty", "Accept penalty")]),
        "0x2f": tup("(address pool,address recipient,bool claimRouterFees)",
                    "Claim V2 pool fees", [address("~.pool", "Pool"), to()]),
        "0x30": tup(
            f"({SPEND} spend,bool payerIsUser,uint48 stakingWeeks,bool isPermanent,"
            "address recipient)", "Create stake", [
                spend("spend", "Amount"),
                field("~.isPermanent", "Permanent"),
                field("~.stakingWeeks", "Lock duration (weeks)"),
                to()]),
        "0x32": tup("(uint256 tokenId,uint256 amount,address relay,address recipient)",
                    "Deposit into relay", [
                        field("~.tokenId", "Stake"), field("~.amount", "Amount"),
                        address("~.relay", "Relay"), to()]),
        "0x12": one(
            f"address token,address bridge,{SPEND} spend,uint256 messageFee,"
            f"{SPEND} maxFee,uint32 domain,address recipient,{ica},"
            "bytes32 targetRouter", "Bridge tokens", [
                spend("p.spend", "Amount", "~.p.token"),
                field("~.p.domain", "Destination domain"),
                to("~.p.recipient", "Recipient on destination"),
                spend("p.maxFee", "Maximum fee", "~.p.token"),
                field("~.p.messageFee", "Message fee", "amount"),
                address("~.p.bridge", "Bridge")]),
        "0x13": one(
            "uint32 domain,bytes32 commitment,uint256 messageFee,uint256 tokenFee,"
            f"address hook,bytes hookMetadata,{ica}",
            "Commit to calls on another chain", [
                field("~.p.domain", "Destination domain"),
                field("~.p.commitment", "Hidden calls (hash)"),
                field("~.p.messageFee", "Message fee", "amount"),
                field("~.p.tokenFee", "Token fee"),
                address("~.p.hook", "Hook"),
                address("~.p.icaConfig.router", "Account router")]),
        "0x14": one(
            f"{SPEND} spend,bool payerIsUser,address recipient,uint256 gasLimit,"
            "address refundRecipient,uint256 messageFee", "Redeem", [
                spend("p.spend", "Amount"),
                to("~.p.recipient"),
                field("~.p.messageFee", "Message fee", "amount"),
                address("~.p.refundRecipient", "Fee refunds to")]),
        # A sub-plan has no deadline. It is shown through the two-argument
        # entry below, which the contract itself does not expose.
        "0x21": {"format": "calldata",
                 "params": {"calleePath": "@.to", "selector": "0x24856bc3"}},
        "$default": "reject",
    }


meta_commands = {
    "iteration": "bundled",
    "fields": [
        field("commands.[]", "May fail", "enum",
              {"$ref": "$.metadata.enums.allowRevert", "mask": "0x80"}),
        {"path": "inputs.[]", "label": "Command",
         "switch": {"expression": {"path": "commands.[]", "mask": "0x7f"},
                    "cases": metarouter_cases()}},
    ],
}
write("metarouter.json", "Dromos", "Metarouter",
      ["0x0fef9e88a7b76bcdbf451780c6774fe32965ee98"], {
          "execute(bytes commands,bytes[] inputs,uint256 deadline)": {
              "intent": "Metarouter batch",
              "fields": [meta_commands, date("deadline", "Valid until")]},
          "execute(bytes commands,bytes[] inputs)": {
              "intent": "Sub-plan", "fields": [meta_commands]},
      }, ALLOW_REVERT)


# ---- MetaMask DelegationManager ---------------------------------------------

# DelegationManager asks the account that granted the permission to make the
# calls: the delegator of the last delegation. Without a delegation, that is the
# sender.
def account_call(callee):
    return {"label": "Account", "interaction": {
        "calleePath": callee,
        "signature": "executeFromExecutor(bytes32,bytes)",
        "args": [{"path": "#.modes.[]"}, {"path": "#.executionCallDatas.[]"}]}}


delegations = ("((address delegate,address delegator,bytes32 authority,"
               "(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,"
               "bytes signature)[] chain)")
NO_DELEGATIONS = "0x" + "20".zfill(64) + "0" * 64
write("delegation-manager.json", "MetaMask", "DelegationManager",
      ["0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3"], {
          "redeemDelegations(bytes[] permissionContexts,bytes32[] modes,"
          "bytes[] executionCallDatas)": {
              "intent": "Redeem delegated permissions",
              "fields": [{"iteration": "bundled", "label": "Executions",
                          "fields": [
                  switch("permissionContexts.[]", "Authority",
                         "permissionContexts.[].[0:64]", {
                             NO_DELEGATIONS: tup(delegations, "Your own account", [
                                 account_call("@.from")]),
                             "$default": tup(delegations, "Delegation chain", [
                                 account_call("~.chain.[-1].delegator"),
                                 {"path": "~.chain.[]", "fields": [
                                     address("delegator", "Granted by"),
                                     address("delegate", "Granted to")]},
                                 field("~.chain.[].caveats.[].enforcer",
                                       "Restriction", "addressName")])}),
              ]}]},
      })

# The implementation that accounts run through EIP-7702.
execution = {"format": "customEncoding", "params": {"type": "object", "entries": [
    {"name": "target", "label": "Target", "format": "addressName",
     "schema": {"type": "packed_address", "length": 20}},
    {"name": "value", "label": "Value", "format": "amount",
     "schema": {"type": "packed_uint", "length": 32}},
    {"name": "callData", "label": "Call", "format": "calldata",
     "schema": {"type": "packed_bytes", "toEnd": True},
     "params": {"calleePath": "~.target", "amountPath": "~.value",
                "operation": "CALL"}}]}}
write("eip7702-stateless-delegator.json", "MetaMask", "EIP7702StatelessDeleGator",
      ["0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B"], {
          "executeFromExecutor(bytes32 mode,bytes executionCalldata)": {
              "intent": "Execute from the account",
              "fields": [
                  field("mode.[1:2]", "If it fails", "enum",
                        {"$ref": "$.metadata.enums.execType"}),
                  switch("executionCalldata", "Call", "mode.[0:1]", {
                      "0x00": execution,
                      "0x01": {"(address target,uint256 value,bytes callData)[]": {
                          "intent": "Batch", "fields": [
                              {"path": "~.[]", "fields": [
                                  address("target", "Target"),
                                  field("value", "Value", "amount"),
                                  field("callData", "Call", "calldata",
                                        {"calleePath": "target",
                                         "amountPath": "value",
                                         "operation": "CALL"})]}]}},
                      # The account reverts on any other type of call.
                      "$default": "reject"}),
              ]},
      }, {"enums": {"execType": {"0": "Revert everything", "1": "Continue"}}})


# ---- Safe and MultiSend -----------------------------------------------------

OPERATION = {"expression": "operation",
             "cases": {"0x00": "CALL", "0x01": "DELEGATECALL"}}
safe_call = [
    field("operation", "Operation", "enum",
          {"$ref": "$.metadata.enums.operation"}),
    address("to", "To"),
    field("value", "Value", "amount"),
    field("data", "Transaction", "calldata", {
        "calleePath": "to", "amountPath": "value", "operation": OPERATION}),
]
write("safe.json", "Safe", "Safe", [
    "0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552",  # 1.3.0
    "0x3E5c63644E683549055b9Be8653de26E0B4CD36E",  # 1.3.0 L2
    "0xfb1bffC9d739B8D520DaF37dF666da4C687191EA",  # 1.3.0 L2 eip155
    "0x41675C099F32341bf84BFc5382aF534df5C7461a",  # 1.4.1
    "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762",  # 1.4.1 L2
    "0xFf51A5898e281Db6DfC7855790607438dF2ca44b",  # 1.5.0
    "0xEdd160fEBBD92E350D4D398fb636302fccd67C7e",  # 1.5.0 L2
], {
    "execTransaction(address to,uint256 value,bytes data,uint8 operation,"
    "uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,"
    "address refundReceiver,bytes signatures)": {
        "intent": "Execute Safe transaction",
        "fields": [
            *safe_call,
            field("gasPrice", "Refund gas price", "raw",
                  visible={"ifNotIn": [0]}),
            field("gasToken", "Refund token", "addressName",
                  visible={"ifNotIn": [ZERO]}),
            field("refundReceiver", "Refund to", "addressName",
                  visible={"ifNotIn": [ZERO]}),
        ]},
    # A module asks the Safe to make a call.
    "execTransactionFromModule(address to,uint256 value,bytes data,"
    "uint8 operation)": {"intent": "Execute from a module", "fields": safe_call},
}, {"enums": {"operation": {"0": "Call", "1": "Delegate call"}}})


def multisend(call_only):
    operation = {"name": "operation", "label": "Operation", "format": "enum",
                 "params": {"$ref": "$.metadata.enums.operation"},
                 "schema": {"type": "packed_uint", "length": 1}}
    if call_only:
        # The contract reverts on anything but CALL, so there is no row.
        operation = {"name": "operation", "visible": {"mustMatch": [0]},
                     "schema": {"type": "packed_uint", "length": 1}}
    return {"multiSend(bytes transactions)": {
        "intent": "Execute batch",
        # MultiSend reverts on a normal call. MultiSendCallOnly does not, and
        # then makes the calls itself.
        "callTypes": ["CALL", "DELEGATECALL"] if call_only else ["DELEGATECALL"],
        "fields": [{
            "path": "transactions", "format": "customEncoding",
            "params": {"type": "sequence", "element": {"type": "object", "entries": [
                operation,
                {"name": "to", "label": "To", "format": "addressName",
                 "schema": {"type": "packed_address", "length": 20}},
                {"name": "value", "label": "Value", "format": "amount",
                 "schema": {"type": "packed_uint", "length": 32}},
                {"name": "dataLength", "visible": "never",
                 "schema": {"type": "packed_uint", "length": 32}},
                {"name": "data", "label": "Data", "format": "calldata",
                 "schema": {"type": "packed_bytes", "lengthPath": "~.dataLength"},
                 "params": {
                     "calleePath": "~.to", "amountPath": "~.value",
                     "operation": {"expression": "~.operation", "cases": {
                         "0x00": "CALL", "0x01": "DELEGATECALL"}}}},
            ]}}}]}}


write("safe-multisend.json", "Safe", "MultiSend", [
    "0xA238CBeb142c10Ef7Ad8442C6D1f9E89e07e7761",  # 1.3.0
    "0x998739BFdAAdde7C933B942a68053933098f9EDa",  # 1.3.0 eip155
    "0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526",  # 1.4.1
    "0x218543288004CD07832472D464648173c77D7eB7",  # 1.5.0
], multisend(False), {"enums": {"operation": {"0": "Call", "1": "Delegate call"}}})
write("safe-multisend-call-only.json", "Safe", "MultiSendCallOnly", [
    "0x40A2aCCbd92BCA938b02010E17A5b8929b49130D",  # 1.3.0
    "0xA1dabEF33b3B82c7814B6D82A79e50F4AC44102B",  # 1.3.0 eip155
    "0x9641d764fc13c8B624c04430C7356C1C7C8102e2",  # 1.4.1
    "0xA83c336B20401Af773B6219BA5027174338D1836",  # 1.5.0
], multisend(True))


# ---- MetaMask MetaSwap ------------------------------------------------------

# Ids seen in 2,999 mainnet swaps. Their adapters are unverified, but all are
# registered with the selector of
# swap(address,address,address,uint256,uint256,bytes,uint256,address,bool),
# whose first argument the router fills with the sender. The router never lets
# an id be registered twice.
AGGREGATORS = [
    "oneInchV6FeeDynamic", "uniswapPermit212FeeDynamic", "0xV2",
    "kyberSwapFeeDynamic", "binanceFeeDynamic", "mayanFeeDynamic",
    "bitgetFeeDynamic", "relayAdapterV3_2", "relayNativeAdapterV3_2",
    "pancakeSwapRouterFeeDynamic",
]

# `data` is the rest of the adapter's arguments. The offset to `swapData` is
# counted from the sender, 32 bytes before `data`, so it is read as a number.
SWAP_DATA = ("(address tokenFrom,address tokenTo,uint256 amountFrom,"
             "uint256 minAmount,uint256 swapDataOffset,uint256 fee,"
             "address feeWallet,bool feeOnOutput)")


def fee_in(token_path):
    return fmt_case(token("~.fee", "Fee", token_path))


swap_tuple = tup(SWAP_DATA, "Swap", [
    token("~.minAmount", "Receive at least", "~.tokenTo"),
    switch("~.fee", "Fee", "~.feeOnOutput",
           {"0x00": fee_in("#.tokenFrom"), "0x01": fee_in("~.tokenTo")}),
])

write("metaswap.json", "MetaMask", "MetaSwap",
      ["0x881d40237659c251811cec9c364ef91dc08d300c"], {
          "swap(string aggregatorId,address tokenFrom,uint256 amount,bytes data)": {
              "intent": "Swap",
              "fields": [
                  field("aggregatorId", "Aggregator"),
                  token("amount", "Send", "tokenFrom"),
                  switch("data", "Swap terms", "aggregatorId",
                         {name: swap_tuple for name in AGGREGATORS}),
              ]}})


# ---- MetaMask MetaBridge ----------------------------------------------------

# The router always calls IAdapter.bridge and fills in only its first argument,
# so `data` has one layout for every adapter and 2.1 byte slices read it:
# adapter, spender, destChain, srcToken, destToken, srcAmount, data, fee,
# feeWallet. The destination recipient is inside the inner, adapter-specific
# data and is not shown.
def word(i, address_bytes=False):
    return f"data.[{32 * i + (12 if address_bytes else 0)}:{32 * (i + 1)}]"


write("metabridge.json", "MetaMask", "MetaBridge",
      ["0x0439e60f02a8900a951603950d8d4527f400c3f1"], {
          "bridge(string adapterId,address tokenFrom,uint256 amount,bytes data)": {
              "intent": "Bridge",
              "fields": [
                  field("adapterId", "Bridge"),
                  token("amount", "Send", "tokenFrom"),
                  field("@.value", "ETH sent with the transaction", "amount",
                        visible={"ifNotIn": [0]}),
                  token(word(5), "Amount bridged", "tokenFrom"),
                  token(word(7), "Fee", "tokenFrom"),
                  field(word(2), "Destination chain", "chainId"),
                  address(word(4, True), "Destination token"),
                  address(word(0, True), "Bridge contract"),
              ]}})


# ---- OKX DexRouter ----------------------------------------------------------

# Token words carry flags in their upper bytes, so the address is the last 20
# bytes. The router reads words appended after the arguments, the last of which
# usually names a fee: flag (6 bytes), rate in 1e-9 (6), recipient (20). It
# searches backwards for that word, so these fixed positions can miss it; the
# contract caps the fee at 3%.
OKX_ETH = [ZERO, "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE"]
FLAGS = {kind: [f"0x{p}0afc2{d}" for d in ("aaa", "bbb")]
         for kind, p in (("one", "3ca2"), ("two", "2222"), ("many", "8888"))}
ALL_FLAGS = [f for group in FLAGS.values() for f in group]


def by_flag(path, label, cases, default):
    return switch(path, label, "@.data.[-32:-26]",
                  {**cases, "$default": {"label": default}})


def rate(label):
    return {"format": "customEncoding", "params": {"type": "object", "entries": [
        {"name": "rate", "label": label, "format": "unit",
         "params": {"base": "%", "decimals": 7},
         "schema": {"type": "packed_uint", "length": 6}}]}}


def okx_fee():
    on_top = {"label": "Charged on top of the amount sent"}
    from_output = {"label": "Taken from the amount received"}
    many = {"label": "Three or more, up to 3% in total", "intent": "warning"}
    return [
        by_flag("@.data.[-32:-26]", "Router fee",
                {f: on_top if f.endswith("aaa") else from_output
                 for f in ALL_FLAGS},
                "No fee found. Up to 3% may still be charged"),
        by_flag("@.data.[-26:-20]", "Fee rate",
                {f: rate("Fee rate") for f in ALL_FLAGS}, "Unknown"),
        by_flag("@.data.[-90:-84]", "Second fee",
                {**{f: {"label": "None"} for f in FLAGS["one"]},
                 **{f: rate("Second fee rate") for f in FLAGS["two"]},
                 **{f: many for f in FLAGS["many"]}}, "Unknown"),
    ]


def okx_amount(path, label, token_path):
    return field(path, label, "tokenAmount",
                 {"tokenPath": token_path, "nativeCurrencyAddress": OKX_ETH})


def okx_recipient(path):
    return address(path, "Recipient") | {"visible": {"ifNotIn": [ZERO]}}


BASE_REQUEST = ("(uint256 fromToken,address toToken,uint256 fromTokenAmount,"
                "uint256 minReturnAmount,uint256 deadLine) baseRequest")
ROUTER_PATHS = ("(address[] mixAdapters,address[] assetTo,uint256[] rawData,"
                "bytes[] extraData,uint256 fromToken)[] paths")
dag = [okx_amount("baseRequest.fromTokenAmount", "Send",
                  "baseRequest.fromToken.[-20:]"),
       okx_amount("baseRequest.minReturnAmount", "Receive at least",
                  "baseRequest.toToken"),
       *okx_fee(),
       date("baseRequest.deadLine", "Valid until")]
# The output token is read from the last pool on chain, so it cannot be named.
unx = [okx_amount("amount", "Send", "srcToken.[-20:]"),
       field("minReturn", "Receive at least (raw units)"),
       address("pools.[-1].[-20:]", "Last pool"),
       *okx_fee()]

write("dexrouter.json", "OKX", "DexRouter",
      ["0x8feab81d36e7576107d5de0758c1b839be31b4f6"], {
          f"dagSwapTo(uint256 orderId,address receiver,{BASE_REQUEST},{ROUTER_PATHS})": {
              "intent": "Swap",
              "fields": dag + [okx_recipient("receiver")]},
          f"dagSwapByOrderId(uint256 orderId,{BASE_REQUEST},{ROUTER_PATHS})": {
              "intent": "Swap", "fields": dag},
          "unxswapTo(uint256 srcToken,uint256 amount,uint256 minReturn,address receiver,bytes32[] pools)": {
              "intent": "Swap", "fields": unx + [okx_recipient("receiver")]},
          "unxswapByOrderId(uint256 srcToken,uint256 amount,uint256 minReturn,bytes32[] pools)": {
              "intent": "Swap", "fields": unx},
      })


# ---- Universal Router SwapProxy ---------------------------------------------

def inside_proxy(node):
    """The router's "sender" is the proxy when the proxy calls it."""
    if isinstance(node, list):
        return [inside_proxy(x) for x in node]
    if not isinstance(node, dict):
        return node
    node = {k: inside_proxy(v) for k, v in node.items()}
    renamed = {"Receive what is owed":
               "Receive into the SwapProxy contract, not your wallet"}
    if node.get("intent") in renamed:
        node["intent"] = renamed[node["intent"]]
    if node.get("label") == "Paid by you":
        node["label"] = "Paid by the SwapProxy"
    cases = node.get("cases", {})
    default = cases.get("$default")
    params = default.get("params", {}) if isinstance(default, dict) else {}
    if params.get("senderAddress") == [MSG_SENDER]:
        del params["senderAddress"]
        node["cases"] = {MSG_SENDER: {"label": "The SwapProxy contract, not you"},
                         **cases}
    return node


# The command layouts are those of this router, so no other one is accepted.
PROXY_ROUTER = "0x23617e59a5925b2a4bf75d73ff6711cd0b29de85"
write("swap-proxy.json", "Uniswap", "SwapProxy",
      ["0x02e5be68d46dac0b524905bff209cf47ee6db2a9"], {
          "execute(address router,address token,uint256 amount,bytes commands,bytes[] inputs,uint256 deadline)": {
              "intent": "Swap through SwapProxy",
              "fields": [
                  field("router", "Router check",
                        visible={"mustMatch": [PROXY_ROUTER]}),
                  address("router", "Router"),
                  token("amount", "Send", "token"),
                  inside_proxy(router_commands(True, "0x7f")),
                  date("deadline", "Valid until"),
              ]}}, ALLOW_REVERT)


# ---- Zodiac Roles -----------------------------------------------------------

# Each module and the Safe that it asks to make the call. The calldata does not
# name the Safe. The owner of a module can change it with `setTarget`.
SAFE_OF = {
    "0x4805a4608449a14d76fb3ab55ed9190155cdc0cb":
        "0x5a209e1dda43cd42a0867b14c740b14fe4c1068b",
    "0x6d403019acdc3b1fbad428ebc93b779a28a4a968":
        "0x5a4dd5e21729cdd49faa8e059e3b9ba5bc4753c1",
    "0xbdba16ee8600a5af27eec88e00abed7eb09413ab":
        "0x4371e7ec29bbb60872e15c5123c3cac948967eb7",
    "0xcd8fd10d64160136972fdafb0f6b017e199b056e":
        "0xa0b6ed69e191a820e53523301fbd13ffa3ff5b58",
    "0x4ea71943cfc50e5083997e8382af0a112d917636":
        "0xa34195fe56b71a8993f4b90008217bd420ab32bd",
    "0xa658aba603d2399908a964d2267bb4d31a656896":
        "0x7552b3764b5e34a4d15565836885daa50c35ab85",
    "0xa3a9f8d1e7c417d29e768b7af4f2484bbd60df52":
        "0x43a876bc4599eb19a06cf6e2628190d86ae10844",
    "0x73680c77cc77b1b10ee862d61241646a8359b3b2":
        "0x85c6b4e92fc64fdcbf0434aca6cc9b3d8404bc9e",
}
write("zodiac-roles.json", "Gnosis Guild", "Roles", list(SAFE_OF), {
    "execTransactionWithRole(address to,uint256 value,bytes data,uint8 operation,bytes32 roleKey,bool shouldRevert)": {
        "intent": "Execute with a role",
        "fields": [
            {"label": "Safe", "interaction": {
                "callee": {"map": "$.metadata.maps.safes", "keyPath": "@.to"},
                "signature":
                    "execTransactionFromModule(address,uint256,bytes,uint8)",
                "args": [{"path": "to"}, {"path": "value"}, {"path": "data"},
                         {"path": "operation"}]}},
            field("roleKey", "Role"),
            field("shouldRevert", "Revert if the call fails"),
        ]}}, {"maps": {"safes": {"values": SAFE_OF}}})


# ---- Seaport ----------------------------------------------------------------

# Only the two functions the registry descriptor lacks. Item types: 0 native,
# 1 ERC-20, 2 ERC-721, 3 ERC-1155, 4 and 5 NFTs chosen by a Merkle root.
def item(path, side, extra):
    def by_type(at, label, cases):
        return switch(at, label, "itemType", {**cases, "$default": "reject"})

    native = fmt_case(field("startAmount", "", "amount"))
    erc20 = fmt_case(token("startAmount", "", "token"))
    count = {"format": "raw"}
    nft = {"format": "nftName", "params": {"collectionPath": "token"}}
    fungible = {"label": "None"}
    chosen = {"label": "Any accepted by the order"}

    def amount(at, label):
        return by_type(at, label, {
            "0x00": native, "0x01": {"format": "tokenAmount",
                                     "params": {"tokenPath": "token"}},
            "0x02": count, "0x03": count, "0x04": count, "0x05": count})

    return {"path": path, "fields": [
        by_type("itemType", side, {
            "0x00": {"label": "ETH"}, "0x01": {"label": "Token"},
            "0x02": {"label": "NFT"}, "0x03": {"label": "Multi-token"},
            "0x04": {"label": "NFT"}, "0x05": {"label": "Multi-token"}}),
        address("token", "Contract") | {"visible": {"ifNotIn": [ZERO]}},
        by_type("identifierOrCriteria", "Token ID", {
            "0x00": fungible, "0x01": fungible, "0x02": nft, "0x03": nft,
            "0x04": chosen, "0x05": chosen}),
        amount("startAmount", "Amount"),
        amount("endAmount", "Amount at end of order"),
        *extra,
    ]}


ORDER_PARAMETERS = (
    "(address offerer,address zone,(uint8 itemType,address token,uint256 identifierOrCriteria,uint256 startAmount,uint256 endAmount)[] offer,"
    "(uint8 itemType,address token,uint256 identifierOrCriteria,uint256 startAmount,uint256 endAmount,address recipient)[] consideration,"
    "uint8 orderType,uint256 startTime,uint256 endTime,bytes32 zoneHash,uint256 salt,bytes32 conduitKey,uint256 totalOriginalConsiderationItems) parameters")
ADVANCED = f"({ORDER_PARAMETERS},uint120 numerator,uint120 denominator,bytes signature,bytes extraData)[] orders"
RESOLVERS = "(uint256 orderIndex,uint8 side,uint256 index,uint256 identifier,bytes32[] criteriaProof)[] criteriaResolvers"
COMPONENTS = "(uint256 orderIndex,uint256 itemIndex)"

orders = {"path": "orders.[]", "label": "Order", "fields": [
    address("parameters.offerer", "Offered by"),
    item("parameters.offer.[]", "Gives", []),
    item("parameters.consideration.[]", "Asks for",
         [address("recipient", "Paid to")]),
    field("numerator", "Part to fill"),
    field("denominator", "Out of"),
    date("parameters.endTime", "Order expires"),
]}

write("seaport.json", "OpenSea", "Seaport",
      ["0x0000000000000068f116a894984e2db1123eb395"], {
          f"fulfillAvailableAdvancedOrders({ADVANCED},{RESOLVERS},{COMPONENTS}[][] offerFulfillments,{COMPONENTS}[][] considerationFulfillments,bytes32 fulfillerConduitKey,address recipient,uint256 maximumFulfilled)": {
              "intent": "Fill the orders that are still open",
              "fields": [orders,
                         field("criteriaResolvers.[].identifier", "NFT chosen"),
                         field("maximumFulfilled", "Fill at most"),
                         address("recipient", "Send items to")
                         | {"visible": {"ifNotIn": [ZERO]}}]},
          f"matchAdvancedOrders({ADVANCED},{RESOLVERS},({COMPONENTS}[] offerComponents,{COMPONENTS}[] considerationComponents)[] fulfillments,address recipient)": {
              "intent": "Match orders with each other",
              "fields": [orders,
                         field("criteriaResolvers.[].identifier", "NFT chosen"),
                         address("recipient", "Send what is left to")
                         | {"visible": {"ifNotIn": [ZERO]}}]},
      })
