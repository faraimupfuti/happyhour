import { ethers } from "ethers";
import { env } from "../config/env";

// Minimal ABI covering the functions/events this backend needs.
const ESCROW_ABI = [
  "function fund(bytes32 orderId, address vendor, uint256 amount, uint256 platformFeeBps, address feeRecipient, uint64 autoReleaseAt) external",
  "function release(bytes32 orderId) external",
  "function refund(bytes32 orderId) external",
  "function markDisputed(bytes32 orderId) external",
  "function resolveDispute(bytes32 orderId, uint256 vendorAmount, uint256 buyerAmount) external",
  "function getOrder(bytes32 orderId) external view returns (tuple(address buyer,address vendor,uint256 amount,uint256 platformFeeBps,address feeRecipient,uint8 status,uint64 autoReleaseAt))",
  "event Funded(bytes32 indexed orderId, address indexed buyer, address indexed vendor, uint256 amount, uint64 autoReleaseAt)",
  "event Released(bytes32 indexed orderId, address indexed vendor, uint256 vendorAmount, uint256 feeAmount)",
  "event Refunded(bytes32 indexed orderId, address indexed buyer, uint256 amount)",
];

const USDC_ABI = [
  "function decimals() view returns (uint8)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
];

function getProvider() {
  if (!env.chainRpcUrl) throw new Error("CHAIN_RPC_URL not configured");
  return new ethers.JsonRpcProvider(env.chainRpcUrl, env.chainId);
}

function getOperatorWallet() {
  if (!env.escrowOperatorPrivateKey) throw new Error("ESCROW_OPERATOR_PRIVATE_KEY not configured");
  return new ethers.Wallet(env.escrowOperatorPrivateKey, getProvider());
}

function getEscrowContract(signerOrProvider: ethers.Signer | ethers.Provider) {
  if (!env.escrowContractAddress) throw new Error("ESCROW_CONTRACT_ADDRESS not configured");
  return new ethers.Contract(env.escrowContractAddress, ESCROW_ABI, signerOrProvider);
}

export function getUsdcContract(signerOrProvider: ethers.Signer | ethers.Provider) {
  if (!env.usdcContractAddress) throw new Error("USDC_CONTRACT_ADDRESS not configured");
  return new ethers.Contract(env.usdcContractAddress, USDC_ABI, signerOrProvider);
}

/** Deterministic bytes32 order id derived from our internal UUID. */
export function toOnChainOrderId(internalOrderId: string): string {
  return ethers.id(internalOrderId); // keccak256(orderId string)
}

/** Convert a decimal USDC amount (e.g. 49.99) to USDC's 6-decimal integer units. */
export function toUsdcUnits(amount: number | string): bigint {
  return ethers.parseUnits(amount.toString(), 6);
}

export function fromUsdcUnits(units: bigint): string {
  return ethers.formatUnits(units, 6);
}

/**
 * Called once we've *observed* the buyer's USDC deposit land in the escrow
 * contract (buyer calls `fund` directly from their own wallet via the
 * frontend, after approving USDC spend). This function just reads back
 * the on-chain state to confirm funding, rather than moving funds itself
 * — the escrow contract enforces custody, not this backend.
 */
export async function readEscrowOrder(internalOrderId: string) {
  const contract = getEscrowContract(getProvider());
  const onChainId = toOnChainOrderId(internalOrderId);
  const result = await contract.getOrder(onChainId);
  return {
    buyer: result[0] as string,
    vendor: result[1] as string,
    amount: result[2] as bigint,
    platformFeeBps: result[3] as bigint,
    feeRecipient: result[4] as string,
    status: Number(result[5]),
    autoReleaseAt: Number(result[6]),
  };
}

/** Operator-signed release: called by backend once buyer confirms delivery
 *  (or after the auto-release window if no dispute was raised). */
export async function releaseEscrow(internalOrderId: string): Promise<string> {
  const contract = getEscrowContract(getOperatorWallet());
  const tx = await contract.release(toOnChainOrderId(internalOrderId));
  const receipt = await tx.wait();
  return receipt.hash;
}

/** Operator-signed refund: e.g. vendor cancels or dispute resolves for buyer. */
export async function refundEscrow(internalOrderId: string): Promise<string> {
  const contract = getEscrowContract(getOperatorWallet());
  const tx = await contract.refund(toOnChainOrderId(internalOrderId));
  const receipt = await tx.wait();
  return receipt.hash;
}

export async function markEscrowDisputed(internalOrderId: string): Promise<string> {
  const contract = getEscrowContract(getOperatorWallet());
  const tx = await contract.markDisputed(toOnChainOrderId(internalOrderId));
  const receipt = await tx.wait();
  return receipt.hash;
}

/** Arbiter-signed split resolution (arbiter key should differ from operator
 *  key in production — kept separate here for clarity even though this demo
 *  wallet fn reuses the operator wallet helper). */
export async function resolveDisputeOnChain(
  internalOrderId: string,
  vendorAmountUsdc: bigint,
  buyerAmountUsdc: bigint
): Promise<string> {
  const contract = getEscrowContract(getOperatorWallet());
  const tx = await contract.resolveDispute(toOnChainOrderId(internalOrderId), vendorAmountUsdc, buyerAmountUsdc);
  const receipt = await tx.wait();
  return receipt.hash;
}

/** Returns the calldata the *frontend* should have the buyer's wallet send
 *  directly (buyer signs it themselves — funds never pass through our
 *  backend or hot wallet). Useful for building the "Pay with USDC" button. */
export function buildFundCalldata(params: {
  internalOrderId: string;
  vendorWallet: string;
  amountUsdc: number | string;
  autoReleaseAt: Date;
}) {
  const iface = new ethers.Interface(ESCROW_ABI);
  const amountUnits = toUsdcUnits(params.amountUsdc);
  const data = iface.encodeFunctionData("fund", [
    toOnChainOrderId(params.internalOrderId),
    params.vendorWallet,
    amountUnits,
    env.platformFeeBps,
    env.platformFeeRecipient,
    Math.floor(params.autoReleaseAt.getTime() / 1000),
  ]);
  return { to: env.escrowContractAddress, data, valueWei: "0" };
}
