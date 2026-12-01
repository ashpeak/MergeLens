-- Encrypted API keys only. No migrations or defaults populate plaintext credentials.
CREATE TABLE "byok_credentials" (
  "id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "label" TEXT NOT NULL,
  "provider" TEXT NOT NULL DEFAULT 'openai_compatible',
  "base_url" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "encrypted_api_key" TEXT NOT NULL,
  "key_iv" TEXT NOT NULL,
  "key_tag" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "byok_credentials_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "byok_credentials_id_user_id_key" ON "byok_credentials"("id", "user_id");
CREATE INDEX "byok_credentials_user_id_idx" ON "byok_credentials"("user_id");

ALTER TABLE "byok_credentials" ADD CONSTRAINT "byok_credentials_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "repository_byok_selections" (
  "user_id" UUID NOT NULL,
  "repository_id" UUID NOT NULL,
  "credential_id" UUID NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "repository_byok_selections_pkey" PRIMARY KEY ("user_id", "repository_id")
);

CREATE INDEX "repository_byok_selections_credential_id_user_id_idx"
  ON "repository_byok_selections"("credential_id", "user_id");

ALTER TABLE "repository_byok_selections" ADD CONSTRAINT "repository_byok_selections_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "repository_byok_selections" ADD CONSTRAINT "repository_byok_selections_repository_id_fkey"
  FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "repository_byok_selections" ADD CONSTRAINT "repository_byok_selections_credential_id_user_id_fkey"
  FOREIGN KEY ("credential_id", "user_id") REFERENCES "byok_credentials"("id", "user_id")
  ON DELETE CASCADE ON UPDATE CASCADE;
