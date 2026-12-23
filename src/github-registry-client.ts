/**
 * GitHub-specific client for fetching ERC-7730 descriptors from the registry.
 *
 * Registry: https://github.com/ethereum/clear-signing-erc7730-registry
 */

import type { GitHubSource } from "./types.js";

export const DEFAULT_REPO = "ethereum/clear-signing-erc7730-registry";
export const DEFAULT_REF = "master";

/** True when `ref` starts with `http://` or `https://`. */
export function isHttpUrl(ref: string): boolean {
  return /^https?:\/\//i.test(ref);
}

/** True when `ref` starts with a URI scheme or Windows drive prefix. */
export function hasUriScheme(ref: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref);
}

const GITHUB_BLOB_URL_RE =
  /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/blob\/(.+)$/i;

/**
 * Rewrites a GitHub `/blob/` URL (`https://github.com/<owner>/<repo>/blob/<rest>`)
 * to its `raw.githubusercontent.com` raw JSON URL. Leaves other URLs as-is.
 */
export function normalizeSchemaUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const match = GITHUB_BLOB_URL_RE.exec(
      parsed.href.split("?")[0].split("#")[0],
    );
    if (match) {
      return `https://raw.githubusercontent.com/${match[1]}/${match[2]}/${match[3]}`;
    }
  } catch {
    return url;
  }
  return url;
}

/** Fetches and parses a JSON schema from an `http://` or `https://` URL. */
export async function fetchSchemaFile(url: string): Promise<unknown> {
  if (!isHttpUrl(url)) {
    throw new Error(`Unsupported schema URL scheme: ${url}`);
  }
  return fetchJson(normalizeSchemaUrl(url));
}

/**
 * Returns the raw content base URL for a GitHub repo/ref.
 * e.g. "https://raw.githubusercontent.com/ethereum/clear-signing-erc7730-registry/master"
 */
function rawBaseUrl(source: GitHubSource): string {
  return `https://raw.githubusercontent.com/${source.repo}/${source.ref}`;
}

/**
 * Returns the GitHub API base URL for a repo.
 * e.g. "https://api.github.com/repos/ethereum/clear-signing-erc7730-registry"
 */
function apiBaseUrl(source: GitHubSource): string {
  return `https://api.github.com/repos/${source.repo}`;
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${url}`);
  }
  return response.json() as Promise<unknown>;
}

interface GitTreeItem {
  path: string;
  type: string;
}

interface GitTreeResponse {
  tree: GitTreeItem[];
}

/**
 * Fetches the full file tree from the GitHub API and returns all descriptor
 * file paths (relative to repo root) under the registry/ directory.
 *
 * Filters to only calldata-*.json and eip712-*.json files (skips common-*, tests/).
 */
export async function fetchRegistryFilePaths(
  source: GitHubSource,
): Promise<string[]> {
  const url = `${apiBaseUrl(source)}/git/trees/${source.ref}?recursive=1`;
  const data = (await fetchJson(url)) as GitTreeResponse;

  return data.tree
    .filter((item) => item.type === "blob")
    .map((item) => item.path)
    .filter((path) => {
      if (!path.startsWith("registry/") || !path.endsWith(".json")) {
        return false;
      }
      const filename = path.split("/").at(-1) ?? "";
      // Only descriptor files: calldata-* and eip712-*
      return filename.startsWith("calldata-") || filename.startsWith("eip712-");
    });
}

/**
 * Fetches a descriptor file by its repo-relative path.
 * e.g. fetchRegistryFile("registry/tether/calldata-usdt.json")
 */
export async function fetchRegistryFile(
  repoRelativePath: string,
  source: GitHubSource,
): Promise<unknown> {
  const url = `${rawBaseUrl(source)}/${repoRelativePath}`;
  return fetchJson(url);
}

/**
 * Fetches a registry file that may not exist: returns null on HTTP 404,
 * throws on any other failure. Used for attestation files — a missing
 * `sigs/` file means the attester published no attestation.
 */
export async function fetchOptionalRegistryFile(
  repoRelativePath: string,
  source: GitHubSource,
): Promise<unknown | null> {
  const url = `${rawBaseUrl(source)}/${repoRelativePath}`;
  const response = await fetch(url);
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} fetching ${url}`);
  }
  return response.json() as Promise<unknown>;
}
