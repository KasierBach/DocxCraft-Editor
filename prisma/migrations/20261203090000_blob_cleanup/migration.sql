CREATE TABLE "blob_cleanup" (
    "key" TEXT PRIMARY KEY,
    "prefix" BOOLEAN NOT NULL DEFAULT FALSE,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "blob_cleanup_next_attempt_at_key_idx" ON "blob_cleanup" ("next_attempt_at", "key");

-- Enqueue inside the metadata transaction, including DELETE cascades from users.
CREATE FUNCTION queue_deleted_document_blobs() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO "blob_cleanup" ("key", "prefix") VALUES ('documents/' || OLD."id", TRUE)
    ON CONFLICT ("key") DO NOTHING;
    RETURN OLD;
END;
$$;

CREATE TRIGGER queue_deleted_document_blobs AFTER DELETE ON "documents"
FOR EACH ROW EXECUTE FUNCTION queue_deleted_document_blobs();
