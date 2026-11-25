-- Persist the per-layer scan times needed by the whole-session time chart.
--
-- Import this before deploying the code that writes these columns: ingest
-- records the summary as each layer commits, and fails (the monitor retries)
-- while the columns are missing.
--
-- Older rows are not bulk-updated here. ReviewRepository summary version 4
-- re-reads their immutable manifests in bounded batches and fills these fields
-- as sessions are opened. Layers published before the monitor measured scan
-- times stay NULL ("not recorded"), never zero.
ALTER TABLE publications
    ADD COLUMN layer_scan_measured_s DOUBLE NULL AFTER dark_curve_severity,
    ADD COLUMN layer_scan_planned_s DOUBLE NULL AFTER layer_scan_measured_s;
