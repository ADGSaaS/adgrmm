-- Keep console sessions in step with the identity provider (single sign-on).
-- Additive only: every new column has a default that leaves existing setups unchanged.

ALTER TABLE "sso_config"
  ADD COLUMN "session_sync_enabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "session_check_mins" INTEGER NOT NULL DEFAULT 15,
  ADD COLUMN "session_max_age_mins" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "session_outage_mins" INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN "end_session_redirect" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "sessions"
  ADD COLUMN "idp_backed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "end_reason" TEXT;

-- What is remembered about the provider side of a single sign-on session.
CREATE TABLE "sso_sessions" (
  "session_id" UUID NOT NULL,
  "organization_id" UUID NOT NULL,
  "issuer" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "sid" TEXT,
  "id_token_exp" TIMESTAMPTZ(6),
  "auth_time" TIMESTAMPTZ(6),
  "refresh_token" TEXT,
  "id_token_hint" TEXT,
  "token_expires_at" TIMESTAMPTZ(6),
  "token_ext_expires_at" TIMESTAMPTZ(6),
  "max_age_at" TIMESTAMPTZ(6),
  "last_checked_at" TIMESTAMPTZ(6),
  "next_check_at" TIMESTAMPTZ(6),
  "last_result" TEXT,
  "failures" INTEGER NOT NULL DEFAULT 0,
  "first_failure_at" TIMESTAMPTZ(6),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "sso_sessions_pkey" PRIMARY KEY ("session_id")
);
CREATE INDEX "sso_sessions_issuer_sid_idx" ON "sso_sessions"("issuer", "sid");
CREATE INDEX "sso_sessions_issuer_subject_idx" ON "sso_sessions"("issuer", "subject");
CREATE INDEX "sso_sessions_next_check_at_idx" ON "sso_sessions"("next_check_at");
ALTER TABLE "sso_sessions" ADD CONSTRAINT "sso_sessions_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- Back-channel logout tokens already used, so one cannot be replayed.
CREATE TABLE "sso_logout_jtis" (
  "issuer" TEXT NOT NULL,
  "jti" TEXT NOT NULL,
  "expires_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "sso_logout_jtis_pkey" PRIMARY KEY ("issuer", "jti")
);
CREATE INDEX "sso_logout_jtis_expires_at_idx" ON "sso_logout_jtis"("expires_at");
