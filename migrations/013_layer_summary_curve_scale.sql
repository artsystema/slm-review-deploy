-- Persist the dark-curve detector's analysed plate area beside the curve length.
--
-- The viewer plots a curve's centerline length as a share of the plate width:
-- length / sqrt(area), both in the detector's working pixels. The area is the
-- commissioned bed less its margins, so this is an approximate share; camera
-- perspective makes it read up to about ten percent high or low across the
-- plate.
--
-- Import this before deploying the code that writes the column: ingest records
-- the summary as each layer commits, and fails (the monitor retries) while the
-- column is missing.
--
-- Older rows are not bulk-updated here. ReviewRepository summary version 5
-- re-reads their immutable manifests in bounded batches and fills this field as
-- sessions are opened. Layers whose manifest has no such metric stay NULL, and
-- the viewer draws no curve share for them rather than a guessed one.
ALTER TABLE publications
    ADD COLUMN dark_curve_roi_context_pixels DOUBLE NULL AFTER dark_curve_severity;
