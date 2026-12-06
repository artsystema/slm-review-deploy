-- Per-layer summaries of the printer's own process log (oxygen, chamber
-- pressure and temperature, humidity, build plate temperature, env. flow
-- sensor), delivered by the sync agent independently of layer bundles.
-- `last_row_epoch` decides which of two deliveries of one layer is newer.
CREATE TABLE chamber_layers (
    monitor_instance_id CHAR(36) NOT NULL,
    session_local_id BIGINT UNSIGNED NOT NULL,
    layer_index INT UNSIGNED NOT NULL,
    log_name VARCHAR(255) NOT NULL,
    complete TINYINT(1) NOT NULL,
    row_count INT UNSIGNED NOT NULL,
    first_row_at VARCHAR(64) NULL,
    last_row_at VARCHAR(64) NULL,
    last_row_epoch DOUBLE NULL,
    channels_json TEXT NOT NULL,
    received_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (monitor_instance_id, session_local_id, layer_index),
    KEY idx_chamber_layers_received (monitor_instance_id, session_local_id, received_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
