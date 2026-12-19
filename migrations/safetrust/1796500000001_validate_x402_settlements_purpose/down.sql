-- A constraint cannot be "un-validated". The check stays installed and
-- enforced for new rows; dropping it is the down step of the previous
-- migration.
SELECT 1;
