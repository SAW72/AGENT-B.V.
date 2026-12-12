// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import { Test } from "forge-std/Test.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { IERC1271 } from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import { Denylist } from "../contracts/Denylist.sol";
import { Vault } from "../contracts/Vault.sol";
import { IVault } from "../contracts/interfaces/IVault.sol";
import { ERC8004VaultAdapter } from "../contracts/ERC8004VaultAdapter.sol";
import { MockERC8004IdentityRegistry, DummyEscrowContract } from "./ERC8004VaultAdapter.t.sol";

/// @notice Test-only ERC-1271 wallet. Production contracts are not modified.
contract MockERC1271Wallet is IERC1271 {
    enum Mode {
        OwnerEcdsa,
        Revert,
        WrongMagic,
        AcceptAny,
        MagicWithExtraData,
        DirtyMagicPadding
    }

    address public owner;
    Mode public mode;

    error MockERC1271Revert();

    constructor(
        address owner_
    ) {
        owner = owner_;
    }

    function setOwner(
        address owner_
    ) external {
        owner = owner_;
    }

    function setMode(
        Mode mode_
    ) external {
        mode = mode_;
    }

    function isValidSignature(
        bytes32 hash,
        bytes calldata signature
    ) external view returns (bytes4) {
        if (mode == Mode.Revert) revert MockERC1271Revert();
        if (mode == Mode.WrongMagic) return 0xffffffff;
        if (mode == Mode.AcceptAny) return IERC1271.isValidSignature.selector;
        if (mode == Mode.MagicWithExtraData) {
            bytes4 magic = IERC1271.isValidSignature.selector;
            assembly ("memory-safe") {
                mstore(0x00, magic)
                mstore(0x20, 0x11)
                return(0x00, 0x40)
            }
        }
        if (mode == Mode.DirtyMagicPadding) {
            assembly ("memory-safe") {
                mstore(0x00, 0x1626ba7e00000000000000000000000000000000000000000000000000000001)
                return(0x00, 0x20)
            }
        }
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == owner) {
            return IERC1271.isValidSignature.selector;
        }
        return 0xffffffff;
    }
}

/// @notice Test wallet that returns a fixed-size `isValidSignature` payload.
///         `magic` writes the left-aligned ERC-1271 magic as the first word; otherwise the first word is `0xff`.
///         `returnSize` may be shorter than 32 or about a megabyte. The tail is zeros.
contract ScriptedReturnWallet {
    uint256 private immutable _returnSize;
    bool private immutable _magic;

    constructor(
        uint256 returnSize,
        bool magic
    ) {
        _returnSize = returnSize;
        _magic = magic;
    }

    function isValidSignature(
        bytes32,
        bytes calldata
    ) external view returns (bytes4) {
        uint256 returnSize = _returnSize;
        bool magic = _magic;
        assembly ("memory-safe") {
            switch magic
            case 0 { mstore(0x00, 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff) }
            default { mstore(0x00, 0x1626ba7e00000000000000000000000000000000000000000000000000000000) }
            return(0x00, returnSize)
        }
    }
}

/// @notice Applies a gas stipend to `enrollWithBinding` so a returndata bomb cannot hide an out-of-gas.
contract EnrollBindingGasForwarder {
    function enroll(
        ERC8004VaultAdapter adapter,
        ERC8004VaultAdapter.AgentBindingMessage calldata message,
        bytes calldata signature
    ) external returns (bytes32 botId) {
        return adapter.enrollWithBinding(message, signature);
    }
}

contract ERC8004VaultAdapter1271Test is Test {
    address internal constant LIVE_ERC8004_ADDR = 0x8004A818BFB912233c491871b3d84c89A494BD9e;
    address internal constant LIVE_ESCROW_ADDR = 0x3d660502D75f1e97b08c110255921b437A3C4C42;

    MockERC8004IdentityRegistry internal registry;
    Denylist internal denylist;
    Vault internal vault;
    ERC8004VaultAdapter internal adapter;

    address internal governance;
    address internal ownerA;
    address internal ownerB;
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
        ownerB = makeAddr("ownerB");
        stranger = makeAddr("stranger");

        MockERC8004IdentityRegistry registryImpl = new MockERC8004IdentityRegistry();
        vm.etch(LIVE_ERC8004_ADDR, address(registryImpl).code);
        registry = MockERC8004IdentityRegistry(LIVE_ERC8004_ADDR);

        DummyEscrowContract escrowImpl = new DummyEscrowContract();
        vm.etch(LIVE_ESCROW_ADDR, address(escrowImpl).code);

        vm.startPrank(governance);
        denylist = new Denylist();
        vault = new Vault(address(denylist));
        vm.stopPrank();
        adapter = new ERC8004VaultAdapter(LIVE_ERC8004_ADDR, address(vault), LIVE_ESCROW_ADDR, governance);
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
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, adapter.hashBindingMessage(message));
        return abi.encodePacked(r, s, v);
    }

    function test_valid1271Enroll() public {
        (address signer, uint256 signerKey) = makeAddrAndKey("signer1271");
        MockERC1271Wallet wallet = new MockERC1271Wallet(signer);
        registry.mint(42, ownerA, address(wallet));

        ERC8004VaultAdapter.AgentBindingMessage memory message = _binding(
            42, 1, address(wallet), W1, B1, P1, IVault.Tier.DataTools, ERC8004VaultAdapter.BindingAction.Enroll
        );
        bytes memory sig = _signBinding(message, signerKey);
        assertEq(wallet.isValidSignature(adapter.hashBindingMessage(message), sig), IERC1271.isValidSignature.selector);

        vm.prank(stranger);
        bytes32 botId = adapter.enrollWithBinding(message, sig);
        assertEq(botId, adapter.deriveVersionedBotId(42, 1));
        assertTrue(adapter.isActiveVerifiedBot(botId));
        assertEq(adapter.getEnrollment(42).attestedAgentWallet, address(wallet));
        assertTrue(adapter.usedBindingDigests(adapter.hashBindingMessage(message)));
    }

    function test_valid1271Reattest() public {
        (address signerA, uint256 keyA) = makeAddrAndKey("signer1271A");
        (address signerB, uint256 keyB) = makeAddrAndKey("signer1271B");
        MockERC1271Wallet walletA = new MockERC1271Wallet(signerA);
        MockERC1271Wallet walletB = new MockERC1271Wallet(signerB);
        registry.mint(55, ownerA, address(walletA));

        ERC8004VaultAdapter.AgentBindingMessage memory enrollMsg = _binding(
            55, 1, address(walletA), W1, B1, P1, IVault.Tier.DataTools, ERC8004VaultAdapter.BindingAction.Enroll
        );
        vm.prank(stranger);
        bytes32 v1 = adapter.enrollWithBinding(enrollMsg, _signBinding(enrollMsg, keyA));

        registry.transferAgent(55, ownerB);
        registry.setAgentWallet(55, address(walletB));

        ERC8004VaultAdapter.AgentBindingMessage memory reattestMsg = _binding(
            55, 2, address(walletB), W2, B2, P2, IVault.Tier.DataTools, ERC8004VaultAdapter.BindingAction.Reattest
        );
        bytes memory sig2 = _signBinding(reattestMsg, keyB);
        vm.prank(stranger);
        bytes32 v2 = adapter.reattestOnTransferWithBinding(reattestMsg, sig2);

        assertEq(v1, adapter.deriveVersionedBotId(55, 1));
        assertEq(v2, adapter.deriveVersionedBotId(55, 2));
        assertTrue(adapter.isSuperseded(v1));
        assertTrue(adapter.isActiveVerifiedBot(v2));
        assertEq(adapter.getEnrollment(55).attestedAgentWallet, address(walletB));
        assertTrue(adapter.usedBindingDigests(adapter.hashBindingMessage(reattestMsg)));
    }

    function test_wrong1271SignatureRevertsInvalidContractSignature() public {
        (address signer,) = makeAddrAndKey("signer1271");
        (, uint256 otherKey) = makeAddrAndKey("other1271");
        MockERC1271Wallet wallet = new MockERC1271Wallet(signer);
        registry.mint(42, ownerA, address(wallet));

        ERC8004VaultAdapter.AgentBindingMessage memory message =
            _binding(42, 1, address(wallet), W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        bytes memory sig = _signBinding(message, otherKey);
        bytes32 digest = adapter.hashBindingMessage(message);

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.InvalidContractSignature.selector, address(wallet)));
        adapter.enrollWithBinding(message, sig);
        assertFalse(adapter.usedBindingDigests(digest));
    }

    function test_reverting1271WalletRevertsInvalidContractSignature() public {
        (address signer, uint256 signerKey) = makeAddrAndKey("signer1271");
        MockERC1271Wallet wallet = new MockERC1271Wallet(signer);
        wallet.setMode(MockERC1271Wallet.Mode.Revert);
        registry.mint(42, ownerA, address(wallet));

        ERC8004VaultAdapter.AgentBindingMessage memory message =
            _binding(42, 1, address(wallet), W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        bytes memory sig = _signBinding(message, signerKey);
        bytes32 digest = adapter.hashBindingMessage(message);

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.InvalidContractSignature.selector, address(wallet)));
        adapter.enrollWithBinding(message, sig);
        assertFalse(adapter.usedBindingDigests(digest));

        wallet.setMode(MockERC1271Wallet.Mode.OwnerEcdsa);
        bytes32 botId = adapter.enrollWithBinding(message, sig);
        assertEq(botId, adapter.deriveVersionedBotId(42, 1));
        assertTrue(adapter.usedBindingDigests(digest));
    }

    function test_wrongMagicRevertsInvalidContractSignature() public {
        (address signer, uint256 signerKey) = makeAddrAndKey("signer1271");
        MockERC1271Wallet wallet = new MockERC1271Wallet(signer);
        wallet.setMode(MockERC1271Wallet.Mode.WrongMagic);
        registry.mint(42, ownerA, address(wallet));

        ERC8004VaultAdapter.AgentBindingMessage memory message =
            _binding(42, 1, address(wallet), W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        bytes memory sig = _signBinding(message, signerKey);

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.InvalidContractSignature.selector, address(wallet)));
        adapter.enrollWithBinding(message, sig);
        assertFalse(adapter.usedBindingDigests(adapter.hashBindingMessage(message)));
    }

    function test_dirtyMagicPaddingRevertsInvalidContractSignature() public {
        MockERC1271Wallet wallet = new MockERC1271Wallet(makeAddr("signer1271"));
        wallet.setMode(MockERC1271Wallet.Mode.DirtyMagicPadding);
        registry.mint(42, ownerA, address(wallet));

        ERC8004VaultAdapter.AgentBindingMessage memory message =
            _binding(42, 1, address(wallet), W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.InvalidContractSignature.selector, address(wallet)));
        adapter.enrollWithBinding(message, hex"1234");
    }

    function test_extraReturnDataStillValid() public {
        MockERC1271Wallet wallet = new MockERC1271Wallet(makeAddr("signer1271"));
        wallet.setMode(MockERC1271Wallet.Mode.MagicWithExtraData);
        registry.mint(42, ownerA, address(wallet));

        ERC8004VaultAdapter.AgentBindingMessage memory message =
            _binding(42, 1, address(wallet), W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        bytes32 botId = adapter.enrollWithBinding(message, hex"1234");
        assertTrue(adapter.isActiveVerifiedBot(botId));
    }

    function test_replaySameDigestRevertsBindingAlreadyUsed() public {
        (address signer, uint256 signerKey) = makeAddrAndKey("signer1271");
        MockERC1271Wallet wallet = new MockERC1271Wallet(signer);
        registry.mint(42, ownerA, address(wallet));

        ERC8004VaultAdapter.AgentBindingMessage memory message =
            _binding(42, 1, address(wallet), W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        bytes memory sig = _signBinding(message, signerKey);
        bytes32 digest = adapter.hashBindingMessage(message);

        adapter.enrollWithBinding(message, sig);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.BindingAlreadyUsed.selector, digest));
        adapter.enrollWithBinding(message, sig);
    }

    function test_signatureValidForOneSmartWalletRejectedForAnother() public {
        (address shared, uint256 sharedKey) = makeAddrAndKey("sharedOwner");
        MockERC1271Wallet walletX = new MockERC1271Wallet(shared);
        MockERC1271Wallet walletY = new MockERC1271Wallet(shared);
        registry.mint(7, ownerA, address(walletY));

        ERC8004VaultAdapter.AgentBindingMessage memory forX =
            _binding(7, 1, address(walletX), W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        ERC8004VaultAdapter.AgentBindingMessage memory forY =
            _binding(7, 1, address(walletY), W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        bytes memory sigX = _signBinding(forX, sharedKey);

        // Both wallets trust the same owner, so Y would accept X's digest. The adapter digest binds
        // agentWallet, so that signature is not a signature of Y's digest.
        assertEq(walletY.isValidSignature(adapter.hashBindingMessage(forX), sigX), IERC1271.isValidSignature.selector);
        assertTrue(
            walletY.isValidSignature(adapter.hashBindingMessage(forY), sigX) != IERC1271.isValidSignature.selector
        );

        vm.expectRevert(
            abi.encodeWithSelector(
                ERC8004VaultAdapter.UnauthorizedAgentWallet.selector, address(walletX), address(walletY)
            )
        );
        adapter.enrollWithBinding(forX, sigX);

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.InvalidContractSignature.selector, address(walletY)));
        adapter.enrollWithBinding(forY, sigX);
        assertFalse(adapter.usedBindingDigests(adapter.hashBindingMessage(forY)));

        bytes memory sigY = _signBinding(forY, sharedKey);
        bytes32 botId = adapter.enrollWithBinding(forY, sigY);
        assertEq(botId, adapter.deriveVersionedBotId(7, 1));
        assertEq(adapter.getEnrollment(7).attestedAgentWallet, address(walletY));
    }

    function test_arbitraryLengthSignatureAcceptedWhenWalletReturnsMagic() public {
        MockERC1271Wallet wallet = new MockERC1271Wallet(makeAddr("anyOwner"));
        wallet.setMode(MockERC1271Wallet.Mode.AcceptAny);
        registry.mint(11, ownerA, address(wallet));

        ERC8004VaultAdapter.AgentBindingMessage memory message =
            _binding(11, 1, address(wallet), W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        bytes memory sig = new bytes(200);
        sig[199] = 0xab;
        bytes32 botId = adapter.enrollWithBinding(message, sig);
        assertTrue(adapter.isActiveVerifiedBot(botId));
    }

    function test_eoaPathUnchanged() public {
        (address walletA, uint256 walletAKey) = makeAddrAndKey("eoaA");
        (, uint256 walletBKey) = makeAddrAndKey("eoaB");
        registry.mint(42, ownerA, walletA);

        ERC8004VaultAdapter.AgentBindingMessage memory message =
            _binding(42, 1, walletA, W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        bytes memory wrong = _signBinding(message, walletBKey);
        (address recovered,,) = ECDSA.tryRecover(adapter.hashBindingMessage(message), wrong);
        assertTrue(recovered != walletA);
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.SignerMismatch.selector, walletA, recovered));
        adapter.enrollWithBinding(message, wrong);

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.SignerMismatch.selector, walletA, address(0)));
        adapter.enrollWithBinding(message, hex"1234");

        bytes32 botId = adapter.enrollWithBinding(message, _signBinding(message, walletAKey));
        assertEq(botId, adapter.deriveVersionedBotId(42, 1));
        assertTrue(adapter.isActiveVerifiedBot(botId));
        assertEq(walletA.code.length, 0);
    }

    /// @dev Unbounded copy of a 960 KB ERC-1271 return was 4,421,244 gas. The bounded check must stay well under that.
    uint256 internal constant UNBOUNDED_960K_RETURNDATA_GAS = 4_421_244;

    function _scriptedEnroll(
        address wallet
    ) internal view returns (ERC8004VaultAdapter.AgentBindingMessage memory) {
        return _binding(42, 1, wallet, W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
    }

    /// @dev Valid magic followed by ~1 MiB. Enrollment succeeds inside a gas cap that the unbounded copy would exceed.
    function test_returndataBombMagicEnrollsUnderGasCap() public {
        ScriptedReturnWallet wallet = new ScriptedReturnWallet(1024 * 1024, true);
        registry.mint(42, ownerA, address(wallet));
        ERC8004VaultAdapter.AgentBindingMessage memory message = _scriptedEnroll(address(wallet));
        EnrollBindingGasForwarder forwarder = new EnrollBindingGasForwarder();

        uint256 gasBefore = gasleft();
        bytes32 botId = forwarder.enroll{ gas: 3_500_000 }(adapter, message, hex"01");
        uint256 gasUsed = gasBefore - gasleft();

        assertEq(botId, adapter.deriveVersionedBotId(42, 1));
        assertTrue(adapter.isActiveVerifiedBot(botId));
        assertTrue(adapter.usedBindingDigests(adapter.hashBindingMessage(message)));
        // ~2.64M measured. A 1 MiB unbounded copy exceeds the 4,421,244 gas of a 960 KB copy.
        assertLt(gasUsed, 3_200_000);
        assertLt(gasUsed, UNBOUNDED_960K_RETURNDATA_GAS);
    }

    /// @dev ~960 KB of non-magic returndata. A 2M gas cap must revert `InvalidContractSignature`, not out-of-gas.
    function test_returndataBombJunkRevertsInvalidContractSignatureUnderGasCap() public {
        ScriptedReturnWallet wallet = new ScriptedReturnWallet(960 * 1024, false);
        registry.mint(42, ownerA, address(wallet));
        ERC8004VaultAdapter.AgentBindingMessage memory message = _scriptedEnroll(address(wallet));
        EnrollBindingGasForwarder forwarder = new EnrollBindingGasForwarder();

        uint256 gasBefore = gasleft();
        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.InvalidContractSignature.selector, address(wallet)));
        forwarder.enroll{ gas: 2_000_000 }(adapter, message, hex"01");
        uint256 gasUsed = gasBefore - gasleft();

        assertFalse(adapter.usedBindingDigests(adapter.hashBindingMessage(message)));
        // ~1.97M measured under the 2M stipend, versus 4,421,244 for the unbounded 960 KB copy.
        assertLt(gasUsed, UNBOUNDED_960K_RETURNDATA_GAS / 2);
    }

    function test_emptyReturnRevertsInvalidContractSignature() public {
        ScriptedReturnWallet wallet = new ScriptedReturnWallet(0, true);
        registry.mint(42, ownerA, address(wallet));
        ERC8004VaultAdapter.AgentBindingMessage memory message = _scriptedEnroll(address(wallet));

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.InvalidContractSignature.selector, address(wallet)));
        adapter.enrollWithBinding(message, hex"01");
        assertFalse(adapter.usedBindingDigests(adapter.hashBindingMessage(message)));
    }

    function test_return31BytesRevertsInvalidContractSignature() public {
        ScriptedReturnWallet wallet = new ScriptedReturnWallet(31, true);
        registry.mint(42, ownerA, address(wallet));
        ERC8004VaultAdapter.AgentBindingMessage memory message = _scriptedEnroll(address(wallet));

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.InvalidContractSignature.selector, address(wallet)));
        adapter.enrollWithBinding(message, hex"01");
        assertFalse(adapter.usedBindingDigests(adapter.hashBindingMessage(message)));
    }

    function test_return4BytesRevertsInvalidContractSignature() public {
        ScriptedReturnWallet wallet = new ScriptedReturnWallet(4, true);
        registry.mint(42, ownerA, address(wallet));
        ERC8004VaultAdapter.AgentBindingMessage memory message = _scriptedEnroll(address(wallet));

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.InvalidContractSignature.selector, address(wallet)));
        adapter.enrollWithBinding(message, hex"01");
        assertFalse(adapter.usedBindingDigests(adapter.hashBindingMessage(message)));
    }

    /// @dev A 1271 wallet that accepts only one owner key rejects every other signature.
    function testFuzz_randomSignaturesNeverPassForFixedOwner(
        bytes calldata signature
    ) public {
        vm.assume(signature.length <= 512);
        address owner = makeAddr("fixedOwner");
        MockERC1271Wallet wallet = new MockERC1271Wallet(owner);
        registry.mint(9, ownerA, address(wallet));

        ERC8004VaultAdapter.AgentBindingMessage memory message =
            _binding(9, 1, address(wallet), W1, B1, P1, IVault.Tier.Chat, ERC8004VaultAdapter.BindingAction.Enroll);
        bytes32 digest = adapter.hashBindingMessage(message);
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        vm.assume(err != ECDSA.RecoverError.NoError || recovered != owner);

        vm.expectRevert(abi.encodeWithSelector(ERC8004VaultAdapter.InvalidContractSignature.selector, address(wallet)));
        adapter.enrollWithBinding(message, signature);
        assertFalse(adapter.usedBindingDigests(digest));
    }
}
