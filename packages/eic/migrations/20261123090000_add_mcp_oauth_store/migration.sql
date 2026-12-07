-- Additive, server-only OAuth store. Credentials are stored as hashes.
CREATE TABLE "McpRecord" (
    "id" SERIAL NOT NULL,
    "key" TEXT NOT NULL DEFAULT '',
    "kind" TEXT NOT NULL DEFAULT '',
    "payload" JSONB,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    CONSTRAINT "McpRecord_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "McpRecord_key_key" ON "McpRecord"("key");
CREATE INDEX "McpRecord_kind_idx" ON "McpRecord"("kind");
CREATE INDEX "McpRecord_expiresAt_idx" ON "McpRecord"("expiresAt");
