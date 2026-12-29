/**
 * The chains from which Circle's CCTP carries USDC to HyperCore.
 *
 * Domains: developers.circle.com/cctp/references/supported-blockchains
 * Token messengers: developers.circle.com/cctp/references/contract-addresses,
 * and the Solana, Sui, Aptos, Starknet and Stellar pages next to it
 * USDC: developers.circle.com/stablecoins/usdc-contract-addresses
 *
 * BNB Smart Chain is absent because its CCTP carries no USDC, and Sui testnet
 * because Circle's sandbox refuses its domain. HyperEVM is the destination.
 */

export type CctpSource = {
	domain: number;
	/** CAIP-2. */
	sourceChain: string;
	token: string;
	tokenMessenger: string;
};

const MAINNET_EVM_TOKEN_MESSENGER =
	"0x28b5a0e9c621a5badaa536219b3a228c8168cf5d";
const TESTNET_EVM_TOKEN_MESSENGER =
	"0x8fe6b999dc680ccfdd5bf7eb0974218be2542daa";

export const CCTP_MAINNET_SOURCES: Record<string, CctpSource> = {
	ETHEREUM: {
		domain: 0,
		sourceChain: "eip155:1",
		token: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	AVALANCHE: {
		domain: 1,
		sourceChain: "eip155:43114",
		token: "0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	OPTIMISM: {
		domain: 2,
		sourceChain: "eip155:10",
		token: "0x0b2c639c533813f4aa9d7837caf62653d097ff85",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	ARBITRUM: {
		domain: 3,
		sourceChain: "eip155:42161",
		token: "0xaf88d065e77c8cc2239327c5edb3a432268e5831",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	SOLANA: {
		domain: 5,
		sourceChain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
		token: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
		tokenMessenger: "CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",
	},
	BASE: {
		domain: 6,
		sourceChain: "eip155:8453",
		token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	POLYGON: {
		domain: 7,
		sourceChain: "eip155:137",
		token: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	SUI: {
		domain: 8,
		sourceChain: "sui:mainnet",
		token:
			"0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC",
		tokenMessenger:
			"0xeb14978abfe93a37c5d5bf86a0623b923553a5f0e794daac7724f1e2fdbfb830",
	},
	APTOS: {
		domain: 9,
		sourceChain: "aptos:1",
		token: "0xbae207659db88bea0cbead6da0ed00aac12edcdda169e591cd41c94180b46f3b",
		tokenMessenger:
			"0x551e32781793c30bf1580d11e4f5171e8d068c3d45c3a5b20ae240bfdad99af8",
	},
	UNICHAIN: {
		domain: 10,
		sourceChain: "eip155:130",
		token: "0x078d782b760474a361dda0af3839290b0ef57ad6",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	LINEA: {
		domain: 11,
		sourceChain: "eip155:59144",
		token: "0x176211869ca2b568f2a7d4ee941e073a821ee1ff",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	CODEX: {
		domain: 12,
		sourceChain: "eip155:81224",
		token: "0xd996633a415985dbd7d6d12f4a4343e31f5037cf",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	SONIC: {
		domain: 13,
		sourceChain: "eip155:146",
		token: "0x29219dd400f2bf60e5a23d13be72b486d4038894",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	WORLDCHAIN: {
		domain: 14,
		sourceChain: "eip155:480",
		token: "0x79a02482a880bce3f13e09da970dc34db4cd24d1",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	MONAD: {
		domain: 15,
		sourceChain: "eip155:143",
		token: "0x754704bc059f8c67012fed69bc8a327a5aafb603",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	SEI: {
		domain: 16,
		sourceChain: "eip155:1329",
		token: "0xe15fc38f6d8c56af07bbcbe3baf5708a2bf42392",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	XDC: {
		domain: 18,
		sourceChain: "eip155:50",
		token: "0xfa2958cb79b0491cc627c1557f441ef849ca8eb1",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	INK: {
		domain: 21,
		sourceChain: "eip155:57073",
		token: "0x2d270e6886d130d724215a266106e6832161eaed",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	PLUME: {
		domain: 22,
		sourceChain: "eip155:98866",
		token: "0x222365ef19f7947e5484218551b56bb3965aa7af",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	STARKNET: {
		domain: 25,
		sourceChain: "starknet:SN_MAIN",
		token: "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb",
		tokenMessenger:
			"0x07d421b9ca8aa32df259965cda8acb93f7599f69209a41872ae84638b2a20f2a",
	},
	ARC: {
		domain: 26,
		sourceChain: "eip155:5042",
		token: "0x3600000000000000000000000000000000000000",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	STELLAR: {
		domain: 27,
		sourceChain: "stellar:pubnet",
		token: "USDC-GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
		tokenMessenger: "CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL",
	},
	EDGE: {
		domain: 28,
		sourceChain: "eip155:3343",
		token: "0x98d2919b9a214e6fa5384ac81e6864ba686ad74c",
		tokenMessenger: "0x98706a006bc632df31cadfcbd43f38887ce2ca5c",
	},
	INJECTIVE: {
		domain: 29,
		sourceChain: "eip155:1776",
		token: "0xa00c59ff5a080d2b954d0c75e46e22a0c371235a",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	MORPH: {
		domain: 30,
		sourceChain: "eip155:2818",
		token: "0xcfb1186f4e93d60e60a8bdd997427d1f33bc372b",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	PHAROS: {
		domain: 31,
		sourceChain: "eip155:1672",
		token: "0xc879c018db60520f4355c26ed1a6d572cdac1815",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	CRONOS: {
		domain: 32,
		sourceChain: "eip155:25",
		token: "0x3d7f2c478aafdb65542bcb44bceec05849999d2d",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	PLASMA: {
		domain: 33,
		sourceChain: "eip155:9745",
		token: "0x2d661c89d812261039af9764eceaaee884f5f67f",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
	XLAYER: {
		domain: 37,
		sourceChain: "eip155:196",
		token: "0xb6ceceab302e2e4948951ee7843fc24e92933061",
		tokenMessenger: MAINNET_EVM_TOKEN_MESSENGER,
	},
};

export const CCTP_TESTNET_SOURCES: Record<string, CctpSource> = {
	SEPOLIA: {
		domain: 0,
		sourceChain: "eip155:11155111",
		token: "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	AVALANCHE_FUJI: {
		domain: 1,
		sourceChain: "eip155:43113",
		token: "0x5425890298aed601595a70ab815c96711a31bc65",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	OPTIMISM_SEPOLIA: {
		domain: 2,
		sourceChain: "eip155:11155420",
		token: "0x5fd84259d66cd46123540766be93dfe6d43130d7",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	ARBITRUM_SEPOLIA: {
		domain: 3,
		sourceChain: "eip155:421614",
		token: "0x75faf114eafb1bdbe2f0316df893fd58ce46aa4d",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	SOLANA_DEVNET: {
		domain: 5,
		sourceChain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
		token: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
		tokenMessenger: "CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",
	},
	BASE_SEPOLIA: {
		domain: 6,
		sourceChain: "eip155:84532",
		token: "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	POLYGON_AMOY: {
		domain: 7,
		sourceChain: "eip155:80002",
		token: "0x41e94eb019c0762f9bfcf9fb1e58725bfb0e7582",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	APTOS_TESTNET: {
		domain: 9,
		sourceChain: "aptos:2",
		token: "0x69091fbab5f7d635ee7ac5098cf0c1efbe31d68fec0f2cd565e8d168daf52832",
		tokenMessenger:
			"0xc601d3f7b89b77b552726d5d84cbf2a6d3e8a73adbbee3f09fad169a3286bb59",
	},
	UNICHAIN_SEPOLIA: {
		domain: 10,
		sourceChain: "eip155:1301",
		token: "0x31d0220469e10c4e71834a79b1f276d740d3768f",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	LINEA_SEPOLIA: {
		domain: 11,
		sourceChain: "eip155:59141",
		token: "0xfece4462d57bd51a6a552365a011b95f0e16d9b7",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	CODEX_TESTNET: {
		domain: 12,
		sourceChain: "eip155:812242",
		token: "0x6d7f141b6819c2c9cc2f818e6ad549e7ca090f8f",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	SONIC_TESTNET: {
		domain: 13,
		sourceChain: "eip155:14601",
		token: "0x0ba304580ee7c9a980cf72e55f5ed2e9fd30bc51",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	WORLDCHAIN_SEPOLIA: {
		domain: 14,
		sourceChain: "eip155:4801",
		token: "0x66145f38cbac35ca6f1dfb4914df98f1614aea88",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	MONAD_TESTNET: {
		domain: 15,
		sourceChain: "eip155:10143",
		token: "0x534b2f3a21130d7a60830c2df862319e593943a3",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	SEI_TESTNET: {
		domain: 16,
		sourceChain: "eip155:1328",
		token: "0x4fcf1784b31630811181f670aea7a7bef803eaed",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	XDC_APOTHEM: {
		domain: 18,
		sourceChain: "eip155:51",
		token: "0xb5ab69f7bbada22b28e79c8ffaece55ef1c771d4",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	INK_TESTNET: {
		domain: 21,
		sourceChain: "eip155:763373",
		token: "0xfabab97dce620294d2b0b0e46c68964e326300ac",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	PLUME_TESTNET: {
		domain: 22,
		sourceChain: "eip155:98867",
		token: "0xcb5f30e335672893c7eb944b374c196392c19d18",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	STARKNET_SEPOLIA: {
		domain: 25,
		sourceChain: "starknet:SN_SEPOLIA",
		token: "0x0512feac6339ff7889822cb5aa2a86c848e9d392bb0e3e237c008674feed8343",
		tokenMessenger:
			"0x04bdde1e09a4b09a2f95d893d94a967b7717eb85a3f6deca8c080ee01fbc3370",
	},
	ARC_TESTNET: {
		domain: 26,
		sourceChain: "eip155:5042002",
		token: "0x3600000000000000000000000000000000000000",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	STELLAR_TESTNET: {
		domain: 27,
		sourceChain: "stellar:testnet",
		token: "USDC-GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
		tokenMessenger: "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
	},
	EDGE_TESTNET: {
		domain: 28,
		sourceChain: "eip155:33431",
		token: "0x2d9f7cad728051aa35ecdc472a14cf8cdf5cfd6b",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	INJECTIVE_TESTNET: {
		domain: 29,
		sourceChain: "eip155:1439",
		token: "0x0c382e685bbeefe5d3d9c29e29e341fee8e84c5d",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	MORPH_HOODI: {
		domain: 30,
		sourceChain: "eip155:2910",
		token: "0x7433b41c6c5e1d58d4da99483609520255ab661b",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	PHAROS_TESTNET: {
		domain: 31,
		sourceChain: "eip155:688689",
		token: "0xcfc8330f4bcab529c625d12781b1c19466a9fc8b",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	CRONOS_TESTNET: {
		domain: 32,
		sourceChain: "eip155:338",
		token: "0xeb33dc5fac03833e132593659e1de7256ab59794",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	PLASMA_TESTNET: {
		domain: 33,
		sourceChain: "eip155:9746",
		token: "0xe67fb267022cba8064dd388cc2fed724f3120d9d",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
	XLAYER_TESTNET: {
		domain: 37,
		sourceChain: "eip155:1952",
		token: "0xdec90b78111ba2fc6fc6d84d8b9ec159a2d4b9b3",
		tokenMessenger: TESTNET_EVM_TOKEN_MESSENGER,
	},
};
