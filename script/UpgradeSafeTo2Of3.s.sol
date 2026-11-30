// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import { Script, console } from "forge-std/Script.sol";
import { stdJson } from "forge-std/StdJson.sol";
import { VmSafe } from "forge-std/Vm.sol";
import { IAccessControl } from "@openzeppelin/contracts/access/IAccessControl.sol";

/// @notice Minimal Safe v1.3/v1.4 OwnerManager read and call-encoding surface.
interface ISafeOwnerManager {
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
    function isOwner(
        address owner
    ) external view returns (bool);
    function addOwnerWithThreshold(
        address owner,
        uint256 _threshold
    ) external;
}

/// @title UpgradeSafeTo2Of3
/// @notice Pre-cutover prerequisite script for Phase 2 (Base Sepolia 84532 test-only).
/// @dev Builds Safe `addOwnerWithThreshold(hardwareWallet, 2)` calldata for Spencer's live Safe
///      `0x12b3683A30De9845767c1f27a5D23591cA83dD54` (currently 2-of-2) to move to 2-of-3 with Spencer's
///      hardware wallet on the 3rd slot. Same Safe address, zero Timelock role migrations.
///      This script NEVER signs or broadcasts (`--broadcast` / `--resume` revert). Spencer signs manually.
contract UpgradeSafeTo2Of3 is Script {
    using stdJson for string;

    uint256 public constant BASE_SEPOLIA_CHAIN_ID = 84532;
    address public constant SAFE = 0x12b3683A30De9845767c1f27a5D23591cA83dD54;
    address public constant GOVERNANCE_TIMELOCK = 0xa1abD23Ae5A3aaAfda29345Df64F9Aa45ac6ca33;
    address public constant SENTINEL_OWNERS = address(0x1);

    uint256 public constant TARGET_OWNER_COUNT = 3;
    uint256 public constant TARGET_THRESHOLD = 2;

    bytes32 public constant PROPOSER_ROLE = keccak256("PROPOSER_ROLE");
    bytes32 public constant EXECUTOR_ROLE = keccak256("EXECUTOR_ROLE");
    bytes32 public constant CANCELLER_ROLE = keccak256("CANCELLER_ROLE");

    error WrongChain(uint256 actual, uint256 expected);

    /// @notice Live-chain guard: every chain-reading entrypoint reverts unless `block.chainid == 84532`.
    /// @dev The book-file `.chainId` check is not a live-chain guard; this is.
    function requireBaseSepolia() public view {
        if (block.chainid != BASE_SEPOLIA_CHAIN_ID) revert WrongChain(block.chainid, BASE_SEPOLIA_CHAIN_ID);
    }

    function broadcasting() public view returns (bool) {
        return vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume);
    }

    /// @notice Forge `--broadcast` / `--resume` is refused. Spencer signs the Safe transaction on his hardware wallet.
    function requireNotBroadcasting(
        bool isBroadcast
    ) public pure {
        if (isBroadcast) {
            revert("UpgradeSafeTo2Of3: do not --broadcast; Spencer signs addOwnerWithThreshold in Safe UI");
        }
    }

    /// @notice Encode Safe self-call `addOwnerWithThreshold(hardwareWallet, 2)`.
    function buildAddOwnerCalldata(
        address hardwareWallet
    ) public pure returns (bytes memory) {
        if (hardwareWallet == address(0)) revert("UpgradeSafeTo2Of3: hardware wallet is zero");
        if (hardwareWallet == SENTINEL_OWNERS) revert("UpgradeSafeTo2Of3: hardware wallet is sentinel");
        if (hardwareWallet == SAFE) revert("UpgradeSafeTo2Of3: hardware wallet is Safe");
        if (hardwareWallet == GOVERNANCE_TIMELOCK) revert("UpgradeSafeTo2Of3: hardware wallet is timelock");
        return abi.encodeCall(ISafeOwnerManager.addOwnerWithThreshold, (hardwareWallet, TARGET_THRESHOLD));
    }

    /// @notice Inspect live Safe state and return `upgrade-required` or `already-2-of-3`.
    function preview(
        address safe,
        address hardwareWallet
    )
        public
        view
        returns (bytes memory calldataBytes, string memory action, uint256 liveOwners, uint256 liveThreshold)
    {
        requireBaseSepolia();
        if (safe == address(0) || safe.code.length == 0) {
            revert("UpgradeSafeTo2Of3: safe has no code");
        }
        calldataBytes = buildAddOwnerCalldata(hardwareWallet);

        ISafeOwnerManager manager = ISafeOwnerManager(safe);
        address[] memory owners = manager.getOwners();
        liveOwners = owners.length;
        liveThreshold = manager.getThreshold();
        bool alreadyOwner = manager.isOwner(hardwareWallet);

        if (liveOwners >= TARGET_OWNER_COUNT && liveThreshold == TARGET_THRESHOLD && alreadyOwner) {
            return (calldataBytes, "already-2-of-3", liveOwners, liveThreshold);
        }
        if (liveOwners == 2 && liveThreshold == 2) {
            if (alreadyOwner) revert("UpgradeSafeTo2Of3: hardware wallet is already one of the 2 owners");
            return (calldataBytes, "upgrade-required", liveOwners, liveThreshold);
        }
        revert("UpgradeSafeTo2Of3: unexpected Safe owner count or threshold");
    }

    /// @notice Gate check that must pass BEFORE ERC8004VaultAdapter is deployed or cut over.
    /// @dev Verifies:
    ///      1. Safe has >= 3 owners, threshold >= 2, and threshold < owners (single key loss cannot freeze governance).
    ///      2. Same Safe address still holds PROPOSER_ROLE, EXECUTOR_ROLE, and CANCELLER_ROLE on GOVERNANCE_TIMELOCK
    ///         (zero role migrations required).
    ///      3. Every Safe owner is a real, distinct address: reverts on `address(0)`, the Safe sentinel `0x1`, or a
    ///         duplicate owner, because any of those means the reported owner count overstates real signers.
    function verifyPreCutoverPrerequisite(
        address safe,
        address timelock
    ) public view returns (bool ready, uint256 ownerCount, uint256 threshold) {
        requireBaseSepolia();
        if (safe == address(0) || safe.code.length == 0) return (false, 0, 0);
        if (timelock == address(0) || timelock.code.length == 0) return (false, 0, 0);

        ISafeOwnerManager manager = ISafeOwnerManager(safe);
        address[] memory owners = manager.getOwners();
        assertDistinctNonZeroOwners(owners);
        ownerCount = owners.length;
        threshold = manager.getThreshold();

        bool safe2Of3Ready = ownerCount >= TARGET_OWNER_COUNT && threshold >= TARGET_THRESHOLD && threshold < ownerCount;
        IAccessControl ac = IAccessControl(timelock);
        bool rolesIntact = ac.hasRole(PROPOSER_ROLE, safe) && ac.hasRole(EXECUTOR_ROLE, safe)
            && ac.hasRole(CANCELLER_ROLE, safe) && !ac.hasRole(EXECUTOR_ROLE, address(0));

        ready = safe2Of3Ready && rolesIntact;
    }

    /// @notice Revert on a zero, sentinel, or duplicate Safe owner.
    function assertDistinctNonZeroOwners(
        address[] memory owners
    ) public pure {
        for (uint256 i = 0; i < owners.length; i++) {
            if (owners[i] == address(0)) revert("UpgradeSafeTo2Of3: zero Safe owner");
            if (owners[i] == SENTINEL_OWNERS) revert("UpgradeSafeTo2Of3: sentinel Safe owner");
            for (uint256 j = 0; j < i; j++) {
                if (owners[i] == owners[j]) revert("UpgradeSafeTo2Of3: duplicate Safe owner");
            }
        }
    }

    /// @notice Cross-check `deployments/base-sepolia.json` so pinned Safe and Timelock match the deployment book.
    function assertBook() public view {
        requireBaseSepolia();
        string memory json = vm.readFile("deployments/base-sepolia.json");
        if (json.readUint(".chainId") != BASE_SEPOLIA_CHAIN_ID) {
            revert("UpgradeSafeTo2Of3: book chainId mismatch");
        }
        if (json.readAddress(".governanceTimelock") != GOVERNANCE_TIMELOCK) {
            revert("UpgradeSafeTo2Of3: book governanceTimelock mismatch");
        }
        if (json.readAddress(".governanceTimelockHardening.proposer") != SAFE) {
            revert("UpgradeSafeTo2Of3: book Safe proposer mismatch");
        }
        if (json.readAddress(".governanceTimelockHardening.executorTarget") != SAFE) {
            revert("UpgradeSafeTo2Of3: book Safe executor mismatch");
        }
    }

    function run() external view {
        requireBaseSepolia();
        requireNotBroadcasting(broadcasting());
        assertBook();

        address hardwareWallet = vm.envAddress("SAFE_HARDWARE_OWNER");
        (bytes memory data, string memory action, uint256 liveOwners, uint256 liveThreshold) =
            preview(SAFE, hardwareWallet);

        console.log("Safe address (unchanged):", SAFE);
        console.log("Live owners:", liveOwners);
        console.log("Live threshold:", liveThreshold);
        console.log("Action:", action);
        console.log("Target owners:", TARGET_OWNER_COUNT);
        console.log("Target threshold:", TARGET_THRESHOLD);
        console.log("Safe self-call target:", SAFE);
        console.log("Safe self-call value: 0");
        console.logBytes(data);
    }
}
