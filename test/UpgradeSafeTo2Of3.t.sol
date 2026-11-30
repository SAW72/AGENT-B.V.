// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import { Test } from "forge-std/Test.sol";
import { TimelockController } from "@openzeppelin/contracts/governance/TimelockController.sol";
import { UpgradeSafeTo2Of3, ISafeOwnerManager } from "../script/UpgradeSafeTo2Of3.s.sol";
import { DeployERC8004VaultAdapter } from "../script/DeployERC8004VaultAdapter.s.sol";
import { Denylist } from "../contracts/Denylist.sol";
import { Vault } from "../contracts/Vault.sol";
import { ERC8004VaultAdapter } from "../contracts/ERC8004VaultAdapter.sol";
import { MockERC8004IdentityRegistry, DummyEscrowContract } from "./ERC8004VaultAdapter.t.sol";

contract MockSafeOwnerManager is ISafeOwnerManager {
    address[] internal _owners;
    uint256 internal _threshold;

    constructor(
        address[] memory owners_,
        uint256 threshold_
    ) {
        _owners = owners_;
        _threshold = threshold_;
    }

    function getOwners() external view override returns (address[] memory) {
        return _owners;
    }

    function getThreshold() external view override returns (uint256) {
        return _threshold;
    }

    function isOwner(
        address owner
    ) public view override returns (bool) {
        for (uint256 i = 0; i < _owners.length; i++) {
            if (_owners[i] == owner) return true;
        }
        return false;
    }

    function addOwnerWithThreshold(
        address owner,
        uint256 threshold_
    ) external override {
        require(owner != address(0) && !isOwner(owner), "invalid owner");
        _owners.push(owner);
        _threshold = threshold_;
    }
}

contract UpgradeSafeTo2Of3Test is Test {
    UpgradeSafeTo2Of3 internal upgradeScript;
    DeployERC8004VaultAdapter internal deployScript;
    MockSafeOwnerManager internal mockSafe;
    TimelockController internal timelock;

    address internal owner1;
    address internal owner2;
    address internal hwOwner;

    function setUp() public {
        vm.chainId(84532);
        owner1 = makeAddr("safeOwner1");
        owner2 = makeAddr("safeOwner2");
        hwOwner = makeAddr("spencerHardwareWallet");

        upgradeScript = new UpgradeSafeTo2Of3();
        deployScript = new DeployERC8004VaultAdapter();

        address[] memory initialOwners = new address[](2);
        initialOwners[0] = owner1;
        initialOwners[1] = owner2;
        mockSafe = new MockSafeOwnerManager(initialOwners, 2);

        address[] memory proposers = new address[](1);
        proposers[0] = address(mockSafe);
        address[] memory executors = new address[](1);
        executors[0] = address(mockSafe);
        timelock = new TimelockController(86_400, proposers, executors, address(0));
    }

    function test_assertBookMatchesBaseSepoliaJson() public view {
        upgradeScript.assertBook();
        deployScript.assertBookAndPins();
    }

    function test_refusesBroadcast() public {
        vm.expectRevert("UpgradeSafeTo2Of3: do not --broadcast; Spencer signs addOwnerWithThreshold in Safe UI");
        upgradeScript.requireNotBroadcasting(true);

        vm.expectRevert("DeployERC8004VaultAdapter: do not --broadcast; Phase 2 is simulate-only until Spencer GO");
        deployScript.requireNotBroadcasting(true);
    }

    function test_buildAddOwnerCalldataAndPreviewTransitions() public {
        vm.expectRevert("UpgradeSafeTo2Of3: hardware wallet is zero");
        upgradeScript.buildAddOwnerCalldata(address(0));

        vm.expectRevert("UpgradeSafeTo2Of3: hardware wallet is sentinel");
        upgradeScript.buildAddOwnerCalldata(address(0x1));

        (bytes memory data, string memory action, uint256 liveOwners, uint256 liveThreshold) =
            upgradeScript.preview(address(mockSafe), hwOwner);
        assertEq(action, "upgrade-required");
        assertEq(liveOwners, 2);
        assertEq(liveThreshold, 2);
        assertEq(data, abi.encodeCall(ISafeOwnerManager.addOwnerWithThreshold, (hwOwner, 2)));

        // Pre-cutover prerequisite is NOT met while Safe is 2-of-2.
        (bool readyBefore, uint256 countBefore, uint256 threshBefore) =
            upgradeScript.verifyPreCutoverPrerequisite(address(mockSafe), address(timelock));
        assertFalse(readyBefore);
        assertEq(countBefore, 2);
        assertEq(threshBefore, 2);

        // Execute the Safe self-call -> moves to 2-of-3 on the same Safe address (zero Timelock migrations).
        (bool ok,) = address(mockSafe).call(data);
        assertTrue(ok);

        (, string memory actionAfter, uint256 liveOwnersAfter, uint256 liveThresholdAfter) =
            upgradeScript.preview(address(mockSafe), hwOwner);
        assertEq(actionAfter, "already-2-of-3");
        assertEq(liveOwnersAfter, 3);
        assertEq(liveThresholdAfter, 2);

        (bool readyAfter, uint256 countAfter, uint256 threshAfter) =
            upgradeScript.verifyPreCutoverPrerequisite(address(mockSafe), address(timelock));
        assertTrue(readyAfter);
        assertEq(countAfter, 3);
        assertEq(threshAfter, 2);
    }

    function _safeWith(
        address a,
        address b,
        address c
    ) internal returns (MockSafeOwnerManager) {
        address[] memory owners = new address[](3);
        owners[0] = a;
        owners[1] = b;
        owners[2] = c;
        return new MockSafeOwnerManager(owners, 2);
    }

    function _timelockFor(
        address safe
    ) internal returns (TimelockController) {
        address[] memory roles = new address[](1);
        roles[0] = safe;
        return new TimelockController(86_400, roles, roles, address(0));
    }

    function test_prerequisiteRejectsZeroSentinelAndDuplicateOwners() public {
        MockSafeOwnerManager zeroSafe = _safeWith(owner1, address(0), hwOwner);
        TimelockController tlZero = _timelockFor(address(zeroSafe));
        vm.expectRevert("UpgradeSafeTo2Of3: zero Safe owner");
        upgradeScript.verifyPreCutoverPrerequisite(address(zeroSafe), address(tlZero));

        MockSafeOwnerManager sentinelSafe = _safeWith(owner1, owner2, address(0x1));
        TimelockController tlSentinel = _timelockFor(address(sentinelSafe));
        vm.expectRevert("UpgradeSafeTo2Of3: sentinel Safe owner");
        upgradeScript.verifyPreCutoverPrerequisite(address(sentinelSafe), address(tlSentinel));

        // 3 slots but only 2 real signers: threshold 2 of "3" would freeze on one key loss.
        MockSafeOwnerManager dupSafe = _safeWith(owner1, owner2, owner1);
        TimelockController tlDup = _timelockFor(address(dupSafe));
        vm.expectRevert("UpgradeSafeTo2Of3: duplicate Safe owner");
        upgradeScript.verifyPreCutoverPrerequisite(address(dupSafe), address(tlDup));

        // Duplicate-owner Safe also blocks the adapter deploy gate.
        vm.expectRevert("UpgradeSafeTo2Of3: duplicate Safe owner");
        deployScript.assertSafe2Of3Prerequisite(upgradeScript, address(dupSafe), address(tlDup));

        // Three distinct real owners pass.
        MockSafeOwnerManager goodSafe = _safeWith(owner1, owner2, hwOwner);
        TimelockController tlGood = _timelockFor(address(goodSafe));
        (bool ready, uint256 count, uint256 threshold) =
            upgradeScript.verifyPreCutoverPrerequisite(address(goodSafe), address(tlGood));
        assertTrue(ready);
        assertEq(count, 3);
        assertEq(threshold, 2);
    }

    function test_prerequisiteFalseForMissingCodeOrRoles() public {
        (bool ready,,) = upgradeScript.verifyPreCutoverPrerequisite(address(0), address(timelock));
        assertFalse(ready);
        (ready,,) = upgradeScript.verifyPreCutoverPrerequisite(address(mockSafe), address(0));
        assertFalse(ready);

        // Real 2-of-3 Safe, but timelock roles held by someone else.
        MockSafeOwnerManager goodSafe = _safeWith(owner1, owner2, hwOwner);
        (ready,,) = upgradeScript.verifyPreCutoverPrerequisite(address(goodSafe), address(timelock));
        assertFalse(ready);
    }

    function _expectWrongChain(
        uint256 chainId
    ) internal {
        vm.expectRevert(abi.encodeWithSelector(UpgradeSafeTo2Of3.WrongChain.selector, chainId, 84532));
    }

    function _expectDeployWrongChain(
        uint256 chainId
    ) internal {
        vm.expectRevert(abi.encodeWithSelector(DeployERC8004VaultAdapter.WrongChain.selector, chainId, 84532));
    }

    /// @notice Checklist item 9: both Phase 2 scripts refuse every chain-reading entrypoint off Base Sepolia.
    function test_scriptsRevertOffBaseSepolia() public {
        // Upgrade Safe to 2-of-3 first so only the chain guard can fail below.
        mockSafe.addOwnerWithThreshold(hwOwner, 2);
        MockERC8004IdentityRegistry reg = new MockERC8004IdentityRegistry();
        vm.prank(address(timelock));
        Vault v = new Vault(address(new Denylist()));
        DummyEscrowContract esc = new DummyEscrowContract();

        uint256[2] memory wrongChains = [uint256(1), uint256(8453)];
        for (uint256 i = 0; i < wrongChains.length; i++) {
            uint256 cid = wrongChains[i];
            vm.chainId(cid);

            _expectWrongChain(cid);
            upgradeScript.requireBaseSepolia();
            _expectWrongChain(cid);
            upgradeScript.run();
            _expectWrongChain(cid);
            upgradeScript.preview(address(mockSafe), hwOwner);
            _expectWrongChain(cid);
            upgradeScript.verifyPreCutoverPrerequisite(address(mockSafe), address(timelock));
            _expectWrongChain(cid);
            upgradeScript.assertBook();

            _expectDeployWrongChain(cid);
            deployScript.requireBaseSepolia();
            _expectDeployWrongChain(cid);
            deployScript.run();
            _expectDeployWrongChain(cid);
            deployScript.assertBookAndPins();
            _expectDeployWrongChain(cid);
            deployScript.assertSafe2Of3Prerequisite(upgradeScript, address(mockSafe), address(timelock));
            _expectDeployWrongChain(cid);
            deployScript.simulateDeploy(
                upgradeScript, address(mockSafe), address(timelock), address(reg), address(v), address(esc)
            );
        }

        // Back on Base Sepolia the same calls pass the guard.
        vm.chainId(84532);
        upgradeScript.requireBaseSepolia();
        deployScript.requireBaseSepolia();
        upgradeScript.assertBook();
        deployScript.assertBookAndPins();
        (bool ready,,) = upgradeScript.verifyPreCutoverPrerequisite(address(mockSafe), address(timelock));
        assertTrue(ready);
        ERC8004VaultAdapter adapter = deployScript.simulateDeploy(
            upgradeScript, address(mockSafe), address(timelock), address(reg), address(v), address(esc)
        );
        assertEq(adapter.owner(), address(timelock));
    }

    function test_deployAdapterBlockedUntilSafe2Of3PrerequisiteMet() public {
        MockERC8004IdentityRegistry reg = new MockERC8004IdentityRegistry();
        vm.startPrank(address(timelock));
        Denylist dl = new Denylist();
        Vault v = new Vault(address(dl));
        vm.stopPrank();
        DummyEscrowContract esc = new DummyEscrowContract();

        // While Safe is 2-of-2, simulateDeploy reverts on the prerequisite gate.
        vm.expectRevert("DeployERC8004VaultAdapter: Safe 2-of-3 prerequisite not met");
        deployScript.simulateDeploy(
            upgradeScript, address(mockSafe), address(timelock), address(reg), address(v), address(esc)
        );

        // Upgrade Safe to 2-of-3 -> simulateDeploy succeeds and sets governance == timelock.
        mockSafe.addOwnerWithThreshold(hwOwner, 2);
        ERC8004VaultAdapter adapter = deployScript.simulateDeploy(
            upgradeScript, address(mockSafe), address(timelock), address(reg), address(v), address(esc)
        );
        assertEq(adapter.owner(), address(timelock));
        assertEq(address(adapter.vault()), address(v));
        assertEq(adapter.escrow(), address(esc));
    }
}
