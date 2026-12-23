import {
  DEFAULT_REPO,
  DEFAULT_REF,
  fetchOptionalRegistryFile,
  fetchRegistryFile,
  fetchSchemaFile,
  hasUriScheme,
  isHttpUrl,
} from "./github-registry-client.js";
import { computeEncodeType } from "./eip712.js";
import { fetchPrebuiltRegistryIndex } from "./github-registry-index.js";
import {
  attestationPathForDescriptor,
  computeDescriptorHash,
  isAttestationRevoked,
  verifyAttestation,
} from "./attestations.js";
import type {
  AttestationOptions,
  ChainClient,
  CustomResolverOptions,
  Descriptor,
  DescriptorResolver,
  GitHubResolverOptions,
  GitHubSource,
  OffchainAttestation,
  TokenStandard,
  TrustedTokens,
  TypedData,
  Warning,
} from "./types.js";
import { buildBundledTokenDescriptor } from "./bundled-descriptors.js";
import {
  bytesToHex,
  hexToBytes,
  keccak256,
  normalizeAddress,
  parseChainId,
  toChecksumAddress,
  utf8ToBytes,
  warn,
} from "./utils.js";

interface SchemaCheckTarget {
  descriptorPath: string;
  schemaRef: unknown;
}

type ResolveIncludesResult =
  | { descriptor: Descriptor; schemaChecks: SchemaCheckTarget[] }
  | { warning: Warning };

type ResolveDescriptorResult =
  { descriptor: Descriptor } | { warning: Warning };

/**
 * Builds a {@link DescriptorResolver} from the supplied options. For
 * `{ type: "github" }` without an explicit `options.index`, fetches the
 * prebuilt registry index up front (no caching — recreating the resolver
 * triggers another fetch). For `{ type: "custom" }`, returns the user-built
 * resolver unchanged.
 */
async function createResolver(
  options: GitHubResolverOptions | CustomResolverOptions = {
    type: "github",
  },
): Promise<DescriptorResolver> {
  switch (options.type) {
    case "custom":
      return options.resolver;
    case "github": {
      const source: GitHubSource = {
        repo: options.githubSource?.repo ?? DEFAULT_REPO,
        ref: options.githubSource?.ref ?? DEFAULT_REF,
      };
      const index = options.index ?? (await fetchPrebuiltRegistryIndex(source));
      return {
        index,
        fetchDescriptor: async (path) =>
          (await fetchRegistryFile(path, source)) as Descriptor,
        fetchAttestation: async (path, attester) =>
          (await fetchOptionalRegistryFile(
            attestationPathForDescriptor(path, attester),
            source,
          )) as OffchainAttestation | null,
        fetchSchema: async (schemaRef, descriptorPath) =>
          isHttpUrl(schemaRef)
            ? fetchSchemaFile(schemaRef)
            : fetchRegistryFile(
                resolveIncludePath(descriptorPath, schemaRef),
                source,
              ),
      };
    }
  }
}

/**
 * Resolves a calldata descriptor by `(chainId, contractAddress)`. Returns
 * a `{ descriptor }` envelope on success, or a `{ warning }` envelope when
 * resolution fails:
 *
 * - `NO_DESCRIPTOR` — nothing is indexed for the pair.
 * - `CYCLIC_INCLUDES` — the `includes` chain self-references.
 * - `ATTESTATION_OPTIONS_INCOMPLETE` — an `options.attestations` policy is
 *   set, but `chainClient` is missing or the resolver has no
 *   `fetchAttestation`.
 * - `NO_TRUSTED_ATTESTATION` — no trusted attester has a valid attestation
 *   for the descriptor. The policy reads revocation state through
 *   `chainClient`.
 *
 * If no descriptor is indexed for the chain and address, the method also checks
 * the optional `options.trustedTokens` list for a matching trusted token. In case
 * of a matching trusted token, a token descriptor is generated on the fly. The
 * attestation policy does not apply to these bundled descriptors.
 */
export async function resolveCalldataDescriptor(
  chainId: number,
  to: string,
  options?: GitHubResolverOptions | CustomResolverOptions,
  chainClient?: ChainClient,
): Promise<ResolveDescriptorResult> {
  const resolver = await createResolver(options);
  const path =
    resolver.index.calldataIndex[`eip155:${chainId}:${normalizeAddress(to)}`];
  if (path) {
    const resolved = await resolveWithIncludes(resolver, path);
    if ("warning" in resolved) return resolved;
    const attested = await applyAttestationPolicy(
      resolver,
      path,
      { descriptor: resolved.descriptor },
      options?.attestations,
      chainClient,
    );
    if ("warning" in attested) return attested;
    const schemaWarning = await validateDescriptorSchemas(
      resolver,
      resolved.schemaChecks,
    );
    return schemaWarning ? { warning: schemaWarning } : attested;
  }

  // No registry descriptor. Check if a trusted token matches.
  const standard = lookupTrustedToken(options?.trustedTokens, chainId, to);
  if (standard) {
    return { descriptor: buildBundledTokenDescriptor(standard, chainId, to) };
  }

  return noDescriptorWarning(chainId, to);
}

/**
 * Look up a token standard in the trusted-token list, accepting either a
 * lowercase or an EIP-55 checksummed address key.
 */
function lookupTrustedToken(
  trustedTokens: TrustedTokens | undefined,
  chainId: number,
  address: string,
): TokenStandard | undefined {
  const tokens = trustedTokens?.[chainId];
  if (!tokens) return undefined;

  const lowercaseResult = tokens[normalizeAddress(address)];
  if (lowercaseResult !== undefined) return lowercaseResult;

  try {
    return tokens[toChecksumAddress(hexToBytes(address))];
  } catch {
    return undefined;
  }
}

/**
 * Resolves a typed-data descriptor for the given EIP-712 message.
 *
 * Looks up candidates by `(chainId, verifyingContract, primaryType)`, then
 * picks the entry whose `encodeTypeHashes` contain the keccak256 hash of
 * the message's EIP-712 `encodeType` string. Returns a `{ descriptor }`
 * envelope on success, or a `{ warning }` envelope when resolution fails:
 *
 * - `NO_DESCRIPTOR` — no candidate matches.
 * - `CYCLIC_INCLUDES` — the `includes` chain self-references.
 * - `ATTESTATION_OPTIONS_INCOMPLETE` — an `options.attestations` policy is
 *   set, but `chainClient` is missing or the resolver has no
 *   `fetchAttestation`.
 * - `NO_TRUSTED_ATTESTATION` — no trusted attester has a valid attestation
 *   for the descriptor. The policy reads revocation state through
 *   `chainClient`.
 */
export async function resolveTypedDataDescriptor(
  typedData: TypedData,
  options?: GitHubResolverOptions | CustomResolverOptions,
  chainClient?: ChainClient,
): Promise<ResolveDescriptorResult> {
  const chainId = parseChainId(typedData.domain.chainId);
  const { verifyingContract } = typedData.domain;
  if (chainId === undefined || !verifyingContract) {
    return noDescriptorWarning(chainId, verifyingContract);
  }

  const resolver = await createResolver(options);
  const byPrimaryType =
    resolver.index.typedDataIndex[
      `eip155:${chainId}:${normalizeAddress(verifyingContract)}`
    ];
  const entries = byPrimaryType?.[typedData.primaryType];
  if (!entries?.length) return noDescriptorWarning(chainId, verifyingContract);

  const encodeTypeStr = computeEncodeType(
    typedData.primaryType,
    typedData.types,
  );
  if (!encodeTypeStr) return noDescriptorWarning(chainId, verifyingContract);
  const hash = bytesToHex(keccak256(utf8ToBytes(encodeTypeStr)));

  const match = entries.find((e) => e.encodeTypeHashes.includes(hash));
  if (!match) return noDescriptorWarning(chainId, verifyingContract);
  const resolved = await resolveWithIncludes(resolver, match.path);
  if ("warning" in resolved) return resolved;
  const attested = await applyAttestationPolicy(
    resolver,
    match.path,
    { descriptor: resolved.descriptor },
    options?.attestations,
    chainClient,
  );
  if ("warning" in attested) return attested;
  const schemaWarning = await validateDescriptorSchemas(
    resolver,
    resolved.schemaChecks,
  );
  return schemaWarning ? { warning: schemaWarning } : attested;
}

/**
 * Enforces an ERC-8176 attestation policy on a resolved descriptor: the
 * descriptor is accepted only when at least one of the policy's
 * `trustedAttesters` has a valid attestation over its resolved
 * (includes-merged) content. Passes the result through unchanged when no
 * policy is set or resolution already failed.
 *
 * `verifyAttestation` throws on a failed check; that error is caught here
 * and becomes a per-attester failure reason. Attestation fetch and
 * `chainClient` I/O errors still throw, consistent with descriptor fetching.
 */
async function applyAttestationPolicy(
  resolver: DescriptorResolver,
  path: string,
  resolved: ResolveDescriptorResult,
  options: AttestationOptions | undefined,
  chainClient: ChainClient | undefined,
): Promise<ResolveDescriptorResult> {
  if (!options || "warning" in resolved) return resolved;

  if (!chainClient) {
    return {
      warning: warn(
        "ATTESTATION_OPTIONS_INCOMPLETE",
        "An attestation policy is set but no chainClient is available for the revocation check",
      ),
    };
  }

  if (!resolver.fetchAttestation) {
    return {
      warning: warn(
        "ATTESTATION_OPTIONS_INCOMPLETE",
        "An attestation policy is set but the descriptor resolver does not implement fetchAttestation",
      ),
    };
  }

  const descriptorHash = computeDescriptorHash(resolved.descriptor);
  const failures: string[] = [];

  for (const trusted of options.trustedAttesters) {
    let attester: string;
    try {
      attester = toChecksumAddress(hexToBytes(trusted));
    } catch {
      failures.push(`invalid attester address '${trusted}'`);
      continue;
    }

    const attestation = await resolver.fetchAttestation(path, attester);
    if (!attestation) continue;

    let verified: ReturnType<typeof verifyAttestation>;
    try {
      verified = verifyAttestation(attestation, descriptorHash);
    } catch (error) {
      failures.push(
        `${attester}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    if (normalizeAddress(verified.attester) !== normalizeAddress(attester)) {
      failures.push(
        `${attester}: attestation was signed by ${verified.attester}`,
      );
      continue;
    }
    if (await isAttestationRevoked(chainClient, attester, verified.uid)) {
      failures.push(`${attester}: attestation ${verified.uid} was revoked`);
      continue;
    }

    return resolved;
  }

  const detail = failures.length > 0 ? ` (${failures.join("; ")})` : "";
  return {
    warning: warn(
      "NO_TRUSTED_ATTESTATION",
      `No valid attestation from a trusted attester found for descriptor '${path}'${detail}`,
    ),
  };
}

function noDescriptorWarning(
  chainId: number | undefined,
  address: string | undefined,
): ResolveDescriptorResult {
  return {
    warning: warn(
      "NO_DESCRIPTOR",
      `No descriptor found for chain ${chainId} and address ${address}`,
    ),
  };
}

const SUPPORTED_SCHEMA_MAJOR = 2;

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/**
 * Validates each descriptor's `$schema` key against ERC-7730 v2 after
 * optional attestation verification (so when an attestation policy is
 * configured and rejects a descriptor, unattested descriptors do not trigger
 * external schema fetches). Fails closed with `UNSUPPORTED_SCHEMA_VERSION`
 * when `$schema` is missing/invalid, uses an unsupported URI scheme, cannot
 * be fetched by a custom resolver lacking `fetchSchema`, or declares an
 * unsupported SemVer `version` on the schema object itself. I/O errors
 * propagate as `DESCRIPTOR_FETCH_ERROR`.
 */
async function validateDescriptorSchemas(
  resolver: DescriptorResolver,
  targets: SchemaCheckTarget[],
): Promise<Warning | null> {
  for (const { descriptorPath, schemaRef: rawSchema } of targets) {
    if (typeof rawSchema !== "string" || rawSchema.trim() === "") {
      return warn(
        "UNSUPPORTED_SCHEMA_VERSION",
        `Descriptor '${descriptorPath}' is missing a valid '$schema' key`,
      );
    }
    const schemaRef = rawSchema.trim();

    if (hasUriScheme(schemaRef) && !isHttpUrl(schemaRef)) {
      return warn(
        "UNSUPPORTED_SCHEMA_VERSION",
        `Descriptor '${descriptorPath}' declares an unsupported '$schema' URI scheme: '${schemaRef}'`,
      );
    }

    if (!isHttpUrl(schemaRef) && !resolver.fetchSchema) {
      return warn(
        "UNSUPPORTED_SCHEMA_VERSION",
        `Cannot verify relative '$schema' '${schemaRef}' for '${descriptorPath}' because the descriptor resolver does not implement fetchSchema`,
      );
    }

    const schema = resolver.fetchSchema
      ? await resolver.fetchSchema(schemaRef, descriptorPath)
      : await fetchSchemaFile(schemaRef);

    if (!isObject(schema)) {
      return warn(
        "UNSUPPORTED_SCHEMA_VERSION",
        `Schema '${schemaRef}' referenced by '${descriptorPath}' must be a JSON object`,
      );
    }

    const version = getOwn(schema, "version");
    if (typeof version !== "string") {
      return warn(
        "UNSUPPORTED_SCHEMA_VERSION",
        `Schema '${schemaRef}' referenced by '${descriptorPath}' is missing a valid 'version' key`,
      );
    }

    const match = SEMVER_RE.exec(version.trim());
    if (
      !match ||
      Number(match[1]) !== SUPPORTED_SCHEMA_MAJOR ||
      match[4] !== undefined
    ) {
      return warn(
        "UNSUPPORTED_SCHEMA_VERSION",
        `Descriptor '${descriptorPath}' uses schema version '${version}', expected v${SUPPORTED_SCHEMA_MAJOR}`,
      );
    }
  }
  return null;
}

async function resolveWithIncludes(
  resolver: DescriptorResolver,
  path: string,
  visited: Set<string> = new Set(),
): Promise<ResolveIncludesResult> {
  if (visited.has(path)) {
    return {
      warning: warn(
        "CYCLIC_INCLUDES",
        `Cyclic includes detected for descriptor path '${path}'`,
      ),
    };
  }
  visited.add(path);

  const descriptor = await resolver.fetchDescriptor(path);
  const schemaCheck: SchemaCheckTarget = {
    descriptorPath: path,
    schemaRef: getOwn(descriptor as Record<string, unknown>, "$schema"),
  };

  const includes =
    typeof descriptor.includes === "string" ? descriptor.includes : undefined;
  if (!includes) return { descriptor, schemaChecks: [schemaCheck] };

  const includesPath = resolveIncludePath(path, includes);
  const included = await resolveWithIncludes(resolver, includesPath, visited);
  if ("warning" in included) return included;
  return {
    descriptor: mergeDescriptors(descriptor, included.descriptor),
    schemaChecks: [schemaCheck, ...included.schemaChecks],
  };
}

/**
 * Resolve `includes` (a relative path declared inside a descriptor) against the
 * directory of `base` (the path the including descriptor was fetched at).
 *
 * `base` is treated as absolute (anchored at "/") so `..` segments collapse
 * cleanly when they overshoot the root: extra `..` are silently dropped rather
 * than producing a result that escapes the descriptor root. Callers MUST index
 * descriptors by their full path relative to `descriptorDirectory` (or the repo
 * root, for the GitHub source), so that `..` segments inside an `includes` are
 * absorbed against real leading segments instead of being dropped at the root.
 */
function resolveIncludePath(base: string, includes: string): string {
  const baseSegments = ("/" + base).split("/").slice(0, -1);
  const out: string[] = [];
  for (const seg of [...baseSegments, ...includes.split("/")]) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0) out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.join("/");
}

/**
 * Merges an including ERC-7730 descriptor with the descriptor it includes.
 *
 * May be useful for creating indexes, and correctly resolving an includes chain.
 *
 * Implements the EIP-7730 merge algorithm:
 * - The including descriptor takes priority over the included descriptor for all unique keys.
 * - `fields` arrays within display format entries are merged by path value:
 *   fields from the including descriptor override matching fields in the included descriptor,
 *   and new fields are appended.
 * - The `includes` key itself is not carried over to the merged result.
 */
export function mergeDescriptors(
  including: Descriptor,
  included: Descriptor,
): Descriptor {
  const result: Descriptor = { ...included };

  for (const [key, value] of Object.entries(including)) {
    if (key === "includes") continue;

    if (key === "display" && isObject(value) && isObject(included.display)) {
      result.display = mergeDisplaySection(
        value as Record<string, unknown>,
        included.display as Record<string, unknown>,
      );
    } else {
      mergeKey(result, key, value);
    }
  }

  return result;
}

function mergeDisplaySection(
  including: Record<string, unknown>,
  included: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...included };

  for (const [key, value] of Object.entries(including)) {
    if (key === "formats" && isObject(value) && isObject(included.formats)) {
      result.formats = mergeFormats(
        value as Record<string, unknown>,
        included.formats as Record<string, unknown>,
      );
    } else {
      mergeKey(result, key, value);
    }
  }

  return result;
}

function mergeFormats(
  including: Record<string, unknown>,
  included: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...included };

  for (const [selector, format] of Object.entries(including)) {
    const includedFormat = getOwn(included, selector);
    setOwn(
      result,
      selector,
      isObject(format) && isObject(includedFormat)
        ? mergeFormatEntry(format, includedFormat)
        : format,
    );
  }

  return result;
}

function mergeFormatEntry(
  including: Record<string, unknown>,
  included: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...included };

  for (const [key, value] of Object.entries(including)) {
    if (
      key === "fields" &&
      Array.isArray(value) &&
      Array.isArray(included.fields)
    ) {
      result.fields = mergeFields(
        value as Record<string, unknown>[],
        included.fields as Record<string, unknown>[],
      );
    } else {
      mergeKey(result, key, value);
    }
  }

  return result;
}

function deepMerge(
  including: Record<string, unknown>,
  included: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...included };
  for (const [key, value] of Object.entries(including)) {
    mergeKey(result, key, value);
  }
  return result;
}

function mergeKey(
  result: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  const existing = getOwn(result, key);
  setOwn(
    result,
    key,
    isObject(value) && isObject(existing) ? deepMerge(value, existing) : value,
  );
}

// Descriptor keys come from untrusted JSON. An assignment to the key
// "__proto__" changes the prototype of the object. The descriptor hash does
// not include inherited properties, but the formatter reads them.
function getOwn(object: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

function setOwn(
  object: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(object, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function mergeFields(
  including: Record<string, unknown>[],
  included: Record<string, unknown>[],
): Record<string, unknown>[] {
  const result = [...included];

  for (const field of including) {
    const existingIndex = result.findIndex((f) => f.path === field.path);
    if (existingIndex >= 0) {
      result[existingIndex] = deepMerge(field, result[existingIndex]);
    } else {
      result.push(field);
    }
  }

  return result;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
