// Verifies the latest Sepolia deployment on Etherscan. Requires ETHERSCAN_API_KEY.
const fs = require('node:fs');
const hre = require('hardhat');

async function main() {
  if (hre.network.name !== 'sepolia') throw new Error('Run with --network sepolia');
  if (!process.env.ETHERSCAN_API_KEY) throw new Error('Set ETHERSCAN_API_KEY');
  const records = fs.readFileSync('deployments/sepolia.jsonl', 'utf8').trim().split('\n').map(JSON.parse);
  const d = records.find(row => row.step === 'deployment' && row.status === 'complete');
  if (!d) throw new Error('Completed deployment journal not found');
  const gate = await hre.ethers.getContractAt('ComplianceGate', d.gate);
  const contracts = [
    { name: 'PoseidonT3', address: d.poseidon, contract: 'poseidon-solidity/PoseidonT3.sol:PoseidonT3', constructorArguments: [] },
    { name: 'SemaphoreVerifier', address: d.verifier, contract: '@semaphore-protocol/contracts/base/SemaphoreVerifier.sol:SemaphoreVerifier', constructorArguments: [] },
    { name: 'Semaphore', address: d.semaphore, contract: '@semaphore-protocol/contracts/Semaphore.sol:Semaphore', constructorArguments: [d.verifier], libraries: { PoseidonT3: d.poseidon } },
    { name: 'ComplianceGate', address: d.gate, contract: 'contracts/ComplianceGate.sol:ComplianceGate', constructorArguments: [d.semaphore, d.issuer, await gate.policyId()] },
    ...(d.ballot ? [{ name: 'AnonymousBallot', address: d.ballot, contract: 'contracts/AnonymousBallot.sol:AnonymousBallot', constructorArguments: [d.gate] }] : []),
  ];
  for (const { name, ...args } of contracts) {
    try {
      await hre.run('verify:verify', args);
      console.log(`${name}: verified https://sepolia.etherscan.io/address/${args.address}#code`);
    } catch (error) {
      if (/already verified/i.test(String(error.message))) console.log(`${name}: already verified`);
      else { console.error(`${name}: ${error.message.split('\n')[0]}`); process.exitCode = 1; }
    }
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
