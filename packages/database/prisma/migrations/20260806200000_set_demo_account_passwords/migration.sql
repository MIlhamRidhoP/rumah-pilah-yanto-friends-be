-- Data migration: set fixed demo passwords for the core seed accounts
-- (used for demoing local/staging login: password == role name).
-- No-op if a given email doesn't exist yet.

UPDATE "users" SET "passwordHash" = '1647359dc6fb4f0d0b4047764bf297aa:b9107b8cdcd5bc6261158457c1609d8c2e2ca50ce03b0318f5a838d015f4f5cd406786ac49d2f40d519cb62c78e7cb447615093a8d83ecc0432107155f815138'
WHERE "email" = 'petugas@tpsmelati.id';

UPDATE "users" SET "passwordHash" = '64d52b2d1cee57d71345133721fd285a:9c61f04a3fc405a581b6675cc3825b4457840d0bd4dde8ce0cecfd3d267fbbb8781195c1962124cf46828d13ac03a3267383df8009eac171ed3e025b944f9154'
WHERE "email" = 'agus.s@gmail.com';

UPDATE "users" SET "passwordHash" = 'ee1099f21595b4fc8f70a989ffba3895:2f58270c50c679706d16b1671a4c4f5093b2010459f0dcdd0a9bf9837200795737b89bd5a13625a64db4564600732ecc2ddd6447e42d69ba859609e458d8f2a8'
WHERE "email" = 'komunitas@tpsmelati.id';

UPDATE "users" SET "passwordHash" = '7a4dc4fc1feb9a8002c0d50201934aa9:37d1ac654152253ae7f84b0bd8a41965e10be6d1bdce05dc1d444be0231606a3c279751c7ce12553a781f90b9fb76189380d42838f590e61c5c3fb544809c61c'
WHERE "email" = 'admin@greencommunity.id';
