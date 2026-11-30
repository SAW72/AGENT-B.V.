// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import { Script, console } from "forge-std/Script.sol";
import { stdJson } from "forge-std/StdJson.sol";
import { VmSafe } from "forge-std/Vm.sol";
import { ERC8004VaultAdapter } from "../contracts/ERC8004VaultAdapter.sol";
import { UpgradeSafeTo2Of3 } from "./UpgradeSafeTo2Of3.s.sol";

/// @title DeployERC8004VaultAdapter
/// @notice Simulate-only deployment preparation for Phase 2 `ERC8004VaultAdapter` (Base Sepolia 84532 test-only).
/// @dev Enforces two hard pre-flight gates:
///      1. Refuses `--broadcast` / `--resume` (no autonomous deploy; Spencer signs and broadcasts only after GO).
///      2. Requires `UpgradeSafeTo2Of3.verifyPreCutoverPrerequisite(SAFE, GOVERNANCE_TIMELOCK)` to pass BEFORE
///         deploying the adapter (2-of-3 Safe migration prerequisite).
contract DeployERC8004VaultAdapter is Script {
    using stdJson for string;

    uint256 public constant BASE_SEPOLIA_CHAIN_ID = 84532;
    address public constant ERC8004_REGISTRY = 0x8004A818BFB912233c491871b3d84c89A494BD9e;
    address public constant LIVE_VAULT = 0x1463D664fA467FBCDA4B05443434494f05e565bc;
    address public constant LIVE_ESCROW = 0x3d660502D75f1e97b08c110255921b437A3C4C42;
    address public constant GOVERNANCE_TIMELOCK = 0xa1abD23Ae5A3aaAfda29345Df64F9Aa45ac6ca33;
    address public constant SAFE = 0x12b3683A30De9845767c1f27a5D23591cA83dD54;

    address public constant RETIRED_ESCROW_V1 = 0x141214F04b0E1d949B6e6bf32D019Ad7Ab5B284c;
    address public constant RETIRED_ESCROW_ESCM1 = 0x1069aA6597f08F1E8B8ad39AA40EDE1D0c77298d;

    error WrongChain(uint256 actual, uint256 expected);

    /// @notice Live-chain guard: every chain-reading entrypoint reverts unless `block.chainid == 84532`.
    /// @dev The book-file `.chainId` check is not a live-chain guard; this is.
    function requireBaseSepolia() public view {
        if (block.chainid != BASE_SEPOLIA_CHAIN_ID) revert WrongChain(block.chainid, BASE_SEPOLIA_CHAIN_ID);
    }

    function broadcasting() public view returns (bool) {
        return vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
    }

    function requireNotBroadcasting(
        bool isBroadcast
    ) public pure {
        if (isBroadcast) {
            revert("DeployERC8004VaultAdapter: do not --broadcast; Phase 2 is simulate-only until Spencer GO");
        }
    }

    function assertBookAndPins() public view {
        requireBaseSepolia();
        string memory book = vm.readFile("deployments/base-sepolia.json");
        if (book.readUint(".chainId") != BASE_SEPOLIA_CHAIN_ID) {
            revert("DeployERC8004VaultAdapter: book chainId mismatch");
        }
        if (book.readAddress(".Vault.address") != LIVE_VAULT) {
            revert("DeployERC8004VaultAdapter: book Vault mismatch");
        }
        if (book.readAddress(".BotAttestationEscrow.address") != LIVE_ESCROW) {
            revert("DeployERC8004VaultAdapter: book Escrow mismatch");
        }
        if (book.readAddress(".governanceTimelock") != GOVERNANCE_TIMELOCK) {
            revert("DeployERC8004VaultAdapter: book GovernanceTimelock mismatch");
        }
        if (LIVE_ESCROW == RETIRED_ESCROW_V1 || LIVE_ESCROW == RETIRED_ESCROW_ESCM1) {
            revert("DeployERC8004VaultAdapter: escrow is retired");
        }
    }

    /// @notice Require the 2-of-3 Safe migration prerequisite to be satisfied BEFORE deploying the adapter.
    function assertSafe2Of3Prerequisite(
        UpgradeSafeTo2Of3 checker,
        address safe,
        address timelock
    ) public view {
        requireBaseSepolia();
        (bool ready, uint256 ownerCount, uint256 threshold) = checker.verifyPreCutoverPrerequisite(safe, timelock);
        if (!ready) {
            console.log("Safe prerequisite NOT met. owners:", ownerCount, "threshold:", threshold);
            revert("DeployERC8004VaultAdapter: Safe 2-of-3 prerequisite not met");
        }
    }

    function simulateDeploy(
        UpgradeSafeTo2Of3 checker,
        address safe,
        address timelock,
        address registry,
        address vaultAddr,
        address escrowAddr
    ) public returns (ERC8004VaultAdapter adapter) {
        requireBaseSepolia();
        requireNotBroadcasting(broadcasting());
        assertSafe2Of3Prerequisite(checker, safe, timelock);
        adapter = new ERC8004VaultAdapter(registry, vaultAddr, escrowAddr, timelock);
    }

    function run() external {
        requireBaseSepolia();
        requireNotBroadcasting(broadcasting());
        assertBookAndPins();
        UpgradeSafeTo2Of3 checker = new UpgradeSafeTo2Of3();
        ERC8004VaultAdapter adapter =
            simulateDeploy(checker, SAFE, GOVERNANCE_TIMELOCK, ERC8004_REGISTRY, LIVE_VAULT, LIVE_ESCROW);
        console.log("Simulated ERC8004VaultAdapter (NOT broadcast):", address(adapter));
    }
}
