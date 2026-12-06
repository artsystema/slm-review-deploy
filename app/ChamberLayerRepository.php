<?php

declare(strict_types=1);

namespace SlmReview;

use DateTimeImmutable;
use PDO;

/**
 * Per-layer summaries of the printer's own process log, as the monitor sends them.
 *
 * One row per (monitor, session, printer layer). The monitor re-sends a layer
 * while the printer is still on it and once more when it completes; the row
 * with the later last log row wins, so a late retry of an older summary cannot
 * overwrite a newer one. Channel statistics are stored as the monitor computed
 * them (min, max, mean, count per channel) and are never filled in: a channel
 * the log left empty stays null.
 */
final class ChamberLayerRepository
{
    public const MAX_LAYERS_PER_REQUEST = 500;
    private const MAX_CHANNELS = 32;
    private const UUID = '/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/D';
    private const STAMP = '/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/D';
    private const LAYER_FIELDS = [
        'session_local_id', 'log_name', 'layer_index', 'complete', 'row_count',
        'first_row_at', 'last_row_at', 'channels',
    ];

    public function __construct(private PDO $database)
    {
    }

    /** @param mixed $body */
    public function record(mixed $body): int
    {
        [$monitorId, $layers] = self::validate($body);
        // Newer-wins on the last log row. The epoch is compared before it is
        // overwritten, so it is assigned last.
        $statement = $this->database->prepare(
            'INSERT INTO chamber_layers (
                monitor_instance_id, session_local_id, layer_index, log_name, complete,
                row_count, first_row_at, last_row_at, last_row_epoch, channels_json
             ) VALUES (
                :monitor_id, :session_id, :layer_index, :log_name, :complete,
                :row_count, :first_row_at, :last_row_at, :last_row_epoch, :channels
             )
             ON DUPLICATE KEY UPDATE
                log_name = IF(last_row_epoch IS NULL OR VALUES(last_row_epoch) >= last_row_epoch, VALUES(log_name), log_name),
                complete = IF(last_row_epoch IS NULL OR VALUES(last_row_epoch) >= last_row_epoch, VALUES(complete), complete),
                row_count = IF(last_row_epoch IS NULL OR VALUES(last_row_epoch) >= last_row_epoch, VALUES(row_count), row_count),
                first_row_at = IF(last_row_epoch IS NULL OR VALUES(last_row_epoch) >= last_row_epoch, VALUES(first_row_at), first_row_at),
                last_row_at = IF(last_row_epoch IS NULL OR VALUES(last_row_epoch) >= last_row_epoch, VALUES(last_row_at), last_row_at),
                channels_json = IF(last_row_epoch IS NULL OR VALUES(last_row_epoch) >= last_row_epoch, VALUES(channels_json), channels_json),
                received_at = IF(last_row_epoch IS NULL OR VALUES(last_row_epoch) >= last_row_epoch, CURRENT_TIMESTAMP(6), received_at),
                last_row_epoch = IF(last_row_epoch IS NULL OR VALUES(last_row_epoch) >= last_row_epoch, VALUES(last_row_epoch), last_row_epoch)'
        );
        $this->database->beginTransaction();
        try {
            foreach ($layers as $layer) {
                $statement->execute([
                    'monitor_id' => $monitorId,
                    'session_id' => $layer['session_local_id'],
                    'layer_index' => $layer['layer_index'],
                    'log_name' => $layer['log_name'],
                    'complete' => $layer['complete'] ? 1 : 0,
                    'row_count' => $layer['row_count'],
                    'first_row_at' => $layer['first_row_at'],
                    'last_row_at' => $layer['last_row_at'],
                    'last_row_epoch' => $layer['last_row_epoch'],
                    'channels' => json_encode($layer['channels'], JSON_THROW_ON_ERROR | JSON_PRESERVE_ZERO_FRACTION),
                ]);
            }
            $this->database->commit();
        } catch (\Throwable $exception) {
            $this->database->rollBack();
            throw $exception;
        }
        return count($layers);
    }

    /**
     * Summaries for one session, optionally only those stored after `since`.
     *
     * @return array{layers: list<array<string, mixed>>, cursor: ?string}
     */
    public function forSession(string $monitorId, int $sessionId, ?string $since): array
    {
        $sql = 'SELECT layer_index, log_name, complete, row_count, first_row_at, last_row_at,
                       channels_json, received_at
                FROM chamber_layers
                WHERE monitor_instance_id = :monitor_id AND session_local_id = :session_id';
        $parameters = ['monitor_id' => $monitorId, 'session_id' => $sessionId];
        if ($since !== null) {
            $sql .= ' AND received_at > :since';
            $parameters['since'] = $since;
        }
        $statement = $this->database->prepare($sql . ' ORDER BY layer_index');
        $statement->execute($parameters);
        $layers = [];
        $cursor = $since;
        foreach ($statement->fetchAll(PDO::FETCH_ASSOC) as $row) {
            $channels = json_decode((string) $row['channels_json'], true);
            $layers[] = [
                'layer_index' => (int) $row['layer_index'],
                'log_name' => $row['log_name'],
                'complete' => (bool) $row['complete'],
                'row_count' => (int) $row['row_count'],
                'first_row_at' => $row['first_row_at'],
                'last_row_at' => $row['last_row_at'],
                'channels' => is_array($channels) ? $channels : [],
            ];
            if ($cursor === null || strcmp((string) $row['received_at'], $cursor) > 0) {
                $cursor = (string) $row['received_at'];
            }
        }
        return ['layers' => $layers, 'cursor' => $cursor];
    }

    /**
     * @param mixed $body
     * @return array{string, list<array<string, mixed>>}
     */
    public static function validate(mixed $body): array
    {
        if (!is_array($body) || count($body) !== 2
            || !array_key_exists('monitor_instance_id', $body)
            || !array_key_exists('layers', $body)) {
            throw new HttpError(422, 'chamber layer body has invalid fields');
        }
        $monitorId = $body['monitor_instance_id'];
        if (!is_string($monitorId) || preg_match(self::UUID, $monitorId) !== 1) {
            throw new HttpError(422, 'monitor_instance_id is invalid');
        }
        $layers = $body['layers'];
        if (!is_array($layers) || !array_is_list($layers) || $layers === []
            || count($layers) > self::MAX_LAYERS_PER_REQUEST) {
            throw new HttpError(422, 'layers must be a non-empty list of at most 500');
        }
        $valid = [];
        foreach ($layers as $layer) {
            $valid[] = self::validateLayer($layer);
        }
        return [$monitorId, $valid];
    }

    /** @return array<string, mixed> */
    private static function validateLayer(mixed $layer): array
    {
        if (!is_array($layer) || array_is_list($layer)) {
            throw new HttpError(422, 'chamber layer must be an object');
        }
        $keys = array_keys($layer);
        sort($keys);
        $expected = self::LAYER_FIELDS;
        sort($expected);
        if ($keys !== $expected) {
            throw new HttpError(422, 'chamber layer has invalid fields');
        }
        if (!is_int($layer['session_local_id']) || $layer['session_local_id'] <= 0
            || !is_int($layer['layer_index']) || $layer['layer_index'] < 0 || $layer['layer_index'] > 4294967295
            || !is_int($layer['row_count']) || $layer['row_count'] < 0
            || !is_bool($layer['complete'])
            || !is_string($layer['log_name']) || $layer['log_name'] === '' || strlen($layer['log_name']) > 255
            || preg_match('/[\x00-\x1f\x7f]/', $layer['log_name']) === 1) {
            throw new HttpError(422, 'chamber layer identity is invalid');
        }
        $epoch = null;
        foreach (['first_row_at', 'last_row_at'] as $field) {
            $value = $layer[$field];
            if ($value === null) {
                continue;
            }
            if (!is_string($value) || strlen($value) > 64 || preg_match(self::STAMP, $value) !== 1) {
                throw new HttpError(422, "chamber layer {$field} is invalid");
            }
            try {
                $parsed = new DateTimeImmutable($value);
            } catch (\Exception) {
                throw new HttpError(422, "chamber layer {$field} is invalid");
            }
            if ($field === 'last_row_at') {
                $epoch = (float) $parsed->format('U.u');
            }
        }
        $channels = $layer['channels'];
        if (!is_array($channels) || ($channels !== [] && array_is_list($channels))
            || count($channels) > self::MAX_CHANNELS) {
            throw new HttpError(422, 'chamber layer channels are invalid');
        }
        foreach ($channels as $key => $stats) {
            if (!is_string($key) || preg_match('/^[a-z0-9_]{1,64}$/D', $key) !== 1) {
                throw new HttpError(422, 'chamber channel key is invalid');
            }
            if ($stats === null) {
                continue;
            }
            if (!is_array($stats) || count($stats) !== 4
                || !array_key_exists('min', $stats) || !array_key_exists('max', $stats)
                || !array_key_exists('mean', $stats) || !array_key_exists('n', $stats)
                || !is_int($stats['n']) || $stats['n'] < 0) {
                throw new HttpError(422, "chamber channel {$key} is malformed");
            }
            foreach (['min', 'max', 'mean'] as $name) {
                if ((!is_int($stats[$name]) && !is_float($stats[$name])) || !is_finite((float) $stats[$name])) {
                    throw new HttpError(422, "chamber channel {$key} has an invalid {$name}");
                }
            }
            if ($stats['min'] > $stats['max']) {
                throw new HttpError(422, "chamber channel {$key} has min above max");
            }
        }
        return [...$layer, 'last_row_epoch' => $epoch];
    }
}
