// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {ISemaphore} from "@semaphore-protocol/contracts/interfaces/ISemaphore.sol";
import {ISemaphoreGroups} from "@semaphore-protocol/contracts/interfaces/ISemaphoreGroups.sol";
import {ComplianceGate} from "./ComplianceGate.sol";

/// One-member-one-vote ballots for identities approved by a ComplianceGate.
/// Each proposal has its own Semaphore scope, so an identity's nullifier is unique per proposal:
/// it can vote once per proposal, and its votes on different proposals cannot be linked.
/// The proof's message is the chosen option. Votes should be submitted by a relayer, because the
/// transaction sender is public and would otherwise link the vote to a wallet.
contract AnonymousBallot {
    uint256 private constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint256 public constant MAX_OPTIONS = 8;
    ComplianceGate public immutable gate;
    ISemaphore public immutable semaphore;
    uint256 public immutable groupId;

    struct Proposal {
        string title;
        string[] options;
        uint64 deadline;
        uint256[] tallies;
    }
    Proposal[] private proposals;
    /// Nullifiers are tracked here rather than via semaphore.validateProof, which anyone can call:
    /// a copied proof sent straight to Semaphore could otherwise burn the nullifier without counting the vote.
    mapping(uint256 => bool) public nullifierUsed;

    error Unauthorized();
    error InvalidProposal();
    error UnknownProposal();
    error VotingClosed();
    error InvalidOption();
    error StaleRoot();
    error WrongScope();
    error AlreadyVoted();
    error InvalidProof();

    event ProposalCreated(uint256 indexed proposalId, string title, string[] options, uint64 deadline);
    event VoteCast(uint256 indexed proposalId, uint256 option, uint256 nullifier);

    constructor(ComplianceGate gate_) {
        gate = gate_;
        semaphore = gate_.semaphore();
        groupId = gate_.groupId();
    }

    function createProposal(string calldata title, string[] calldata options, uint64 deadline) external returns (uint256 proposalId) {
        if (msg.sender != gate.issuer()) revert Unauthorized();
        uint256 titleLength = bytes(title).length;
        if (titleLength == 0 || titleLength > 200 || options.length < 2 || options.length > MAX_OPTIONS || deadline <= block.timestamp) revert InvalidProposal();
        for (uint256 i = 0; i < options.length; i++) {
            uint256 length = bytes(options[i]).length;
            if (length == 0 || length > 64) revert InvalidProposal();
        }
        proposalId = proposals.length;
        Proposal storage p = proposals.push();
        p.title = title;
        for (uint256 i = 0; i < options.length; i++) p.options.push(options[i]);
        p.deadline = deadline;
        p.tallies = new uint256[](options.length);
        emit ProposalCreated(proposalId, title, options, deadline);
    }

    function proposalCount() external view returns (uint256) {
        return proposals.length;
    }

    function getProposal(uint256 proposalId) external view returns (string memory title, string[] memory options, uint64 deadline, uint256[] memory tallies) {
        if (proposalId >= proposals.length) revert UnknownProposal();
        Proposal storage p = proposals[proposalId];
        return (p.title, p.options, p.deadline, p.tallies);
    }

    function voteScope(uint256 proposalId) public view returns (uint256) {
        return uint256(keccak256(abi.encode(block.chainid, address(this), groupId, proposalId, keccak256("VOTE")))) % FIELD;
    }

    /// Anyone may submit, typically a relayer. The proof alone authorises the vote.
    function castVote(uint256 proposalId, ISemaphore.SemaphoreProof calldata proof) external {
        if (proposalId >= proposals.length) revert UnknownProposal();
        Proposal storage p = proposals[proposalId];
        if (block.timestamp > p.deadline) revert VotingClosed();
        if (proof.message >= p.options.length) revert InvalidOption();
        if (proof.scope != voteScope(proposalId)) revert WrongScope();
        // Same rule as the gate: only the current root, so a revocation takes effect immediately.
        if (proof.merkleTreeRoot != ISemaphoreGroups(address(semaphore)).getMerkleTreeRoot(groupId)) revert StaleRoot();
        if (nullifierUsed[proof.nullifier]) revert AlreadyVoted();
        if (!semaphore.verifyProof(groupId, proof)) revert InvalidProof();
        nullifierUsed[proof.nullifier] = true;
        p.tallies[proof.message] += 1;
        emit VoteCast(proposalId, proof.message, proof.nullifier);
    }
}
