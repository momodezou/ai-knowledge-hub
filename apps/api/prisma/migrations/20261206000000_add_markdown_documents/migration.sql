BEGIN;

-- CreateEnum
CREATE TYPE "DocumentSourceType" AS ENUM ('upload', 'markdown_editor');

-- CreateEnum
CREATE TYPE "DocumentStatus" AS ENUM ('pending_upload', 'queued', 'processing', 'ready', 'failed');

-- CreateEnum
CREATE TYPE "AsyncTaskType" AS ENUM ('parse_document', 'embed_document', 'reindex_document', 'summarize_document', 'cleanup_document');

-- CreateEnum
CREATE TYPE "AsyncTaskStatus" AS ENUM ('queued', 'running', 'succeeded', 'failed', 'superseded');

-- CreateEnum
CREATE TYPE "OutboxState" AS ENUM ('pending', 'dispatching', 'published', 'dead_letter');

-- CreateTable
CREATE TABLE "documents" (
    "id" UUID NOT NULL,
    "knowledge_base_id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "source_type" "DocumentSourceType" NOT NULL,
    "object_key" TEXT,
    "file_name" VARCHAR(200) NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "content_version" INTEGER NOT NULL,
    "indexed_version" INTEGER,
    "status" "DocumentStatus" NOT NULL,
    "error_code" TEXT,
    "deleted_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_markdown_versions" (
    "document_id" UUID NOT NULL,
    "content_version" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_markdown_versions_pkey" PRIMARY KEY ("document_id","content_version")
);

-- CreateTable
CREATE TABLE "async_tasks" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "type" "AsyncTaskType" NOT NULL,
    "resource_id" UUID NOT NULL,
    "resource_version" INTEGER NOT NULL,
    "status" "AsyncTaskStatus" NOT NULL DEFAULT 'queued',
    "run_token" UUID,
    "run_lease_expires_at" TIMESTAMPTZ(6),
    "error_code" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "async_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "event_type" "AsyncTaskType" NOT NULL,
    "document_id" UUID NOT NULL,
    "content_version" INTEGER NOT NULL,
    "state" "OutboxState" NOT NULL DEFAULT 'pending',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lease_token" UUID,
    "lease_expires_at" TIMESTAMPTZ(6),
    "published_at" TIMESTAMPTZ(6),
    "last_error_code" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "documents_object_key_key" ON "documents"("object_key");

-- CreateIndex
CREATE INDEX "documents_list_idx" ON "documents"("knowledge_base_id", "owner_id", "deleted_at", "updated_at" DESC, "id" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "documents_id_owner_id_key" ON "documents"("id", "owner_id");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_task_id_key" ON "outbox_events"("task_id");

-- CreateIndex
CREATE INDEX "outbox_events_state_next_attempt_at_idx" ON "outbox_events"("state", "next_attempt_at");

-- CreateIndex
CREATE INDEX "outbox_events_state_lease_expires_at_idx" ON "outbox_events"("state", "lease_expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "knowledge_bases_id_owner_id_key" ON "knowledge_bases"("id", "owner_id");

-- AddForeignKey
ALTER TABLE "documents" ADD CONSTRAINT "documents_knowledge_base_id_owner_id_fkey" FOREIGN KEY ("knowledge_base_id", "owner_id") REFERENCES "knowledge_bases"("id", "owner_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_markdown_versions" ADD CONSTRAINT "document_markdown_versions_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "async_tasks" ADD CONSTRAINT "async_tasks_resource_id_owner_id_fkey" FOREIGN KEY ("resource_id", "owner_id") REFERENCES "documents"("id", "owner_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "async_tasks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Prisma schema does not describe these check constraints or the in-flight partial index.
ALTER TABLE "documents"
    ADD CONSTRAINT "documents_size_bytes_check" CHECK ("size_bytes" >= 0),
    ADD CONSTRAINT "documents_content_version_check"
        CHECK ("content_version" >= 0 AND ("source_type" <> 'markdown_editor' OR "content_version" >= 1)),
    ADD CONSTRAINT "documents_indexed_version_check"
        CHECK ("indexed_version" IS NULL OR "indexed_version" BETWEEN 1 AND "content_version");

ALTER TABLE "document_markdown_versions"
    ADD CONSTRAINT "document_markdown_versions_content_version_check" CHECK ("content_version" >= 1);

CREATE UNIQUE INDEX "async_tasks_in_flight_document_index_key"
    ON "async_tasks" ("resource_id", "resource_version", "type")
    WHERE "type" IN ('embed_document', 'reindex_document') AND "status" IN ('queued', 'running');

COMMIT;
