-- Intentionally a no-op. uuid-ossp, postgis and btree_gist are shared by the
-- whole database (the safetrust migrations and the PostGIS system tables use
-- them too), so rolling back this tenant's first migration must not drop them.
SELECT 1;
