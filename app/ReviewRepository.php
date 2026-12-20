<?php

declare(strict_types=1);

namespace SlmReview;

use PDO;
use PDOStatement;

final class ReviewRepository
{
    /** The shape `summary_version` marks a row as having been written in.
     *  3 adds dark-curve geometry/severity (migration 010); 4 adds the
     *  measured and planned layer scan times (migration 011); 5 adds the dark
     *  curve detector's analysed plate area (migration 013), the scale that
     *  turns a curve's pixel length into a share of the plate width. Rows at
     *  an older version are re-summarised from their manifest like
     *  unsummarised ones. */
    public const SUMMARY_VERSION = 5;

    /** Stale rows are re-read from their manifests this many at a time, and
     *  each chunk is written back before the next is read. A manifest is about
     *  20 KB, so a chunk holds about 5 MB. Reading them all at once held a
     *  whole build's manifests in one result: 91 MB for a 5,466-layer session,
     *  past PHP's memory limit, so the index failed with an empty 500 and,
     *  dying before the write-back, never got further on the next request. */
    public const SUMMARY_CHUNK = 250;

    public function __construct(private PDO $database)
    {
    }

    /** @return list<array<string, mixed>> */
    public function sessions(int $limit): array
    {
        try {
            return $this->sessionRows($limit, true);
        } catch (\PDOException $error) {
            if ($error->getCode() !== '42S02' || !str_contains($error->getMessage(), 'session_packs')) {
                throw $error;
            }
            // Keep viewing loose sessions during a code-first cPanel upgrade.
            // Storage mutations still require migration 015.
            error_log('SLM remote review storage disabled until migration 015 is imported');
            return $this->sessionRows($limit, false);
        }
    }

    private function sessionRows(int $limit, bool $withStorage): array
    {
        $fields = $withStorage ? 'sp.id AS pack_id, sp.state AS pack_state,
                    sp.total, sp.done, sp.removed, sp.bytes_written,' : '';
        $join = $withStorage ? 'LEFT JOIN session_packs AS sp
               ON sp.monitor_instance_id = grouped.monitor_instance_id
              AND sp.session_local_id = grouped.session_local_id' : '';
        $statement = $this->database->prepare(
            'SELECT grouped.monitor_instance_id, grouped.session_local_id,
                    latest.session_name,
                    CASE WHEN ended.ended_at IS NOT NULL THEN \'ended\' ELSE latest.session_state END AS session_state,
                    ended.ended_at, ' . $fields . '
                    grouped.first_captured_at, grouped.last_captured_at,
                    grouped.layer_count, grouped.latest_publication_id, grouped.completed_count
             FROM (
                 SELECT monitor_instance_id, session_local_id,
                        MIN(captured_at) AS first_captured_at,
                        MAX(captured_at) AS last_captured_at,
                        COUNT(*) AS layer_count,
                        MAX(id) AS latest_publication_id,
                        SUM(CASE WHEN analysis_status = \'completed\' THEN 1 ELSE 0 END) AS completed_count
                 FROM publications
                 WHERE status = \'committed\'
                 GROUP BY monitor_instance_id, session_local_id
             ) AS grouped
             INNER JOIN publications AS latest ON latest.id = grouped.latest_publication_id
             LEFT JOIN session_ends AS ended
               ON ended.monitor_instance_id = grouped.monitor_instance_id
              AND ended.session_local_id = grouped.session_local_id
             ' . $join . '
             ORDER BY grouped.last_captured_at DESC
             LIMIT :limit'
        );
        $statement->bindValue('limit', $limit, PDO::PARAM_INT);
        $statement->execute();
        if (!$withStorage) {
            return array_map(static fn ($row) => $row + ['storage_unavailable' => true], $statement->fetchAll());
        }
        return array_map(static function (array $row): array {
            $row['archive'] = $row['pack_id'] === null ? null : SessionArchive::progress([
                'id' => $row['pack_id'], 'state' => $row['pack_state'],
                'total' => $row['total'], 'done' => $row['done'],
                'removed' => $row['removed'], 'bytes_written' => $row['bytes_written'],
            ]);
            unset($row['pack_id'], $row['pack_state'], $row['total'], $row['done'], $row['removed'], $row['bytes_written']);
            return $row;
        }, $statement->fetchAll());
    }

    /** @return array{state: string, ended_at: string|null} */
    public function sessionState(string $monitorId, ?int $sessionId, bool $unassigned): array
    {
        if ($unassigned || $sessionId === null) {
            return ['state' => 'unassigned', 'ended_at' => null];
        }
        $statement = $this->database->prepare(
            'SELECT ended_at FROM session_ends
             WHERE monitor_instance_id = :monitor_id AND session_local_id = :session_id'
        );
        $statement->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);
        $endedAt = $statement->fetchColumn();
        if (is_string($endedAt)) {
            return ['state' => 'ended', 'ended_at' => $endedAt];
        }
        $statement = $this->database->prepare(
            'SELECT session_state FROM publications WHERE status = \'committed\'
             AND monitor_instance_id = :monitor_id AND session_local_id = :session_id
             ORDER BY id DESC LIMIT 1'
        );
        $statement->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);
        $state = $statement->fetchColumn();
        return ['state' => is_string($state) ? $state : 'unknown', 'ended_at' => null];
    }

    /**
     * One window of a session's layers, newest first in *build* order.
     *
     * Build order is (run_local_id, layer_index), not the auto-increment id.
     * The id is arrival order: a bundle whose first upload failed is retried by
     * the monitor's reconciler minutes later and lands after layers captured
     * well after it. Ordering the timeline by id put those layers at the end of
     * the strip, out of sequence with the build.
     *
     * @param array{run: int, layer: int, id: int}|null $before
     * @return list<array<string, mixed>>
     */
    public function layers(
        string $monitorId,
        ?int $sessionId,
        bool $unassigned,
        ?array $before,
        int $limit,
        string $basePath,
    ): array {
        $sql = $this->selectClause() . $this->scopeClause($unassigned);
        if ($before !== null) {
            $sql .= ' AND (p.run_local_id, p.layer_index, p.id) < (:before_run, :before_layer, :before_id)';
        }
        $sql .= ' ORDER BY p.run_local_id DESC, p.layer_index DESC, p.id DESC LIMIT :limit';
        $statement = $this->database->prepare($sql);
        $this->bindScope($statement, $monitorId, $sessionId, $unassigned);
        if ($before !== null) {
            $statement->bindValue('before_run', $before['run'], PDO::PARAM_INT);
            $statement->bindValue('before_layer', $before['layer'], PDO::PARAM_INT);
            $statement->bindValue('before_id', $before['id'], PDO::PARAM_INT);
        }
        $statement->bindValue('limit', $limit, PDO::PARAM_INT);
        $statement->execute();
        return $this->hydrate($statement->fetchAll(), $basePath);
    }

    /**
     * Layers that arrived after `sinceId`, for polling clients.
     *
     * This one *is* keyed on the auto-increment id, because arrival is exactly
     * the question being asked: a layer backfilled out of build order is still
     * news to a viewer that has not seen it. The client merges the result into
     * its own build-ordered list.
     *
     * @return list<array<string, mixed>>
     */
    public function layersSince(
        string $monitorId,
        ?int $sessionId,
        bool $unassigned,
        int $sinceId,
        int $limit,
        string $basePath,
    ): array {
        $sql = $this->selectClause() . $this->scopeClause($unassigned)
            . ' AND p.id > :since_id ORDER BY p.id ASC LIMIT :limit';
        $statement = $this->database->prepare($sql);
        $this->bindScope($statement, $monitorId, $sessionId, $unassigned);
        $statement->bindValue('since_id', $sinceId, PDO::PARAM_INT);
        $statement->bindValue('limit', $limit, PDO::PARAM_INT);
        $statement->execute();
        return $this->hydrate($statement->fetchAll(), $basePath);
    }

    /**
     * A whole session's timeline in one response.
     *
     * This carries only what the filmstrip, the severity strip, the defect
     * chart and the argon runway read. The per-layer detail -- the metrics, the
     * processor, the media, the reading ages -- stays behind the windowed
     * `layers` query and is asked for a screenful at a time.
     *
     * The point is not only the transfer. Paging meant the defect rate and the
     * argon runway were fitted over whatever the operator had loaded, so the
     * hours-remaining figure changed when they pressed a button. Over the whole
     * build those are properties of the build.
     *
     * Rows written before the summary columns existed are read out of the
     * manifest here, which is why this answers correctly on the first request
     * after the migration and merely gets cheaper afterwards.
     *
     * A session longer than the cap is cut at its *start*, not its end: the
     * newest layers are the ones a build in progress is being watched through,
     * and a timeline that dropped them would follow a layer hours behind the
     * machine. The caller is told it was cut.
     *
     * @return array{layers: list<array<string, mixed>>, truncated: bool}
     */
    public function sessionIndex(
        string $monitorId,
        ?int $sessionId,
        bool $unassigned,
        int $limit,
        string $basePath,
    ): array {
        $sql = 'SELECT p.id, p.run_local_id, p.run_mode, p.layer_index, p.captured_at, p.analysis_status,
                       p.severity, p.summary_version, p.deficit_area_frac, p.renewal_unrenewed_frac,
                       p.dark_curve_skeleton_pixels, p.dark_curve_span_px, p.dark_curve_severity,
                       p.dark_curve_roi_context_pixels, p.layer_scan_measured_s, p.layer_scan_planned_s,
                       p.argon_combined_value, p.argon_combined_state, p.argon_units, p.argon_channels_json,
                       p.preview_sha256
                FROM publications p
                WHERE p.status = \'committed\' AND p.monitor_instance_id = :monitor_id'
            . $this->scopeClause($unassigned)
            . ' ORDER BY p.run_local_id DESC, p.layer_index DESC, p.id DESC LIMIT :limit';
        $statement = $this->database->prepare($sql);
        $this->bindScope($statement, $monitorId, $sessionId, $unassigned);
        $statement->bindValue('limit', $limit + 1, PDO::PARAM_INT);
        $statement->execute();
        // Newest first so an over-long build loses its oldest layers, then back
        // into build order for the timeline the viewer draws.
        $records = $statement->fetchAll();
        $truncated = count($records) > $limit;
        if ($truncated) {
            array_pop($records);
        }
        $records = array_reverse($records);

        // Rows summarised in an older shape (or never) are re-read from their
        // manifests, a chunk at a time, and written back as they go.
        $stale = [];
        foreach ($records as $row) {
            if ($row['summary_version'] === null || (int) $row['summary_version'] < self::SUMMARY_VERSION) {
                $stale[] = (int) $row['id'];
            }
        }
        $refreshed = self::summariseInChunks(
            $stale,
            fn (array $ids): array => $this->manifestsById($ids),
            fn (array $summaries) => $this->rememberSummaries($summaries),
        );

        $layers = [];
        foreach ($records as $row) {
            $summary = $refreshed[(int) $row['id']] ?? self::summaryOfColumns($row);
            $layers[] = [
                'id' => (int) $row['id'],
                'run_local_id' => (int) $row['run_local_id'],
                // How the timestamps on this layer were made. See migration 005.
                'run_mode' => $row['run_mode'],
                'index' => (int) $row['layer_index'],
                'captured_at' => $row['captured_at'],
                'analysis' => [
                    'status' => $row['analysis_status'],
                    'severity' => $row['severity'],
                    'deficit_area_frac' => $summary['deficit_area_frac'],
                    'renewal_unrenewed_frac' => $summary['renewal_unrenewed_frac'],
                     'dark_curve' => [
                         'skeleton_pixels' => $summary['dark_curve_skeleton_pixels'],
                         'span_px' => $summary['dark_curve_span_px'],
                         'severity' => $summary['dark_curve_severity'],
                         // The plate area the detector looked at, in the same
                         // working pixels as the length: the viewer's scale
                         // for "share of the plate width". Null when unknown.
                         'roi_context_pixels' => $summary['dark_curve_roi_context_pixels'],
                     ],
                    // Seconds the printer spent exposing the layer: measured on
                    // a live watch, planned by the job file. Null is "not
                    // recorded", never zero; a planned 0 is a real plan.
                    'scan' => [
                        'measured_s' => $summary['layer_scan_measured_s'],
                        'planned_s' => $summary['layer_scan_planned_s'],
                    ],
                ],
                'argon_snapshot' => [
                    'channels' => $summary['channels'],
                    'combined' => [
                        'value' => $summary['combined_value'],
                        'state' => $summary['combined_state'],
                        'units' => $summary['units'],
                    ],
                ],
                'preview_url' => $summary['preview_sha256'] === null
                    ? null
                    : $basePath . '/api/v1/media/' . $summary['preview_sha256'],
            ];
        }
        return ['layers' => $layers, 'truncated' => $truncated];
    }

    /**
     * Summaries of stale rows, re-read from their manifests a chunk at a time.
     *
     * Only one chunk of manifests is held at once, and each chunk is passed
     * to `$remember` before the next is fetched, so a request that runs out
     * of time still leaves its finished chunks written and the next request
     * starts past them. An id `$fetch` does not return is left out; the
     * caller falls back to the row's stored columns for it.
     *
     * @param list<int> $ids
     * @param callable(list<int>): array<int, string> $fetch manifest JSON by id
     * @param callable(array<int, array<string, mixed>>): void $remember
     * @return array<int, array<string, mixed>> summaries by id
     */
    public static function summariseInChunks(
        array $ids,
        callable $fetch,
        callable $remember,
        int $chunk = self::SUMMARY_CHUNK,
    ): array {
        $summaries = [];
        foreach (array_chunk($ids, max(1, $chunk)) as $part) {
            $batch = [];
            foreach ($fetch($part) as $id => $manifest) {
                $batch[(int) $id] = self::summaryOfManifest($manifest);
            }
            $remember($batch);
            $summaries += $batch;
        }
        return $summaries;
    }

    /**
     * The stored manifests of these publications, by id.
     *
     * @param list<int> $ids
     * @return array<int, string>
     */
    private function manifestsById(array $ids): array
    {
        if ($ids === []) {
            return [];
        }
        $placeholders = implode(',', array_fill(0, count($ids), '?'));
        $statement = $this->database->prepare(
            "SELECT id, manifest_json FROM publications WHERE id IN ({$placeholders})"
        );
        $statement->execute(array_values($ids));
        $manifests = [];
        while (($row = $statement->fetch(PDO::FETCH_ASSOC)) !== false) {
            $manifests[(int) $row['id']] = (string) $row['manifest_json'];
        }
        $statement->closeCursor();
        return $manifests;
    }

    /**
     * Write summaries back so the next read does not decode manifests again.
     *
     * A failure here is deliberately swallowed: this is a cache being warmed
     * during a read, the response above is already correct without it, and a
     * database that will not take the update -- a runtime user without UPDATE,
     * a migration not yet imported -- must not turn a working reviewer into an
     * error page.
     *
     * @param array<int, array<string, mixed>> $summaries keyed by publication id
     */
    private function rememberSummaries(array $summaries): void
    {
        if ($summaries === []) {
            return;
        }
        $started = false;
        try {
            // One commit rather than one per row: the decode above is the work,
            // and a few thousand autocommitted updates over a network socket
            // would not be.
            $started = !$this->database->inTransaction() && $this->database->beginTransaction();
            $statement = $this->database->prepare(
                'UPDATE publications
                    SET summary_version = :version, deficit_area_frac = :deficit,
                        renewal_unrenewed_frac = :unrenewed,
                        dark_curve_skeleton_pixels = :curve_pixels,
                        dark_curve_span_px = :curve_span, dark_curve_severity = :curve_severity,
                        dark_curve_roi_context_pixels = :curve_area,
                        layer_scan_measured_s = :scan_measured, layer_scan_planned_s = :scan_planned,
                        argon_combined_value = :combined_value, argon_combined_state = :combined_state,
                        argon_units = :units, argon_channels_json = :channels, preview_sha256 = :preview
                  WHERE id = :id AND (summary_version IS NULL OR summary_version < :current)'
            );
            foreach ($summaries as $id => $summary) {
                $statement->execute([
                    'version' => self::SUMMARY_VERSION,
                    'current' => self::SUMMARY_VERSION,
                    'deficit' => $summary['deficit_area_frac'],
                    'unrenewed' => $summary['renewal_unrenewed_frac'],
                    'curve_pixels' => $summary['dark_curve_skeleton_pixels'],
                    'curve_span' => $summary['dark_curve_span_px'],
                    'curve_severity' => $summary['dark_curve_severity'],
                    'curve_area' => $summary['dark_curve_roi_context_pixels'],
                    'scan_measured' => $summary['layer_scan_measured_s'],
                    'scan_planned' => $summary['layer_scan_planned_s'],
                    'combined_value' => $summary['combined_value'],
                    'combined_state' => $summary['combined_state'],
                    'units' => $summary['units'],
                    'channels' => json_encode(array_map(
                        static fn (array $channel): array => [
                            $channel['channel'], $channel['value'], $channel['reading_status'],
                        ],
                        $summary['channels'],
                    ), JSON_THROW_ON_ERROR),
                    'preview' => $summary['preview_sha256'],
                    'id' => $id,
                ]);
            }
            if ($started) {
                $this->database->commit();
            }
        } catch (\PDOException) {
            // See the note above: the answer does not depend on this succeeding.
            if ($started && $this->database->inTransaction()) {
                $this->database->rollBack();
            }
        }
    }

    /**
     * The summary a stored manifest implies.
     *
     * A reading only becomes a value when the monitor called it `ok`; every
     * other status keeps its name and leaves the value null, so the chart draws
     * a gap rather than a zero and the sidebar can still say why.
     *
     * @return array<string, mixed>
     */
    public static function summaryOfManifest(string $manifestJson): array
    {
        try {
            $manifest = json_decode($manifestJson, true, 512, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            return self::emptySummary();
        }
        $analysis = is_array($manifest['analysis'] ?? null) ? $manifest['analysis'] : [];
        $snapshot = is_array($manifest['argon_snapshot'] ?? null) ? $manifest['argon_snapshot'] : [];
        $combined = is_array($snapshot['combined'] ?? null) ? $snapshot['combined'] : [];
        $units = null;
        $channels = [];
        foreach (is_array($snapshot['channels'] ?? null) ? $snapshot['channels'] : [] as $channel) {
            if (!is_array($channel)) {
                continue;
            }
            $status = is_string($channel['reading_status'] ?? null) ? $channel['reading_status'] : 'unknown';
            $value = $status === 'ok' && is_numeric($channel['value'] ?? null)
                ? (float) $channel['value']
                : null;
            $units ??= is_string($channel['units'] ?? null) ? $channel['units'] : null;
            $channels[] = [
                'channel' => (int) ($channel['channel'] ?? 0),
                'value' => $value,
                'reading_status' => $status,
            ];
        }
        $units ??= is_string($combined['units'] ?? null) ? $combined['units'] : null;
        $metrics = is_array($analysis['metrics'] ?? null) ? $analysis['metrics'] : [];
        return [
            'deficit_area_frac' => is_numeric($analysis['deficit_area_frac'] ?? null)
                ? (float) $analysis['deficit_area_frac']
                : null,
            // The renewal channel reports through the generic metrics dict. A
            // layer where it did not run has no key, and stays null.
            'renewal_unrenewed_frac' => is_numeric($metrics['renewal_before_after_unrenewed_frac'] ?? null)
                ? (float) $metrics['renewal_before_after_unrenewed_frac']
                : null,
            'dark_curve_skeleton_pixels' => is_numeric($metrics['dark_curve_skeleton_pixels'] ?? null)
                ? (float) $metrics['dark_curve_skeleton_pixels']
                : null,
            'dark_curve_span_px' => is_numeric($metrics['dark_curve_span_px'] ?? null)
                ? (float) $metrics['dark_curve_span_px']
                : null,
            'dark_curve_severity' => is_numeric($metrics['dark_curve_severity_reported'] ?? null)
                ? max(0, min(3, (int) round((float) $metrics['dark_curve_severity_reported'])))
                : null,
            // An area is a scale only when it is a positive, finite number;
            // anything else would turn a curve into a nonsense percentage.
            'dark_curve_roi_context_pixels' => self::positive($metrics['dark_curve_roi_context_pixels'] ?? null),
            'layer_scan_measured_s' => self::seconds($metrics['layer_scan_measured_seconds'] ?? null),
            'layer_scan_planned_s' => self::seconds($metrics['layer_scan_planned_seconds'] ?? null),
            'combined_value' => is_numeric($combined['value'] ?? null) ? (float) $combined['value'] : null,
            'combined_state' => is_string($combined['state'] ?? null) ? $combined['state'] : null,
            'units' => $units,
            'channels' => $channels,
            'preview_sha256' => self::previewSha(is_array($manifest['media'] ?? null) ? $manifest['media'] : []),
        ];
    }

    /** A finite number above zero, or null. */
    private static function positive(mixed $value): ?float
    {
        if (!is_numeric($value)) {
            return null;
        }
        $number = (float) $value;
        return is_finite($number) && $number > 0 ? $number : null;
    }

    /** A duration in seconds, or null for anything that is not a finite, non-negative number. */
    private static function seconds(mixed $value): ?float
    {
        if (!is_numeric($value)) {
            return null;
        }
        $seconds = (float) $value;
        return is_finite($seconds) && $seconds >= 0 ? $seconds : null;
    }

    /**
     * Which stored image a filmstrip chip should show.
     *
     * A published thumbnail wins outright -- it exists to be this. Otherwise the
     * order matches what the viewer would have picked for the chip anyway, so a
     * build published before thumbnails existed still has previews.
     *
     * @param list<mixed> $media
     */
    private static function previewSha(array $media): ?string
    {
        $byRole = [];
        foreach ($media as $item) {
            if (is_array($item) && is_string($item['role'] ?? null) && is_string($item['sha256'] ?? null)) {
                $byRole[$item['role']] = $item['sha256'];
            }
        }
        foreach (['thumbnail', 'diagnostic_overlay', 'key_view', 'raw_after', 'raw_before'] as $role) {
            if (isset($byRole[$role])) {
                return $byRole[$role];
            }
        }
        return null;
    }

    /**
     * @param array<string, mixed> $row
     * @return array<string, mixed>
     */
    private static function summaryOfColumns(array $row): array
    {
        $channels = [];
        if (is_string($row['argon_channels_json']) && $row['argon_channels_json'] !== '') {
            try {
                foreach (json_decode($row['argon_channels_json'], true, 8, JSON_THROW_ON_ERROR) as $channel) {
                    $channels[] = [
                        'channel' => (int) $channel[0],
                        'value' => $channel[1] === null ? null : (float) $channel[1],
                        'reading_status' => (string) $channel[2],
                    ];
                }
            } catch (\JsonException) {
                $channels = [];
            }
        }
        return [
            'deficit_area_frac' => $row['deficit_area_frac'] === null ? null : (float) $row['deficit_area_frac'],
            'renewal_unrenewed_frac' => $row['renewal_unrenewed_frac'] === null
                ? null
                : (float) $row['renewal_unrenewed_frac'],
            'dark_curve_skeleton_pixels' => $row['dark_curve_skeleton_pixels'] === null
                ? null
                : (float) $row['dark_curve_skeleton_pixels'],
            'dark_curve_span_px' => $row['dark_curve_span_px'] === null
                ? null
                : (float) $row['dark_curve_span_px'],
            'dark_curve_severity' => $row['dark_curve_severity'] === null
                ? null
                : (int) $row['dark_curve_severity'],
            'dark_curve_roi_context_pixels' => $row['dark_curve_roi_context_pixels'] === null
                ? null
                : (float) $row['dark_curve_roi_context_pixels'],
            'layer_scan_measured_s' => $row['layer_scan_measured_s'] === null
                ? null
                : (float) $row['layer_scan_measured_s'],
            'layer_scan_planned_s' => $row['layer_scan_planned_s'] === null
                ? null
                : (float) $row['layer_scan_planned_s'],
            'combined_value' => $row['argon_combined_value'] === null
                ? null
                : (float) $row['argon_combined_value'],
            'combined_state' => $row['argon_combined_state'],
            'units' => $row['argon_units'],
            'channels' => $channels,
            'preview_sha256' => $row['preview_sha256'],
        ];
    }

    /** @return array<string, mixed> */
    private static function emptySummary(): array
    {
        return [
            'deficit_area_frac' => null,
            'renewal_unrenewed_frac' => null,
            'dark_curve_skeleton_pixels' => null,
            'dark_curve_span_px' => null,
            'dark_curve_severity' => null,
            'dark_curve_roi_context_pixels' => null,
            'layer_scan_measured_s' => null,
            'layer_scan_planned_s' => null,
            'combined_value' => null,
            'combined_state' => null,
            'units' => null,
            'channels' => [],
            'preview_sha256' => null,
        ];
    }

    /**
     * Full detail for named layers, in build order.
     *
     * The timeline comes from the session index; this is what the viewer asks
     * for once it knows which layers it is actually going to show -- the
     * selected one and its neighbours -- so the metrics, the processor and the
     * media list are fetched a screenful at a time instead of for the build.
     *
     * @param list<int> $ids
     * @return list<array<string, mixed>>
     */
    public function layersByIds(
        string $monitorId,
        ?int $sessionId,
        bool $unassigned,
        array $ids,
        string $basePath,
    ): array {
        if ($ids === []) {
            return [];
        }
        // The scope clause is bound by name, and PDO refuses a statement that
        // mixes named and positional placeholders, so the list is named too.
        $names = [];
        foreach (array_keys(array_values($ids)) as $position) {
            $names[] = ":layer_id{$position}";
        }
        $sql = $this->selectClause() . $this->scopeClause($unassigned)
            . ' AND p.id IN (' . implode(',', $names) . ')'
            . ' ORDER BY p.run_local_id ASC, p.layer_index ASC, p.id ASC';
        $statement = $this->database->prepare($sql);
        $this->bindScope($statement, $monitorId, $sessionId, $unassigned);
        foreach (array_values($ids) as $position => $id) {
            $statement->bindValue("layer_id{$position}", $id, PDO::PARAM_INT);
        }
        $statement->execute();
        return $this->hydrate($statement->fetchAll(), $basePath);
    }

    /** Highest committed publication id in a session, or null when it is empty. */
    public function latestPublicationId(string $monitorId, ?int $sessionId, bool $unassigned): ?int
    {
        $sql = 'SELECT MAX(p.id) AS latest FROM publications p
                WHERE p.status = \'committed\' AND p.monitor_instance_id = :monitor_id'
            . $this->scopeClause($unassigned);
        $statement = $this->database->prepare($sql);
        $this->bindScope($statement, $monitorId, $sessionId, $unassigned);
        $statement->execute();
        $value = $statement->fetchColumn();
        return $value === false || $value === null ? null : (int) $value;
    }

    private function selectClause(): string
    {
        return 'SELECT p.id, p.run_local_id, p.run_mode, p.layer_index, p.captured_at, p.analysis_status, p.severity,
                       p.analysis_state, p.key_view_state, p.monitor_software_version, p.manifest_json
                FROM publications p
                WHERE p.status = \'committed\' AND p.monitor_instance_id = :monitor_id';
    }

    /**
     * What the printer's job descriptor said the build in view will be.
     *
     * This service holds layers, not builds: it learns a layer exists when the
     * bundle lands, and until now had no idea whether the 2,150 it was holding
     * were most of a build or a tenth of one. The monitor publishes the job's
     * layer total with every bundle, so the newest run that carries one is the
     * build's own account of itself.
     *
     * Read from the newest run rather than aggregated across the session: a
     * build restarted into a fresh folder becomes a new run under the same job,
     * and it is that run's descriptor that describes what is on the plate now.
     * Rows published before the monitor sent this have NULL and are skipped, so
     * one upgraded run supplies the total for a session that began without one.
     *
     * Returns null when no run in scope has a total, which is the signal to
     * show the count-only presentation rather than a bar with no denominator.
     *
     * @return array<string, mixed>|null
     */
    public function buildFacts(string $monitorId, ?int $sessionId, bool $unassigned): ?array
    {
        $sql = 'SELECT p.run_local_id, p.layer_index, p.run_mode, p.manifest_json,
                       p.job_layers_total, p.job_name, p.job_material,
                       p.job_layer_thickness_mm
                FROM publications p
                WHERE p.status = \'committed\' AND p.monitor_instance_id = :monitor_id
                  AND p.job_layers_total IS NOT NULL'
            . $this->scopeClause($unassigned)
            . ' ORDER BY p.run_local_id DESC, p.id DESC LIMIT 1';
        $statement = $this->database->prepare($sql);
        $this->bindScope($statement, $monitorId, $sessionId, $unassigned);
        $statement->execute();
        $row = $statement->fetch();
        if ($row === false) {
            return null;
        }
        $manifest = json_decode((string) $row['manifest_json'], true);
        $metrics = is_array($manifest) ? ($manifest['analysis']['metrics'] ?? null) : null;
        $seconds = is_array($metrics) ? ($metrics['job_eta_remaining_seconds'] ?? null) : null;
        $sampleLayers = is_array($metrics) ? ($metrics['job_eta_sample_layers'] ?? null) : null;
        // The manifest's generic numeric metrics field accepts older and newer
        // monitors without a database migration. Refuse a malformed or
        // implausibly large ETA instead of rendering it as a date promise.
        $hasEta = $row['run_mode'] === 'watch'
            && (is_int($seconds) || is_float($seconds)) && is_finite((float) $seconds)
            && $seconds > 0 && $seconds <= 366 * 86400
            && (is_int($sampleLayers) || is_float($sampleLayers)) && $sampleLayers >= 10;
        return [
            'run_local_id' => (int) $row['run_local_id'],
            'layers_total' => (int) $row['job_layers_total'],
            'name' => $row['job_name'],
            'material' => $row['job_material'],
            'layer_thickness_mm' => $row['job_layer_thickness_mm'] === null
                ? null
                : (float) $row['job_layer_thickness_mm'],
            'eta_remaining_seconds' => $hasEta ? (float) $seconds : null,
            'eta_layer_index' => $hasEta ? (int) $row['layer_index'] : null,
            'eta_captured_at' => $hasEta ? ($manifest['layer']['captured_at'] ?? null) : null,
        ];
    }

    private function scopeClause(bool $unassigned): string
    {
        return $unassigned ? ' AND p.session_local_id IS NULL' : ' AND p.session_local_id = :session_id';
    }

    private function bindScope(
        PDOStatement $statement,
        string $monitorId,
        ?int $sessionId,
        bool $unassigned,
    ): void {
        $statement->bindValue('monitor_id', $monitorId);
        if (!$unassigned) {
            $statement->bindValue('session_id', $sessionId, PDO::PARAM_INT);
        }
    }

    /**
     * @param list<array<string, mixed>> $records
     * @return list<array<string, mixed>>
     */
    private function hydrate(array $records, string $basePath): array
    {
        $rows = [];
        foreach ($records as $row) {
            $manifest = json_decode($row['manifest_json'], true, 512, JSON_THROW_ON_ERROR);
            $media = [];
            $mediaByRole = [];
            foreach ($manifest['media'] as $item) {
                $entry = [
                    'role' => $item['role'],
                    'stage' => $item['stage'],
                    'url' => $basePath . '/api/v1/media/' . $item['sha256'],
                    'width' => $item['width'],
                    'height' => $item['height'],
                ];
                $media[] = $entry;
                $mediaByRole[$item['role']] = $entry;
            }
            $keyView = $mediaByRole['diagnostic_overlay']
                ?? $mediaByRole['key_view']
                ?? $mediaByRole['raw_after']
                ?? $mediaByRole['raw_before']
                ?? null;
            // Named the same way the session index names it, so a layer that
            // arrives live through the poll gets the same filmstrip chip as one
            // read from the index rather than the full evidence frame.
            $previewSha = self::previewSha($manifest['media']);
            $rows[] = [
                'id' => (int) $row['id'],
                'run_local_id' => (int) $row['run_local_id'],
                'run_mode' => $row['run_mode'],
                'index' => (int) $row['layer_index'],
                'captured_at' => $row['captured_at'],
                'analysis' => $manifest['analysis'],
                'run' => $manifest['run'],
                'argon_snapshot' => $manifest['argon_snapshot'],
                'key_view_state' => $row['key_view_state'],
                'key_view_url' => $keyView['url'] ?? null,
                'preview_url' => $previewSha === null
                    ? null
                    : $basePath . '/api/v1/media/' . $previewSha,
                // Which build published this layer. Null for rows written
                // before the column existed and whose manifest could not be
                // parsed by the backfill.
                'monitor_software_version' => $row['monitor_software_version'] ?? null,
                'media' => $media,
            ];
        }
        return $rows;
    }

    /** @return array{path: string, media_type: string, size: int}|null */
    public function media(string $sha256): ?array
    {
        $statement = $this->database->prepare(
            'SELECT mo.storage_path, mo.media_type, mo.size_bytes
             FROM media_objects mo
             INNER JOIN publication_media pm ON pm.media_sha256 = mo.sha256
             INNER JOIN publications p ON p.id = pm.publication_id
             WHERE mo.sha256 = :sha256 AND p.status = \'committed\'
             LIMIT 1'
        );
        $statement->execute(['sha256' => $sha256]);
        $row = $statement->fetch();
        if ($row === false) {
            return null;
        }
        return [
            'path' => $row['storage_path'],
            'media_type' => $row['media_type'],
            'size' => (int) $row['size_bytes'],
        ];
    }
}
