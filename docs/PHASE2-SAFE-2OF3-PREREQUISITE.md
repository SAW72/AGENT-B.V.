# Phase 2 Prerequisite: Safe 2-of-3 Upgrade Runbook (Base Sepolia Test-Only)

**Status:** PROPOSAL / Pre-cutover prerequisite. Base Sepolia (`84532`) test-only. No mainnet, no real money, no autonomous signing or broadcast.

## Why this runs BEFORE the Phase 2 adapter ships

The live Base Sepolia `governanceTimelock` (`0xa1abD23Ae5A3aaAfda29345Df64F9Aa45ac6ca33`) grants `PROPOSER_ROLE`, `EXECUTOR_ROLE`, and `CANCELLER_ROLE` exclusively to Spencer's Safe (`0x12b3683A30De9845767c1f27a5D23591cA83dD54`).

That Safe is currently configured as **2-of-2**, which means losing either key permanently freezes all governance actions on `Denylist`, `Vault`, `BotAttestationEscrow`, and the Phase 2 `ERC8004VaultAdapter`.

Calling `addOwnerWithThreshold(HARDWARE_WALLET, 2)` on the existing Safe:
1. Moves the Safe from **2-of-2** to **2-of-3** with Spencer's hardware wallet on the 3rd slot.
2. Keeps the **exact same Safe address** (`0x12b3683A30De9845767c1f27a5D23591cA83dD54`).
3. Requires **zero Timelock role migrations**.

## Step 1: Generate and verify calldata (read-only, no broadcast)

```bash
export SAFE_HARDWARE_OWNER=<SPENCER_HARDWARE_WALLET_ADDRESS>
forge script script/UpgradeSafeTo2Of3.s.sol:UpgradeSafeTo2Of3 \
  --rpc-url "$BASE_SEPOLIA_RPC_URL" -vv
```

The script refuses `--broadcast` and `--resume`. It prints:
- Live owner count and threshold (`2` and `2` before upgrade)
- Action (`upgrade-required` before upgrade, `already-2-of-3` after)
- Safe self-call target (`0x12b3683A30De9845767c1f27a5D23591cA83dD54`), value `0`, and `addOwnerWithThreshold(SAFE_HARDWARE_OWNER, 2)` calldata.

## Step 2: Spencer manual signing (hardware wallet step)

Spencer executes the Safe transaction in the Safe UI on Base Sepolia (signed by the existing 2 owners) targeting `0x12b3683A30De9845767c1f27a5D23591cA83dD54` with value `0` and the calldata from Step 1. Agents never sign or broadcast this transaction.

## Step 3: Post-upgrade verification gate

Re-run Step 1 and confirm:
- `Live owners: 3`
- `Live threshold: 2`
- `Action: already-2-of-3`
- `UpgradeSafeTo2Of3.verifyPreCutoverPrerequisite(SAFE, GOVERNANCE_TIMELOCK)` returns `ready == true` (which unblocks `script/DeployERC8004VaultAdapter.s.sol`).
