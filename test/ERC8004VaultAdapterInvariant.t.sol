// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import { Test } from "forge-std/Test.sol";
import { StdInvariant } from "forge-std/StdInvariant.sol";
import { Denylist } from "../contracts/Denylist.sol";
import { Vault } from "../contracts/Vault.sol";
import { IVault } from "../contracts/interfaces/IVault.sol";
import { ERC8004VaultAdapter } from "../contracts/ERC8004VaultAdapter.sol";
import { MockERC8004IdentityRegistry, DummyEscrowContract } from "./ERC8004VaultAdapter.t.sol";

contract AdapterHandler is Test {
    ERC8004VaultAdapter public adapter;
    MockERC8004IdentityRegistry public registry;
    address public governance;

    uint256[] public trackedAgents;
    address[8] internal _poolOwners;
    address[8] internal _poolWallets;

    bytes32[] public supersededBotIds;
    bytes32[] public trackedBotIds;
    /// @notice Ghost wall-clock tracking per agentId (all versions share one cap).
    mapping(uint256 agentId => uint256 ts) public ghostLastOpenAt;
    mapping(uint256 agentId => uint256 len) public ghostLenAtLastOpen;
    mapping(uint256 agentId => uint256 count) public ghostOpens;
    mapping(uint256 agentId => uint256 ts) public ghostMaxNextAllowed;
    uint256 public separationViolations;
    uint256 public monotonicViolations;
    uint256 public totalOpens;
    uint256 public epochLengthChanges;

    constructor(
        ERC8004VaultAdapter adapter_,
        MockERC8004IdentityRegistry registry_,
        address governance_
    ) {
        adapter = adapter_;
        registry = registry_;
        governance = governance_;
        for (uint256 k = 0; k < 8; k++) {
            _poolOwners[k] = address(uint160(0x1000 + k));
            _poolWallets[k] = address(uint160(0x2000 + k));
        }
        for (uint256 i = 1; i <= 4; i++) {
            registry.mint(i, _poolOwners[i - 1], _poolWallets[i - 1]);
            trackedAgents.push(i);
        }
    }

    function enrollAgent(
        uint256 idx
    ) external {
        uint256 agentId = trackedAgents[idx % trackedAgents.length];
        address wallet = registry.getAgentWallet(agentId);
        if (wallet == address(0)) return;
        vm.prank(wallet);
        try adapter.enroll(agentId, keccak256("w"), keccak256("b"), keccak256("p"), IVault.Tier.Financial) returns (
            bytes32 botId
        ) {
            trackedBotIds.push(botId);
        } catch { }
    }

    function transferAgent(
        uint256 idx,
        uint256 salt
    ) external {
        uint256 agentId = trackedAgents[idx % trackedAgents.length];
        registry.transferAgent(agentId, _poolOwners[salt % 8]);
        if (salt % 2 == 0) {
            registry.setAgentWallet(agentId, _poolWallets[salt % 8]);
        }
    }

    function reattestAgent(
        uint256 idx
    ) external {
        uint256 agentId = trackedAgents[idx % trackedAgents.length];
        bytes32 oldBotId = adapter.getEnrollment(agentId).activeBotId;
        address wallet = registry.getAgentWallet(agentId);
        if (wallet == address(0)) return;
        vm.prank(wallet);
        try adapter.reattestOnTransfer(
            agentId, keccak256("w2"), keccak256("b2"), keccak256("p2"), IVault.Tier.Financial
        ) returns (
            bytes32 newBotId
        ) {
            if (oldBotId != bytes32(0)) supersededBotIds.push(oldBotId);
            trackedBotIds.push(newBotId);
        } catch { }
    }

    function openDispute(
        uint256 botIdx,
        bool hostile
    ) external {
        if (trackedBotIds.length == 0) return;
        bytes32 botId = trackedBotIds[botIdx % trackedBotIds.length];
        uint256 agentId = adapter.botIdToAgentId(botId);
        // Hostile disputes come from this botId's attested (possibly displaced) owner; recovery from the live owner.
        (address attestedOwner,) = adapter.botIdAttestation(botId);
        address caller = hostile ? attestedOwner : registry.ownerOf(agentId);
        ERC8004VaultAdapter.DisputeWindowKind kind = hostile
            ? ERC8004VaultAdapter.DisputeWindowKind.HostileTransfer
            : ERC8004VaultAdapter.DisputeWindowKind.Recovery;
        uint256 lenNow = adapter.epochLengthSeconds();
        vm.prank(caller);
        try adapter.openPendingDisputeWindow(botId, kind) returns (uint256) {
            if (ghostOpens[agentId] > 0 && block.timestamp < ghostLastOpenAt[agentId] + ghostLenAtLastOpen[agentId]) {
                separationViolations++;
            }
            uint256 nextAllowed = adapter.nextAllowedDisputeAt(agentId);
            if (nextAllowed < ghostMaxNextAllowed[agentId] || nextAllowed != block.timestamp + lenNow) {
                monotonicViolations++;
            }
            ghostMaxNextAllowed[agentId] = nextAllowed;
            ghostLastOpenAt[agentId] = block.timestamp;
            ghostLenAtLastOpen[agentId] = lenNow;
            ghostOpens[agentId]++;
            totalOpens++;
        } catch { }
    }

    function warpSmall(
        uint256 delta
    ) external {
        vm.warp(block.timestamp + bound(delta, 1, 2 days));
    }

    function warpForward(
        uint256 delta
    ) external {
        vm.warp(block.timestamp + bound(delta, 1 hours, 14 days));
    }

    function setEpochLength(
        uint256 rawLength
    ) external {
        uint256 len = bound(rawLength, 86_400, 2_592_000);
        vm.prank(governance);
        adapter.setEpochLengthSeconds(len);
        epochLengthChanges++;
    }

    function supersededCount() external view returns (uint256) {
        return supersededBotIds.length;
    }
}

/// forge-config: default.invariant.runs = 128
/// forge-config: default.invariant.depth = 64
contract ERC8004VaultAdapterInvariantTest is StdInvariant, Test {
    address internal constant LIVE_ERC8004_ADDR = 0x8004A818BFB912233c491871b3d84c89A494BD9e;
    address internal constant LIVE_ESCROW_ADDR = 0x3d660502D75f1e97b08c110255921b437A3C4C42;

    ERC8004VaultAdapter internal adapter;
    MockERC8004IdentityRegistry internal registry;
    AdapterHandler internal handler;

    function setUp() public {
        vm.chainId(84532);
        vm.warp(1_760_000_000);

        address governance = makeAddr("invGovernance");

        MockERC8004IdentityRegistry regImpl = new MockERC8004IdentityRegistry();
        vm.etch(LIVE_ERC8004_ADDR, address(regImpl).code);
        registry = MockERC8004IdentityRegistry(LIVE_ERC8004_ADDR);

        DummyEscrowContract escImpl = new DummyEscrowContract();
        vm.etch(LIVE_ESCROW_ADDR, address(escImpl).code);

        vm.startPrank(governance);
        Denylist dl = new Denylist();
        Vault v = new Vault(address(dl));
        vm.stopPrank();
        adapter = new ERC8004VaultAdapter(LIVE_ERC8004_ADDR, address(v), LIVE_ESCROW_ADDR, governance);

        vm.prank(governance);
        v.transferOwnership(address(adapter));
        vm.prank(governance);
        adapter.acceptVaultOwnership();

        handler = new AdapterHandler(adapter, registry, governance);
        targetContract(address(handler));
    }

    function invariant_epochLengthAlwaysWithinBounds() public view {
        uint256 len = adapter.epochLengthSeconds();
        assertGe(len, adapter.MIN_EPOCH_LENGTH_SECONDS());
        assertLe(len, adapter.MAX_EPOCH_LENGTH_SECONDS());
    }

    /// @notice Consecutive dispute opens for an agentId (any version) are separated by at least the epoch length
    ///         in force at the earlier open, even across `setEpochLengthSeconds` changes.
    function invariant_atMostOnePendingDisputePerAgentPerWindow() public view {
        assertEq(handler.separationViolations(), 0);
    }

    /// @notice `nextAllowedDisputeAt[agentId]` never decreases and equals open time + epoch length at open.
    function invariant_nextAllowedDisputeAtMonotonic() public view {
        assertEq(handler.monotonicViolations(), 0);
        for (uint256 agentId = 1; agentId <= 4; agentId++) {
            assertEq(adapter.nextAllowedDisputeAt(agentId), handler.ghostMaxNextAllowed(agentId));
            assertEq(adapter.disputeWindowCount(agentId), handler.ghostOpens(agentId));
        }
    }

    function invariant_supersededBotIdsNeverActive() public view {
        uint256 n = handler.supersededCount();
        for (uint256 i = 0; i < n; i++) {
            bytes32 oldId = handler.supersededBotIds(i);
            assertTrue(adapter.isSuperseded(oldId));
            assertFalse(adapter.isActiveVerifiedBot(oldId));
        }
    }

    function invariant_divergedIdentityNeverValid() public view {
        for (uint256 agentId = 1; agentId <= 4; agentId++) {
            ERC8004VaultAdapter.EnrollmentRecord memory rec = adapter.getEnrollment(agentId);
            if (rec.activeVersion == 0 || !rec.active) continue;
            address liveOwner = registry.ownerOf(agentId);
            address liveWallet = registry.getAgentWallet(agentId);
            if (liveOwner != rec.attestedOwner || liveWallet != rec.attestedAgentWallet || liveWallet == address(0)) {
                assertFalse(adapter.isAttestationValid(agentId));
                assertTrue(adapter.needsReattestation(agentId));
            }
        }
    }
}
