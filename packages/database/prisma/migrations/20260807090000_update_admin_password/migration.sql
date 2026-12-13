-- Data migration: update the demo admin account's password to meet the FE's
-- min-6-character login validation (previous demo password 'admin' was only
-- 5 chars, so it could never actually be submitted through the login form).
-- No-op if the account doesn't exist yet.

UPDATE "users" SET "passwordHash" = 'ded7f9ea800e37489e94b915876d214b:660a01eabfae71f0b60ff3c47b1de2007ec575419045c1d43e1aea50e75ffc7dcca8eaca5343b09290e7463c70e1cf7678f29016892a4ca5070bc13789c1bfa9'
WHERE "email" = 'admin@greencommunity.id';
