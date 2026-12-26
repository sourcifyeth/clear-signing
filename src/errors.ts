/** Errors that abort clear signing of a whole call. */

import type { WarningCode } from "./types.js";

export class FormatError extends Error {
  constructor(
    readonly code: WarningCode,
    message: string,
  ) {
    super(message);
  }
}

/** The descriptor breaks one of its own rules. */
export function invalidDescriptor(message: string): never {
  throw new FormatError("INVALID_DESCRIPTOR", message);
}

/** The descriptor is valid but cannot decode this input. */
export function invalidForInput(message: string): never {
  throw new FormatError("INVALID_FOR_INPUT", message);
}
