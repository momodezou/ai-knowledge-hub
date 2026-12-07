BEGIN;

CREATE TABLE "document_chunks" (
    "id" UUID NOT NULL,
    "document_id" UUID NOT NULL,
    "content_version" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "page_number" INTEGER,
    "token_count" INTEGER,
    "embedding" vector(1024) NOT NULL,
    "embedding_model" TEXT NOT NULL,

    CONSTRAINT "document_chunks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "document_chunks_position_check" CHECK ("position" >= 0),
    CONSTRAINT "document_chunks_page_number_check" CHECK ("page_number" > 0),
    CONSTRAINT "document_chunks_token_count_check" CHECK ("token_count" >= 0)
);

CREATE UNIQUE INDEX "document_chunks_document_id_content_version_position_key" ON "document_chunks"("document_id", "content_version", "position");

ALTER TABLE "document_chunks" ADD CONSTRAINT "document_chunks_document_id_content_version_fkey" FOREIGN KEY ("document_id", "content_version") REFERENCES "document_markdown_versions"("document_id", "content_version") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
