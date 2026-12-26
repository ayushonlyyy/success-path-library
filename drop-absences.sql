-- Deploy ke BAAD chalayein. Pehle backup:
--   npx wrangler d1 export library-db --remote --output=backup.sql
-- Phir: npx wrangler d1 execute library-db --remote --file=drop-absences.sql
DROP TABLE IF EXISTS absences;
