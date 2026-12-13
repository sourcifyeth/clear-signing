/** What a signer must not be able to miss in a Safe batch or a delegation. */
import { describe, expect, it } from "vitest";
import { descriptors, problems } from "./corpus.js";
import {
  A,
  abi,
  B,
  call,
  codes,
  formatWith,
  packed,
  rows,
  uint,
} from "./helpers.js";

const MULTISEND = "0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526";
const CALL_ONLY = "0x9641d764fc13c8B624c04430C7356C1C7C8102e2";
const DELEGATION = "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3";

const entry = (operation: number, to: string, value: number, data = "0x") =>
  packed(
    uint(operation, 1),
    to,
    uint(value, 32),
    uint((data.length - 2) / 2, 32),
    data,
  );

const batch = (to: string, ...entries: string[]) =>
  formatWith(descriptors, {
    to,
    from: B,
    data: call("multiSend(bytes transactions)", {
      transactions: packed(...entries),
    }),
  });

/** Rows without their indentation. */
const lines = (model: Parameters<typeof rows>[0]) =>
  rows(model).map((r) => r.trim());

describe("MultiSend", () => {
  it("shows the recipient and value of a plain transfer", async () => {
    for (const contract of [MULTISEND, CALL_ONLY]) {
      const out = lines(await batch(contract, entry(0, A, 5)));
      expect(out).toContain(`To: ${A}`);
      expect(out).toContain("Value: 5");
    }
  });

  it("shows which entry is a delegatecall", async () => {
    const out = lines(
      await batch(
        MULTISEND,
        entry(0, A, 0, "0x12345678"),
        entry(1, B, 0, "0x12345678"),
      ),
    );
    expect(out.filter((r) => /Operation|CALL/.test(r))).toEqual([
      "Operation (1 = delegate call): 0",
      "<CALL>",
      "Operation (1 = delegate call): 1",
      "<DELEGATECALL>",
    ]);
  });

  it("warns about a delegatecall that CallOnly would revert on", async () => {
    const model = await batch(CALL_ONLY, entry(1, A, 0, "0x12345678"));
    expect(JSON.stringify(model)).toContain("MUSTMATCH_VIOLATION");
  });

  it("rejects a batch whose last entry is cut short", async () => {
    const whole = entry(0, A, 0, "0x12345678");
    const model = await batch(MULTISEND, whole.slice(0, -2));
    expect(codes(model)).toEqual(["INVALID_FOR_INPUT"]);
  });
});

describe("DelegationManager", () => {
  const redeem = (mode: string, execution: string) =>
    formatWith(descriptors, {
      to: DELEGATION,
      from: B,
      data: call(
        "redeemDelegations(bytes[] permissionContexts,bytes32[] modes,bytes[] executionCallDatas)",
        {
          permissionContexts: [
            abi(
              "(address delegate,address delegator,bytes32 authority,(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,bytes signature)[] chain",
              {
                chain: [
                  {
                    delegate: B,
                    delegator: A,
                    authority: "0x" + "ff".repeat(32),
                    caveats: [],
                    salt: 1,
                    signature: "0x",
                  },
                ],
              },
            ),
          ],
          modes: [mode.padEnd(66, "0")],
          executionCallDatas: [execution],
        },
      ),
    });

  it("shows a delegatecall execution as one", async () => {
    const model = await redeem("0xff", packed(A, "0x12345678"));
    expect(problems(model)).toEqual([]);
    expect(lines(model)).toContain("<DELEGATECALL>");
  });

  it("rejects a static call type", async () => {
    const model = await redeem("0xfe", packed(A, "0x12345678"));
    expect(codes(model)).toEqual(["REJECTED_BY_DESCRIPTOR"]);
  });

  it("shows a try-mode execution as one that may continue", async () => {
    const model = await redeem("0x0001", packed(A, uint(0, 32)));
    expect(lines(model)).toContain("If it fails: Continue");
  });
});
