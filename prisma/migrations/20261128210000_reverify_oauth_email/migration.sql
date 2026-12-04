-- Earlier sign-ins could mark an address verified without proving ownership of that address.
UPDATE "users"
SET "email_verified" = FALSE
WHERE "email_verified" AND EXISTS (
  SELECT 1 FROM "oauth_accounts" WHERE "oauth_accounts"."user_id" = "users"."id"
);
