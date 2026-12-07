-- Part geometry for the reviewer's 3D build preview (slm-geometry/1, gzip),
-- read by the monitor from the printer's job folder and delivered once per
-- session by the sync agent. Objects are content-addressed and shared; a
-- session points at the one for its job. `created_at` is the monitor's time
-- for the link, so a late retry of an older link cannot replace a newer one.
-- Import this before deploying the code that uses it.
CREATE TABLE geometry_objects (
    sha256 CHAR(64) NOT NULL,
    storage_path VARCHAR(255) NOT NULL,
    size_bytes BIGINT UNSIGNED NOT NULL,
    header_json MEDIUMTEXT NOT NULL,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (sha256)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE session_geometry (
    monitor_instance_id CHAR(36) NOT NULL,
    session_local_id BIGINT UNSIGNED NOT NULL,
    geometry_sha256 CHAR(64) NOT NULL,
    job_name VARCHAR(191) NOT NULL,
    job_id VARCHAR(64) NOT NULL,
    created_at VARCHAR(64) NOT NULL,
    created_epoch DOUBLE NOT NULL,
    received_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (monitor_instance_id, session_local_id),
    KEY idx_session_geometry_object (geometry_sha256),
    CONSTRAINT fk_session_geometry_object FOREIGN KEY (geometry_sha256)
        REFERENCES geometry_objects (sha256)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
