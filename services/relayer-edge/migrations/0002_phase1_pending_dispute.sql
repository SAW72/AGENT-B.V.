-- Phase 1 pending-dispute cap on Base Sepolia.
-- Recovery and hostile transfer share one row per (bot_id, epoch_index).
-- Hard rule: recovery and hostile transfer share one pending dispute cap per bot per epoch, no arbitrator discretion on a second window.
-- There is no arbitrator column and no override path.
-- Epoch length bounds match config/phase1-binding.base-sepolia.json.

CREATE TABLE IF NOT EXISTS phase1_pending_dispute_windows (
  bot_id TEXT NOT NULL CHECK (length(bot_id) = 66 AND bot_id GLOB '0x*'),
  epoch_index INTEGER NOT NULL CHECK (epoch_index >= 0),
  epoch_length_seconds INTEGER NOT NULL CHECK (
    epoch_length_seconds >= 86400 AND epoch_length_seconds <= 2592000
  ),
  kind TEXT NOT NULL CHECK (kind IN ('recovery', 'hostile-transfer')),
  opened_at INTEGER NOT NULL CHECK (opened_at >= 0),
  chain_id INTEGER NOT NULL CHECK (chain_id = 84532),
  PRIMARY KEY (bot_id, epoch_index)
);

CREATE TRIGGER IF NOT EXISTS phase1_pending_dispute_windows_no_update
BEFORE UPDATE ON phase1_pending_dispute_windows
BEGIN
  SELECT RAISE(ABORT, 'phase1_pending_dispute_windows is append-only');
END;

CREATE TRIGGER IF NOT EXISTS phase1_pending_dispute_windows_no_delete
BEFORE DELETE ON phase1_pending_dispute_windows
BEGIN
  SELECT RAISE(ABORT, 'phase1_pending_dispute_windows is append-only');
END;
