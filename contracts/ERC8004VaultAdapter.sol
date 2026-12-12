// SPDX-License-Identifier: MIT
// Phase 2 ERC-8004-aware Vault adapter (Base Sepolia 84532 test-only).
// Unaudited PROPOSAL implementation. Do not deploy without 2-of-3 Safe migration prerequisite and Spencer's GO.
pragma solidity ^0.8.20;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { IERC1271 } from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { IDenylist } from "./Denylist.sol";
import { IVault } from "./interfaces/IVault.sol";
import { IERC8004IdentityRegistry } from "./interfaces/IERC8004IdentityRegistry.sol";

/// @notice Ownable2Step surface of the live `Vault` used by the adapter. `contracts/Vault.sol` is not modified.
interface IVaultOwnable2Step {
    function acceptOwnership() external;
    function transferOwnership(
        address newOwner
    ) external;
}

/// @title ERC8004VaultAdapter
/// @notice Phase 2 ERC-8004-aware Vault adapter for Base Sepolia (chainId 84532, test-only).
/// @dev Enforces:
///      1. Domain-separated versioned botId derivation matching Phase 1:
///         keccak256(abi.encode(uint256(84532), address(identityRegistry), uint256(agentId), uint256(version))).
///      2. Open third-party enrollment gated by live ERC-8004 `getAgentWallet(agentId)` and fail-closed `Denylist`.
///         Signed enrollment uses a Phase 2-only EIP-712 domain (`verifyingContract = address(this)`) that signs
///         every `BotSpec` field, so Phase 1 `AgentBVBinding` signatures are never accepted here.
///         EOAs are checked with `ECDSA.tryRecover`. Smart wallets are checked with ERC-1271 (`0x1626ba7e`).
///      3. Mandatory re-attestation on ERC-8004 NFT transfer or agentWallet change (bumping `version` and superseding
///         the prior `botId`). Each `botId` keeps its own attested `(owner, agentWallet)` snapshot.
///      4. Single hard pending-dispute cap per agent (`1` per `agentId` across all versions per window; a window
///         is `epochLengthSeconds` of wall-clock time from the open, 7-day default `604800`s, governance bounds
///         `[86400, 2592000]`). `nextAllowedDisputeAt[agentId]` is monotonic, so an epoch-length change never
///         unlocks an active window early. Recovery and hostile transfer share the cap with no override.
///      5. Live Vault and live Escrow allowlist pinning with explicit rejection of retired escrows and the
///         superseded Vault.
contract ERC8004VaultAdapter is Ownable2Step, ReentrancyGuard {
    /// @notice Base Sepolia chain ID. Phase 2 is strictly test-only on Base Sepolia.
    uint256 public constant PINNED_CHAIN_ID = 84532;

    /// @notice Retired Base Sepolia escrows explicitly excluded from Phase 2.
    address public constant RETIRED_ESCROW_V1 = 0x141214F04b0E1d949B6e6bf32D019Ad7Ab5B284c;
    address public constant RETIRED_ESCROW_ESCM1 = 0x1069aA6597f08F1E8B8ad39AA40EDE1D0c77298d;

    /// @notice Superseded Base Sepolia Vault (still points at the old Denylist). Never pinnable.
    address public constant SUPERSEDED_VAULT = 0xa1a067D2F58Ae54d4bb5Ec06d893B29E23A45CB7;

    /// @notice Single hard pending-dispute cap per agentId (all versions) per window.
    uint256 public constant PENDING_DISPUTE_CAP_PER_AGENT_PER_WINDOW = 1;
    uint256 public constant DEFAULT_EPOCH_LENGTH_SECONDS = 604_800; // 7 days
    uint256 public constant MIN_EPOCH_LENGTH_SECONDS = 86_400; // 24 hours
    uint256 public constant MAX_EPOCH_LENGTH_SECONDS = 2_592_000; // 30 days

    /// @notice Phase 2-only EIP-712 domain and struct typehash. Distinct name, version, verifyingContract, and
    ///         primary type from Phase 1 `AgentBVBinding` (`"AgentBVBinding"`, `"1"`, escrow), so signatures are
    ///         never interchangeable between phases.
    bytes32 public constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant BINDING_DOMAIN_NAME_HASH = keccak256("AgentBV-ERC8004VaultAdapter");
    bytes32 public constant BINDING_DOMAIN_VERSION_HASH = keccak256("2");
    bytes32 public constant BINDING_TYPEHASH = keccak256(
        "AgentBVAdapterBinding(uint256 agentId,uint256 version,bytes32 botId,address vault,address escrow,address agentWallet,bytes32 weightHash,bytes32 behaviorSig,bytes32 promptHash,uint8 tier,uint8 actionKind,uint256 issuedAt,uint256 expiresAt)"
    );

    enum DisputeWindowKind {
        Recovery,
        HostileTransfer
    }

    /// @notice Which entrypoint a signed binding authorizes. Signed, so an enroll signature cannot re-attest.
    enum BindingAction {
        Enroll,
        Reattest
    }

    /// @notice Phase 2 signed binding. Every field is static, so `abi.encode(BINDING_TYPEHASH, message)` equals
    ///         the EIP-712 `encodeData` of the 13 members in declaration order (enums encode as `uint8`).
    struct AgentBindingMessage {
        uint256 agentId;
        uint256 version;
        bytes32 botId;
        address vault;
        address escrow;
        address agentWallet;
        bytes32 weightHash;
        bytes32 behaviorSig;
        bytes32 promptHash;
        IVault.Tier tier;
        BindingAction actionKind;
        uint256 issuedAt;
        uint256 expiresAt;
    }

    struct BotSpec {
        bytes32 weightHash;
        bytes32 behaviorSig;
        bytes32 promptHash;
        IVault.Tier tier;
    }

    struct EnrollmentRecord {
        uint256 activeVersion;
        bytes32 activeBotId;
        address attestedOwner;
        address attestedAgentWallet;
        bytes32 weightHash;
        bytes32 behaviorSig;
        bytes32 promptHash;
        IVault.Tier tier;
        bool active;
        bool burned;
        uint256 enrolledAt;
        uint256 lastAttestedAt;
    }

    /// @notice Attested identity snapshot frozen per versioned `botId` at enroll / re-attest time.
    struct BotAttestation {
        address owner;
        address agentWallet;
    }

    /// @notice Most recent pending-dispute window for an agent (all versions share it).
    struct PendingDisputeWindow {
        bool opened;
        DisputeWindowKind kind;
        address openedBy;
        bytes32 botId;
        uint256 openedAt;
        uint256 closesAt;
    }

    IERC8004IdentityRegistry public immutable identityRegistry;
    IVault public immutable vault;
    address public immutable escrow;
    bytes32 public immutable bindingDomainSeparator;

    /// @notice Governance-configurable epoch length strictly bounded within [24h, 30d].
    uint256 public epochLengthSeconds;

    /// @notice Maximum tier permitted for permissionless third-party enrollment (default: Financial).
    IVault.Tier public maxSelfEnrollTier;

    /// @notice Per-agent enrollment and attestation snapshot.
    mapping(uint256 agentId => EnrollmentRecord) public enrollments;

    /// @notice Reverse map from versioned botId to its ERC-8004 agentId + version.
    mapping(bytes32 botId => uint256 agentId) public botIdToAgentId;
    mapping(bytes32 botId => uint256 version) public botIdToVersion;
    mapping(bytes32 botId => bool) public botIdRegistered;
    mapping(bytes32 botId => bool) public isSuperseded;
    mapping(bytes32 botId => bytes32 nextBotId) public supersededBy;

    /// @notice Attested `(owner, agentWallet)` per versioned botId. Never overwritten by later re-attestation.
    mapping(bytes32 botId => BotAttestation) public botIdAttestation;

    /// @notice Earliest wall-clock time the next pending-dispute window may open for `agentId` (any version).
    ///         Set to `block.timestamp + epochLengthSeconds` on open. Monotonic; governance cannot lower it.
    mapping(uint256 agentId => uint256 timestamp) public nextAllowedDisputeAt;

    /// @notice Latest pending-dispute window per agentId. No override or delete.
    mapping(uint256 agentId => PendingDisputeWindow) public latestDisputeWindow;

    /// @notice Number of pending-dispute windows ever opened per agentId.
    mapping(uint256 agentId => uint256 count) public disputeWindowCount;

    /// @notice Replay guard for signed EIP-712 AgentBVBinding messages.
    mapping(bytes32 digest => bool) public usedBindingDigests;

    event Enrolled(
        uint256 indexed agentId,
        uint256 indexed version,
        bytes32 indexed botId,
        address owner,
        address agentWallet,
        IVault.Tier tier,
        bool syncedToVault
    );

    event ReattestedOnTransfer(
        uint256 indexed agentId,
        uint256 oldVersion,
        uint256 newVersion,
        bytes32 indexed oldBotId,
        bytes32 indexed newBotId,
        address newOwner,
        address newAgentWallet,
        IVault.Tier tier,
        bool syncedToVault
    );

    event AgentBurned(uint256 indexed agentId, bytes32 indexed botId, uint256 timestamp);

    event PendingDisputeWindowOpened(
        bytes32 indexed botId,
        uint256 indexed agentId,
        uint256 indexed epochIndex,
        DisputeWindowKind kind,
        address openedBy,
        uint256 openedAt,
        uint256 closesAt
    );

    event EpochLengthUpdated(uint256 oldLengthSeconds, uint256 newLengthSeconds);
    event MaxSelfEnrollTierUpdated(IVault.Tier oldTier, IVault.Tier newTier);
    event VaultOwnershipTransferStarted(address indexed vault, address indexed newOwner);
    event VaultOwnershipAccepted(address indexed vault, address indexed newOwner);

    error WrongChain(uint256 actual, uint256 expected);
    error ZeroAddress();
    error NotContract(address target);
    error RetiredEscrow(address escrowAddress);
    error UnpinnedVault(address vaultAddress);
    error SupersededVault(address vaultAddress);
    error DuplicateAddress(address addr);
    error RenounceOwnershipDisabled();
    error WrongBindingAction(BindingAction expected, BindingAction actual);
    error UnpinnedEscrow(address escrowAddress);
    error InvalidVersion(uint256 version);
    error BotIdMismatch(bytes32 expected, bytes32 actual);
    error InvalidValidityWindow(uint256 issuedAt, uint256 expiresAt);
    error BindingExpired(uint256 nowTs, uint256 expiresAt);
    error BindingAlreadyUsed(bytes32 digest);
    error SignerMismatch(address expected, address recovered);
    /// @notice ERC-1271 `isValidSignature` reverted, returned fewer than 32 bytes, or returned a first word other
    /// than the left-aligned magic `0x1626ba7e`.
    error InvalidContractSignature(address agentWallet);
    error ZeroAgentWallet(uint256 agentId);
    error UnauthorizedAgentWallet(address caller, address expected);
    error UnauthorizedDisputeOpener(address caller, bytes32 botId);
    error AlreadyEnrolled(uint256 agentId);
    error NotEnrolled(uint256 agentId);
    error AgentIsBurned(uint256 agentId);
    error ReattestationNotRequired(uint256 agentId);
    error BotDenylisted(IDenylist.MatchLevel level);
    error TierNotAllowedForSelfEnroll(IVault.Tier requested, IVault.Tier maxAllowed);
    error InvalidMaxSelfEnrollTier(IVault.Tier requested);
    error VaultOperatorMismatch(bytes32 botId, address vaultOperator, address expectedAgentWallet);
    error EpochLengthOutOfRange(uint256 epochLengthSeconds);
    error UnknownBotId(bytes32 botId);
    error PendingDisputeCapReached(uint256 agentId, uint256 nextAllowedAt, DisputeWindowKind existingKind);

    modifier onlyPinnedChain() {
        if (block.chainid != PINNED_CHAIN_ID) revert WrongChain(block.chainid, PINNED_CHAIN_ID);
        _;
    }

    constructor(
        address identityRegistry_,
        address vault_,
        address escrow_,
        address governance_
    ) Ownable(governance_) {
        if (block.chainid != PINNED_CHAIN_ID) revert WrongChain(block.chainid, PINNED_CHAIN_ID);
        if (
            identityRegistry_ == address(0) || vault_ == address(0) || escrow_ == address(0)
                || governance_ == address(0)
        ) {
            revert ZeroAddress();
        }
        if (escrow_ == RETIRED_ESCROW_V1 || escrow_ == RETIRED_ESCROW_ESCM1) {
            revert RetiredEscrow(escrow_);
        }
        if (vault_ == SUPERSEDED_VAULT) revert SupersededVault(vault_);
        if (identityRegistry_ == vault_ || identityRegistry_ == escrow_) revert DuplicateAddress(identityRegistry_);
        if (vault_ == escrow_) revert DuplicateAddress(vault_);
        if (identityRegistry_.code.length == 0) revert NotContract(identityRegistry_);
        if (vault_.code.length == 0) revert NotContract(vault_);
        if (escrow_.code.length == 0) revert NotContract(escrow_);

        identityRegistry = IERC8004IdentityRegistry(identityRegistry_);
        vault = IVault(vault_);
        escrow = escrow_;
        epochLengthSeconds = DEFAULT_EPOCH_LENGTH_SECONDS;
        maxSelfEnrollTier = IVault.Tier.Financial;

        bindingDomainSeparator = keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH,
                BINDING_DOMAIN_NAME_HASH,
                BINDING_DOMAIN_VERSION_HASH,
                PINNED_CHAIN_ID,
                address(this)
            )
        );
    }

    /// @notice Full enrollment record for `agentId` as a single struct.
    function getEnrollment(
        uint256 agentId
    ) external view returns (EnrollmentRecord memory) {
        return enrollments[agentId];
    }

    /// @notice Domain-separated versioned botId matching Phase 1 spec.
    function deriveVersionedBotId(
        uint256 agentId,
        uint256 version
    ) public view returns (bytes32) {
        if (version == 0) revert InvalidVersion(version);
        return keccak256(abi.encode(PINNED_CHAIN_ID, address(identityRegistry), agentId, version));
    }

    /// @notice Compute the current epoch index for `timestamp`.
    function computeEpochIndex(
        uint256 timestamp
    ) public view returns (uint256) {
        return timestamp / epochLengthSeconds;
    }

    /// @notice EIP-712 digest for a Phase 2 `AgentBVAdapterBinding` (adapter domain, all BotSpec fields signed).
    /// @dev `abi.encode(BINDING_TYPEHASH, message)` encodes the 13 static members in order, which keeps the
    ///      unoptimized `forge coverage` build clear of stack-too-deep.
    function hashBindingMessage(
        AgentBindingMessage calldata message
    ) public view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(BINDING_TYPEHASH, message));
        return keccak256(abi.encodePacked("\x19\x01", bindingDomainSeparator, structHash));
    }

    /// @notice Open third-party enrollment called directly by the live ERC-8004 `getAgentWallet(agentId)`.
    function enroll(
        uint256 agentId,
        bytes32 weightHash,
        bytes32 behaviorSig,
        bytes32 promptHash,
        IVault.Tier tier
    ) external nonReentrant onlyPinnedChain returns (bytes32 botId) {
        (address liveOwner, address liveAgentWallet) = _readLiveIdentity(agentId);
        if (msg.sender != liveAgentWallet) revert UnauthorizedAgentWallet(msg.sender, liveAgentWallet);
        return _enroll(agentId, liveOwner, liveAgentWallet, BotSpec(weightHash, behaviorSig, promptHash, tier));
    }

    /// @notice Open third-party enrollment authorized by a Phase 2 EIP-712 binding signed by `liveAgentWallet`.
    /// @dev The enrolled `BotSpec` is taken only from the signed message, so a relayer cannot swap fingerprints.
    function enrollWithBinding(
        AgentBindingMessage calldata message,
        bytes calldata signature
    ) external nonReentrant onlyPinnedChain returns (bytes32 botId) {
        if (message.actionKind != BindingAction.Enroll) {
            revert WrongBindingAction(BindingAction.Enroll, message.actionKind);
        }
        if (message.version != 1) revert InvalidVersion(message.version);
        (address liveOwner, address liveAgentWallet) = _readLiveIdentity(message.agentId);
        _verifyAndConsumeBinding(message, signature, liveAgentWallet);
        return _enroll(message.agentId, liveOwner, liveAgentWallet, _specOf(message));
    }

    /// @notice Mandatory re-attestation after an ERC-8004 NFT transfer or agentWallet change (direct caller).
    /// @dev Increments `activeVersion`, supersedes the old `botId` (and burns it on `Vault` if owned),
    ///      re-checks `Denylist`, and binds the new `(liveOwner, liveAgentWallet)`.
    function reattestOnTransfer(
        uint256 agentId,
        bytes32 weightHash,
        bytes32 behaviorSig,
        bytes32 promptHash,
        IVault.Tier tier
    ) external nonReentrant onlyPinnedChain returns (bytes32 newBotId) {
        (address liveOwner, address liveAgentWallet) = _readLiveIdentity(agentId);
        if (msg.sender != liveAgentWallet) revert UnauthorizedAgentWallet(msg.sender, liveAgentWallet);
        return
            _reattestOnTransfer(agentId, liveOwner, liveAgentWallet, BotSpec(weightHash, behaviorSig, promptHash, tier));
    }

    /// @notice Mandatory re-attestation after an ERC-8004 NFT transfer using a Phase 2 EIP-712 binding signature.
    function reattestOnTransferWithBinding(
        AgentBindingMessage calldata message,
        bytes calldata signature
    ) external nonReentrant onlyPinnedChain returns (bytes32 newBotId) {
        if (message.actionKind != BindingAction.Reattest) {
            revert WrongBindingAction(BindingAction.Reattest, message.actionKind);
        }
        EnrollmentRecord storage rec = enrollments[message.agentId];
        if (rec.activeVersion == 0) revert NotEnrolled(message.agentId);
        if (message.version != rec.activeVersion + 1) revert InvalidVersion(message.version);
        (address liveOwner, address liveAgentWallet) = _readLiveIdentity(message.agentId);
        _verifyAndConsumeBinding(message, signature, liveAgentWallet);
        return _reattestOnTransfer(message.agentId, liveOwner, liveAgentWallet, _specOf(message));
    }

    /// @notice Open the single pending-dispute window for the agent behind `botId`.
    /// @dev One window per `agentId` across all versions. The next window opens no earlier than
    ///      `nextAllowedDisputeAt[agentId]`, fixed at open time as `block.timestamp + epochLengthSeconds`.
    ///      Recovery and hostile transfer share the cap, with no arbitrator discretion on a second window.
    function openPendingDisputeWindow(
        bytes32 botId,
        DisputeWindowKind kind
    ) external nonReentrant onlyPinnedChain returns (uint256 epochIndex) {
        if (!botIdRegistered[botId]) revert UnknownBotId(botId);
        uint256 agentId = botIdToAgentId[botId];
        if (enrollments[agentId].burned) revert AgentIsBurned(agentId);

        _authorizeDisputeOpener(agentId, botId, kind);

        uint256 nextAllowed = nextAllowedDisputeAt[agentId];
        if (block.timestamp < nextAllowed) {
            revert PendingDisputeCapReached(agentId, nextAllowed, latestDisputeWindow[agentId].kind);
        }

        uint256 closesAt = block.timestamp + epochLengthSeconds;
        nextAllowedDisputeAt[agentId] = closesAt;
        latestDisputeWindow[agentId] = PendingDisputeWindow({
            opened: true, kind: kind, openedBy: msg.sender, botId: botId, openedAt: block.timestamp, closesAt: closesAt
        });
        disputeWindowCount[agentId] += 1;

        epochIndex = computeEpochIndex(block.timestamp);
        emit PendingDisputeWindowOpened(botId, agentId, epochIndex, kind, msg.sender, block.timestamp, closesAt);
    }

    /// @notice Read whether a pending-dispute window can be opened for the agent behind `botId` at `timestamp`.
    function canOpenPendingDisputeWindow(
        bytes32 botId,
        uint256 timestamp
    ) external view returns (bool allowed, uint256 nextAllowedAt, bool hasExisting, DisputeWindowKind existingKind) {
        if (!botIdRegistered[botId]) return (false, 0, false, DisputeWindowKind.Recovery);
        uint256 agentId = botIdToAgentId[botId];
        PendingDisputeWindow storage last = latestDisputeWindow[agentId];
        nextAllowedAt = nextAllowedDisputeAt[agentId];
        hasExisting = last.opened && timestamp < nextAllowedAt;
        existingKind = last.kind;
        allowed = !enrollments[agentId].burned && timestamp >= nextAllowedAt;
    }

    /// @notice True when an enrolled agent's live ERC-8004 owner or agentWallet diverged from its attested snapshot.
    function needsReattestation(
        uint256 agentId
    ) public view returns (bool) {
        EnrollmentRecord storage rec = enrollments[agentId];
        if (rec.activeVersion == 0 || !rec.active || rec.burned) return false;
        (bool ok, address liveOwner, address liveAgentWallet) = _tryReadLiveIdentity(agentId);
        if (!ok || liveAgentWallet == address(0)) return true;
        return liveOwner != rec.attestedOwner || liveAgentWallet != rec.attestedAgentWallet;
    }

    /// @notice Fail-closed live check: enrolled, active, not burned, live ERC-8004 matches attested owner and wallet,
    ///         and if registered on `Vault`, `Vault.active` is true and `Vault.operator(botId) == liveAgentWallet`.
    function isAttestationValid(
        uint256 agentId
    ) public view returns (bool) {
        EnrollmentRecord storage rec = enrollments[agentId];
        if (rec.activeVersion == 0 || !rec.active || rec.burned) return false;
        (bool ok, address liveOwner, address liveAgentWallet) = _tryReadLiveIdentity(agentId);
        if (!ok || liveAgentWallet == address(0)) return false;
        if (liveOwner != rec.attestedOwner || liveAgentWallet != rec.attestedAgentWallet) return false;

        (,,,, bool vaultActive, uint256 registeredAt) = vault.bots(rec.activeBotId);
        if (registeredAt != 0) {
            if (!vaultActive) return false;
            if (vault.operator(rec.activeBotId) != liveAgentWallet) return false;
        }
        return true;
    }

    /// @notice Fail-closed check by versioned `botId`. Superseded or transferred bots always return false.
    function isActiveVerifiedBot(
        bytes32 botId
    ) external view returns (bool) {
        if (!botIdRegistered[botId] || isSuperseded[botId]) return false;
        uint256 agentId = botIdToAgentId[botId];
        EnrollmentRecord storage rec = enrollments[agentId];
        if (rec.activeBotId != botId) return false;
        return isAttestationValid(agentId);
    }

    /// @notice Governance-only irreversible burn of an enrolled agent (and its active Vault record if adapter owns
    /// Vault).
    function burnAgent(
        uint256 agentId
    ) external nonReentrant onlyOwner onlyPinnedChain {
        EnrollmentRecord storage rec = enrollments[agentId];
        if (rec.activeVersion == 0) revert NotEnrolled(agentId);
        if (rec.burned) revert AgentIsBurned(agentId);

        rec.active = false;
        rec.burned = true;
        bytes32 botId = rec.activeBotId;

        if (vault.owner() == address(this)) {
            (,,,, bool vaultActive,) = vault.bots(botId);
            if (vaultActive) {
                vault.burn(botId);
            }
        }
        emit AgentBurned(agentId, botId, block.timestamp);
    }

    /// @notice Governance-only: accept a pending `Vault` Ownable2Step handoff to this adapter.
    /// @dev Call after `Vault.transferOwnership(address(adapter))` by the current Vault owner.
    function acceptVaultOwnership() external nonReentrant onlyOwner onlyPinnedChain {
        IVaultOwnable2Step(address(vault)).acceptOwnership();
        emit VaultOwnershipAccepted(address(vault), address(this));
    }

    /// @notice Governance-only escape hatch: start a `Vault` Ownable2Step handoff away from this adapter.
    /// @dev `newOwner` must call `Vault.acceptOwnership()` to complete it.
    function transferVaultOwnership(
        address newOwner
    ) external nonReentrant onlyOwner onlyPinnedChain {
        if (newOwner == address(0)) revert ZeroAddress();
        IVaultOwnable2Step(address(vault)).transferOwnership(newOwner);
        emit VaultOwnershipTransferStarted(address(vault), newOwner);
    }

    /// @notice Renouncing adapter ownership is disabled; governance must hand off via Ownable2Step.
    function renounceOwnership() public pure override {
        revert RenounceOwnershipDisabled();
    }

    /// @notice Governance-only update of `epochLengthSeconds`, strictly bounded within [24h, 30d].
    /// @dev Applies to windows opened after this call. Open windows keep their `nextAllowedDisputeAt`.
    function setEpochLengthSeconds(
        uint256 newLengthSeconds
    ) external onlyOwner onlyPinnedChain {
        if (newLengthSeconds < MIN_EPOCH_LENGTH_SECONDS || newLengthSeconds > MAX_EPOCH_LENGTH_SECONDS) {
            revert EpochLengthOutOfRange(newLengthSeconds);
        }
        uint256 oldLength = epochLengthSeconds;
        epochLengthSeconds = newLengthSeconds;
        emit EpochLengthUpdated(oldLength, newLengthSeconds);
    }

    /// @notice Governance-only update of `maxSelfEnrollTier`, bounded within [Chat, Financial].
    function setMaxSelfEnrollTier(
        IVault.Tier newMaxTier
    ) external onlyOwner onlyPinnedChain {
        if (newMaxTier == IVault.Tier.None || newMaxTier == IVault.Tier.Critical) {
            revert InvalidMaxSelfEnrollTier(newMaxTier);
        }
        IVault.Tier oldTier = maxSelfEnrollTier;
        maxSelfEnrollTier = newMaxTier;
        emit MaxSelfEnrollTierUpdated(oldTier, newMaxTier);
    }

    function _enroll(
        uint256 agentId,
        address liveOwner,
        address liveAgentWallet,
        BotSpec memory spec
    ) internal returns (bytes32 botId) {
        EnrollmentRecord storage rec = enrollments[agentId];
        if (rec.burned) revert AgentIsBurned(agentId);
        if (rec.activeVersion != 0) revert AlreadyEnrolled(agentId);
        _validateSelfEnrollTier(spec.tier);
        _enforceDenylist(spec.weightHash, spec.behaviorSig, spec.promptHash);

        botId = deriveVersionedBotId(agentId, 1);
        bool syncedToVault = _syncVaultRegistration(botId, spec, liveAgentWallet);

        rec.activeVersion = 1;
        rec.activeBotId = botId;
        rec.attestedOwner = liveOwner;
        rec.attestedAgentWallet = liveAgentWallet;
        rec.weightHash = spec.weightHash;
        rec.behaviorSig = spec.behaviorSig;
        rec.promptHash = spec.promptHash;
        rec.tier = spec.tier;
        rec.active = true;
        rec.burned = false;
        rec.enrolledAt = block.timestamp;
        rec.lastAttestedAt = block.timestamp;

        botIdToAgentId[botId] = agentId;
        botIdToVersion[botId] = 1;
        botIdRegistered[botId] = true;
        botIdAttestation[botId] = BotAttestation(liveOwner, liveAgentWallet);

        emit Enrolled(agentId, 1, botId, liveOwner, liveAgentWallet, spec.tier, syncedToVault);
    }

    function _burnVaultBotIfOwned(
        bytes32 botId
    ) internal {
        if (vault.owner() == address(this)) {
            (,,,, bool oldVaultActive,) = vault.bots(botId);
            if (oldVaultActive) {
                vault.burn(botId);
            }
        }
    }

    function _reattestOnTransfer(
        uint256 agentId,
        address liveOwner,
        address liveAgentWallet,
        BotSpec memory spec
    ) internal returns (bytes32 newBotId) {
        EnrollmentRecord storage rec = enrollments[agentId];
        if (rec.activeVersion == 0) revert NotEnrolled(agentId);
        if (rec.burned) revert AgentIsBurned(agentId);
        if (liveOwner == rec.attestedOwner && liveAgentWallet == rec.attestedAgentWallet) {
            revert ReattestationNotRequired(agentId);
        }

        _validateSelfEnrollTier(spec.tier);
        _enforceDenylist(spec.weightHash, spec.behaviorSig, spec.promptHash);

        uint256 oldVersion = rec.activeVersion;
        bytes32 oldBotId = rec.activeBotId;
        newBotId = deriveVersionedBotId(agentId, oldVersion + 1);

        isSuperseded[oldBotId] = true;
        supersededBy[oldBotId] = newBotId;
        _burnVaultBotIfOwned(oldBotId);

        rec.activeVersion = oldVersion + 1;
        rec.activeBotId = newBotId;
        rec.attestedOwner = liveOwner;
        rec.attestedAgentWallet = liveAgentWallet;
        rec.weightHash = spec.weightHash;
        rec.behaviorSig = spec.behaviorSig;
        rec.promptHash = spec.promptHash;
        rec.tier = spec.tier;
        rec.active = true;
        rec.lastAttestedAt = block.timestamp;

        botIdToAgentId[newBotId] = agentId;
        botIdToVersion[newBotId] = oldVersion + 1;
        botIdRegistered[newBotId] = true;
        botIdAttestation[newBotId] = BotAttestation(liveOwner, liveAgentWallet);

        bool syncedToVault = _syncVaultRegistration(newBotId, spec, liveAgentWallet);
        emit ReattestedOnTransfer(
            agentId,
            oldVersion,
            oldVersion + 1,
            oldBotId,
            newBotId,
            liveOwner,
            liveAgentWallet,
            spec.tier,
            syncedToVault
        );
    }

    function _syncVaultRegistration(
        bytes32 botId,
        BotSpec memory spec,
        address liveAgentWallet
    ) internal returns (bool synced) {
        (,,,,, uint256 registeredAt) = vault.bots(botId);
        if (registeredAt != 0) {
            address existingOp = vault.operator(botId);
            if (existingOp != liveAgentWallet) {
                revert VaultOperatorMismatch(botId, existingOp, liveAgentWallet);
            }
            return false;
        }
        if (vault.owner() == address(this)) {
            vault.register(botId, spec.weightHash, spec.behaviorSig, spec.promptHash, spec.tier, liveAgentWallet);
            return true;
        }
        return false;
    }

    function _specOf(
        AgentBindingMessage calldata message
    ) internal pure returns (BotSpec memory) {
        return BotSpec(message.weightHash, message.behaviorSig, message.promptHash, message.tier);
    }

    /// @dev Check order: pinned vault, retired escrows, pinned escrow, non-zero version, botId, live
    ///      agentWallet, validity window, expiry, unused digest, then the signature. `usedBindingDigests`
    ///      is written only after the signature check succeeds.
    ///
    ///      ERC-1271 substitution safety: the EIP-712 digest from {hashBindingMessage} already binds
    ///      chainId (84532), verifyingContract (this adapter), agentWallet, and the entrypoint purpose
    ///      (`BindingAction`). A signature that is valid for one smart wallet or purpose cannot be
    ///      substituted onto another. The digest is single-use.
    ///
    ///      An agentWallet with no code is an EOA. `ECDSA.tryRecover` does not revert on a malformed
    ///      signature, and a mismatch reverts `SignerMismatch(agentWallet, recovered)`. A malformed EOA
    ///      signature recovers `address(0)`, so the revert is `SignerMismatch(agentWallet, address(0))`.
    ///      An agentWallet with code is a smart wallet (Safe, 4337 account, or any ERC-1271 contract),
    ///      including an EIP-7702 delegated EOA (`0xef0100` || delegate). That delegate must implement
    ///      `isValidSignature`; otherwise use direct `enroll` / `reattestOnTransfer`. A counterfactual
    ///      (undeployed) smart account has no code, takes the EOA branch, and fails `SignerMismatch`.
    ///      ERC-6492 is not supported.
    ///
    ///      The smart-wallet check has the acceptance semantics of OpenZeppelin
    ///      `SignatureChecker.isValidERC1271SignatureNow` with a 32-byte output buffer, not that
    ///      library's staticcall. `isValidSignature(digest, signature)` must succeed and return at least
    ///      32 bytes whose first word is the left-aligned magic `0x1626ba7e`. `signature` is `bytes` of
    ///      any length. Dirty low bits are rejected. Extra returndata after the first word is accepted.
    ///      A revert, a short return, or any other word becomes `InvalidContractSignature` and does not
    ///      bubble. OpenZeppelin v5.7 of that function is `pragma ^0.8.24` and uses Cancun `mcopy`, which
    ///      this repo cannot compile under solc 0.8.20 and shanghai. {_isValidERC1271SignatureNow} is a
    ///      bounded assembly `staticcall` that copies at most 32 bytes of returndata, so a returndata
    ///      bomb cannot force this contract to copy the wallet's full return. Failure does not mark the
    ///      digest used, so the adapter is not bricked.
    function _verifyAndConsumeBinding(
        AgentBindingMessage calldata message,
        bytes calldata signature,
        address liveAgentWallet
    ) internal {
        if (message.vault != address(vault)) revert UnpinnedVault(message.vault);
        if (message.escrow == RETIRED_ESCROW_V1 || message.escrow == RETIRED_ESCROW_ESCM1) {
            revert RetiredEscrow(message.escrow);
        }
        if (message.escrow != escrow) revert UnpinnedEscrow(message.escrow);
        if (message.version == 0) revert InvalidVersion(message.version);

        bytes32 expectedBotId = deriveVersionedBotId(message.agentId, message.version);
        if (message.botId != expectedBotId) revert BotIdMismatch(expectedBotId, message.botId);

        if (message.agentWallet == address(0)) revert ZeroAgentWallet(message.agentId);
        if (message.agentWallet != liveAgentWallet) {
            revert UnauthorizedAgentWallet(message.agentWallet, liveAgentWallet);
        }
        if (message.expiresAt <= message.issuedAt) {
            revert InvalidValidityWindow(message.issuedAt, message.expiresAt);
        }
        if (block.timestamp >= message.expiresAt) {
            revert BindingExpired(block.timestamp, message.expiresAt);
        }

        bytes32 digest = hashBindingMessage(message);
        if (usedBindingDigests[digest]) revert BindingAlreadyUsed(digest);

        if (message.agentWallet.code.length == 0) {
            (address recovered, ECDSA.RecoverError err, bytes32 errArg) = ECDSA.tryRecover(digest, signature);
            // `NoError` always carries a zero `errArg`. A malformed signature does not revert inside
            // the library; it still reverts `SignerMismatch` so the EOA error ABI stays the same.
            if (err != ECDSA.RecoverError.NoError || errArg != bytes32(0) || recovered != message.agentWallet) {
                revert SignerMismatch(message.agentWallet, recovered);
            }
        } else if (!_isValidERC1271SignatureNow(message.agentWallet, digest, signature)) {
            revert InvalidContractSignature(message.agentWallet);
        }

        usedBindingDigests[digest] = true;
    }

    /// @dev Bounded ERC-1271 check for solc 0.8.20 / shanghai (no `mcopy`). Assembly `staticcall` copies
    ///      at most 32 bytes of returndata. Same acceptance semantics as OpenZeppelin
    ///      `SignatureChecker.isValidERC1271SignatureNow` (success, `returndatasize >= 32`, first word
    ///      equals the left-aligned magic `0x1626ba7e`) with a 32-byte output buffer, not that library's
    ///      staticcall. Dirty low bits are rejected. Extra returndata after the first word is accepted.
    ///      A revert returns false and does not bubble. The caller reverts `InvalidContractSignature`.
    function _isValidERC1271SignatureNow(
        address signer,
        bytes32 hash,
        bytes calldata signature
    ) internal view returns (bool result) {
        bytes4 selector = IERC1271.isValidSignature.selector;
        uint256 length = signature.length;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, selector)
            mstore(add(ptr, 0x04), hash)
            mstore(add(ptr, 0x24), 0x40)
            mstore(add(ptr, 0x44), length)
            calldatacopy(add(ptr, 0x64), signature.offset, length)
            mstore(add(add(ptr, 0x64), length), 0)
            let padded := shl(5, shr(5, add(length, 0x1F)))
            let success := staticcall(gas(), signer, ptr, add(padded, 0x64), 0x00, 0x20)
            result := and(success, and(gt(returndatasize(), 0x1f), eq(mload(0x00), selector)))
        }
    }

    function _authorizeDisputeOpener(
        uint256 agentId,
        bytes32 botId,
        DisputeWindowKind kind
    ) internal view {
        (bool ok, address liveOwner, address liveAgentWallet) = _tryReadLiveIdentity(agentId);
        bool isLive =
            ok && (msg.sender == liveOwner || (liveAgentWallet != address(0) && msg.sender == liveAgentWallet));
        // Per-botId snapshot: a later re-attestation to a new version never displaces the earlier attested party.
        BotAttestation storage snap = botIdAttestation[botId];
        bool isAttested = (msg.sender == snap.owner || msg.sender == snap.agentWallet);

        if (kind == DisputeWindowKind.Recovery) {
            if (!isLive) revert UnauthorizedDisputeOpener(msg.sender, botId);
            return;
        }
        // HostileTransfer: allow either this botId's attested owner/wallet or the live owner/wallet.
        if (!isLive && !isAttested) {
            revert UnauthorizedDisputeOpener(msg.sender, botId);
        }
    }

    function _validateSelfEnrollTier(
        IVault.Tier tier
    ) internal view {
        if (tier == IVault.Tier.None || uint8(tier) > uint8(maxSelfEnrollTier)) {
            revert TierNotAllowedForSelfEnroll(tier, maxSelfEnrollTier);
        }
    }

    function _enforceDenylist(
        bytes32 weightHash,
        bytes32 behaviorSig,
        bytes32 promptHash
    ) internal view {
        IDenylist.MatchLevel level = IDenylist(vault.denylist()).check(weightHash, behaviorSig, promptHash);
        if (level != IDenylist.MatchLevel.None) revert BotDenylisted(level);
    }

    function _readLiveIdentity(
        uint256 agentId
    ) internal view returns (address liveOwner, address liveAgentWallet) {
        liveOwner = identityRegistry.ownerOf(agentId);
        liveAgentWallet = identityRegistry.getAgentWallet(agentId);
        if (liveAgentWallet == address(0)) revert ZeroAgentWallet(agentId);
    }

    function _tryReadLiveIdentity(
        uint256 agentId
    ) internal view returns (bool ok, address liveOwner, address liveAgentWallet) {
        try identityRegistry.ownerOf(agentId) returns (address o) {
            liveOwner = o;
        } catch {
            return (false, address(0), address(0));
        }
        try identityRegistry.getAgentWallet(agentId) returns (address w) {
            liveAgentWallet = w;
        } catch {
            return (false, address(0), address(0));
        }
        return (true, liveOwner, liveAgentWallet);
    }
}
