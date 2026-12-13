import type { ExternalDataProvider } from "../../src/types.js";

/**
 * Names each token after its address, with no decimals, so a row shows both
 * the exact amount and which token the descriptor picked.
 */
export const tagged: ExternalDataProvider = {
  resolveToken: async (_chain, address) => ({
    name: "Token",
    symbol: address.toLowerCase(),
    decimals: 0,
  }),
  resolveChainInfo: async (chainId) => ({
    name: `Chain ${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 0 },
  }),
};
