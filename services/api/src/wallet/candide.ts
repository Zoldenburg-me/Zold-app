/**
 * Candide smart wallets (AbstractionKit, Safe-based ERC-4337 accounts).
 *
 * Every user gets a Safe smart account whose address is computed offline and
 * deterministically from their passkey's public key — the same address on
 * every EVM chain. That address is the user's identity and token balance account, and
 * the address Monerium links the IBAN to.
 *
 * For Monerium to verify ownership of a contract wallet it calls EIP-1271 on
 * the address, so the Safe must actually be deployed on the chain Monerium
 * checks (Base by default; CANDIDE_CHAIN_ID follows TRANSF_CHAIN_ID). Deployment goes through Candide's public
 * bundler and is centralized in the passkey Safe deployment route. Who pays the
 * gas is SAFE_GAS_PAYMENT (see gasPaymentFromEnv).
 */
import {
  SafeMultiChainSigAccountV1 as SafeAccount,
  Erc7677Paymaster,
  HttpTransport,
  SocialRecoveryModule,
  SocialRecoveryModuleGracePeriodSelector,
  calculateUserOperationMaxGasCost,
  createUserOperationHash,
  fetchAccountNonce,
  fromSafeWebauthn,
  getSafeMessageEip712Data,
  webauthnSignatureFromAssertion,
  type MetaTransaction,
  type SignerSignaturePair,
  type UserOperationV9,
  type WebauthnPublicKey,
} from "abstractionkit";
import { decodeFunctionResult, encodeFunctionData, erc20Abi, hashTypedData, keccak256, stringToHex } from "viem";

/**
 * The only shortcuts are the HARNESS ones (config.ts): fake challenges and a
 * fake UserOperation hash on the hardhat chain, where no bundler exists. Don't
 * gate on NODE_ENV alone: it is true on the hosted testnet and would report
 * PAID while no money left the user's Safe. HARNESS.enabled cannot be true on
 * a chain with real money.
 */
import { HARNESS } from "../config.js";
import type { OrgSafePlan } from "../domain/types.js";
import { partnerTimeout } from "../http.js";
import { redactedMessage, errorText } from "../http/log-cause.js";
const allowSimulation = () => HARNESS.enabled;

/** The smart-account chain follows the app chain unless told otherwise, and
 *  Candide's public endpoints are addressed by that id (their v3 bundler and
 *  paymaster answer for 8453 — checked with eth_supportedEntryPoints). */
const CANDIDE_CHAIN_ID = process.env.CANDIDE_CHAIN_ID ?? process.env.TRANSF_CHAIN_ID ?? "8453";

/**
 * Who pays a UserOperation's gas.
 *
 * - `sponsored`: Candide's paymaster pays. Their free Starter plan covers 1,000
 *   sponsored mainnet ops inside a 90-day trial, and the keyless public
 *   endpoint may not sponsor mainnet at all — `npm run preflight` asks it.
 *   Without a policy id the paymaster checks only public gas policies; a
 *   private policy on the API key is used only when
 *   CANDIDE_SPONSORSHIP_POLICY_ID names it.
 * - `native`: the Safe pays in ETH and no paymaster is involved, so nothing
 *   here depends on anyone's quota. The Safe must hold ETH first; for a Safe
 *   that is not deployed yet, send it to the counterfactual address.
 * - `token`: Candide's token paymaster takes an ERC-20 (USDC by default on
 *   Base) from the Safe as gas. It answers without an API key on Base mainnet.
 *   EURe is not on its list (checked with pm_supportedERC20Tokens, Sep 2026),
 *   so the Safe needs a little USDC.
 *
 * Read once at boot; an unknown value refuses to start rather than falling
 * back to a mode the operator did not choose.
 */
export type GasPayment = { mode: "sponsored"; sponsorshipPolicyId?: string } | { mode: "native" } | { mode: "token"; token: `0x${string}` };

/** Circle's USDC, the token-paymaster default. Candide's public paymaster
 *  lists it on 8453; on 84532 it lists only its own test token. */
const DEFAULT_GAS_TOKEN: Record<string, `0x${string}`> = {
  "8453": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
};

export function gasPaymentFromEnv(env: NodeJS.ProcessEnv, chainId: string): GasPayment {
  const mode = (env.SAFE_GAS_PAYMENT ?? "sponsored").trim().toLowerCase();
  const sponsorshipPolicyId = env.CANDIDE_SPONSORSHIP_POLICY_ID?.trim();
  if (sponsorshipPolicyId && mode !== "sponsored") {
    throw new Error(`CANDIDE_SPONSORSHIP_POLICY_ID is set but SAFE_GAS_PAYMENT=${mode} never asks for sponsorship`);
  }
  if (mode === "sponsored") return sponsorshipPolicyId ? { mode, sponsorshipPolicyId } : { mode };
  if (mode === "native") return { mode };
  if (mode === "token") {
    const token = (env.SAFE_GAS_TOKEN ?? DEFAULT_GAS_TOKEN[chainId] ?? "").trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(token)) {
      throw new Error(
        `SAFE_GAS_PAYMENT=token needs SAFE_GAS_TOKEN on chain ${chainId} (no default token is known there)`,
      );
    }
    return { mode, token: token as `0x${string}` };
  }
  throw new Error(`SAFE_GAS_PAYMENT must be sponsored, native or token, got "${env.SAFE_GAS_PAYMENT}"`);
}

export const CANDIDE = {
  chainId: BigInt(CANDIDE_CHAIN_ID),
  bundlerUrl: process.env.CANDIDE_BUNDLER_URL ?? `https://api.candide.dev/public/v3/${CANDIDE_CHAIN_ID}`,
  paymasterUrl: process.env.CANDIDE_PAYMASTER_URL ?? `https://api.candide.dev/public/v3/${CANDIDE_CHAIN_ID}`,
  rpcUrl: process.env.CANDIDE_RPC_URL ?? process.env.TRANSF_RPC_URL ?? "https://mainnet.base.org",
  gas: gasPaymentFromEnv(process.env, CANDIDE_CHAIN_ID),
  recoveryGuardianAddress: (process.env.CANDIDE_RECOVERY_GUARDIAN_ADDRESS ?? "") as `0x${string}` | "",
  recoveryModuleAddress: (process.env.CANDIDE_RECOVERY_MODULE_ADDRESS ??
    SocialRecoveryModuleGracePeriodSelector.After3Days) as `0x${string}`,
};

/**
 * Every request abstractionkit makes — bundler, paymaster, and the nonce and
 * gas-price reads — goes through this fetch, so none of them can hang a send.
 * Its own HttpTransport passes no signal of its own unless a caller does; when
 * one does, either signal aborts the request.
 */
const timedFetch: typeof fetch = (input, init) =>
  fetch(input, {
    ...init,
    signal: init?.signal ? AbortSignal.any([init.signal, partnerTimeout()]) : partnerTimeout(),
  });
const transport = (url: string) => new HttpTransport(url, { fetch: timedFetch });
const bundler = () => transport(CANDIDE.bundlerUrl);
const rpc = () => transport(CANDIDE.rpcUrl);
/** The smart-account chain's RPC, with the partner timeout, for module reads elsewhere. */
export const candideRpc = rpc;
const paymaster = () =>
  new Erc7677Paymaster(transport(CANDIDE.paymasterUrl), {
    chainId: CANDIDE.chainId,
    // Detection only runs on a URL string; with a transport it has to be named,
    // or the Candide-specific stub and token-quote calls are skipped.
    provider: Erc7677Paymaster.detectProvider(CANDIDE.paymasterUrl),
  });

/** How long submit waits for a bundler to include an op, and how often it
 *  asks. The whole HTTP request blocks on this. */
const INCLUSION_TIMEOUT_S = 180;
const INCLUSION_POLL_S = 2;

/**
 * The bundler accepted the operation but we never saw its receipt (a timeout,
 * a dropped connection). It may still land, so whatever it moves is unknown:
 * a caller must not read this as "nothing happened".
 */
/**
 * A JSON-RPC error the bundler sent back: it read the op and refused it.
 * abstractionkit copies any thrown error's numeric `code` to `errno`, and a
 * fetch aborted by the partner timeout carries a DOMException code (20, 23),
 * so only the JSON-RPC range counts. -32603 is excluded because abstractionkit
 * also uses it for a reply it could not parse, which says nothing about
 * whether the op was taken.
 */
function bundlerRefused(err: unknown): boolean {
  const errno = (err as { errno?: unknown })?.errno;
  return typeof errno === "number" && errno <= -32000 && errno >= -32768 && errno !== -32603;
}

/** The bundler's own JSON-RPC refusal: the op was not taken. abstractionkit
 *  puts the reason (an EntryPoint AAxx code, a paymaster refusal) on `cause`
 *  under a fixed "rpc call failed" line, which alone says nothing; the message
 *  carries that reason, redacted, because routes store and return it. */
export class BundlerRefusedError extends Error {
  constructor(cause: unknown) {
    const aaCode = (cause as { aaCode?: unknown })?.aaCode;
    const reason = redactedMessage((cause as { cause?: unknown })?.cause ?? cause);
    super(
      `the bundler refused the operation, so nothing was sent${typeof aaCode === "string" && !reason.includes(aaCode) ? ` (${aaCode})` : ""}: ${reason}`,
      { cause },
    );
  }
}

/** The message is a fixed sentence plus the hash, because routes return it to
 *  the browser and a deposit stores it as its reason. The cause stays on
 *  `cause` for the server log only: a viem HTTP error names the bundler URL,
 *  which can carry an API key. */
export class SafeOperationUncertainError extends Error {
  constructor(readonly userOpHash: string, cause: unknown) {
    super(
      `the Safe operation ${userOpHash} was sent but its inclusion was not confirmed; it may still land`,
      { cause },
    );
  }
}

function b64urlToBigInt(value: string): bigint {
  const buf = Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return BigInt(`0x${buf.toString("hex")}`);
}

export function webauthnOwnerFromJwk(jwk: JsonWebKey): WebauthnPublicKey | null {
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string") {
    return null;
  }
  return { x: b64urlToBigInt(jwk.x), y: b64urlToBigInt(jwk.y) };
}

export function webauthnOwnerToStore(owner: WebauthnPublicKey): { x: string; y: string } {
  return {
    x: `0x${owner.x.toString(16).padStart(64, "0")}`,
    y: `0x${owner.y.toString(16).padStart(64, "0")}`,
  };
}

export function webauthnOwnerFromStore(owner: { x: string; y: string }): WebauthnPublicKey {
  return { x: BigInt(owner.x), y: BigInt(owner.y) };
}

export function smartAccountForPasskey(passkeyOwner: WebauthnPublicKey): SafeAccount {
  return SafeAccount.initializeNewAccount([passkeyOwner]);
}

/** A person's Safe: one passkey, threshold 1 (User.passkeySafe). Rows
 *  without `kind` are personal. */
export interface PasskeySafeDeploymentPlan {
  kind?: "personal";
  address: `0x${string}`;
  threshold: 1;
  passkeyPublicKey: { x: string; y: string };
  recovery?: {
    moduleAddress: `0x${string}`;
    guardianAddress: `0x${string}`;
    threshold: 1;
  };
  /** A recovered Safe: its address is fixed and no longer derives from the
   *  current owner set, so it is addressed rather than computed. */
  recoveredAt?: string;
  /** An existing Safe brought into Zold (routes/safe-import.ts): addressed
   *  like a recovered one, but never called "recovered". */
  importedAt?: string;
}

/** Either kind of Safe Zold prepares operations for. The kind decides who
 *  signs: see prepareSafeOperation. */
export type SafePlan = PasskeySafeDeploymentPlan | OrgSafePlan;

export interface BrowserPasskeyAssertion {
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  signature: Uint8Array;
}

export function passkeyAccountAddress(owner: WebauthnPublicKey): `0x${string}` {
  return SafeAccount.createWebAuthnSignerVerifierAddress(owner.x, owner.y) as `0x${string}`;
}

/** The address a stored passkey owner ({x, y}) signs a Safe as. */
export function ownerAddressOfStored(owner: { x: string; y: string }): `0x${string}` {
  return passkeyAccountAddress(webauthnOwnerFromStore(owner));
}

/**
 * A company org's Safe at deployment: the creator's passkey as its one owner,
 * under a CREATE2 salt of the org's own. Without the salt, the same passkey
 * alone derives the address of its holder's personal Safe (salt 0), and the
 * company's money would land there.
 */
export function orgSafeAccountFor(owner: WebauthnPublicKey, orgId: string): SafeAccount {
  return SafeAccount.initializeNewAccount([owner], { c2Nonce: BigInt(keccak256(stringToHex(`zold/org-safe/v1:${orgId}`))) });
}

/** The deployment-time account of an org plan, checked against the stored
 *  address. Only a plan with its one first owner deploys: owners added later
 *  are added on chain, and the address no longer derives from them. */
function orgSafeDeploymentAccount(plan: OrgSafePlan, orgId: string): { account: SafeAccount; passkeyOwner: WebauthnPublicKey } {
  if (plan.owners.length !== 1) throw new Error("an org Safe is deployed with its one first owner");
  const passkeyOwner = webauthnOwnerFromStore(plan.owners[0]);
  const account = orgSafeAccountFor(passkeyOwner, orgId);
  if (account.accountAddress.toLowerCase() !== plan.address.toLowerCase()) {
    throw new Error("org Safe plan does not match the address its owner and org derive");
  }
  return { account, passkeyOwner };
}

/**
 * The UserOperation that deploys an org Safe, signed by its first owner. No
 * module and no guardian rides it (design note §2.2: Zold adds no Candide
 * guardian to an org Safe). `challenge` is "0x" when the Safe is already on
 * chain, so a retry after an unconfirmed submit finds it instead of resending.
 */
export async function prepareOrgSafeDeployment(plan: OrgSafePlan, orgId: string): Promise<PreparedSafeOperation> {
  const { account, passkeyOwner } = orgSafeDeploymentAccount(plan, orgId);
  if (allowSimulation()) throw new Error("org Safe deployment needs a real chain — the local harness has no bundler");
  if (await isDeployed(account.accountAddress)) {
    return { safeAddress: account.accountAddress as `0x${string}`, challenge: "0x", userOperation: {} as UserOperationV9 };
  }
  const noop: MetaTransaction = { to: account.accountAddress, value: 0n, data: "0x" };
  return paidUserOperation(account, passkeyOwner, [noop]);
}

/** Send the org Safe's deployment with its first owner's assertion. Errors as
 *  sendSignedOperation: BundlerRefusedError or SafeOperationUncertainError. */
export async function submitOrgSafeDeployment(
  plan: OrgSafePlan,
  orgId: string,
  userOperation: UserOperationV9,
  assertion: BrowserPasskeyAssertion,
): Promise<SubmittedOperation> {
  const { account, passkeyOwner } = orgSafeDeploymentAccount(plan, orgId);
  if (allowSimulation()) throw new Error("org Safe deployment needs a real chain — the local harness has no bundler");
  return signWithPasskeyAndSend(account, passkeyOwner, userOperation, assertion);
}

export function safeMessageHash(safeAddress: string, message: string): `0x${string}` {
  const { domain, types, messageValue } = getSafeMessageEip712Data(
    safeAddress as `0x${string}`,
    CANDIDE.chainId,
    message,
  );
  return hashTypedData({
    domain: domain as any,
    types: types as any,
    primaryType: "SafeMessage",
    message: messageValue as any,
  });
}

export async function preparePasskeySafeDeployment(plan: PasskeySafeDeploymentPlan, signupGuardian?: `0x${string}`): Promise<{
  safeAddress: `0x${string}`;
  challenge: `0x${string}`;
  userOperation: UserOperationV9;
}> {
  const { account, passkeyOwner } = accountForPlan(plan);
  if (allowSimulation()) {
    return {
      safeAddress: account.accountAddress as `0x${string}`,
      challenge: "0x1234567890123456789012345678901234567890123456789012345678901234",
      userOperation: {} as UserOperationV9,
    };
  }
  // Deployment installs recovery only. The allowance module is deliberately
  // NOT installed: nothing spends from the Safe except UserOperations the
  // user's own passkey signs, so there is no delegate to authorize and no
  // standing spend surface to bound.
  // enableModule on an address with no code "succeeds" and records a recovery
  // that does not exist; refuse before the user signs anything.
  if (plan.recovery) await assertRecoveryModuleDeployed(plan.recovery.moduleAddress);
  const deployed = await isDeployed(account.accountAddress);
  // The Google/Apple guardian chosen at signup rides the deployment, so it
  // costs no second approval. First deployment only: on a Safe already on
  // chain it may be listed, and adding it twice reverts the whole operation.
  const moduleAddress = CANDIDE.recoveryModuleAddress as `0x${string}`;
  const signup = signupGuardian && !deployed && !plan.recovery
    ? recoveryGuardianSetupTransactions(plan.address, moduleAddress, signupGuardian, 1, false)
    : [];
  if (signup.length) await assertRecoveryModuleDeployed(moduleAddress);
  const setup = [...passkeySafeRecoverySetupTransactions(plan), ...signup];
  if (deployed && !setup.length) {
    return {
      safeAddress: account.accountAddress as `0x${string}`,
      challenge: "0x",
      userOperation: {} as UserOperationV9,
    };
  }
  const noop: MetaTransaction = { to: account.accountAddress, value: 0n, data: "0x" };
  return paidUserOperation(account, passkeyOwner, setup.length ? setup : [noop]);
}

export function passkeySafeRecoverySetupTransactions(plan: PasskeySafeDeploymentPlan): MetaTransaction[] {
  if (!plan.recovery) return [];
  const recovery = new SocialRecoveryModule(plan.recovery.moduleAddress);
  return [
    recovery.createEnableModuleMetaTransaction(plan.address),
    recovery.createAddGuardianWithThresholdMetaTransaction(
      plan.recovery.guardianAddress,
      BigInt(plan.recovery.threshold),
    ),
  ];
}

/**
 * The meta-transactions of one transfer's user-signed debit: the Safe
 * transfers the exact amount to the destination the terms name. No allowance
 * or delegate; the transfer itself is signed, so the chain enforces amount and
 * destination.
 */
export function transferExecutionTransactions(
  token: `0x${string}`,
  to: `0x${string}`,
  amount: bigint,
): MetaTransaction[] {
  if (amount <= 0n) {
    throw new Error(`a Safe execution needs a positive amount, got ${amount}`);
  }
  return [erc20TransferMetaTransaction(token, to, amount)];
}

function erc20TransferMetaTransaction(token: `0x${string}`, to: `0x${string}`, amount: bigint): MetaTransaction {
  return {
    to: token,
    value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }),
  };
}

/**
 * The full cash-rail debit as one user-signed batch (Change 2, windows 1-3):
 *
 *   fee transfer -> approve venue -> swap call
 *
 * The flat service fee moves to us as its own transfer, separate from the
 * conversion. The venue approval is for exactly the convertible amount, to the
 * spender the venue named. The swap call carries the quoted floor and delivers
 * straight to the payout destination. The batch is atomic: if any leg fails
 * (stale maker quote, moved pool) it all reverts and nothing leaves the Safe,
 * so we never hold the user's euros.
 */
export function transferSwapBatchTransactions(args: {
  token: `0x${string}`;
  feeTo: `0x${string}`;
  feeAmount: bigint;
  approval: { spender: `0x${string}`; amount: bigint };
  call: { to: `0x${string}`; data: `0x${string}`; value: bigint };
}): MetaTransaction[] {
  if (args.approval.amount <= 0n) {
    throw new Error(`a Safe swap batch needs a positive convert amount, got ${args.approval.amount}`);
  }
  if (args.feeAmount < 0n) {
    throw new Error(`a Safe swap batch cannot carry a negative fee, got ${args.feeAmount}`);
  }
  const txs: MetaTransaction[] = [];
  if (args.feeAmount > 0n) {
    txs.push(erc20TransferMetaTransaction(args.token, args.feeTo, args.feeAmount));
  }
  txs.push({
    to: args.token,
    value: 0n,
    data: encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [args.approval.spender, args.approval.amount],
    }),
  });
  txs.push({ to: args.call.to, value: args.call.value, data: args.call.data });
  return txs;
}

/** A prepared operation. `gasTokenCost` is set under SAFE_GAS_PAYMENT=token:
 *  the most the paymaster takes from the Safe, in the gas token's units. */
export interface PreparedSafeOperation {
  safeAddress: `0x${string}`;
  challenge: `0x${string}`;
  userOperation: UserOperationV9;
  gasTokenCost?: { token: `0x${string}`; units: bigint };
}

/**
 * The shared core of every send-time user-signed operation: validate the plan,
 * short-circuit under simulation, refuse undeployed Safes, then wrap the
 * caller's meta-transactions into a UserOperation whose hash the passkey will
 * sign.
 */
async function prepareSafeExecutionCore(
  plan: PasskeySafeDeploymentPlan,
  txs: MetaTransaction[],
): Promise<PreparedSafeOperation> {
  const { account, passkeyOwner } = accountForPlan(plan);
  if (allowSimulation()) {
    return {
      safeAddress: account.accountAddress as `0x${string}`,
      challenge: "0x1234567890123456789012345678901234567890123456789012345678901234",
      userOperation: {} as UserOperationV9,
    };
  }
  if (!(await isDeployed(account.accountAddress))) {
    throw new Error("passkey Safe must be deployed before a transfer can be executed from it");
  }
  await assertPasskeyAloneCanSign(account.accountAddress);
  await assertVerifierOnChain(plan, passkeyOwner);
  return paidUserOperation(account, passkeyOwner, txs);
}

/**
 * Wrap meta-transactions into a UserOperation whose gas is paid the way
 * CANDIDE.gas says, and return the EIP-712 hash the passkey signs.
 *
 * The passkey signs the op AFTER gas is settled, so a token-paymaster approve
 * prepended to the calldata is part of what the user approves.
 */
async function paidUserOperation(
  account: SafeAccount,
  passkeyOwner: WebauthnPublicKey,
  txs: MetaTransaction[],
): Promise<PreparedSafeOperation> {
  const userOperation = await account.createUserOperation(txs, rpc(), bundler(), {
    expectedSigners: [passkeyOwner],
  });
  const { userOperation: finalOp, gasTokenCost } = await payGas(account, userOperation);
  return {
    safeAddress: account.accountAddress as `0x${string}`,
    challenge: account.getUserOperationEip712Hash(finalOp, CANDIDE.chainId) as `0x${string}`,
    userOperation: finalOp,
    ...(gasTokenCost ? { gasTokenCost } : {}),
  };
}

async function payGas(
  account: SafeAccount,
  userOperation: UserOperationV9,
): Promise<{ userOperation: UserOperationV9; gasTokenCost?: PreparedSafeOperation["gasTokenCost"] }> {
  const gas = CANDIDE.gas;
  if (gas.mode === "native") {
    // No paymaster: the EntryPoint takes the prefund from the Safe's ETH.
    // Refuse here, before the passkey ceremony, rather than let the bundler
    // reject a signed op with AA21.
    const need = calculateUserOperationMaxGasCost(userOperation);
    const have = await ethBalance(account.accountAddress);
    if (have < need) {
      throw new SafeGasError(
        `the Safe needs up to ${formatEth(need)} ETH for gas and holds ${formatEth(have)} — ` +
          `send ETH to ${account.accountAddress} on chain ${CANDIDE.chainId}`,
      );
    }
    return { userOperation };
  }
  const context =
    gas.mode === "token"
      ? { token: gas.token }
      : gas.sponsorshipPolicyId
        ? { sponsorshipPolicyId: gas.sponsorshipPolicyId }
        : {};
  let result: Awaited<ReturnType<Erc7677Paymaster["createPaymasterUserOperation"]>>;
  try {
    result = await paymaster().createPaymasterUserOperation(account as any, userOperation as any, bundler(), context);
  } catch (err) {
    throw paymasterRefusal(err, account.accountAddress) ?? err;
  }
  // abstractionkit falls back to SPONSORSHIP when it cannot get a token quote.
  // An operator who chose token payment did not choose that; refuse instead.
  if (gas.mode === "token" && !result.tokenQuote) {
    throw new SafeGasError(`the paymaster gave no quote for gas token ${gas.token}`);
  }
  return {
    userOperation: result.userOperation as UserOperationV9,
    ...(gas.mode === "token" && result.tokenQuote
      ? { gasTokenCost: { token: gas.token as `0x${string}`, units: result.tokenQuote.tokenCost } }
      : {}),
  };
}

/**
 * The two refusals a paymaster gives that the user or operator can act on,
 * as Candide words them (seen on Base mainnet, Sep 2026). Anything else stays
 * the paymaster's own error.
 */
function paymasterRefusal(err: unknown, safeAddress: string): SafeGasError | null {
  const text = `${errorText(err)} ${errorText((err as any)?.cause)}`;
  if (/does not qualify for any publicly available gas policy/i.test(text)) {
    return new SafeGasError(
      `the paymaster will not sponsor this operation on chain ${CANDIDE.chainId} ` +
        `(no public gas policy covers it) — set SAFE_GAS_PAYMENT=native or =token, or name a funded policy on the API key in CANDIDE_SPONSORSHIP_POLICY_ID`,
    );
  }
  const short = /token balance lower than the required `?(0x[0-9a-f]+)`? allowance/i.exec(text);
  if (short && CANDIDE.gas.mode === "token") {
    return new SafeGasError(
      `the Safe needs at least ${BigInt(short[1])} base units of gas token ${CANDIDE.gas.token} — ` +
        `send some to ${safeAddress} on chain ${CANDIDE.chainId}`,
    );
  }
  return null;
}

/** The gas could not be arranged: the Safe is short, or the paymaster would
 *  not quote. A 409 — the user (or operator) has something to fix — rather
 *  than an opaque 500. Its message reaches the caller verbatim, so it must
 *  never carry the paymaster URL: a keyed Candide endpoint holds its API key
 *  in the URL. */
export class SafeGasError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "SafeGasError";
  }
}

/**
 * The Safe needs more signatures than the passkey can give. A user may raise
 * the threshold themselves (advanced settings, with their own second owner);
 * Zold collects only the passkey's signature, so every operation it builds
 * would fail at the bundler with a signature error. Refuse before the passkey
 * ceremony and say why.
 */
export class SafeThresholdError extends Error {
  readonly status = 409;
  readonly code = "SAFE_NEEDS_MORE_SIGNATURES";
  constructor(message: string) {
    super(message);
    this.name = "SafeThresholdError";
  }
}

/** A recovered or imported Safe is owned by the passkey's verifier contract,
 *  so a verifier with no code makes every signature fail on chain (AA24). */
export class SafeVerifierMissingError extends Error {
  readonly status = 409;
  readonly code = "VERIFIER_MISSING";
  constructor(verifier: string) {
    super(
      `this account's passkey verifier (${verifier}) is not on chain yet, so the Safe cannot check your passkey — ` +
        `Zold deploys it within a few minutes; nothing was signed, try again then`,
    );
    this.name = "SafeVerifierMissingError";
  }
}

/** Before the passkey prompt, not after the bundler refuses the signed op. */
async function assertVerifierOnChain(plan: PasskeySafeDeploymentPlan, passkeyOwner: WebauthnPublicKey): Promise<void> {
  if (!plan.recoveredAt && !plan.importedAt) return;
  const verifier = passkeyAccountAddress(passkeyOwner);
  if (!(await isDeployed(verifier))) throw new SafeVerifierMissingError(verifier);
}

async function assertPasskeyAloneCanSign(safeAddress: string): Promise<void> {
  const threshold = await safeThreshold(safeAddress);
  if (threshold > 1) {
    throw new SafeThresholdError(
      `this smart account needs ${threshold} signatures and Zold can collect only your passkey's — ` +
        `sign with all owners on app.safe.global, or recover the account to reset it`,
    );
  }
}

function formatEth(wei: bigint): string {
  return (Number(wei) / 1e18).toFixed(6);
}

export async function ethBalance(address: string): Promise<bigint> {
  const res = await fetch(CANDIDE.rpcUrl, {
    signal: partnerTimeout(),
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [address, "latest"] }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.error || typeof body.result !== "string") {
    throw new Error(`eth_getBalance failed (${res.status}): ${JSON.stringify(body?.error ?? body ?? "").slice(0, 160)}`);
  }
  return BigInt(body.result);
}

/**
 * The SafeAccount for a plan. Before recovery the address IS the
 * counterfactual address of the owner set, so it is re-derived and checked;
 * after a recovery, or for an imported Safe, the owner is not the one the
 * address was derived from, so the account is built from the address alone
 * and the derivation would be wrong.
 */
export function accountForPlan(plan: PasskeySafeDeploymentPlan): { account: SafeAccount; passkeyOwner: WebauthnPublicKey } {
  const passkeyOwner = webauthnOwnerFromStore(plan.passkeyPublicKey);
  if (plan.recoveredAt || plan.importedAt) {
    return { account: new SafeAccount(plan.address), passkeyOwner };
  }
  const account = smartAccountForPasskey(passkeyOwner);
  if (account.accountAddress.toLowerCase() !== plan.address.toLowerCase()) {
    throw new Error("passkey Safe plan does not match the deterministic account address");
  }
  return { account, passkeyOwner };
}

/**
 * A user-signed operation that changes the Safe's own configuration — adding
 * a recovery guardian, cancelling a recovery — rather than moving tokens.
 * Same gas and signing path as a transfer.
 */
export async function prepareSafeSetupOperation(
  plan: PasskeySafeDeploymentPlan,
  txs: MetaTransaction[],
): Promise<{ safeAddress: `0x${string}`; challenge: `0x${string}`; userOperation: UserOperationV9 }> {
  if (!txs.length) throw new Error("a Safe setup operation needs at least one transaction");
  const { account, passkeyOwner } = accountForPlan(plan);
  if (allowSimulation()) {
    return {
      safeAddress: account.accountAddress as `0x${string}`,
      challenge: "0x1234567890123456789012345678901234567890123456789012345678901234",
      userOperation: {} as UserOperationV9,
    };
  }
  if (!(await isDeployed(account.accountAddress))) {
    throw new Error("passkey Safe must be deployed before its configuration can change");
  }
  await assertPasskeyAloneCanSign(account.accountAddress);
  await assertVerifierOnChain(plan, passkeyOwner);
  return paidUserOperation(account, passkeyOwner, txs);
}

/**
 * Build the UserOperation that debits one transfer from the user's Safe. The
 * passkey owner signs its hash at send time, so the exact movement — token, amount, destination — is
 * user-approved and chain-enforced. Between sends nothing can move: no owner
 * key is stored server-side and no allowance exists.
 */
export async function prepareTransferExecution(
  plan: PasskeySafeDeploymentPlan,
  token: `0x${string}`,
  to: `0x${string}`,
  amount: bigint,
): Promise<PreparedSafeOperation> {
  return prepareSafeExecutionCore(plan, transferExecutionTransactions(token, to, amount));
}

/**
 * Build the UserOperation for a full cash-rail send: fee + venue approval +
 * swap, one signature, atomic. See transferSwapBatchTransactions for the
 * batch's shape and why each leg is there.
 */
export async function prepareTransferBatchExecution(
  plan: PasskeySafeDeploymentPlan,
  args: {
    token: `0x${string}`;
    feeTo: `0x${string}`;
    feeAmount: bigint;
    approval: { spender: `0x${string}`; amount: bigint };
    call: { to: `0x${string}`; data: `0x${string}`; value: bigint };
  },
): Promise<{ safeAddress: `0x${string}`; challenge: `0x${string}`; userOperation: UserOperationV9 }> {
  return prepareSafeExecutionCore(plan, transferSwapBatchTransactions(args));
}

/**
 * Prepare an operation for either kind of Safe. The plan's kind is the
 * decision about the passkey-alone guard, so no caller can skip it by
 * accident: a personal plan (personal and sole_trader orgs) goes through
 * prepareSafeExecutionCore and keeps the threshold-1 refusal; an org plan goes
 * to prepareMultiOwnerSafeOperation for `signers`, which must be owners of the
 * Safe as the chain has them now (never plan.owners, which is the deployment's
 * list) and at least as many as the chain's threshold.
 */
export async function prepareSafeOperation(
  plan: SafePlan,
  txs: MetaTransaction[],
  signers: WebauthnPublicKey[] = [],
): Promise<PreparedSafeOperation> {
  if (plan.kind !== "org") {
    if (signers.length) throw new Error("a personal Safe is signed by its own passkey; it takes no signer list");
    return prepareSafeExecutionCore(plan, txs);
  }
  if (!signers.length) throw new Error("every signer of an org Safe operation must be an owner of the Safe on chain");
  const [owners, threshold] = await Promise.all([safeOwners(plan.address), safeThreshold(plan.address)]);
  const onChain = new Set(owners.map((o) => o.toLowerCase()));
  if (signers.some((s) => !onChain.has(passkeyAccountAddress(s).toLowerCase()))) {
    throw new Error("every signer of an org Safe operation must be an owner of the Safe on chain");
  }
  if (signers.length < threshold) {
    throw new SafeThresholdError(`this Safe needs ${threshold} owner signatures and ${signers.length} were named`);
  }
  return prepareMultiOwnerSafeOperation(plan.address, txs, signers);
}

/**
 * What the chain recorded for a submitted operation. The userOperationHash
 * is the bundler's identifier; the transaction hash is what an explorer, an
 * auditor and the Beleg resolve. Gas is the bundler's settled figure, and who
 * paid it follows the configured gas mode.
 */
export interface SubmittedOperation {
  userOpHash: string | null;
  txHash?: string;
  blockNumber?: number;
  gasCostWei?: string;
  gasPaidBy: "sponsored" | "safe-native" | "safe-token";
  /** False when the bundler included the op but the Safe call reverted. */
  success?: boolean;
}

/** The hash `userOperation` lands under once signed (ERC-4337 leaves the
 *  signature out of it), known before it is sent: recorded with the claim, so
 *  the receipt sweep can settle a send whose process died while it waited. */
export function passkeySafeOperationHash(plan: PasskeySafeDeploymentPlan, userOperation: UserOperationV9): string {
  // Harness only: the fake hash submitPasskeySafeOperationWithReceipt returns.
  if (allowSimulation()) return `0x${"0".repeat(63)}1`;
  return createUserOperationHash(userOperation, accountForPlan(plan).account.entrypointAddress, BigInt(CANDIDE.chainId));
}

export async function submitPasskeySafeOperationWithReceipt(
  plan: PasskeySafeDeploymentPlan,
  userOperation: UserOperationV9,
  assertion: BrowserPasskeyAssertion,
): Promise<SubmittedOperation> {
  const gasPaidBy =
    CANDIDE.gas.mode === "sponsored" ? "sponsored" : CANDIDE.gas.mode === "native" ? "safe-native" : "safe-token";
  const { account, passkeyOwner } = accountForPlan(plan);
  if (allowSimulation()) {
    // Harness only (hardhat, no bundler): a fake receipt to match the fake hash.
    // Both hashes are hash-shaped so a test's stub chain can answer the receipt.
    return { userOpHash: `0x${"0".repeat(63)}1`, txHash: `0x${"0".repeat(64)}`, blockNumber: 0, gasCostWei: "0", gasPaidBy, success: true };
  }
  return signWithPasskeyAndSend(account, passkeyOwner, userOperation, assertion);
}

async function signWithPasskeyAndSend(
  account: SafeAccount,
  passkeyOwner: WebauthnPublicKey,
  userOperation: UserOperationV9,
  assertion: BrowserPasskeyAssertion,
): Promise<SubmittedOperation> {
  const deployed = await isDeployed(account.accountAddress);
  const passkeySigner = fromSafeWebauthn({
    publicKey: passkeyOwner,
    isInit: !deployed,
    accountClass: SafeAccount,
    getAssertion: async () => webauthnSignatureFromAssertion(assertion),
  });
  userOperation.signature = await account.signUserOperationWithSigners(
    userOperation,
    [passkeySigner],
    CANDIDE.chainId,
  );
  return sendSignedOperation(account, userOperation, gasPaidByMode());
}

/** Send a signed op and wait for its receipt. A refusal the bundler states is
 *  BundlerRefusedError; anything after that may have landed and is
 *  SafeOperationUncertainError. */
async function sendSignedOperation(
  account: SafeAccount,
  userOperation: UserOperationV9,
  gasPaidBy: SubmittedOperation["gasPaidBy"],
): Promise<SubmittedOperation> {
  // The hash the op lands under, whatever the bundler answers.
  const userOpHash = createUserOperationHash(userOperation, account.entrypointAddress, BigInt(CANDIDE.chainId));
  let response: Awaited<ReturnType<typeof account.sendUserOperation>>;
  try {
    response = await account.sendUserOperation(userOperation, bundler());
  } catch (err) {
    // Only the bundler's own JSON-RPC refusal proves the op was not taken. A
    // dropped connection, an abort or an unreadable reply may follow an
    // accepted op, so that is uncertain, named by the hash it would land under.
    if (!bundlerRefused(err)) throw new SafeOperationUncertainError(userOpHash, err);
    throw new BundlerRefusedError(err);
  }
  // A bundler naming another hash took something, maybe ours: polling its
  // hash would report another op's receipt as this one's.
  if (typeof response.userOperationHash !== "string" || response.userOperationHash.toLowerCase() !== userOpHash.toLowerCase()) {
    throw new SafeOperationUncertainError(userOpHash, `the bundler answered hash ${String(response.userOperationHash)}`);
  }
  let receipt: Awaited<ReturnType<typeof response.included>>;
  try {
    receipt = await response.included(INCLUSION_TIMEOUT_S, INCLUSION_POLL_S);
  } catch (err) {
    throw new SafeOperationUncertainError(userOpHash, err);
  }
  if (!receipt) throw new SafeOperationUncertainError(userOpHash, "no receipt");
  return {
    userOpHash,
    ...(receipt
      ? {
          txHash: receipt.receipt.transactionHash,
          blockNumber: Number(receipt.receipt.blockNumber),
          gasCostWei: receipt.actualGasCost.toString(),
          success: receipt.success,
        }
      : {}),
    gasPaidBy,
  };
}

// ---------------------------------------------------------------------------
// org Safes: several owners, each signing with their own passkey
// (domain/safe-op-queue.ts). No assertPasskeyAloneCanSign here: the threshold
// is the chain's and the queue collects as many signatures as it asks for.

const gasPaidByMode = (): SubmittedOperation["gasPaidBy"] =>
  CANDIDE.gas.mode === "sponsored" ? "sponsored" : CANDIDE.gas.mode === "native" ? "safe-native" : "safe-token";

/**
 * Build an org Safe operation once, for `signers` to sign: the threshold's
 * worth of owner passkeys, so gas is estimated for that many signatures.
 * Refused on the harness chain (no bundler) and for an undeployed Safe.
 */
export async function prepareMultiOwnerSafeOperation(
  safeAddress: `0x${string}`,
  txs: MetaTransaction[],
  signers: WebauthnPublicKey[],
): Promise<PreparedSafeOperation & { nonce: bigint }> {
  if (!txs.length) throw new Error("a Safe operation needs at least one transaction");
  if (!signers.length) throw new Error("a Safe operation needs at least one signer");
  if (allowSimulation()) throw new Error("org Safe operations need a real chain — the local harness has no bundler");
  if (!(await isDeployed(safeAddress))) throw new Error("the org Safe must be deployed before an operation can be queued");
  const account = new SafeAccount(safeAddress);
  const userOperation = await account.createUserOperation(txs, rpc(), bundler(), { expectedSigners: signers });
  const { userOperation: finalOp, gasTokenCost } = await payGas(account, userOperation);
  return {
    safeAddress,
    challenge: account.getUserOperationEip712Hash(finalOp, CANDIDE.chainId) as `0x${string}`,
    userOperation: finalOp,
    nonce: finalOp.nonce,
    ...(gasTokenCost ? { gasTokenCost } : {}),
  };
}

/** The EntryPoint's next nonce for the Safe under `nonce`'s key. An op whose
 *  nonce is below it can never execute. */
export async function safeEntryPointNonce(safeAddress: `0x${string}`, nonce: bigint): Promise<bigint> {
  const key = nonce >> 64n;
  if (key > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("unsupported nonce key");
  return fetchAccountNonce(rpc(), new SafeAccount(safeAddress).entrypointAddress, safeAddress, Number(key));
}

/** The EIP-712 hash every owner of `safeAddress` signs for `userOperation`. Offline. */
export function safeOperationDigest(safeAddress: `0x${string}`, userOperation: UserOperationV9): `0x${string}` {
  return new SafeAccount(safeAddress).getUserOperationEip712Hash(userOperation, CANDIDE.chainId) as `0x${string}`;
}

/**
 * Relay an org Safe operation with every owner signature collected for it.
 * The digest is recomputed from the stored op and must be the one the owners
 * signed, so a rewritten row cannot borrow their signatures.
 */
export async function submitMultiOwnerSafeOperation(
  safeAddress: `0x${string}`,
  userOperation: UserOperationV9,
  digest: `0x${string}`,
  signed: { publicKey: WebauthnPublicKey; assertion: BrowserPasskeyAssertion }[],
): Promise<SubmittedOperation> {
  if (allowSimulation()) throw new Error("org Safe operations need a real chain — the local harness has no bundler");
  const account = new SafeAccount(safeAddress);
  if (safeOperationDigest(safeAddress, userOperation).toLowerCase() !== digest.toLowerCase()) {
    throw new Error("the stored operation does not match the digest its owners signed");
  }
  if (!(await isDeployed(safeAddress))) throw new Error("the org Safe is not deployed");
  const signers = signed.map(({ publicKey, assertion }) =>
    fromSafeWebauthn({
      publicKey,
      isInit: false,
      accountClass: SafeAccount,
      getAssertion: async () => webauthnSignatureFromAssertion(assertion),
    }),
  );
  userOperation.signature = await account.signUserOperationWithSigners(userOperation, signers, CANDIDE.chainId);
  return sendSignedOperation(account, userOperation, gasPaidByMode());
}

/** The bundler's answer for an operation it took; null while it has no receipt. */
export async function userOperationOutcome(userOpHash: string): Promise<{ success: boolean; txHash: string } | null> {
  const res = await fetch(CANDIDE.bundlerUrl, {
    signal: partnerTimeout(),
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getUserOperationReceipt", params: [userOpHash] }),
  });
  const { result, error } = await res.json();
  if (error) throw new Error(`eth_getUserOperationReceipt failed: ${redactedMessage(error?.message ?? JSON.stringify(error))}`);
  if (!result) return null;
  if (typeof result.success !== "boolean" || !result.receipt?.transactionHash) throw new Error("unreadable user operation receipt");
  return { success: result.success, txHash: result.receipt.transactionHash };
}

export async function signMessageAsPasskeySafe(
  plan: PasskeySafeDeploymentPlan,
  safeAddress: string,
  message: string,
  assertion: BrowserPasskeyAssertion,
): Promise<`0x${string}`> {
  const { account, passkeyOwner } = accountForPlan(plan);
  if (account.accountAddress.toLowerCase() !== safeAddress.toLowerCase()) {
    throw new Error("passkey Safe plan does not match the address being linked");
  }
  await assertVerifierOnChain(plan, passkeyOwner);
  const webauthnAddr = passkeyAccountAddress(passkeyOwner);
  const passkeySignature = SafeAccount.createWebAuthnSignature(webauthnSignatureFromAssertion(assertion));
  const pairs: SignerSignaturePair[] = [
    { signer: webauthnAddr as any, signature: passkeySignature, isContractSignature: true },
  ];
  return SafeAccount.buildSignaturesFromSingerSignaturePairs(pairs, { isInit: false }) as `0x${string}`;
}

/**
 * A company org Safe's EIP-1271 signature over a message, from ONE of its
 * passkey owners' assertion over safeMessageHash(safeAddress, message). It is
 * a valid signature only while the Safe's threshold is 1 and `owner` is an
 * owner on chain: the caller reads both first (routes/business/org-monerium-iban.ts).
 * Collecting several owners' message signatures is not built.
 */
export function orgSafeMessageSignature(owner: WebauthnPublicKey, assertion: BrowserPasskeyAssertion): `0x${string}` {
  const passkeySignature = SafeAccount.createWebAuthnSignature(webauthnSignatureFromAssertion(assertion));
  const pairs: SignerSignaturePair[] = [
    { signer: passkeyAccountAddress(owner) as any, signature: passkeySignature, isContractSignature: true },
  ];
  return SafeAccount.buildSignaturesFromSingerSignaturePairs(pairs, { isInit: false }) as `0x${string}`;
}

export async function isDeployed(address: string): Promise<boolean> {
  if (allowSimulation()) return true;
  return hasCode(address);
}

/** Whether the smart-account chain holds code at `address`, simulation or not. */
export async function hasCode(address: string): Promise<boolean> {
  const res = await fetch(CANDIDE.rpcUrl, {
    signal: partnerTimeout(),
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [address, "latest"] }),
  });
  const body = await res.json().catch(() => null);
  // An RPC failure must not read as "not deployed": that flips a deployed
  // Safe's operation to init mode and blames the user for the refusal.
  if (!res.ok || !body || body.error) {
    throw new Error(`eth_getCode failed (${res.status}): ${JSON.stringify(body?.error ?? body ?? "").slice(0, 160)}`);
  }
  const { result } = body;
  return typeof result === "string" && result !== "0x";
}

// ---------------------------------------------------------------------------
// Social recovery module — what the chain says, and the operations that change it

const GRACE_PERIOD_SECONDS: Record<string, number> = {
  [SocialRecoveryModuleGracePeriodSelector.After3Minutes.toLowerCase()]: 3 * 60,
  [SocialRecoveryModuleGracePeriodSelector.After3Days.toLowerCase()]: 3 * 24 * 3600,
  [SocialRecoveryModuleGracePeriodSelector.After7Days.toLowerCase()]: 7 * 24 * 3600,
  [SocialRecoveryModuleGracePeriodSelector.After14Days.toLowerCase()]: 14 * 24 * 3600,
};

/** Grace period of a known SocialRecoveryModule deployment, or null for an
 *  address that is not one of Candide's four variants. */
export function recoveryGracePeriodSeconds(moduleAddress: string): number | null {
  return GRACE_PERIOD_SECONDS[moduleAddress.toLowerCase()] ?? null;
}

const moduleCodeCache = new Map<string, boolean>();

/**
 * Does the recovery module have code on the smart-account chain?
 *
 * Candide's 3-day, 7-day and 14-day modules are deployed on Base mainnet and
 * Gnosis but NOT on Base Sepolia, where only the 3-minute test module exists
 * (verified with eth_getCode). Safe.enableModule on a codeless address does
 * not revert, so without this check a testnet deployment would record
 * recovery as active on a module that cannot recover anything.
 */
export async function recoveryModuleHasCode(moduleAddress: string): Promise<boolean> {
  if (allowSimulation()) return true;
  const key = moduleAddress.toLowerCase();
  const cached = moduleCodeCache.get(key);
  if (cached !== undefined) return cached;
  const has = await isDeployed(moduleAddress);
  if (has) moduleCodeCache.set(key, true);
  return has;
}

export async function assertRecoveryModuleDeployed(moduleAddress: string): Promise<void> {
  if (await recoveryModuleHasCode(moduleAddress)) return;
  throw new Error(
    `recovery module ${moduleAddress} has no code on chain ${CANDIDE.chainId} — on Base Sepolia only the ` +
      `3-minute test module ${SocialRecoveryModuleGracePeriodSelector.After3Minutes} is deployed; set ` +
      `CANDIDE_RECOVERY_MODULE_ADDRESS to a module that exists on this chain`,
  );
}

const SAFE_READ_ABI = [
  { type: "function", name: "getOwners", inputs: [], outputs: [{ type: "address[]" }], stateMutability: "view" },
  { type: "function", name: "getThreshold", inputs: [], outputs: [{ type: "uint256" }], stateMutability: "view" },
  {
    type: "function",
    name: "isModuleEnabled",
    inputs: [{ name: "module", type: "address" }],
    outputs: [{ type: "bool" }],
    stateMutability: "view",
  },
] as const;

export async function ethCall(to: string, data: `0x${string}`): Promise<`0x${string}`> {
  const res = await fetch(CANDIDE.rpcUrl, {
    signal: partnerTimeout(),
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
  });
  const { result, error } = await res.json();
  if (error) throw new Error(`eth_call ${to} failed: ${redactedMessage(error?.message ?? JSON.stringify(error))}`);
  return result as `0x${string}`;
}

/** The Safe's current owner set, read from the smart-account chain. */
export async function safeOwners(safeAddress: string): Promise<`0x${string}`[]> {
  const raw = await ethCall(safeAddress, encodeFunctionData({ abi: SAFE_READ_ABI, functionName: "getOwners" }));
  return [...(decodeFunctionResult({ abi: SAFE_READ_ABI, functionName: "getOwners", data: raw }) as readonly string[])] as `0x${string}`[];
}

/** The Safe's current signature threshold, read from the smart-account chain. */
export async function safeThreshold(safeAddress: string): Promise<number> {
  const raw = await ethCall(safeAddress, encodeFunctionData({ abi: SAFE_READ_ABI, functionName: "getThreshold" }));
  return Number(decodeFunctionResult({ abi: SAFE_READ_ABI, functionName: "getThreshold", data: raw }));
}

export interface RecoveryModuleState {
  moduleAddress: `0x${string}`;
  moduleEnabled: boolean;
  guardians: `0x${string}`[];
  threshold: number;
  /** An executed-but-not-finalised recovery, if the module holds one. */
  pending: { newOwners: `0x${string}`[]; newThreshold: number; executeAfter: number } | null;
}

/**
 * Read the Safe's recovery configuration FROM THE CHAIN, never from the
 * database. A stored "active" is what deployment intended; only the module
 * knows whether the guardian was really added. Under simulation there is no
 * chain, so the stored plan is the only answer available and is used as such.
 */
export async function readRecoveryState(
  plan: PasskeySafeDeploymentPlan,
  extraGuardians: `0x${string}`[] = [],
): Promise<RecoveryModuleState> {
  const moduleAddress = (plan.recovery?.moduleAddress ?? CANDIDE.recoveryModuleAddress) as `0x${string}`;
  if (allowSimulation()) {
    const guardians = [
      ...(plan.recovery && plan.recovery.guardianAddress ? [plan.recovery.guardianAddress] : []),
      ...extraGuardians,
    ];
    return {
      moduleAddress,
      moduleEnabled: Boolean(plan.recovery) || extraGuardians.length > 0,
      guardians,
      threshold: guardians.length ? 1 : 0,
      pending: null,
    };
  }
  return readRecoveryModule(plan.address, moduleAddress);
}

/**
 * The recovery module's state for any Safe, by address: always the chain,
 * never a stored plan. A company's Safe (wallet/org-recovery.ts) is read
 * through this; a personal one through readRecoveryState.
 */
export async function readRecoveryModule(safeAddress: `0x${string}`, moduleAddress: `0x${string}`): Promise<RecoveryModuleState> {
  const enabledRaw = await ethCall(
    safeAddress,
    encodeFunctionData({ abi: SAFE_READ_ABI, functionName: "isModuleEnabled", args: [moduleAddress] }),
  );
  const moduleEnabled = decodeFunctionResult({ abi: SAFE_READ_ABI, functionName: "isModuleEnabled", data: enabledRaw }) as boolean;
  if (!moduleEnabled) return { moduleAddress, moduleEnabled, guardians: [], threshold: 0, pending: null };
  const srm = new SocialRecoveryModule(moduleAddress);
  const [guardians, threshold, request] = await Promise.all([
    srm.getGuardians(rpc(), safeAddress),
    srm.threshold(rpc(), safeAddress),
    srm.getRecoveryRequest(rpc(), safeAddress),
  ]);
  const executeAfter = Number(request.executeAfter);
  return {
    moduleAddress,
    moduleEnabled,
    guardians: guardians as `0x${string}`[],
    threshold: Number(threshold),
    pending:
      executeAfter > 0
        ? { newOwners: request.newOwners as `0x${string}`[], newThreshold: Number(request.newThreshold), executeAfter }
        : null,
  };
}

/**
 * Add a guardian to the Safe's recovery set: enable the module first when the
 * Safe has never had one. `threshold` is the number of guardian approvals a
 * recovery needs afterwards.
 */
export function recoveryGuardianSetupTransactions(
  safeAddress: `0x${string}`,
  moduleAddress: `0x${string}`,
  guardianAddress: `0x${string}`,
  threshold: number,
  moduleEnabled: boolean,
): MetaTransaction[] {
  const srm = new SocialRecoveryModule(moduleAddress);
  return [
    ...(moduleEnabled ? [] : [srm.createEnableModuleMetaTransaction(safeAddress)]),
    srm.createAddGuardianWithThresholdMetaTransaction(guardianAddress, BigInt(threshold)),
  ];
}

/** The owner's veto: cancels the recovery the module currently holds. Only
 *  meaningful before finalisation, which is the whole point of a grace period. */
export function recoveryCancelTransaction(moduleAddress: `0x${string}`): MetaTransaction {
  return new SocialRecoveryModule(moduleAddress).createCancelRecoveryMetaTransaction();
}

/**
 * Deploy the WebAuthn signer verifier for a passkey, so a recovered Safe's
 * new owner is a contract that can validate signatures. The factory is
 * permissionless, so any funded key may send this — it does not need to be
 * an owner.
 */
export function deployWebAuthnVerifierTransaction(owner: WebauthnPublicKey): MetaTransaction {
  return SafeAccount.createDeployWebAuthnVerifierMetaTransaction(owner.x, owner.y);
}
