// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title IERC8004IdentityRegistry
/// @notice Minimal read surface for the live Base Sepolia ERC-8004 Identity Registry
///         (0x8004A818BFB912233c491871b3d84c89A494BD9e).
interface IERC8004IdentityRegistry {
    /// @notice Current NFT owner for `agentId`. Reverts if `agentId` does not exist.
    function ownerOf(
        uint256 agentId
    ) external view returns (address);

    /// @notice Verified agent wallet for `agentId`, or `address(0)` when unset or cleared on transfer.
    function getAgentWallet(
        uint256 agentId
    ) external view returns (address);
}
