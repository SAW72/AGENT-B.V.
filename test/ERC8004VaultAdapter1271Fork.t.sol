// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import { Test } from "forge-std/Test.sol";
import { IERC1271 } from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import { IVault } from "../contracts/interfaces/IVault.sol";
import { ERC8004VaultAdapter } from "../contracts/ERC8004VaultAdapter.sol";
import { DeployERC8004VaultAdapter } from "../script/DeployERC8004VaultAdapter.s.sol";
import { UpgradeSafeTo2Of3 } from "../script/UpgradeSafeTo2Of3.s.sol";
import { MockERC8004IdentityRegistry } from "./ERC8004VaultAdapter.t.sol";
import { MockERC1271Wallet } from "./ERC8004VaultAdapter1271.t.sol";

/// @notice Base Sepolia fork coverage for the ERC-1271 adapter.
///         Reads the live Safe, Vault, and escrow. Deploys the adapter only
///         inside this fork. Does not broadcast.
///
///         forge test --fork-url "$BASE_SEPOLIA_RPC_URL" --match-contract ERC8004VaultAdapter1271ForkTest -vv
///
///         With no fork and no BASE_SEPOLIA_RPC_URL, every test skips.
contract ERC8004VaultAdapter1271ForkTest is Test {
    address internal constant SAFE = 0x12b3683A30De9845767c1f27a5D23591cA83dD54;
    address internal constant GOVERNANCE_TIMELOCK = 0xa1abD23Ae5A3aaAfda29345Df64F9Aa45ac6ca33;
    address internal constant VAULT = 0x1463D664fA467FBCDA4B05443434494f05e565bc;
    address internal constant ESCROW = 0x3d660502D75f1e97b08c110255921b437A3C4C42;
    address internal constant ERC8004_REGISTRY = 0x8004A818BFB912233c491871b3d84c89A494BD9e;

    uint256 internal constant BASE_SEPOLIA = 84532;

    bytes32 internal constant W1 = keccak256("fork-1271-weight");
    bytes32 internal constant B1 = keccak256("fork-1271-behavior");
    bytes32 internal constant P1 = keccak256("fork-1271-prompt");

    function setUp() public {
        uint256 chainId = vm.getChainId();
        if (chainId != BASE_SEPOLIA) {
            string memory rpc = vm.envOr("BASE_SEPOLIA_RPC_URL", string(""));
            if (bytes(rpc).length == 0) {
                vm.skip(true, "set BASE_SEPOLIA_RPC_URL or pass --fork-url for Base Sepolia (84532)");
                return;
            }
            vm.createSelectFork(rpc);
            chainId = vm.getChainId();
        }
        if (chainId != BASE_SEPOLIA) {
            vm.skip(true, "fork is not Base Sepolia (84532)");
        }
    }

    function test_liveSafeBlocksBroadcastUntilTwoOfThree() public {
        assertEq(vm.getChainId(), BASE_SEPOLIA);
        assertGt(VAULT.code.length, 0);
        assertGt(ESCROW.code.length, 0);
        assertEq(IVault(VAULT).owner(), GOVERNANCE_TIMELOCK);

        UpgradeSafeTo2Of3 checker = new UpgradeSafeTo2Of3();
        (bool ready, uint256 ownerCount, uint256 threshold) =
            checker.verifyPreCutoverPrerequisite(SAFE, GOVERNANCE_TIMELOCK);
        assertFalse(ready);
        assertEq(ownerCount, 2);
        assertEq(threshold, 2);

        DeployERC8004VaultAdapter deploy = new DeployERC8004VaultAdapter();
        vm.expectRevert(bytes("DeployERC8004VaultAdapter: Safe 2-of-3 prerequisite not met"));
        deploy.simulateDeploy(checker, SAFE, GOVERNANCE_TIMELOCK, ERC8004_REGISTRY, VAULT, ESCROW);
    }

    function test_erc1271EnrollAgainstLiveVaultDoesNotRegisterOrBroadcast() public {
        assertEq(vm.getChainId(), BASE_SEPOLIA);

        MockERC8004IdentityRegistry registry = new MockERC8004IdentityRegistry();
        ERC8004VaultAdapter adapter =
            new ERC8004VaultAdapter(address(registry), VAULT, ESCROW, GOVERNANCE_TIMELOCK);
        assertEq(adapter.owner(), GOVERNANCE_TIMELOCK);
        assertTrue(IVault(VAULT).owner() != address(adapter));

        (address signer, uint256 signerKey) = makeAddrAndKey("fork1271");
        MockERC1271Wallet wallet = new MockERC1271Wallet(signer);
        address holder = makeAddr("forkHolder");
        registry.mint(7, holder, address(wallet));

        ERC8004VaultAdapter.AgentBindingMessage memory message = ERC8004VaultAdapter.AgentBindingMessage({
            agentId: 7,
            version: 1,
            botId: adapter.deriveVersionedBotId(7, 1),
            vault: VAULT,
            escrow: ESCROW,
            agentWallet: address(wallet),
            weightHash: W1,
            behaviorSig: B1,
            promptHash: P1,
            tier: IVault.Tier.DataTools,
            actionKind: ERC8004VaultAdapter.BindingAction.Enroll,
            issuedAt: block.timestamp,
            expiresAt: block.timestamp + 1 hours
        });

        bytes memory badSig = abi.encodePacked(bytes32(uint256(1)), bytes32(uint256(2)), bytes32(uint256(3)));
        vm.expectRevert(
            abi.encodeWithSelector(ERC8004VaultAdapter.InvalidContractSignature.selector, address(wallet))
        );
        adapter.enrollWithBinding(message, badSig);
        assertFalse(adapter.usedBindingDigests(adapter.hashBindingMessage(message)));

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, adapter.hashBindingMessage(message));
        bytes memory sig = abi.encodePacked(r, s, v);
        assertEq(wallet.isValidSignature(adapter.hashBindingMessage(message), sig), IERC1271.isValidSignature.selector);

        vm.prank(makeAddr("relayer"));
        bytes32 botId = adapter.enrollWithBinding(message, sig);
        assertEq(botId, adapter.deriveVersionedBotId(7, 1));
        assertEq(adapter.getEnrollment(7).attestedAgentWallet, address(wallet));
        assertTrue(adapter.usedBindingDigests(adapter.hashBindingMessage(message)));

        (,,,,, uint256 registeredAt) = IVault(VAULT).bots(botId);
        assertEq(registeredAt, 0);
    }
}
