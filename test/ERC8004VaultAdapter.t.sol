// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import { Test } from "forge-std/Test.sol";
import { Denylist, IDenylist } from "../contracts/Denylist.sol";
import { Vault } from "../contracts/Vault.sol";
import { IVault } from "../contracts/interfaces/IVault.sol";
import { ERC8004VaultAdapter } from "../contracts/ERC8004VaultAdapter.sol";
import { IERC8004IdentityRegistry } from "../contracts/interfaces/IERC8004IdentityRegistry.sol";

contract MockERC8004IdentityRegistry is IERC8004IdentityRegistry {
    mapping(uint256 agentId => address) internal _owners;
    mapping(uint256 agentId => address) internal _wallets;

    function mint(
        uint256 agentId,
        address owner_,
        address agentWallet_
    ) external {
        _owners[agentId] = owner_;
        _wallets[agentId] = agentWallet_;
    }

    /// @notice Mirrors ERC-8004 spec: NFT transfer clears agentWallet to address(0) until new owner sets it.
    function transferAgent(
        uint256 agentId,
        address newOwner
    ) external {
        _owners[agentId] = newOwner;
        _wallets[agentId] = address(0);
    }

    function setAgentWallet(
        uint256 agentId,
        address newWallet
    ) external {
        _wallets[agentId] = newWallet;
    }

    function ownerOf(
        uint256 agentId
    ) external view override returns (address) {
        address o = _owners[agentId];
        require(o != address(0), "ERC721: nonexistent token");
        return o;
    }

    function getAgentWallet(
        uint256 agentId
    ) external view override returns (address) {
        return _wallets[agentId];
    }
}

contract DummyEscrowContract { }

contract ERC8004VaultAdapterTest is Test {
    address internal constant LIVE_ERC8004_ADDR = 0x8004A818BFB912233c491871b3d84c89A494BD9e;
    address internal constant LIVE_ESCROW_ADDR = 0x3d660502D75f1e97b08c110255921b437A3C4C42;
    address internal constant RETIRED_ESCROW_V1 = 0x141214F04b0E1d949B6e6bf32D019Ad7Ab5B284c;
    address internal constant RETIRED_ESCROW_ESCM1 = 0x1069aA6597f08F1E8B8ad39AA40EDE1D0c77298d;
    address internal constant SUPERSEDED_VAULT_ADDR = 0xa1a067D2F58Ae54d4bb5Ec06d893B29E23A45CB7;

    /// @notice Phase 1 `AgentBVBinding` v1 domain + typehash (verifyingContract = escrow), used for replay tests.
    bytes32 internal constant PHASE1_BINDING_TYPEHASH = keccak256(
        "AgentBVBinding(uint256 agentId,uint256 version,bytes32 botId,address vault,address escrow,address agentWallet,uint256 issuedAt,uint256 expiresAt)"
    );

    /// @notice Phase 1 cast test vector: keccak256(abi.encode(84532, 0x8004...BD9e, 10976, 1)).
    bytes32 internal constant PHASE1_VECTOR_10976_V1 =
        0x0bf6ee34a7f5bd619fd4a96621adf4f0595591432f72d036530fe6cfcb854330;

    event VaultOwnershipTransferStarted(address indexed vault, address indexed newOwner);
    event VaultOwnershipAccepted(address indexed vault, address indexed newOwner);

    MockERC8004IdentityRegistry internal registry;
    Denylist internal denylist;
    Vault internal vault;
    ERC8004VaultAdapter internal adapter;

    address internal governance;
    address internal ownerA;
    address internal walletA;
    uint256 internal walletAKey;
    address internal ownerB;
    address internal walletB;
    uint256 internal walletBKey;
    address internal stranger;

    bytes32 internal constant W1 = keccak256("weights-v1");
    bytes32 internal constant B1 = keccak256("behavior-v1");
    bytes32 internal constant P1 = keccak256("prompt-v1");
    bytes32 internal constant W2 = keccak256("weights-v2");
    bytes32 internal constant B2 = keccak256("behavior-v2");
    bytes32 internal constant P2 = keccak256("prompt-v2");

    function setUp() public {
        vm.chainId(84532);
        vm.warp(1_760_000_000);

        governance = makeAddr("governance");
        ownerA = makeAddr("ownerA");
        (walletA, walletAKey) = makeAddrAndKey("walletA");
        ownerB = makeAddr("ownerB");
        (walletB, walletBKey) = makeAddrAndKey("walletB");
        stranger = makeAddr("stranger");

        // Etch mock ERC-8004 registry at the exact live Base Sepolia address so Phase 1 vectors match byte-for-byte.
        MockERC8004IdentityRegistry registryImpl = new MockERC8004IdentityRegistry();
        vm.etch(LIVE_ERC8004_ADDR, address(registryImpl).code);
        registry = MockERC8004IdentityRegistry(LIVE_ERC8004_ADDR);

        // Etch dummy escrow code at live Escrow and retired Escrow addresses.
        DummyEscrowContract escrowImpl = new DummyEscrowContract();
        vm.etch(LIVE_ESCROW_ADDR, address(escrowImpl).code);
        vm.etch(RETIRED_ESCROW_V1, address(escrowImpl).code);
        vm.etch(RETIRED_ESCROW_ESCM1, address(escrowImpl).code);

        vm.startPrank(governance);
        denylist = new Denylist();
        vault = new Vault(address(denylist));
        vm.stopPrank();
        adapter = new ERC8004VaultAdapter(LIVE_ERC8004_ADDR, address(vault), LIVE_ESCROW_ADDR, governance);
    }

    function _transferVaultOwnershipToAdapter() internal {
        vm.prank(governance);
        vault.transferOwnership(address(adapter));
        vm.prank(governance);
        adapter.acceptVaultOwnership();
    }

    function _binding(
        uint256 agentId,
        uint256 version,
        address agentWallet,
        bytes32 w,
        bytes32 b,
        bytes32 p,
        IVault.Tier tier,
        ERC8004VaultAdapter.BindingAction action
    ) internal view returns (ERC8004VaultAdapter.AgentBindingMessage memory m) {
        m.agentId = agentId;
        m.version = version;
        m.botId = adapter.deriveVersionedBotId(agentId, version);
        m.vault = address(vault);
        m.escrow = LIVE_ESCROW_ADDR;
        m.agentWallet = agentWallet;
        m.weightHash = w;
        m.behaviorSig = b;
        m.promptHash = p;
        m.tier = tier;
        m.actionKind = action;
        m.issuedAt = block.timestamp;
        m.expiresAt = block.timestamp + 1 hours;
    }

    function _signBinding(
        ERC8004VaultAdapter.AgentBindingMessage memory message,
        uint256 signerKey
    ) internal view returns (bytes memory) {
        bytes32 digest = adapter.hashBindingMessage(message);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_phase1BotIdVectorExactParity() public view {
        bytes32 derived = adapter.deriveVersionedBotId(10976, 1);
        assertEq(derived, PHASE1_VECTOR_10976_V1);
    }

    function test_constructorRejectsWrongChainAndRetiredEscrows() public {
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.RetiredEscrow.selector, RETIRED_ESCROW_V1));
        new ERC8004VaultAdapter(LIVE_ERC8004_ADDR, address(vault), RETIRED_ESCROW_V1, governance);

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.RetiredEscrow.selector, RETIRED_ESCROW_ESCM1));
        new ERC8004VaultAdapter(LIVE_ERC8004_ADDR, address(vault), RETIRED_ESCROW_ESCM1, governance);

        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.WrongChain.selector, 1, 84532));
        new ERC8004VaultAdapter(LIVE_ERC8004_ADDR, address(vault), LIVE_ESCROW_ADDR, governance);
    }

    function test_openThirdPartyEnrollmentDirectAndVaultSync() public {
        _transferVaultOwnershipToAdapter();
        registry.mint(10976, ownerA, walletA);

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.UnauthorizedAgentWallet.selector, stranger, walletA));
        adapter.enroll(10976, W1, B1, P1, IVault.Tier.Financial);

        vm.prank(walletA);
        bytes32 botId = adapter.enroll(10976, W1, B1, P1, IVault.Tier.Financial);

        assertEq(botId, PHASE1_VECTOR_10976_V1);
        assertTrue(adapter.isAttestationValid(10976));
        assertTrue(adapter.isActiveVerifiedBot(botId));
        assertFalse(adapter.needsReattestation(10976));
        assertEq(vault.operator(botId), walletA);
        (,,,, bool vaultActive, uint256 regAt) = vault.bots(botId);
        assertTrue(vaultActive);
        assertGt(regAt, 0);
    }

    function test_openThirdPartyEnrollmentWithEip712BindingAndReplayProtection() public {
        registry.mint(42, ownerA, walletA);
        bytes32 expectedBotId = adapter.deriveVersionedBotId(42, 1);

        ERC8004VaultAdapter.AgentBindingMessage memory msg1 =
            _binding(42, 1, walletA, W1, B1, P1, IVault.Tier.DataTools, ERC8004VaultAdapter.BindingAction.Enroll);
        bytes memory sig = _signBinding(msg1, walletAKey);

        // Anyone (e.g. relayer / third party) can submit the valid signed binding.
        vm.prank(stranger);
        bytes32 botId = adapter.enrollWithBinding(msg1, sig);
        assertEq(botId, expectedBotId);
        assertTrue(adapter.isActiveVerifiedBot(botId));
        ERC8004VaultAdapter.EnrollmentRecord memory rec = adapter.getEnrollment(42);
        assertEq(rec.weightHash, W1);
        assertEq(rec.behaviorSig, B1);
        assertEq(rec.promptHash, P1);
        assertEq(uint8(rec.tier), uint8(IVault.Tier.DataTools));

        // Replay is blocked.
        bytes32 digest = adapter.hashBindingMessage(msg1);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.BindingAlreadyUsed.selector, digest));
        adapter.enrollWithBinding(msg1, sig);
    }

    function test_phase2DomainIsAdapterBoundAndDistinctFromPhase1() public view {
        bytes32 expected = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("AgentBV-ERC8004VaultAdapter"),
                keccak256("2"),
                uint256(84532),
                address(adapter)
            )
        );
        assertEq(adapter.bindingDomainSeparator(), expected);
        assertTrue(adapter.bindingDomainSeparator() != _phase1DomainSeparator());
        assertTrue(adapter.BINDING_TYPEHASH() != PHASE1_BINDING_TYPEHASH);
    }

    function _recoverFor(
        ERC8004VaultAdapter.AgentBindingMessage memory m,
        bytes memory sig
    ) internal view returns (address) {
        (bytes32 r, bytes32 sv) = abi.decode(sig, (bytes32, bytes32));
        uint8 v = uint8(sig[64]);
        return ecrecover(adapter.hashBindingMessage(m), v, r, sv);
    }

    /// @notice SCA-1: a relayer cannot swap any BotSpec field on a signed binding.
    function test_frontRunBotSpecMutationReverts() public {
        registry.mint(42, ownerA, walletA);
        ERC8004VaultAdapter.AgentBindingMessage memory m =
            _binding(42, 1, walletA, W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        bytes memory sig = _signBinding(m, walletAKey);

        bytes32 evil = keccak256("attacker");
        for (uint256 i = 0; i < 4; i++) {
            ERC8004VaultAdapter.AgentBindingMessage memory forged =
                _binding(42, 1, walletA, W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
            if (i == 0) forged.weightHash = evil;
            if (i == 1) forged.behaviorSig = evil;
            if (i == 2) forged.promptHash = evil;
            if (i == 3) forged.tier = IVault.Tier.Financial;
            address recovered = _recoverFor(forged, sig);
            assertTrue(recovered != walletA);
            vm.prank(stranger);
            vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.SignerMismatch.selector, walletA, recovered));
            adapter.enrollWithBinding(forged, sig);
        }

        // Untampered binding still enrolls with exactly the signed spec.
        vm.prank(stranger);
        adapter.enrollWithBinding(m, sig);
        assertEq(adapter.getEnrollment(42).weightHash, W1);
        assertEq(uint8(adapter.getEnrollment(42).tier), uint8(IVault.Tier.Chat));
    }

    function _phase1DomainSeparator() internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("AgentBVBinding"),
                keccak256("1"),
                uint256(84532),
                LIVE_ESCROW_ADDR
            )
        );
    }

    /// @notice SCA-1: an unexpired Phase 1 `AgentBVBinding` signature (verifyingContract = escrow) is not accepted.
    function test_phase1SignatureReplayReverts() public {
        registry.mint(42, ownerA, walletA);
        ERC8004VaultAdapter.AgentBindingMessage memory m =
            _binding(42, 1, walletA, W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);

        bytes32 phase1Struct = keccak256(
            abi.encode(
                PHASE1_BINDING_TYPEHASH,
                m.agentId,
                m.version,
                m.botId,
                m.vault,
                m.escrow,
                m.agentWallet,
                m.issuedAt,
                m.expiresAt
            )
        );
        bytes32 phase1Digest = keccak256(abi.encodePacked("\x19\x01", _phase1DomainSeparator(), phase1Struct));
        (uint8 v, bytes32 r, bytes32 sv) = vm.sign(walletAKey, phase1Digest);
        bytes memory phase1Sig = abi.encodePacked(r, sv, v);
        assertEq(ecrecover(phase1Digest, v, r, sv), walletA);

        address recovered = _recoverFor(m, phase1Sig);
        assertTrue(recovered != walletA);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.SignerMismatch.selector, walletA, recovered));
        adapter.enrollWithBinding(m, phase1Sig);
        assertEq(adapter.getEnrollment(42).activeVersion, 0);
    }

    function test_bindingWrongActionKindReverts() public {
        registry.mint(42, ownerA, walletA);
        ERC8004VaultAdapter.AgentBindingMessage memory m =
            _binding(42, 1, walletA, W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Reattest);
        bytes memory sig = _signBinding(m, walletAKey);
        vm.expectRevert(
            abi.encodeWithSelector(
                ERC8004VaultAdapter.WrongBindingAction.selector,
                ERC8004VaultAdapter.BindingAction.Enroll,
                ERC8004VaultAdapter.BindingAction.Reattest
            )
        );
        adapter.enrollWithBinding(m, sig);

        m.actionKind = ERC8004VaultAdapter.BindingAction.Enroll;
        sig = _signBinding(m, walletAKey);
        adapter.enrollWithBinding(m, sig);

        registry.transferAgent(42, ownerB);
        registry.setAgentWallet(42, walletB);
        ERC8004VaultAdapter.AgentBindingMessage memory m2 =
            _binding(42, 2, walletB, W2, B2, P2, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        bytes memory sig2 = _signBinding(m2, walletBKey);
        vm.expectRevert(
            abi.encodeWithSelector(
                ERC8004VaultAdapter.WrongBindingAction.selector,
                ERC8004VaultAdapter.BindingAction.Reattest,
                ERC8004VaultAdapter.BindingAction.Enroll
            )
        );
        adapter.reattestOnTransferWithBinding(m2, sig2);
    }

    function test_bindingPathRetiredUnpinnedAndExpiryReverts() public {
        registry.mint(42, ownerA, walletA);
        ERC8004VaultAdapter.BindingAction en = ERC8004VaultAdapter.BindingAction.Enroll;
        ERC8004VaultAdapter.AgentBindingMessage memory m;

        m = _binding(42, 1, walletA, W1, B1, P1, IVault.Tier.Chat, en);
        m.escrow = RETIRED_ESCROW_V1;
        bytes memory s_ = _signBinding(m, walletAKey);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.RetiredEscrow.selector, RETIRED_ESCROW_V1));
        adapter.enrollWithBinding(m, s_);

        m.escrow = RETIRED_ESCROW_ESCM1;
        s_ = _signBinding(m, walletAKey);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.RetiredEscrow.selector, RETIRED_ESCROW_ESCM1));
        adapter.enrollWithBinding(m, s_);

        m.escrow = stranger;
        s_ = _signBinding(m, walletAKey);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.UnpinnedEscrow.selector, stranger));
        adapter.enrollWithBinding(m, s_);

        m = _binding(42, 1, walletA, W1, B1, P1, IVault.Tier.Chat, en);
        m.vault = SUPERSEDED_VAULT_ADDR;
        s_ = _signBinding(m, walletAKey);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.UnpinnedVault.selector, SUPERSEDED_VAULT_ADDR));
        adapter.enrollWithBinding(m, s_);

        m = _binding(42, 1, walletA, W1, B1, P1, IVault.Tier.Chat, en);
        m.botId = PHASE1_VECTOR_10976_V1;
        s_ = _signBinding(m, walletAKey);
        vm.expectRevert(
            abi.encodeWithSelector(
                ERC8004VaultAdapter.BotIdMismatch.selector, adapter.deriveVersionedBotId(42, 1), PHASE1_VECTOR_10976_V1
            )
        );
        adapter.enrollWithBinding(m, s_);

        m = _binding(42, 1, walletB, W1, B1, P1, IVault.Tier.Chat, en);
        s_ = _signBinding(m, walletBKey);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.UnauthorizedAgentWallet.selector, walletB, walletA));
        adapter.enrollWithBinding(m, s_);

        m = _binding(42, 1, walletA, W1, B1, P1, IVault.Tier.Chat, en);
        m.expiresAt = m.issuedAt;
        s_ = _signBinding(m, walletAKey);
        vm.expectRevert(
            abi.encodeWithSelector(ERC8004VaultAdapter.InvalidValidityWindow.selector, m.issuedAt, m.expiresAt)
        );
        adapter.enrollWithBinding(m, s_);

        m = _binding(42, 1, walletA, W1, B1, P1, IVault.Tier.Chat, en);
        bytes memory sig = _signBinding(m, walletAKey);
        vm.warp(m.expiresAt);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.BindingExpired.selector, m.expiresAt, m.expiresAt));
        adapter.enrollWithBinding(m, sig);

        m = _binding(42, 2, walletA, W1, B1, P1, IVault.Tier.Chat, en);
        s_ = _signBinding(m, walletAKey);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.InvalidVersion.selector, 2));
        adapter.enrollWithBinding(m, s_);

        vm.chainId(1);
        m = _binding(42, 1, walletA, W1, B1, P1, IVault.Tier.Chat, en);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.WrongChain.selector, 1, 84532));
        adapter.enrollWithBinding(m, "");
    }

    function test_enrollmentRejectsDenylistedAndDisallowedTier() public {
        registry.mint(77, ownerA, walletA);

        // Tier.Critical exceeds default maxSelfEnrollTier (Financial).
        vm.prank(walletA);
        vm.expectRevert(
            abi.encodeWithSelector(
                ERC8004VaultAdapter.TierNotAllowedForSelfEnroll.selector, IVault.Tier.Critical, IVault.Tier.Financial
            )
        );
        adapter.enroll(77, W1, B1, P1, IVault.Tier.Critical);

        // Denylisted prompt hash fails closed.
        vm.prank(governance);
        denylist.addPrompt(P1);

        vm.prank(walletA);
        vm.expectRevert(
            abi.encodeWithSelector(ERC8004VaultAdapter.BotDenylisted.selector, IDenylist.MatchLevel.PromptBlock)
        );
        adapter.enroll(77, W1, B1, P1, IVault.Tier.Chat);
    }

    function test_transferInvalidatesImmediatelyAndRequiresReattestation() public {
        _transferVaultOwnershipToAdapter();
        registry.mint(10976, ownerA, walletA);

        vm.prank(walletA);
        bytes32 v1BotId = adapter.enroll(10976, W1, B1, P1, IVault.Tier.Financial);
        assertTrue(adapter.isActiveVerifiedBot(v1BotId));

        // Simulate ERC-8004 NFT transfer to ownerB (clears agentWallet to 0).
        registry.transferAgent(10976, ownerB);
        assertFalse(adapter.isAttestationValid(10976));
        assertFalse(adapter.isActiveVerifiedBot(v1BotId));
        assertTrue(adapter.needsReattestation(10976));

        // Re-attestation fails while agentWallet == address(0).
        vm.prank(walletB);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.ZeroAgentWallet.selector, 10976));
        adapter.reattestOnTransfer(10976, W2, B2, P2, IVault.Tier.Financial);

        // New owner sets walletB; attestation STILL invalid until explicit re-attestation.
        registry.setAgentWallet(10976, walletB);
        assertFalse(adapter.isAttestationValid(10976));
        assertTrue(adapter.needsReattestation(10976));

        // New agentWallet calls reattestOnTransfer -> bumps version to 2, supersedes & burns v1BotId.
        vm.prank(walletB);
        bytes32 v2BotId = adapter.reattestOnTransfer(10976, W2, B2, P2, IVault.Tier.Financial);

        assertEq(v2BotId, adapter.deriveVersionedBotId(10976, 2));
        assertTrue(adapter.isSuperseded(v1BotId));
        assertEq(adapter.supersededBy(v1BotId), v2BotId);
        assertFalse(adapter.isActiveVerifiedBot(v1BotId));
        assertTrue(adapter.isActiveVerifiedBot(v2BotId));
        assertFalse(adapter.needsReattestation(10976));

        // Old v1BotId was burned on Vault; new v2BotId is registered on Vault with walletB.
        (,,,, bool oldVaultActive,) = vault.bots(v1BotId);
        (,,,, bool newVaultActive,) = vault.bots(v2BotId);
        assertFalse(oldVaultActive);
        assertTrue(newVaultActive);
        assertEq(vault.operator(v2BotId), walletB);
    }

    function test_reattestOnTransferWithBinding() public {
        registry.mint(55, ownerA, walletA);
        vm.prank(walletA);
        bytes32 v1 = adapter.enroll(55, W1, B1, P1, IVault.Tier.DataTools);

        registry.transferAgent(55, ownerB);
        registry.setAgentWallet(55, walletB);

        bytes32 v2Expected = adapter.deriveVersionedBotId(55, 2);
        ERC8004VaultAdapter.AgentBindingMessage memory msg2 =
            _binding(55, 2, walletB, W2, B2, P2, IVault.Tier.DataTools, ERC8004VaultAdapter.BindingAction.Reattest);
        bytes memory sig2 = _signBinding(msg2, walletBKey);

        // Mutating the signed spec on the re-attest path also fails.
        ERC8004VaultAdapter.AgentBindingMessage memory forged =
            _binding(55, 2, walletB, W2, B2, P2, IVault.Tier.DataTools, ERC8004VaultAdapter.BindingAction.Reattest);
        forged.promptHash = keccak256("attacker");
        vm.prank(stranger);
        vm.expectPartialRevert(ERC8004VaultAdapter.SignerMismatch.selector);
        adapter.reattestOnTransferWithBinding(forged, sig2);

        vm.prank(stranger);
        bytes32 v2 = adapter.reattestOnTransferWithBinding(msg2, sig2);
        assertEq(v2, v2Expected);
        assertTrue(adapter.isSuperseded(v1));
        assertTrue(adapter.isActiveVerifiedBot(v2));
    }

    function test_singleHardPendingDisputeCapSharedAcrossRecoveryAndHostileTransfer() public {
        registry.mint(100, ownerA, walletA);
        vm.prank(walletA);
        bytes32 botId = adapter.enroll(100, W1, B1, P1, IVault.Tier.Financial);

        // Unauthorized caller cannot grief the cap.
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.UnauthorizedDisputeOpener.selector, stranger, botId));
        adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.Recovery);

        // 1st window: Recovery succeeds.
        uint256 t0 = block.timestamp;
        vm.prank(walletA);
        uint256 epoch0 = adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.Recovery);
        assertEq(adapter.nextAllowedDisputeAt(100), t0 + 604_800);
        assertEq(adapter.disputeWindowCount(100), 1);

        // 2nd window inside the active window (HostileTransfer) is HARD BLOCKED (no arbitrator discretion).
        vm.prank(ownerA);
        vm.expectRevert(
            abi.encodeWithSelector(
                ERC8004VaultAdapter.PendingDisputeCapReached.selector,
                100,
                t0 + 604_800,
                ERC8004VaultAdapter.DisputeWindowKind.Recovery
            )
        );
        adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.HostileTransfer);

        // One second before the window closes: still blocked.
        vm.warp(t0 + 604_799);
        vm.prank(walletA);
        vm.expectPartialRevert(ERC8004VaultAdapter.PendingDisputeCapReached.selector);
        adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.Recovery);

        // Advance to window close (+7 days): next window allowed.
        vm.warp(t0 + adapter.DEFAULT_EPOCH_LENGTH_SECONDS());
        uint256 t1 = block.timestamp;

        // Hostile transfer happens: displaced ownerA can open HostileTransfer window.
        registry.transferAgent(100, ownerB);
        registry.setAgentWallet(100, walletB);

        vm.prank(ownerA);
        uint256 epoch1 = adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.HostileTransfer);
        assertEq(epoch1, epoch0 + 1);

        // Now live ownerB CANNOT open a Recovery window inside the active window.
        vm.prank(ownerB);
        vm.expectRevert(
            abi.encodeWithSelector(
                ERC8004VaultAdapter.PendingDisputeCapReached.selector,
                100,
                t1 + 604_800,
                ERC8004VaultAdapter.DisputeWindowKind.HostileTransfer
            )
        );
        adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.Recovery);
        (bool opened, ERC8004VaultAdapter.DisputeWindowKind k, address by, bytes32 wBot, uint256 at, uint256 closes) =
            adapter.latestDisputeWindow(100);
        assertTrue(opened);
        assertEq(uint8(k), uint8(ERC8004VaultAdapter.DisputeWindowKind.HostileTransfer));
        assertEq(by, ownerA);
        assertEq(wBot, botId);
        assertEq(at, t1);
        assertEq(closes, t1 + 604_800);
    }

    /// @notice SCA-3 / QA P2-1: shortening the epoch mid-window never unlocks a second dispute early.
    function test_epochLengthChangeCannotUnlockActiveWindow() public {
        registry.mint(100, ownerA, walletA);
        vm.prank(walletA);
        bytes32 botId = adapter.enroll(100, W1, B1, P1, IVault.Tier.Financial);

        uint256 t0 = block.timestamp;
        vm.prank(walletA);
        adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.Recovery);

        // Governance shortens the epoch to 24h; the old window still holds for the full 7d.
        vm.prank(governance);
        adapter.setEpochLengthSeconds(86_400);
        vm.warp(t0 + 1);
        vm.prank(ownerA);
        vm.expectRevert(
            abi.encodeWithSelector(
                ERC8004VaultAdapter.PendingDisputeCapReached.selector,
                100,
                t0 + 604_800,
                ERC8004VaultAdapter.DisputeWindowKind.Recovery
            )
        );
        adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.HostileTransfer);

        vm.warp(t0 + 86_401);
        (bool allowed, uint256 nextAt, bool hasExisting,) = adapter.canOpenPendingDisputeWindow(botId, block.timestamp);
        assertFalse(allowed);
        assertTrue(hasExisting);
        assertEq(nextAt, t0 + 604_800);
        vm.prank(walletA);
        vm.expectPartialRevert(ERC8004VaultAdapter.PendingDisputeCapReached.selector);
        adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.Recovery);

        // Lengthening mid-window also does not move the open window; it applies to the next one.
        vm.prank(governance);
        adapter.setEpochLengthSeconds(2_592_000);
        assertEq(adapter.nextAllowedDisputeAt(100), t0 + 604_800);

        vm.warp(t0 + 604_800);
        vm.prank(walletA);
        adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.Recovery);
        assertEq(adapter.nextAllowedDisputeAt(100), t0 + 604_800 + 2_592_000);
    }

    /// @notice SCA-4: displaced owner keeps HostileTransfer standing on v1 after the thief re-attests to v2,
    ///         and v2 cannot open a second dispute inside the per-agent window.
    function test_displacedOwnerHostileTransferAfterThiefReattestAndCrossVersionCap() public {
        _transferVaultOwnershipToAdapter();
        registry.mint(200, ownerA, walletA);
        vm.prank(walletA);
        bytes32 v1 = adapter.enroll(200, W1, B1, P1, IVault.Tier.Financial);

        // Thief takes the NFT and re-attests to v2, overwriting the active snapshot.
        registry.transferAgent(200, ownerB);
        registry.setAgentWallet(200, walletB);
        vm.prank(walletB);
        bytes32 v2 = adapter.reattestOnTransfer(200, W2, B2, P2, IVault.Tier.Financial);
        assertEq(adapter.getEnrollment(200).attestedOwner, ownerB);

        (address v1Owner, address v1Wallet) = adapter.botIdAttestation(v1);
        assertEq(v1Owner, ownerA);
        assertEq(v1Wallet, walletA);
        (address v2Owner, address v2Wallet) = adapter.botIdAttestation(v2);
        assertEq(v2Owner, ownerB);
        assertEq(v2Wallet, walletB);

        // Displaced ownerA cannot open Recovery (not live) and cannot dispute v2 (never attested there).
        vm.prank(ownerA);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.UnauthorizedDisputeOpener.selector, ownerA, v1));
        adapter.openPendingDisputeWindow(v1, ERC8004VaultAdapter.DisputeWindowKind.Recovery);
        vm.prank(ownerA);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.UnauthorizedDisputeOpener.selector, ownerA, v2));
        adapter.openPendingDisputeWindow(v2, ERC8004VaultAdapter.DisputeWindowKind.HostileTransfer);

        // Displaced ownerA (and walletA) still have HostileTransfer standing on v1.
        uint256 t0 = block.timestamp;
        vm.prank(ownerA);
        adapter.openPendingDisputeWindow(v1, ERC8004VaultAdapter.DisputeWindowKind.HostileTransfer);

        // Thief cannot open a second dispute via v2 inside the same per-agent window.
        vm.prank(walletB);
        vm.expectRevert(
            abi.encodeWithSelector(
                ERC8004VaultAdapter.PendingDisputeCapReached.selector,
                200,
                t0 + 604_800,
                ERC8004VaultAdapter.DisputeWindowKind.HostileTransfer
            )
        );
        adapter.openPendingDisputeWindow(v2, ERC8004VaultAdapter.DisputeWindowKind.Recovery);

        // Re-attesting again (v3) does not reset the window either.
        registry.transferAgent(200, ownerA);
        registry.setAgentWallet(200, walletA);
        vm.prank(walletA);
        bytes32 v3 = adapter.reattestOnTransfer(200, W1, B1, P1, IVault.Tier.Financial);
        vm.prank(walletA);
        vm.expectPartialRevert(ERC8004VaultAdapter.PendingDisputeCapReached.selector);
        adapter.openPendingDisputeWindow(v3, ERC8004VaultAdapter.DisputeWindowKind.Recovery);
        assertEq(adapter.disputeWindowCount(200), 1);
    }

    function test_disputeOpenRevertsUnknownBurnedAndWrongChain() public {
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.UnknownBotId.selector, bytes32(uint256(1))));
        adapter.openPendingDisputeWindow(bytes32(uint256(1)), ERC8004VaultAdapter.DisputeWindowKind.Recovery);
        (bool allowedUnknown,,,) = adapter.canOpenPendingDisputeWindow(bytes32(uint256(1)), block.timestamp);
        assertFalse(allowedUnknown);

        registry.mint(300, ownerA, walletA);
        vm.prank(walletA);
        bytes32 botId = adapter.enroll(300, W1, B1, P1, IVault.Tier.Chat);
        (bool allowed, uint256 nextAt, bool hasExisting,) = adapter.canOpenPendingDisputeWindow(botId, block.timestamp);
        assertTrue(allowed);
        assertEq(nextAt, 0);
        assertFalse(hasExisting);

        vm.chainId(1);
        vm.prank(walletA);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.WrongChain.selector, 1, 84532));
        adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.Recovery);
        vm.chainId(84532);

        vm.prank(governance);
        adapter.burnAgent(300);
        vm.prank(walletA);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.AgentIsBurned.selector, 300));
        adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.Recovery);
        (bool allowedBurned,,,) = adapter.canOpenPendingDisputeWindow(botId, block.timestamp);
        assertFalse(allowedBurned);
    }

    /// @notice SCA-2: governance accepts Vault ownership through the adapter and can hand it back out.
    function test_acceptAndTransferVaultOwnership() public {
        // Nothing pending yet: Vault rejects the accept.
        vm.prank(governance);
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", address(adapter)));
        adapter.acceptVaultOwnership();

        vm.prank(governance);
        vault.transferOwnership(address(adapter));
        assertEq(vault.pendingOwner(), address(adapter));

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", stranger));
        adapter.acceptVaultOwnership();

        vm.chainId(1);
        vm.prank(governance);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.WrongChain.selector, 1, 84532));
        adapter.acceptVaultOwnership();
        vm.chainId(84532);

        vm.prank(governance);
        vm.expectEmit(true, true, false, false, address(adapter));
        emit VaultOwnershipAccepted(address(vault), address(adapter));
        adapter.acceptVaultOwnership();
        assertEq(vault.owner(), address(adapter));

        // Escape hatch.
        address newOwner = makeAddr("newVaultOwner");
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSignature("OwnableUnauthorizedAccount(address)", stranger));
        adapter.transferVaultOwnership(newOwner);

        vm.prank(governance);
        vm.expectRevert(ERC8004VaultAdapter.ZeroAddress.selector);
        adapter.transferVaultOwnership(address(0));

        vm.chainId(1);
        vm.prank(governance);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.WrongChain.selector, 1, 84532));
        adapter.transferVaultOwnership(newOwner);
        vm.chainId(84532);

        vm.prank(governance);
        vm.expectEmit(true, true, false, false, address(adapter));
        emit VaultOwnershipTransferStarted(address(vault), newOwner);
        adapter.transferVaultOwnership(newOwner);
        assertEq(vault.pendingOwner(), newOwner);
        assertEq(vault.owner(), address(adapter));

        vm.prank(newOwner);
        vault.acceptOwnership();
        assertEq(vault.owner(), newOwner);
    }

    function test_renounceOwnershipDisabled() public {
        vm.prank(governance);
        vm.expectRevert(ERC8004VaultAdapter.RenounceOwnershipDisabled.selector);
        adapter.renounceOwnership();

        vm.prank(stranger);
        vm.expectRevert(ERC8004VaultAdapter.RenounceOwnershipDisabled.selector);
        adapter.renounceOwnership();
        assertEq(adapter.owner(), governance);
    }

    function test_governanceSettersRequirePinnedChain() public {
        vm.chainId(1);
        vm.prank(governance);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.WrongChain.selector, 1, 84532));
        adapter.setEpochLengthSeconds(86_400);

        vm.prank(governance);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.WrongChain.selector, 1, 84532));
        adapter.setMaxSelfEnrollTier(IVault.Tier.Chat);
        vm.chainId(84532);

        vm.prank(governance);
        adapter.setMaxSelfEnrollTier(IVault.Tier.Chat);
        assertEq(uint8(adapter.maxSelfEnrollTier()), uint8(IVault.Tier.Chat));

        vm.prank(governance);
        vm.expectRevert(
            abi.encodeWithSelector(ERC8004VaultAdapter.InvalidMaxSelfEnrollTier.selector, IVault.Tier.Critical)
        );
        adapter.setMaxSelfEnrollTier(IVault.Tier.Critical);
    }

    function test_constructorRejectsSupersededVaultAndDuplicateAddresses() public {
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.SupersededVault.selector, SUPERSEDED_VAULT_ADDR));
        new ERC8004VaultAdapter(LIVE_ERC8004_ADDR, SUPERSEDED_VAULT_ADDR, LIVE_ESCROW_ADDR, governance);

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.DuplicateAddress.selector, LIVE_ERC8004_ADDR));
        new ERC8004VaultAdapter(LIVE_ERC8004_ADDR, LIVE_ERC8004_ADDR, LIVE_ESCROW_ADDR, governance);

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.DuplicateAddress.selector, LIVE_ERC8004_ADDR));
        new ERC8004VaultAdapter(LIVE_ERC8004_ADDR, address(vault), LIVE_ERC8004_ADDR, governance);

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.DuplicateAddress.selector, LIVE_ESCROW_ADDR));
        new ERC8004VaultAdapter(LIVE_ERC8004_ADDR, LIVE_ESCROW_ADDR, LIVE_ESCROW_ADDR, governance);

        vm.expectRevert(abi.encodeWithSignature("OwnableInvalidOwner(address)", address(0)));
        new ERC8004VaultAdapter(LIVE_ERC8004_ADDR, address(vault), LIVE_ESCROW_ADDR, address(0));

        vm.expectRevert(ERC8004VaultAdapter.ZeroAddress.selector);
        new ERC8004VaultAdapter(address(0), address(vault), LIVE_ESCROW_ADDR, governance);

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.NotContract.selector, stranger));
        new ERC8004VaultAdapter(LIVE_ERC8004_ADDR, stranger, LIVE_ESCROW_ADDR, governance);
    }

    function test_epochLengthGovernanceBounds() public {
        assertEq(adapter.epochLengthSeconds(), 604_800);

        vm.prank(governance);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.EpochLengthOutOfRange.selector, 86_399));
        adapter.setEpochLengthSeconds(86_399);

        vm.prank(governance);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.EpochLengthOutOfRange.selector, 2_592_001));
        adapter.setEpochLengthSeconds(2_592_001);

        vm.prank(governance);
        adapter.setEpochLengthSeconds(86_400);
        assertEq(adapter.epochLengthSeconds(), 86_400);

        vm.prank(governance);
        adapter.setEpochLengthSeconds(2_592_000);
        assertEq(adapter.epochLengthSeconds(), 2_592_000);
    }

    function testFuzz_epochLengthBoundsAndCap(
        uint256 rawLength,
        uint256 ts
    ) public {
        uint256 boundedLength = bound(rawLength, 86_400, 2_592_000);
        uint256 boundedTs = bound(ts, 1_700_000_000, 2_000_000_000);

        vm.prank(governance);
        adapter.setEpochLengthSeconds(boundedLength);
        vm.warp(boundedTs);

        registry.mint(999, ownerA, walletA);
        vm.prank(walletA);
        bytes32 botId = adapter.enroll(999, W1, B1, P1, IVault.Tier.Chat);

        vm.prank(walletA);
        uint256 ep = adapter.openPendingDisputeWindow(botId, ERC8004VaultAdapter.DisputeWindowKind.Recovery);
        assertEq(ep, boundedTs / boundedLength);

        (bool allowed, uint256 nextAt, bool hasExisting, ERC8004VaultAdapter.DisputeWindowKind kind) =
            adapter.canOpenPendingDisputeWindow(botId, boundedTs);
        assertFalse(allowed);
        assertEq(nextAt, boundedTs + boundedLength);
        assertTrue(hasExisting);
        assertEq(uint8(kind), uint8(ERC8004VaultAdapter.DisputeWindowKind.Recovery));

        (allowed,,,) = adapter.canOpenPendingDisputeWindow(botId, boundedTs + boundedLength - 1);
        assertFalse(allowed);
        (allowed,, hasExisting,) = adapter.canOpenPendingDisputeWindow(botId, boundedTs + boundedLength);
        assertTrue(allowed);
        assertFalse(hasExisting);
    }
}
