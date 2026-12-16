// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title Cross-chain stamp bridge stubs
/// @notice Design stubs only. No implementation, no constructor, no deploy.
///         Base Sepolia keeps EVM signatures on its own contracts. Thyreos
///         verifies ML-DSA-87 or SPHINCS+-SHAKE-256f. These types carry a
///         fingerprint hash and an allowlist leaf. They do not carry a key.
/// @dev See docs/cross_chain_bridge.md. Do not add a contract body here.

interface ICachedAllowlist {
    struct Leaf {
        bytes32 fingerprintHash;
        uint64 expiresAt;
        uint32 epoch;
        bool denied;
    }

    function root() external view returns (bytes32);

    function epoch() external view returns (uint32);

    function cached(
        bytes32 fingerprintHash
    ) external view returns (uint64 expiresAt, uint32 epoch_, bool denied, bool present);

    /// @dev True only when `leaf` is in the cached root for this epoch, not denied, and unexpired.
    function prove(
        Leaf calldata leaf,
        bytes32[] calldata proof
    ) external view returns (bool);
}

interface IBaseStampSpoke {
    struct SpokeQuote {
        bytes32 fingerprintHash;
        bytes32 allowlistRoot;
        uint64 expiresAt;
        uint32 epoch;
        bool attestationGrade;
        bool denied;
    }

    function quote(
        bytes32 fingerprintHash
    ) external view returns (SpokeQuote memory);
}

/// @notice Logical Thyreos inbox. Not a Base contract and not deployed.
interface IThyreosStampInbox {
    struct TranslatedStamp {
        bytes32 fingerprintHash;
        uint256 sourceChainId;
        uint64 expiresAt;
        uint32 epoch;
        bytes32 allowlistRoot;
        bytes32 attestorAddress;
    }

    /// @param algorithmId 1 = ML-DSA-87 (signature 4627 bytes). 2 = SPHINCS+-SHAKE-256f (signature 49856 bytes).
    /// @param pqSignature Post-quantum signature over the translated stamp. A 65-byte secp256k1 signature is refused.
    function submit(
        TranslatedStamp calldata stamp,
        uint8 algorithmId,
        bytes calldata pqSignature
    ) external;
}
