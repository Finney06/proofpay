import { withAttribution, verifyIntents, verifyTx } from "@celo/attribution-tags";
import {
  createPublicClient,
  createWalletClient,
  formatUnits,
  http,
  isAddress,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { celo } from "viem/chains";
import {
  ATTRIBUTION_TAG,
  CELO_RPC_URL,
  ERC20_ABI,
  FUNDING_TOKENS,
  PAYOUT_CORRIDORS,
} from "../config/celo.js";

export const publicClient = createPublicClient({
  chain: celo,
  transport: http(CELO_RPC_URL),
});

function loadAgentAccount(): PrivateKeyAccount | null {
  const raw = process.env.AGENT_PRIVATE_KEY?.trim();
  if (!raw) return null;
  const normalized = (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
  if (!/^0x[0-9a-fA-F]{64}$/.test(normalized)) {
    throw new Error("AGENT_PRIVATE_KEY must be a 32-byte hex private key");
  }
  return privateKeyToAccount(normalized);
}

const agentAccount = loadAgentAccount();

// Every sendTransaction and writeContract through this wallet automatically
// appends the ERC-8021 attribution suffix for celo_325d8d38061f.
export const agentWallet = agentAccount
  ? createWalletClient({
      account: agentAccount,
      chain: celo,
      transport: http(CELO_RPC_URL),
    }).extend(withAttribution(ATTRIBUTION_TAG))
  : null;

export function getAgentAddress(): Address | null {
  return agentAccount ? agentAccount.address : null;
}

export function isLiveExecutionConfigured(): boolean {
  return agentWallet !== null;
}

export async function verifyAttributedTx(
  hash: Hash,
  expectedSender?: Address
): Promise<{
  verified: boolean;
  codes: string[];
  sender?: Address;
}> {
  const result = await verifyTx({ client: publicClient, hash });
  if (result?.codes?.includes(ATTRIBUTION_TAG)) {
    const sender = result.sender as Address | undefined;
    if (!expectedSender || !sender || sender.toLowerCase() === expectedSender.toLowerCase()) {
      return { verified: true, codes: result.codes, sender };
    }
  }

  const intents = await verifyIntents({ client: publicClient, hash });
  if (intents?.length) {
    const matched = intents.find((intent) => {
      const hasTag = intent.attribution?.codes?.includes(ATTRIBUTION_TAG) ?? false;
      const senderOk =
        !expectedSender || intent.sender.toLowerCase() === expectedSender.toLowerCase();
      return hasTag && senderOk;
    });
    if (matched && matched.attribution) {
      return {
        verified: true,
        codes: matched.attribution.codes,
        sender: matched.sender as Address,
      };
    }
  }

  const codes = result?.codes ?? [];
  return {
    verified: false,
    codes,
    sender: result?.sender as Address | undefined,
  };
}

export async function getTokenBalance(
  tokenAddress: Address,
  owner: Address
): Promise<bigint> {
  return publicClient.readContract({
    address: tokenAddress,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [owner],
  });
}

export async function getTokenAllowance(
  tokenAddress: Address,
  owner: Address,
  spender: Address
): Promise<bigint> {
  return publicClient.readContract({
    address: tokenAddress,
    abi: ERC20_ABI,
    functionName: "allowance",
    args: [owner, spender],
  });
}

/**
 * Celo lets a wallet pay gas in USD₮ through the official fee adapter
 * (listed in the FeeCurrencyDirectory 0x15F344b9E6c3Cb6F0376A36A64928b13F62C6276).
 * When the agent wallet runs low on CELO, gas is paid in USD₮ instead, so a
 * small USD₮ top-up keeps payouts running.
 */
export const USDT_FEE_ADAPTER = "0x0E2A3e05bc9A16F5292A6170456A710cb89C6f72" as Address;
const MIN_CELO_FOR_GAS = 50_000_000_000_000_000n; // 0.05 CELO

async function gasOptions(): Promise<{ feeCurrency?: Address }> {
  if (!agentAccount || process.env.AGENT_FEE_CURRENCY === "CELO") return {};
  if (process.env.AGENT_FEE_CURRENCY === "USDT") return { feeCurrency: USDT_FEE_ADAPTER };
  const celoBalance = await publicClient.getBalance({ address: agentAccount.address });
  return celoBalance < MIN_CELO_FOR_GAS ? { feeCurrency: USDT_FEE_ADAPTER } : {};
}

export async function sendTaggedTransaction(tx: {
  to: Address;
  data: Hex;
  value?: bigint;
}): Promise<{ hash: Hash; attributionVerified: boolean }> {
  if (!agentWallet || !agentAccount) {
    throw new Error(
      "Live Celo wallet is not configured. Set AGENT_PRIVATE_KEY in .env to broadcast mainnet transactions."
    );
  }

  const hash = await agentWallet.sendTransaction({
    account: agentAccount,
    chain: celo,
    to: tx.to,
    data: tx.data,
    value: tx.value ?? 0n,
    ...(await gasOptions()),
  });

  await waitForSuccess(hash);
  const check = await verifyAttributedTx(hash);

  return {
    hash,
    attributionVerified: check.verified,
  };
}

const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/**
 * Sums the ERC-20 Transfer logs of `token` sent to `to` inside one transaction.
 * Read from the receipt itself, so a lagging RPC node can't report a stale balance.
 */
export async function receivedInTx(hash: Hash, token: Address, to: Address): Promise<bigint> {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") return 0n;
  const toTopic = `0x${to.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
  let total = 0n;
  for (const log of receipt.logs) {
    if (
      log.address.toLowerCase() === token.toLowerCase() &&
      log.topics[0] === TRANSFER_TOPIC &&
      log.topics[2]?.toLowerCase() === toTopic
    ) {
      total += BigInt(log.data);
    }
  }
  return total;
}

/** The sender of a mined transaction, lowercased. */
export async function txSender(hash: Hash): Promise<string> {
  const tx = await publicClient.getTransaction({ hash });
  return tx.from.toLowerCase();
}

async function waitForSuccess(hash: Hash): Promise<void> {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`Transaction reverted on Celo mainnet: ${hash}`);
  }
}

/**
 * Sets an ERC-20 allowance to zero. USD₮ rejects approve(nonzero -> nonzero),
 * so a stale allowance has to be cleared before a new approval.
 */
export async function resetTokenAllowance(params: {
  tokenAddress: Address;
  spender: Address;
}): Promise<{ hash: Hash; attributionVerified: boolean }> {
  if (!agentWallet || !agentAccount) {
    throw new Error("Live Celo wallet is not configured.");
  }
  const hash = await agentWallet.writeContract({
    account: agentAccount,
    chain: celo,
    address: params.tokenAddress,
    abi: ERC20_ABI,
    functionName: "approve",
    args: [params.spender, 0n],
    ...(await gasOptions()),
  });
  await waitForSuccess(hash);
  const check = await verifyAttributedTx(hash);
  return { hash, attributionVerified: check.verified };
}

export async function transferLocalStablecoin(params: {
  tokenAddress: Address;
  recipient: Address;
  amount: bigint;
}): Promise<{ hash: Hash; attributionVerified: boolean }> {
  if (!agentWallet || !agentAccount) {
    throw new Error(
      "Live Celo wallet is not configured. Set AGENT_PRIVATE_KEY in .env to broadcast mainnet payouts."
    );
  }

  if (!isAddress(params.recipient)) {
    throw new Error("Invalid recipient Celo address");
  }

  if (params.recipient.toLowerCase() === agentAccount.address.toLowerCase()) {
    throw new Error(
      "Recipient wallet must be an external freelancer wallet, not the agent wallet itself."
    );
  }

  const hash = await agentWallet.writeContract({
    account: agentAccount,
    chain: celo,
    address: params.tokenAddress,
    abi: ERC20_ABI,
    functionName: "transfer",
    args: [params.recipient, params.amount],
    ...(await gasOptions()),
  });

  await waitForSuccess(hash);
  const check = await verifyAttributedTx(hash);

  return {
    hash,
    attributionVerified: check.verified,
  };
}

export async function getAgentBalancesSnapshot(): Promise<{
  address: Address | null;
  celo: string;
  usdt: string;
  cngn: string;
}> {
  if (!agentAccount) {
    return { address: null, celo: "0", usdt: "0", cngn: "0" };
  }

  const [celoBal, usdtBal, cngnBal] = await Promise.all([
    publicClient.getBalance({ address: agentAccount.address }),
    getTokenBalance(FUNDING_TOKENS.USDT.address, agentAccount.address),
    getTokenBalance(PAYOUT_CORRIDORS.cNGN.address, agentAccount.address),
  ]);

  return {
    address: agentAccount.address,
    celo: formatUnits(celoBal, 18),
    usdt: formatUnits(usdtBal, FUNDING_TOKENS.USDT.decimals),
    cngn: formatUnits(cngnBal, PAYOUT_CORRIDORS.cNGN.decimals),
  };
}
