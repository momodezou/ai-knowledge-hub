BEGIN;

CREATE TYPE "MessageRole" AS ENUM ('user', 'assistant');
CREATE TYPE "MessageStatus" AS ENUM ('generating', 'completed', 'failed', 'cancelled');

CREATE TABLE "conversations" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "knowledge_base_id" UUID NOT NULL,
    "title" VARCHAR(100) NOT NULL DEFAULT '新对话',
    "auto_title" BOOLEAN NOT NULL DEFAULT true,
    "deleted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "conversations_title_check" CHECK (btrim("title") <> '')
);

CREATE TABLE "messages" (
    "id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "role" "MessageRole" NOT NULL,
    "content" TEXT,
    "status" "MessageStatus" NOT NULL,
    "client_message_id" UUID,
    "reply_to_message_id" UUID,
    "reply_to_role" "MessageRole",
    "generation_deadline_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "error_code" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "messages_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "messages_role_check" CHECK (
        ("role" = 'user' AND "status" = 'completed' AND "client_message_id" IS NOT NULL
            AND "reply_to_message_id" IS NULL AND "reply_to_role" IS NULL
            AND "generation_deadline_at" IS NULL AND char_length("content") <= 500)
        OR ("role" = 'assistant' AND "client_message_id" IS NULL AND "reply_to_message_id" IS NOT NULL
            AND "reply_to_role" IS NOT DISTINCT FROM 'user'::"MessageRole"
            AND "generation_deadline_at" IS NOT NULL AND "generation_deadline_at" > "created_at")
    ),
    CONSTRAINT "messages_state_check" CHECK (
        ("status" = 'generating' AND "content" IS NULL AND "finished_at" IS NULL AND "error_code" IS NULL)
        OR ("status" = 'completed' AND "content" IS NOT NULL AND btrim("content") <> ''
            AND "finished_at" IS NOT NULL AND "error_code" IS NULL)
        OR ("status" IN ('failed', 'cancelled') AND "content" IS NULL
            AND "finished_at" IS NOT NULL AND "error_code" IS NOT NULL AND btrim("error_code") <> '')
    )
);

CREATE TABLE "message_citations" (
    "id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "message_role" "MessageRole" NOT NULL DEFAULT 'assistant',
    "message_status" "MessageStatus" NOT NULL DEFAULT 'completed',
    "source_number" INTEGER NOT NULL,
    "chunk_id" UUID,
    "source_document_id" UUID NOT NULL,
    "source_content_version" INTEGER NOT NULL,
    "source_title" VARCHAR(200) NOT NULL,
    "page_number" INTEGER,
    "position" INTEGER NOT NULL,
    CONSTRAINT "message_citations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "message_citations_assistant_check" CHECK ("message_role" = 'assistant' AND "message_status" = 'completed'),
    CONSTRAINT "message_citations_source_check" CHECK (
        "source_number" > 0 AND "source_content_version" > 0 AND "position" >= 0 AND "page_number" > 0
    )
);

CREATE INDEX "conversations_list_idx" ON "conversations"("owner_id", "knowledge_base_id", "deleted_at", "updated_at" DESC, "id" DESC);
CREATE UNIQUE INDEX "messages_conversation_id_id_role_key" ON "messages"("conversation_id", "id", "role");
CREATE UNIQUE INDEX "messages_id_role_status_key" ON "messages"("id", "role", "status");
CREATE INDEX "messages_history_idx" ON "messages"("conversation_id", "created_at" DESC, "id" DESC);
CREATE UNIQUE INDEX "messages_client_id_user_key" ON "messages"("conversation_id", "client_message_id") WHERE "role" = 'user';
CREATE UNIQUE INDEX "messages_one_assistant_per_question_key" ON "messages"("reply_to_message_id") WHERE "role" = 'assistant';
CREATE UNIQUE INDEX "messages_one_generating_per_conversation_key" ON "messages"("conversation_id") WHERE "status" = 'generating';
CREATE UNIQUE INDEX "message_citations_message_id_source_number_key" ON "message_citations"("message_id", "source_number");
CREATE INDEX "message_citations_chunk_id_idx" ON "message_citations"("chunk_id");

ALTER TABLE "conversations" ADD CONSTRAINT "conversations_knowledge_base_id_owner_id_fkey"
    FOREIGN KEY ("knowledge_base_id", "owner_id") REFERENCES "knowledge_bases"("id", "owner_id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_fkey"
    FOREIGN KEY ("conversation_id") REFERENCES "conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_reply_to_message_id_reply_to_role_fkey"
    FOREIGN KEY ("conversation_id", "reply_to_message_id", "reply_to_role") REFERENCES "messages"("conversation_id", "id", "role") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "message_citations" ADD CONSTRAINT "message_citations_message_id_message_role_message_status_fkey"
    FOREIGN KEY ("message_id", "message_role", "message_status") REFERENCES "messages"("id", "role", "status") ON DELETE CASCADE ON UPDATE NO ACTION;
ALTER TABLE "message_citations" ADD CONSTRAINT "message_citations_chunk_id_fkey"
    FOREIGN KEY ("chunk_id") REFERENCES "document_chunks"("id") ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
