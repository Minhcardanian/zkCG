const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { Identity, Group } = require("@semaphore-protocol/core");
const { generatePinnedProof: generateProof } = require("../scripts/lib/proving-artifacts.cjs");

describe("AnonymousBallot (real proofs)", function () {
  this.timeout(300000);
  const rejects = async (fn, reason) => {
    try { await fn(); expect.fail("expected revert"); } catch (error) { expect(String(error)).to.include(reason); }
  };
  it("counts one anonymous vote per member per proposal and rejects misuse", async function () {
    const [issuer, relayer, outsider] = await ethers.getSigners();
    const poseidon = await (await ethers.getContractFactory("PoseidonT3")).deploy();
    const verifier = await (await ethers.getContractFactory("SemaphoreVerifier")).deploy();
    const semaphore = await (await ethers.getContractFactory("Semaphore", { libraries: { PoseidonT3: await poseidon.getAddress() } })).deploy(await verifier.getAddress());
    const gate = await (await ethers.getContractFactory("ComplianceGate")).deploy(await semaphore.getAddress(), issuer.address, ethers.id("policy"));
    const ballot = await (await ethers.getContractFactory("AnonymousBallot")).deploy(await gate.getAddress());
    const alice = new Identity(), bob = new Identity();
    await gate.approveIdentity(alice.commitment);
    await gate.approveIdentity(bob.commitment);
    const group = new Group([alice.commitment, bob.commitment]);
    const deadline = BigInt((await ethers.provider.getBlock("latest")).timestamp + 3600);

    await rejects(() => ballot.connect(outsider).createProposal("t", ["yes", "no"], deadline), "Unauthorized");
    await rejects(() => ballot.createProposal("t", ["only"], deadline), "InvalidProposal");
    await ballot.createProposal("Raise the cap?", ["yes", "no", "abstain"], deadline);
    await ballot.createProposal("Second question", ["yes", "no"], deadline);

    // A relayer (any account) submits; the voter's wallet never appears on chain.
    const p0 = await generateProof(alice, group, 0, await ballot.voteScope(0));
    await ballot.connect(relayer).castVote(0, p0);
    await rejects(() => ballot.connect(relayer).castVote(0, p0), "AlreadyVoted");
    const again = await generateProof(alice, group, 1, await ballot.voteScope(0));
    await rejects(() => ballot.connect(relayer).castVote(0, again), "AlreadyVoted");
    // A proof for proposal 0 cannot be replayed on proposal 1.
    await rejects(() => ballot.connect(relayer).castVote(1, p0), "WrongScope");
    // Same identity on another proposal gets an unrelated nullifier.
    const p1 = await generateProof(alice, group, 1, await ballot.voteScope(1));
    expect(p1.nullifier).to.not.equal(p0.nullifier);
    await ballot.connect(relayer).castVote(1, p1);
    await rejects(async () => ballot.connect(relayer).castVote(0, await generateProof(bob, group, 3, await ballot.voteScope(0))), "InvalidOption");
    const tampered = { ...(await generateProof(bob, group, 2, await ballot.voteScope(0))) };
    tampered.points = [...tampered.points]; tampered.points[0] = (BigInt(tampered.points[0]) + 1n).toString();
    await rejects(() => ballot.connect(relayer).castVote(0, tampered), "InvalidProof");

    // Sending a copied proof straight to Semaphore must not burn the ballot's nullifier.
    const bobVote = await generateProof(bob, group, 2, await ballot.voteScope(0));
    await semaphore.connect(outsider).validateProof(await gate.groupId(), bobVote).catch(() => {});
    await ballot.connect(relayer).castVote(0, bobVote);
    const [, options, , tallies] = await ballot.getProposal(0);
    expect(options).to.deep.equal(["yes", "no", "abstain"]);
    expect(tallies.map(Number)).to.deep.equal([1, 0, 1]);

    // Revocation applies to votes immediately (current root only).
    const carol = new Identity();
    await gate.approveIdentity(carol.commitment); group.addMember(carol.commitment);
    const carolVote = await generateProof(carol, group, 0, await ballot.voteScope(1));
    await gate.revokeIdentity(carol.commitment, group.generateMerkleProof(group.indexOf(carol.commitment)).siblings);
    await rejects(() => ballot.connect(relayer).castVote(1, carolVote), "StaleRoot");

    await network.provider.send("evm_increaseTime", [3601]);
    await network.provider.send("evm_mine");
    group.removeMember(group.indexOf(carol.commitment));
    await rejects(async () => ballot.connect(relayer).castVote(1, await generateProof(bob, group, 0, await ballot.voteScope(1))), "VotingClosed");
  });
});
