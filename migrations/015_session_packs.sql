-- Active, seekable media storage for ended sessions. MySQL keeps serving
-- the original publications, metrics, chamber readings and operator history.
CREATE TABLE session_packs (
    id CHAR(32) CHARACTER SET ascii NOT NULL,
    monitor_instance_id CHAR(36) NOT NULL,
    session_local_id BIGINT UNSIGNED NOT NULL,
    state VARCHAR(16) NOT NULL,
    total INT UNSIGNED NOT NULL DEFAULT 0,
    done INT UNSIGNED NOT NULL DEFAULT 0,
    removed INT UNSIGNED NOT NULL DEFAULT 0,
    bytes_written BIGINT UNSIGNED NOT NULL DEFAULT 0,
    cursor_key VARCHAR(65) NOT NULL DEFAULT '',
    PRIMARY KEY (id),
    UNIQUE (monitor_instance_id, session_local_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE session_pack_items (
    pack_id CHAR(32) CHARACTER SET ascii NOT NULL,
    object_key CHAR(65) NOT NULL,
    size_bytes BIGINT UNSIGNED NOT NULL,
    byte_offset BIGINT UNSIGNED NULL,
    PRIMARY KEY (pack_id, object_key),
    KEY idx_pack_lookup (object_key),
    CONSTRAINT fk_pack_items FOREIGN KEY (pack_id) REFERENCES session_packs (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
