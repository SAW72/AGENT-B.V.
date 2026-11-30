// SPDX-License-Identifier: MIT
// Phase 2 ERC-8004-aware Vault adapter (Base Sepolia 84532 test-only).
// Unaudited PROPOSAL implementation. Do not deploy without 2-of-3 Safe migration prerequisite and Spencer's GO.
pragma solidity ^0.8.20;

import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { IDenylist } from "./Denylist.sol";
import { IVault } from "./interfaces/IVault.sol";
import { IERC8004IdentityRegistry } from "./interfaces/IERC8004IdentityRegistry.sol";

/// @title ERC8004VaultAdapter
/// @notice Phase 2 ERC-8004-aware Vault adapter for Base Sepolia (chainId 84532, test-only).
/// @dev Enforces:
///      1. Domain-separated versioned botId derivation matching Phase 1:
///         keccak256(abi.encode(uint256(84532), address(identityRegistry), uint256(agentId), uint256(version))).
///      2. Open third-party enrollment gated by live ERC-8004 `getAgentWallet(agentId)` and fail-closed `Denylist`.
///      3. Mandatory re-attestation on ERC-8004 NFT transfer or agentWallet change (bumping `version` and superseding
///         the prior `botId`).
///      4. Single hard pending-dispute cap per bot per epoch (`1` per bot per epoch; 7-day default `604800`s;
///         governance bounds `[86400, 2592000]`; recovery and hostile transfer share the single cap with no
///         arbitrator discretion or override).
///      5. Live Vault and live Escrow allowlist pinning with explicit rejection of retired escrows.
contract ERC8004VaultAdapter is Ownable2Step, ReentrancyGuard {
    /// @notice Base Sepolia chain ID. Phase 2 is strictly test-only on Base Sepolia.
    uint256 public constant PINNED_CHAIN_ID = 84532;

    /// @notice Retired Base Sepolia escrows explicitly excluded from Phase 2.
    address public constant RETIRED_ESCROW_V1 = 0x141214F04b0E1d949B6e6bf32D019Ad7Ab5B284c;
    address public constant RETIRED_ESCROW_ESCM1 = 0x1069aA6597f08F1E8B8ad39AA40EDE1D0c77298d;

    /// @notice Single hard pending-dispute cap per bot per epoch.
    uint256 public constant PENDING_DISPUTE_CAP_PER_BOT_PER_EPOCH = 1;
    uint256 public constant DEFAULT_EPOCH_LENGTH_SECONDS = 604_800; // 7 days
    uint256 public constant MIN_EPOCH_LENGTH_SECONDS = 86_400; // 24 hours
    uint256 public constant MAX_EPOCH_LENGTH_SECONDS = 2_592_000; // 30 days

    /// @notice EIP-712 domain and struct typehashes matching Phase 1 `AgentBVBinding` v1.
    bytes32 public constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant BINDING_DOMAIN_NAME_HASH = keccak256("AgentBVBinding");
    bytes32 public constant BINDING_DOMAIN_VERSION_HASH = keccak256("1");
    bytes32 public constant BINDING_TYPEHASH = keccak256(
        "AgentBVBinding(uint256 agentId,uint256 version,bytes32 botId,address vault,address escrow,address agentWallet,uint256 issuedAt,uint256 expiresAt)"
    );

    enum DisputeWindowKind {
        Recovery,
        HostileTransfer
    }

    struct AgentBindingMessage {
        uint256 agentId;
        uint256 version;
        bytes32 botId;
        address vault;
        address escrow;
        address agentWallet;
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

    struct PendingDisputeWindow {
        bool opened;
        DisputeWindowKind kind;
        uint256 openedAt;
        address openedBy;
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

    /// @notice Single shared pending-dispute slot per (botId, epochIndex). Append-only; no override or delete.
    mapping(bytes32 botId => mapping(uint256 epochIndex => PendingDisputeWindow)) public pendingDisputeWindows;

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
        uint256 openedAt
    );

    event EpochLengthUpdated(uint256 oldLengthSeconds, uint256 newLengthSeconds);
    event MaxSelfEnrollTierUpdated(IVault.Tier oldTier, IVault.Tier newTier);

    error WrongChain(uint256 actual, uint256 expected);
    error ZeroAddress();
    error NotContract(address target);
    error RetiredEscrow(address escrowAddress);
    error UnpinnedVault(address vaultAddress);
    error UnpinnedEscrow(address escrowAddress);
    error InvalidVersion(uint256 version);
    error BotIdMismatch(bytes32 expected, bytes32 actual);
    error InvalidValidityWindow(uint256 issuedAt, uint256 expiresAt);
    error BindingExpired(uint256 nowTs, uint256 expiresAt);
    error BindingAlreadyUsed(bytes32 digest);
    error SignerMismatch(address expected, address recovered);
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
    error PendingDisputeCapReached(bytes32 botId, uint256 epochIndex, DisputeWindowKind existingKind);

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
                EIP712_DOMAIN_TYPEHASH, BINDING_DOMAIN_NAME_HASH, BINDING_DOMAIN_VERSION_HASH, PINNED_CHAIN_ID, escrow_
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

    /// @notice EIP-712 digest for an `AgentBVBinding` struct (matches Phase 1 domain + typehash).
    function hashBindingMessage(
        AgentBindingMessage calldata message
    ) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                BINDING_TYPEHASH,
                message.agentId,
                message.version,
                message.botId,
                message.vault,
                message.escrow,
                message.agentWallet,
                message.issuedAt,
                message.expiresAt
            )
        );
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

    /// @notice Open third-party enrollment authorized by an EIP-712 `AgentBVBinding` signature from `liveAgentWallet`.
    function enrollWithBinding(
        AgentBindingMessage calldata message,
        bytes calldata signature,
        bytes32 weightHash,
        bytes32 behaviorSig,
        bytes32 promptHash,
        IVault.Tier tier
    ) external nonReentrant onlyPinnedChain returns (bytes32 botId) {
        if (message.version != 1) revert InvalidVersion(message.version);
        (address liveOwner, address liveAgentWallet) = _readLiveIdentity(message.agentId);
        _verifyAndConsumeBinding(message, signature, liveAgentWallet);
        return _enroll(message.agentId, liveOwner, liveAgentWallet, BotSpec(weightHash, behaviorSig, promptHash, tier));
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

    /// @notice Mandatory re-attestation after an ERC-8004 NFT transfer using an EIP-712 `AgentBVBinding` signature.
    function reattestOnTransferWithBinding(
        AgentBindingMessage calldata message,
        bytes calldata signature,
        bytes32 weightHash,
        bytes32 behaviorSig,
        bytes32 promptHash,
        IVault.Tier tier
    ) external nonReentrant onlyPinnedChain returns (bytes32 newBotId) {
        EnrollmentRecord storage rec = enrollments[message.agentId];
        if (rec.activeVersion == 0) revert NotEnrolled(message.agentId);
        if (message.version != rec.activeVersion + 1) revert InvalidVersion(message.version);
        (address liveOwner, address liveAgentWallet) = _readLiveIdentity(message.agentId);
        _verifyAndConsumeBinding(message, signature, liveAgentWallet);
        return _reattestOnTransfer(
            message.agentId, liveOwner, liveAgentWallet, BotSpec(weightHash, behaviorSig, promptHash, tier)
        );
    }

    /// @notice Open the single pending-dispute window for `botId` in the current epoch.
    /// @dev Recovery and hostile transfer share one pending dispute cap per bot per epoch,
    ///      with no arbitrator discretion on a second window.
    function openPendingDisputeWindow(
        bytes32 botId,
        DisputeWindowKind kind
    ) external nonReentrant onlyPinnedChain returns (uint256 epochIndex) {
        if (!botIdRegistered[botId]) revert UnknownBotId(botId);
        uint256 agentId = botIdToAgentId[botId];
        EnrollmentRecord storage rec = enrollments[agentId];
        if (rec.burned) revert AgentIsBurned(agentId);

        _authorizeDisputeOpener(agentId, botId, kind, rec);

        epochIndex = computeEpochIndex(block.timestamp);
        PendingDisputeWindow storage slot = pendingDisputeWindows[botId][epochIndex];
        if (slot.opened) {
            revert PendingDisputeCapReached(botId, epochIndex, slot.kind);
        }

        slot.opened = true;
        slot.kind = kind;
        slot.openedAt = block.timestamp;
        slot.openedBy = msg.sender;

        emit PendingDisputeWindowOpened(botId, agentId, epochIndex, kind, msg.sender, block.timestamp);
    }

    /// @notice Read whether a pending-dispute window can be opened for `botId` at `timestamp`.
    function canOpenPendingDisputeWindow(
        bytes32 botId,
        uint256 timestamp
    ) external view returns (bool allowed, uint256 epochIndex, bool hasExisting, DisputeWindowKind existingKind) {
        epochIndex = computeEpochIndex(timestamp);
        PendingDisputeWindow storage slot = pendingDisputeWindows[botId][epochIndex];
        if (slot.opened) {
            return (false, epochIndex, true, slot.kind);
        }
        return (true, epochIndex, false, DisputeWindowKind.Recovery);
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

    /// @notice Governance-only update of `epochLengthSeconds`, strictly bounded within [24h, 30d].
    function setEpochLengthSeconds(
        uint256 newLengthSeconds
    ) external onlyOwner {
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
    ) external onlyOwner {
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

        address recovered = ECDSA.recover(digest, signature);
        if (recovered != message.agentWallet) revert SignerMismatch(message.agentWallet, recovered);

        usedBindingDigests[digest] = true;
    }

    function _authorizeDisputeOpener(
        uint256 agentId,
        bytes32 botId,
        DisputeWindowKind kind,
        EnrollmentRecord storage rec
    ) internal view {
        (bool ok, address liveOwner, address liveAgentWallet) = _tryReadLiveIdentity(agentId);
        bool isLive =
            ok && (msg.sender == liveOwner || (liveAgentWallet != address(0) && msg.sender == liveAgentWallet));
        bool isAttested = (msg.sender == rec.attestedOwner || msg.sender == rec.attestedAgentWallet);

        if (kind == DisputeWindowKind.Recovery) {
            if (!isLive) revert UnauthorizedDisputeOpener(msg.sender, botId);
            return;
        }
        // HostileTransfer: allow either the displaced attested owner/wallet or live owner/wallet.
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
