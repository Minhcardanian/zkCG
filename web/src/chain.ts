import { BrowserProvider, JsonRpcProvider, Contract, zeroPadValue, toBeHex, type Eip1193Provider } from 'ethers';
import { Group, generateProof, type Identity } from '@semaphore-protocol/core';
import { loadProvingArtifacts, withArtifactUrls } from './proving-artifacts';
import { confirmRegistration } from './transaction';
import gateArtifact from '../../artifacts/contracts/ComplianceGate.sol/ComplianceGate.json';
import ballotArtifact from '../../artifacts/contracts/AnonymousBallot.sol/AnonymousBallot.json';
import semaphoreArtifact from '../../artifacts/@semaphore-protocol/contracts/Semaphore.sol/Semaphore.json';

async function readLogs(provider: BrowserProvider | JsonRpcProvider, address: string, topics: (string | null)[]) {
  const start = Number(import.meta.env.VITE_START_BLOCK || '0');
  if (!Number.isSafeInteger(start) || start < 0) throw new Error('Invalid configured start block.');
  const latest = Number(BigInt(await provider.send('eth_blockNumber', [])));
  const logs: Awaited<ReturnType<typeof provider.getLogs>> = [];
  for (let from = start; from <= latest; from += 5000) logs.push(...await provider.getLogs({ address, topics, fromBlock: from, toBlock: Math.min(from + 4999, latest) }));
  return logs;
}
declare global { interface Window { ethereum?: Eip1193Provider } }
function configuredChain(): bigint {
  const expected = BigInt(import.meta.env.VITE_CHAIN_ID || '31337');
  if (expected !== 31337n && expected !== 11155111n) throw new Error('Only the local network and Sepolia are supported.');
  if (expected === 11155111n && !import.meta.env.VITE_START_BLOCK) throw new Error('Configure the deployment start block for Sepolia.');
  return expected;
}
async function contracts(address: string, provider: BrowserProvider | JsonRpcProvider) {
  if ((await provider.getNetwork()).chainId !== configuredChain()) throw new Error(`Switch to chain ${configuredChain()}.`);
  const gate = new Contract(address, gateArtifact.abi, provider);
  const semaphore = new Contract(await gate.semaphore(), semaphoreArtifact.abi, provider);
  return { gate, semaphore };
}
async function ensureChain(wallet: Eip1193Provider) {
  const expected = configuredChain();
  const current = BigInt(await wallet.request({ method: 'eth_chainId' }));
  if (current === expected) return;
  const chainId = toBeHex(expected);
  try { await wallet.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] }); return; }
  catch (error) {
    const code = (error as { code?: number; data?: { originalError?: { code?: number } } }).code ?? (error as { data?: { originalError?: { code?: number } } }).data?.originalError?.code;
    if (code === 4001) throw new Error(`Wallet network switch was declined. Switch to chain ${expected} to continue.`);
    if (code !== 4902 || expected !== 31337n) throw new Error(`Switch your wallet to chain ${expected}.`);
  }
  try {
    await wallet.request({ method: 'wallet_addEthereumChain', params: [{ chainId, chainName: 'zkcg local (Hardhat)', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: ['http://127.0.0.1:8545'] }] });
  } catch { throw new Error('Could not add the local network to your wallet. Add RPC http://127.0.0.1:8545, chain 31337, then try again.'); }
}
export async function connect(address: string) {
  if (!window.ethereum) throw new Error('Install a compatible browser wallet.');
  try { await window.ethereum.request({ method: 'eth_requestAccounts' }); }
  catch { throw new Error('Wallet connection was not approved. Try again.'); }
  await ensureChain(window.ethereum);
  try { await window.ethereum.request({ method: 'eth_requestAccounts' }); }
  catch { throw new Error('Wallet connection was not approved on this network. Try again.'); }
  const provider = new BrowserProvider(window.ethereum);
  let signer;
  try { signer = await provider.getSigner(); }
  catch { throw new Error('Wallet connection failed. Check your wallet and network, then try again.'); }
  const read = await contracts(address, provider);
  return { provider, signer, gate: read.gate.connect(signer) as Contract, semaphore: read.semaphore, account: await signer.getAddress() };
}
export async function connectAudit(address: string) {
  const rpcUrl = import.meta.env.VITE_RPC_URL || new URL('/rpc', window.location.origin).href;
  const provider = new JsonRpcProvider(rpcUrl);
  return contracts(address, provider);
}
export async function reconstruct(semaphore: Contract, groupId: bigint): Promise<Group> {
  const group = new Group();
  const provider = semaphore.runner?.provider;
  if (!provider) throw new Error('Wallet provider unavailable.');
  const events = await readLogs(provider as BrowserProvider | JsonRpcProvider, await semaphore.getAddress(), [null, zeroPadValue(toBeHex(groupId), 32)]);
  for (const event of events) {
    const parsed = semaphore.interface.parseLog(event);
    if (!parsed) continue;
    if (parsed.name === 'MemberAdded') group.addMember(parsed.args.identityCommitment);
    else if (parsed.name === 'MembersAdded') group.addMembers(parsed.args.identityCommitments);
    else if (parsed.name === 'MemberRemoved') group.removeMember(Number(parsed.args.index));
    else if (parsed.name === 'MemberUpdated') group.updateMember(Number(parsed.args.index), parsed.args.newIdentityCommitment);
  }
  if (group.root !== await semaphore.getMerkleTreeRoot(groupId)) throw new Error('Group state is out of date. Retry with a complete RPC history.');
  return group;
}
export type StepState = 'run' | 'ok' | 'fail';
/** One public progress line. Never put identity secrets, witnesses or proof values in it. */
export type Step = { id: string; text: string; state: StepState; ms?: number };
function stepper(progress: (step: Step) => void) {
  return async <T,>(id: string, text: string, fn: () => Promise<T>, done?: (value: T) => string): Promise<T> => {
    const started = performance.now();
    progress({ id, text, state: 'run' });
    try {
      const value = await fn();
      progress({ id, text: done ? done(value) : text, state: 'ok', ms: performance.now() - started });
      return value;
    } catch (error) { progress({ id, text, state: 'fail', ms: performance.now() - started }); throw error; }
  };
}
export async function register(gate: Contract, semaphore: Contract, identity: Identity, account: string, progress: (step: Step) => void) {
  const step = stepper(progress);
  const group = await step('group', 'rebuilding group from chain', async () => reconstruct(semaphore, await gate.groupId()), g => `rebuilt group from chain (${g.size} members)`);
  const index = group.indexOf(identity.commitment);
  if (index < 0) throw new Error('This identity is not currently approved.');
  const merkleProof = group.generateMerkleProof(index);
  const depth = merkleProof.siblings.length || 1;
  const [message, scope] = await Promise.all([gate.registrationMessage(account), gate.registrationScope()]);
  const artifacts = await step('artifacts', 'fetching and verifying proving artifacts', () => loadProvingArtifacts(depth), () => 'proving artifacts verified');
  const proof = await step('prove', 'generating proof on this device', () => withArtifactUrls(artifacts, urls => generateProof(identity, merkleProof, message, scope, depth, urls)), () => 'proof generated on this device');
  let tx;
  try { tx = await step('wallet', 'confirm the transaction in your wallet', () => gate.registerWithProof(proof), () => 'transaction submitted'); }
  catch (error) {
    const e = error as {code?: string | number; error?: {code?: number}; info?: {error?: {code?: number}}};
    const code = e.info?.error?.code ?? e.error?.code ?? e.code;
    if (code === 4001 || code === 'ACTION_REJECTED') throw new Error('Transaction rejected in your wallet.');
    if (code === 4100) throw new Error('Wallet authorization failed. Reconnect the account and check its permissions.');
    throw new Error('Transaction submission outcome is uncertain. Check wallet activity before retrying.');
  }
  const short = `${tx.hash.slice(0, 6)}…${tx.hash.slice(-4)}`;
  await step('confirm', `waiting for ${short} to confirm`, () => confirmRegistration(tx), () => `${short} confirmed`);
  return tx.hash as string;
}
export async function audit(gate: Contract, semaphore: Contract) {
  const groupId = await gate.groupId();
  const group = await reconstruct(semaphore, groupId);
  const provider = gate.runner?.provider;
  if (!provider) throw new Error('Wallet provider unavailable.');
  const logs = await readLogs(provider as BrowserProvider | JsonRpcProvider, await gate.getAddress(), []);
  const events = logs.map(log => {
    const event = gate.interface.parseLog(log);
    if (!event) return null;
    const description = event.name === 'Registered' ? `Wallet ${event.args.participant}; nullifier ${event.args.nullifier}` : `Commitment ${event.args.commitment}`;
    return {id: `${log.transactionHash}:${log.index}`, name:event.name, block:log.blockNumber, tx:log.transactionHash, description};
  }).filter(event => event !== null).reverse();
  return {root:group.root.toString(), size:group.size, active:group.members.filter(m=>m!==0n).length, events};
}

export type Proposal = { id: number; title: string; options: string[]; deadline: number; tallies: number[]; open: boolean };
function ballotAt(ballotAddress: string, provider: JsonRpcProvider) { return new Contract(ballotAddress, ballotArtifact.abi, provider); }
function auditProvider() { return new JsonRpcProvider(import.meta.env.VITE_RPC_URL || new URL('/rpc', window.location.origin).href); }
export async function listProposals(ballotAddress: string): Promise<Proposal[]> {
  const provider = auditProvider();
  const ballot = ballotAt(ballotAddress, provider);
  const [count, block] = await Promise.all([ballot.proposalCount(), provider.getBlock('latest')]);
  const now = block?.timestamp ?? Math.floor(Date.now() / 1000);
  const ids = Array.from({ length: Number(count) }, (_, i) => i).reverse();
  return Promise.all(ids.map(async id => {
    const [title, options, deadline, tallies] = await ballot.getProposal(id);
    return { id, title, options: [...options], deadline: Number(deadline), tallies: tallies.map(Number), open: now <= Number(deadline) };
  }));
}
/** Builds a vote proof on this device and hands it to the relayer. Nothing identifying the wallet is sent. */
export async function castVote(gateAddress: string, ballotAddress: string, identity: Identity, proposalId: number, option: number, relay: (body: unknown) => Promise<{ txHash: string; block: number }>, progress: (step: Step) => void) {
  const step = stepper(progress);
  const provider = auditProvider();
  const { semaphore } = await contracts(gateAddress, provider);
  const ballot = ballotAt(ballotAddress, provider);
  const groupId = await ballot.groupId();
  const group = await step('group', 'rebuilding group from chain', () => reconstruct(semaphore, groupId), g => `rebuilt group from chain (${g.size} members)`);
  const index = group.indexOf(identity.commitment);
  if (index < 0) throw new Error('This identity is not currently approved, so it cannot vote.');
  const merkleProof = group.generateMerkleProof(index);
  const depth = merkleProof.siblings.length || 1;
  const scope = await ballot.voteScope(proposalId);
  const artifacts = await step('artifacts', 'fetching and verifying proving artifacts', () => loadProvingArtifacts(depth), () => 'proving artifacts verified');
  const proof = await step('prove', 'generating vote proof on this device', () => withArtifactUrls(artifacts, urls => generateProof(identity, merkleProof, option, scope, depth, urls)), () => 'vote proof generated on this device');
  const body = { proposalId, proof: { merkleTreeDepth: Number(proof.merkleTreeDepth), merkleTreeRoot: String(proof.merkleTreeRoot), nullifier: String(proof.nullifier), message: String(proof.message), scope: String(proof.scope), points: proof.points.map(String) } };
  const result = await step('relay', 'sending proof to the relayer (no wallet involved)', () => relay(body), r => `relayed ${r.txHash.slice(0, 6)}…${r.txHash.slice(-4)} in block ${r.block}`);
  return result.txHash;
}
