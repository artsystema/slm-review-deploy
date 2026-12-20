<?php

declare(strict_types=1);

namespace SlmReview;

use PDO;
use PDOStatement;

/**
 * One seekable media file per ended session. Batches are driven by the
 * browser so cPanel need not keep a worker or a long PHP request alive.
 * The locked MySQL row is the checkpoint, including the valid byte prefix.
 */
final class SessionArchive
{
    private const BATCH_FILES = 100;
    private const BATCH_BYTES = 4194304;

    public function __construct(private PDO $db, private MediaStore $store)
    {
    }

    private function query(string $sql, array $args): PDOStatement
    {
        $statement = $this->db->prepare($sql);
        $statement->execute($args);
        return $statement;
    }

    public static function progress(array $row): array
    {
        return [
            'id' => $row['id'],
            'state' => $row['state'],
            'total' => (int) $row['total'],
            'done' => (int) $row['done'],
            'removed' => (int) $row['removed'],
            'bytes' => (int) $row['bytes_written'],
        ];
    }

    public function start(mixed $body): array
    {
        [$monitor, $session, $name, $count] = SessionDeletionRepository::validate($body);
        if (PHP_INT_SIZE < 8 || !function_exists('fsync')) {
            throw new HttpError(503, 'session storage requires 64-bit PHP with fsync enabled');
        }
        $scope = [$monitor, $session];
        $this->db->beginTransaction();
        try {
            $rows = $this->query(
                'SELECT session_name, status FROM publications WHERE monitor_instance_id=? AND session_local_id=?
                 ORDER BY id DESC FOR UPDATE', $scope
            )->fetchAll();
            if (count($rows) !== $count || $rows[0]['session_name'] !== $name
                || array_filter($rows, static fn ($row) => $row['status'] !== 'committed')) {
                throw new HttpError(409, 'session changed or has pending uploads; refresh before archiving');
            }
            $end = $this->query(
                'SELECT ended_at FROM session_ends WHERE monitor_instance_id=? AND session_local_id=? FOR UPDATE', $scope
            )->fetchColumn();
            if (!$end) {
                throw new HttpError(409, 'only ended sessions can be archived');
            }
            $existing = $this->query(
                'SELECT * FROM session_packs WHERE monitor_instance_id=? AND session_local_id=? FOR UPDATE', $scope
            )->fetch();
            if ($existing) {
                $this->db->commit();
                return self::progress($existing);
            }
            $id = bin2hex(random_bytes(16));
            $this->query(
                "INSERT INTO session_packs (id, monitor_instance_id, session_local_id, state) VALUES (?,?,?,'copying')",
                [$id, ...$scope]
            );
            // One entry per distinct content hash, even when layers reuse a frame.
            // A missing object must abort the snapshot, never silently disappear.
            $this->query(
                "INSERT INTO session_pack_items (pack_id, object_key, size_bytes)
                 SELECT DISTINCT ?, CONCAT('m',pm.media_sha256), COALESCE(mo.size_bytes,0)
                 FROM publications p JOIN publication_media pm ON pm.publication_id=p.id
                 LEFT JOIN media_objects mo ON mo.sha256=pm.media_sha256
                 WHERE p.monitor_instance_id=? AND p.session_local_id=?",
                [$id, ...$scope]
            );
            $this->query(
                "INSERT INTO session_pack_items (pack_id, object_key, size_bytes)
                 SELECT ?, CONCAT('g',sg.geometry_sha256), COALESCE(g.size_bytes,0)
                 FROM session_geometry sg LEFT JOIN geometry_objects g ON g.sha256=sg.geometry_sha256
                 WHERE sg.monitor_instance_id=? AND sg.session_local_id=?",
                [$id, ...$scope]
            );
            $summary = $this->query(
                'SELECT COUNT(*) AS total, MIN(size_bytes) AS smallest, SUM(size_bytes) AS bytes
                 FROM session_pack_items WHERE pack_id=?', [$id]
            )->fetch();
            if (!(int) $summary['smallest']) {
                throw new HttpError(409, 'session has missing media or no files to archive');
            }
            $free = @disk_free_space(dirname($this->store->packPath($id)));
            if ($free !== false && $free < (int) $summary['bytes']) {
                throw new HttpError(507, 'insufficient temporary space for the session');
            }
            $this->query('UPDATE session_packs SET total=? WHERE id=?', [$summary['total'], $id]);
            $row = $this->query('SELECT * FROM session_packs WHERE id=?', [$id])->fetch();
            $this->db->commit();
            return self::progress($row);
        } catch (\Throwable $error) {
            $this->db->rollBack();
            throw $error;
        }
    }

    public function step(string $id, string $action): array
    {
        $path = $this->store->packPath($id);
        $this->db->beginTransaction();
        try {
            $row = $this->query('SELECT * FROM session_packs WHERE id=? FOR UPDATE', [$id])->fetch();
            if (!$row) {
                throw new HttpError(404, 'archive operation not found; refresh the session list');
            }
            if ($action === 'cancel' && $row['state'] === 'copying') {
                return $this->retire($row, $path);
            }
            if ($action === 'restore' && in_array($row['state'], ['ready', 'cleaning'], true)) {
                $row['state'] = 'restoring';
                $row['done'] = 0;
                $row['cursor_key'] = '';
            } elseif ($action !== 'resume') {
                throw new HttpError(409, 'archive state changed; refresh the session list');
            }
            if ($row['state'] !== 'ready') {
                $this->batch($row, $path);
                if ($row['done'] === (int) $row['total']) {
                    if ($row['state'] === 'restoring') {
                        return $this->retire($row, $path);
                    }
                    if ($row['state'] === 'copying') {
                        $row['state'] = 'cleaning';
                        $row['cursor_key'] = '';
                        $row['done'] = 0;
                    } else {
                        $row['state'] = 'ready';
                    }
                }
                $this->query(
                    'UPDATE session_packs SET state=?, cursor_key=?, done=?, removed=?, bytes_written=? WHERE id=?',
                    [$row['state'], $row['cursor_key'], $row['done'], $row['removed'], $row['bytes_written'], $id]
                );
            }
            $this->db->commit();
            return self::progress($row);
        } catch (\Throwable $error) {
            if ($this->db->inTransaction()) {
                $this->db->rollBack();
            }
            error_log("SLM archive {$id} {$action} failed: " . $error->getMessage());
            if ($error instanceof \RuntimeException && !$error instanceof HttpError && !$error instanceof \PDOException) {
                throw new HttpError(503, 'session storage verification failed; check disk quota and permissions');
            }
            throw $error;
        }
    }

    private function retire(array $row, string $path): array
    {
        // Only reached before any removal or after all loose objects verify.
        $this->query('DELETE FROM session_packs WHERE id=?', [$row['id']]);
        $this->db->commit();
        if (is_file($path) && !@unlink($path)) {
            throw new HttpError(500, "loose files retained; remove unused pack {$row['id']} manually");
        }
        return ['state' => 'loose'];
    }

    private function batch(array &$row, string $path): void
    {
        $items = $this->query(
            'SELECT * FROM session_pack_items WHERE pack_id=? AND object_key>? ORDER BY object_key LIMIT '
            . self::BATCH_FILES, [$row['id'], $row['cursor_key']]
        )->fetchAll();
        if (!$items) {
            throw new HttpError(409, 'session media index is incomplete');
        }
        $copy = $row['state'] === 'copying';
        $file = @fopen($path, $copy && !(int) $row['bytes_written'] ? 'c+b' : ($copy ? 'r+b' : 'rb'));
        if (!$file) {
            throw new HttpError(503, 'session storage file cannot be opened');
        }
        try {
            $offset = (int) $row['bytes_written'];
            $size = fstat($file)['size'];
            if ($size < $offset || (!$copy && $size !== $offset)) {
                throw new HttpError(409, 'session storage size mismatch');
            }
            // Discard an uncommitted tail after an interrupted write.
            if ($copy && (!ftruncate($file, $offset) || fseek($file, $offset) !== 0)) {
                throw new HttpError(507, 'cannot resume session file');
            }
            $processed = 0;
            $written = [];
            foreach ($items as $item) {
                $key = $item['object_key'];
                $length = (int) $item['size_bytes'];
                if ($processed && $processed + $length > self::BATCH_BYTES) {
                    break;
                }
                if ($copy) {
                    $bytes = self::looseBytes($this->store, $key, $length);
                    if (fwrite($file, $bytes) !== $length) {
                        throw new HttpError(507, 'session write failed; check disk quota');
                    }
                    $item['byte_offset'] = $offset;
                    $written[] = $item;
                    $offset += $length;
                } else {
                    $bytes = self::read($file, $item);
                    if ($row['state'] === 'cleaning') {
                        $this->releaseExclusive($row, $key);
                    } elseif ($row['state'] === 'restoring') {
                        $hash = substr($key, 1);
                        $key[0] === 'm' ? $this->store->storeJpeg($hash, $bytes) : $this->store->storeGeometry($hash, $bytes);
                    } else {
                        throw new HttpError(409, 'unknown session storage state');
                    }
                }
                unset($bytes);
                $processed += $length;
                $row['cursor_key'] = $key;
                $row['done']++;
            }
            if ($copy) {
                if (!fsync($file)) {
                    throw new HttpError(507, 'cannot flush session file');
                }
                $update = $this->db->prepare('UPDATE session_pack_items SET byte_offset=? WHERE pack_id=? AND object_key=?');
                foreach ($written as $item) {
                    self::read($file, $item);
                    $update->execute([$item['byte_offset'], $row['id'], $item['object_key']]);
                }
                $row['bytes_written'] = $offset;
            }
        } finally {
            fclose($file);
        }
    }

    private function releaseExclusive(array &$row, string $key): void
    {
        if ($key[0] === 'g') {
            $this->query('SELECT sha256 FROM geometry_objects WHERE sha256=? FOR UPDATE', [substr($key, 1)]);
        }
        // Include staged, unassigned and other monitors' links. Lock against
        // a concurrent new reference until this batch commits.
        $references = $this->query($key[0] === 'm'
            ? 'SELECT p.monitor_instance_id, p.session_local_id FROM publication_media pm
               JOIN publications p ON p.id=pm.publication_id WHERE pm.media_sha256=? FOR UPDATE'
            : 'SELECT monitor_instance_id, session_local_id FROM session_geometry WHERE geometry_sha256=? FOR UPDATE',
            [substr($key, 1)]
        )->fetchAll();
        if (!$references) {
            return;
        }
        foreach ($references as $reference) {
            if ($reference['monitor_instance_id'] !== $row['monitor_instance_id']
                || (int) $reference['session_local_id'] !== (int) $row['session_local_id']) {
                return;
            }
        }
        $source = $this->store->objectPath($key);
        if (is_file($source) && !@unlink($source)) {
            throw new HttpError(503, 'cannot remove a verified loose file; check permissions and resume');
        }
        $row['removed']++;
    }

    public static function looseBytes(MediaStore $store, string $key, int $length): string
    {
        $bytes = @file_get_contents($store->objectPath($key), false, null, 0, $length + 1);
        return self::verified($bytes, $key, $length);
    }

    public static function read($file, array $item): string
    {
        if ($item['byte_offset'] === null || fseek($file, (int) $item['byte_offset']) !== 0) {
            throw new HttpError(409, 'session storage offset is unavailable');
        }
        $length = (int) $item['size_bytes'];
        return self::verified(stream_get_contents($file, $length), $item['object_key'], $length);
    }

    private static function verified(string|false $bytes, string $key, int $length): string
    {
        if ($bytes === false || strlen($bytes) !== $length || !hash_equals(substr($key, 1), hash('sha256', $bytes))) {
            throw new HttpError(409, "missing or damaged session object {$key}");
        }
        return $bytes;
    }

    public function packedBytes(string $kind, string $hash): ?string
    {
        $item = $this->query(
            "SELECT i.* FROM session_pack_items i JOIN session_packs s ON s.id=i.pack_id
             WHERE i.object_key=? AND s.state IN ('cleaning','ready','restoring') LIMIT 1",
            [($kind === 'media' ? 'm' : 'g') . $hash]
        )->fetch();
        if (!$item) {
            return null;
        }
        $file = @fopen($this->store->packPath($item['pack_id']), 'rb');
        if (!$file) {
            throw new HttpError(503, 'session storage file is missing');
        }
        try {
            return self::read($file, $item);
        } finally {
            fclose($file);
        }
    }
}
