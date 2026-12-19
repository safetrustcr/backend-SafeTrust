CREATE TABLE IF NOT EXISTS safetrust.agent_wallet_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  user_id text NOT NULL REFERENCES safetrust.users(id) ON DELETE CASCADE,
  wallet_address text NOT NULL,
  label text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);

CREATE UNIQUE INDEX IF NOT EXISTS agent_wallet_links_active_address
  ON safetrust.agent_wallet_links (wallet_address)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS agent_wallet_links_user
  ON safetrust.agent_wallet_links (tenant_id, user_id, status);
