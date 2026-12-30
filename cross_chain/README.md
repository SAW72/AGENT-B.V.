# Cross-Chain Layer

This folder holds the design for making Agent-BV (Agent Auditor) work independently across every blockchain.

## Files
- `stamp_v1.py`: canonical v1 stamp codec and off-chain verifier. Spec: `docs/cross_chain_security_stamp_v1.md`. ML-DSA-87 only. Test-only.
- `stamp_bridge.py`: hub source, spoke allowlist cache, framed or BLOCK transport, DEFER and TIP handling, and the 100-block observer checkpoint. Spec: `docs/cross_chain_stamp_bridge_v1.md`. Test-only.
- `hub_spoke_architecture.md` — the canonical hub with decentralized validators, light-client spokes on every chain.
- `local_cache_for_trading.md` — how high-frequency trading bots avoid round-trip latency using signed allowlists and heartbeats.
- `bridge_design.md` — permissionless bridge for upward and downward record flow.
- `light_client_notes.md` — how spokes verify hub state without trusting a relayer.
- `portable_fingerprint.md` — chain-agnostic fingerprint format.
- `cross_chain_bot_prompt.md` — prompt for the cross-chain monitor bot.

## Principle
One protocol, every chain, no single point of control. Trading bots get speed through cached attestations; safety comes from fail-closed expiry.
