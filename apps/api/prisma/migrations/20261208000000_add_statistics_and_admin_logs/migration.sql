BEGIN;

CREATE TYPE "AiOperation" AS ENUM ('query_embedding', 'document_embedding', 'chat_completion');
CREATE TYPE "AiLogStatus" AS ENUM ('success', 'failed', 'cancelled');
CREATE TYPE "AuditAction" AS ENUM ('enable_user', 'disable_user');
CREATE TYPE "AuditResult" AS ENUM ('success', 'no_change');

CREATE TABLE "ai_logs" (
  "id" UUID PRIMARY KEY,
  "user_id" UUID NOT NULL,
  "request_id" UUID NOT NULL,
  "task_id" UUID,
  "message_id" UUID,
  "model" VARCHAR(160) NOT NULL,
  "operation" "AiOperation" NOT NULL,
  "duration_ms" INTEGER NOT NULL,
  "input_tokens" INTEGER,
  "output_tokens" INTEGER,
  "total_tokens" INTEGER,
  "status" "AiLogStatus" NOT NULL,
  "error_code" VARCHAR(64),
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_logs_usage_check"
    CHECK ("duration_ms" >= 0 AND "input_tokens" >= 0 AND "output_tokens" >= 0 AND "total_tokens" >= 0
      AND num_nonnulls("task_id", "message_id") <= 1),
  CONSTRAINT "ai_logs_error_check" CHECK (("status" = 'success') = ("error_code" IS NULL)),
  CONSTRAINT "ai_logs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "ai_logs_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "async_tasks" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "ai_logs_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "audit_logs" (
  "id" UUID PRIMARY KEY,
  "actor_id" UUID NOT NULL,
  "action" "AuditAction" NOT NULL,
  "target_type" VARCHAR(32) NOT NULL,
  "target_id" UUID NOT NULL,
  "result" "AuditResult" NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "audit_logs_target_type_check" CHECK ("target_type" = 'user'),
  CONSTRAINT "audit_logs_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ai_logs_request_id_key" ON "ai_logs" ("request_id");
CREATE INDEX "ai_logs_user_time_idx" ON "ai_logs" ("user_id", "created_at" DESC);
CREATE INDEX "ai_logs_task_id_idx" ON "ai_logs" ("task_id");
CREATE INDEX "ai_logs_message_id_idx" ON "ai_logs" ("message_id");
CREATE INDEX "audit_logs_time_idx" ON "audit_logs" ("created_at" DESC, "id" DESC);
CREATE INDEX "audit_logs_actor_time_idx" ON "audit_logs" ("actor_id", "created_at" DESC, "id" DESC);

CREATE INDEX "users_admin_list_idx" ON "users" ("created_at" DESC, "id" DESC);
CREATE INDEX "documents_owner_activity_idx" ON "documents" ("owner_id", "created_at");
CREATE INDEX "messages_activity_idx" ON "messages" ("conversation_id", "role", "created_at");
CREATE INDEX "async_tasks_admin_list_idx" ON "async_tasks" ("status", "updated_at" DESC, "id" DESC);

COMMIT;
