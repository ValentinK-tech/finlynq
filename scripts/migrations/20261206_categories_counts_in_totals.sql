-- Household contributions (2026-12-06): a per-category flag that leaves a
-- category out of household-wide income and expense totals while its
-- transactions stay in each account's own figures.
--
-- A personal account pays a contribution to the shared account: the personal
-- side is an expense in a "counts_in_totals = false" category, and the shared
-- side is income in another. Per-account analysis sees both; household totals
-- see neither, so the money is not counted twice. Default true = every
-- existing category keeps counting. Additive and idempotent.

ALTER TABLE categories
  ADD COLUMN IF NOT EXISTS counts_in_totals boolean NOT NULL DEFAULT true;
