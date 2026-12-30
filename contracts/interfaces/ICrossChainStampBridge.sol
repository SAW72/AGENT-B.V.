// SPDX-License-Identifier: MIT
// Widths for the stamp v1 body. This interface does not deploy, does not
// custody a key, and does not accept SPHINCS+ or ECDSA. Thyreos is the hub.
// Base Sepolia is a spoke cache. Nothing here is a source of truth.

pragma solidity ^0.8.20;

/// @title ICrossChainStampBridge
/// @notice Off-chain body widths for the hub stamp and the spoke allowlist root.
/// @dev Integers in the signed body are little-endian. This ABI view uses the
///      same widths: uint8 flags, uint64 times and counters, bytes32 ids.
interface ICrossChainStampBridge {
    struct StampBody {
        uint8 version;
        bytes32 thyreosChainId;
        uint64 sourceChainId;
        bytes32 fingerprintHash;
        bytes botId;
        uint8 scoringMode;
        uint8 attestationGrade;
        uint8 denied;
        uint8 tier;
        uint8 insurance;
        uint64 issuedAt;
        uint64 expiresAt;
        uint64 sequence;
        uint64 allowlistEpoch;
        bytes32 attestor;
        uint8 erc8004Flag;
        uint64 agentId;
        bytes20 registry;
    }

    struct AllowlistRoot {
        bytes32 thyreosChainId;
        uint64 sourceChainId;
        bytes32 merkleRoot;
        uint64 epoch;
        uint64 rootExpiresAt;
        uint64 checkpointDistance;
        bytes32 attestor;
    }

    /// @notice Framed line cap used by the Thyreos node, in bytes.
    function framedLineCap() external pure returns (uint256);

    /// @notice BLOCK payload cap used by the Thyreos node, in bytes.
    function blockBodyCap() external pure returns (uint256);

    /// @notice Independent observer checkpoint distance required before a stamp is stored.
    function checkpointFinalityBlocks() external pure returns (uint256);
}
