<?php

declare(strict_types=1);

namespace SlmReview;

use PDO;

/** Stream a current export without writing a second copy of the session on the host. */
final class SessionExport
{
    public function __construct(private PDO $db, private MediaStore $store)
    {
    }

    public function write(string $id, $output): void
    {
        $path = $this->store->packPath($id);
        $query = $this->db->prepare(
            "SELECT sp.monitor_instance_id, sp.session_local_id, se.ended_at, sp.bytes_written
             FROM session_packs sp JOIN session_ends se ON se.monitor_instance_id=sp.monitor_instance_id
                 AND se.session_local_id=sp.session_local_id WHERE sp.id=? AND sp.state='ready'"
        );
        $query->execute([$id]);
        $session = $query->fetch();
        $query->closeCursor();
        if (!$session) {
            throw new HttpError(409, 'session is not archived');
        }
        $file = @fopen($path, 'rb');
        if (!$file) {
            throw new HttpError(503, 'session media storage is missing');
        }
        if (fstat($file)['size'] !== (int) $session['bytes_written']) {
            fclose($file);
            throw new HttpError(503, 'session media storage is missing or incomplete');
        }
        $scope = [$session['monitor_instance_id'], $session['session_local_id']];
        $zip = new SessionZipStream($output);
        // Stream even the manifests one row at a time. A buffered SELECT of
        // all the JSON for a large build can exceed the hosting memory limit.
        $mysql = $this->db->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql';
        if ($mysql) {
            $this->db->setAttribute(PDO::MYSQL_ATTR_USE_BUFFERED_QUERY, false);
        }
        try {
            $this->db->beginTransaction();
            $publications = $this->db->prepare(
                "SELECT id,session_name,manifest_json,manifest_sha256 FROM publications
                 WHERE monitor_instance_id=? AND session_local_id=? AND status='committed' ORDER BY id DESC"
            );
            $publications->execute($scope);
            $first = true;
            while ($row = $publications->fetch()) {
                if ($first) {
                    $zip->json('session.json', [
                        'format' => 'slm-review-export/1', 'monitor_instance_id' => $scope[0],
                        'session_local_id' => $scope[1], 'session_name' => $row['session_name'],
                        'ended_at' => $session['ended_at'],
                    ]);
                    $first = false;
                }
                if (!hash_equals($row['manifest_sha256'], hash('sha256', $row['manifest_json']))) {
                    throw new HttpError(409, 'stored manifest failed verification');
                }
                $zip->add("manifests/{$row['id']}.json", $row['manifest_json']);
            }
            if ($first) {
                throw new HttpError(409, 'session no longer has published layers');
            }
            $reviews = $this->db->prepare(
                "SELECT r.id,r.publication_id,r.decision,r.note,r.reviewer,r.expected_review_id,r.created_at
                 FROM layer_reviews r JOIN publications p ON p.id=r.publication_id
                 WHERE p.monitor_instance_id=? AND p.session_local_id=? AND p.status='committed' ORDER BY r.id"
            );
            $reviews->execute($scope);
            while ($row = $reviews->fetch()) {
                $zip->json("reviews/{$row['id']}.json", $row);
            }
            $chamber = $this->db->prepare('SELECT * FROM chamber_layers WHERE monitor_instance_id=? AND session_local_id=?');
            $chamber->execute($scope);
            while ($row = $chamber->fetch()) {
                $row['channels'] = json_decode($row['channels_json'], true, 512, JSON_THROW_ON_ERROR);
                unset($row['channels_json']);
                $zip->json("chamber/{$row['layer_index']}.json", $row);
            }
            $geometry = $this->db->prepare('SELECT * FROM session_geometry WHERE monitor_instance_id=? AND session_local_id=?');
            $geometry->execute($scope);
            if ($row = $geometry->fetch()) {
                $zip->json('geometry.json', $row);
            }
            $geometry->closeCursor();

            // Include late publications as well as the original packed set.
            // Spool just the small index before sending the media so the
            // download holds neither a database transaction nor a SQL cursor.
            $index = fopen('php://temp/maxmemory:2097152', 'w+b');
            $objects = $this->db->prepare(
                "SELECT o.object_key, o.size_bytes, i.byte_offset FROM (
                    SELECT DISTINCT CONCAT('m',pm.media_sha256) AS object_key, mo.size_bytes
                    FROM publication_media pm JOIN publications p ON pm.publication_id=p.id
                    LEFT JOIN media_objects mo ON mo.sha256=pm.media_sha256
                    WHERE p.monitor_instance_id=? AND p.session_local_id=? AND p.status='committed'
                    UNION ALL
                    SELECT CONCAT('g',sg.geometry_sha256), g.size_bytes
                    FROM session_geometry sg LEFT JOIN geometry_objects g ON g.sha256=sg.geometry_sha256
                    WHERE sg.monitor_instance_id=? AND sg.session_local_id=?
                 ) o LEFT JOIN session_pack_items i ON i.pack_id=? AND i.object_key=o.object_key
                 ORDER BY i.byte_offset"
            );
            $objects->execute([...$scope, ...$scope, $id]);
            while ($item = $objects->fetch()) {
                SessionZipStream::put($index, json_encode($item, JSON_THROW_ON_ERROR) . "\n");
            }
            $this->db->commit();
            rewind($index);
            while (($line = fgets($index)) !== false) {
                $item = json_decode($line, true, 512, JSON_THROW_ON_ERROR);
                $key = $item['object_key'];
                $bytes = $item['byte_offset'] === null
                    ? SessionArchive::looseBytes($this->store, $key, (int) $item['size_bytes'])
                    : SessionArchive::read($file, $item);
                $hash = substr($key, 1);
                $zip->add($key[0] === 'm' ? "media/{$hash}.jpg" : "geometry/{$hash}.slmg.gz", $bytes);
                unset($bytes);
            }
            fclose($index);
            $zip->finish();
        } finally {
            fclose($file);
            // An unbuffered cursor must be released before rollback on MySQL.
            unset($publications, $reviews, $chamber, $geometry, $objects);
            if ($this->db->inTransaction()) {
                $this->db->rollBack();
            }
            if ($mysql) {
                $this->db->setAttribute(PDO::MYSQL_ATTR_USE_BUFFERED_QUERY, true);
            }
        }
    }
}

/**
 * STORE-only output for small, already bounded objects, with ZIP64 offsets
 * and counts (PKWARE APPNOTE 6.3.11 §§4.3, 4.5). No input ZIPs or extraction.
 * The central directory spills to temporary storage after 2 MiB.
 */
final class SessionZipStream
{
    private $directory;
    private int $offset = 0;
    private int $count = 0;

    public function __construct(private $output)
    {
        $this->directory = fopen('php://temp/maxmemory:2097152', 'w+b');
    }

    public static function put($stream, string $data): void
    {
        if (fwrite($stream, $data) !== strlen($data)) {
            throw new HttpError(507, 'incomplete session export write');
        }
    }

    public function json(string $name, array $value): void
    {
        $this->add($name, json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE));
    }

    public function add(string $name, string $bytes): void
    {
        if (!preg_match('#^[a-z]+(?:/[0-9a-f]+)?\.(?:json|jpg|slmg\.gz)$#D', $name)) {
            throw new HttpError(409, 'invalid export entry name');
        }
        $size = strlen($bytes);
        $wide = $this->offset >= 0xffffffff;
        $extra = $wide ? pack('vvP', 1, 8, $this->offset) : '';
        $fields = pack('vvvvvVVVv', $wide ? 45 : 20, 0, 0, 0, 33, crc32($bytes), $size, $size, strlen($name));
        $header = "PK\x03\x04" . $fields . pack('v', 0) . $name;
        self::put($this->output, $header);
        self::put($this->output, $bytes);
        self::put($this->directory, "PK\x01\x02" . pack('v', 45) . $fields
            . pack('vvvvVV', strlen($extra), 0, 0, 0, 0, min($this->offset, 0xffffffff)) . $name . $extra);
        $this->offset += strlen($header) + $size;
        $this->count++;
    }

    public function finish(): void
    {
        $size = ftell($this->directory);
        rewind($this->directory);
        if (stream_copy_to_stream($this->directory, $this->output) !== $size) {
            throw new HttpError(507, 'incomplete ZIP directory');
        }
        fclose($this->directory);
        if ($this->count >= 65535 || $this->offset >= 0xffffffff || $size >= 0xffffffff) {
            self::put($this->output, "PK\x06\x06" . pack('PvvVVPPPP', 44, 45, 45, 0, 0,
                $this->count, $this->count, $size, $this->offset));
            self::put($this->output, "PK\x06\x07" . pack('VPV', 0, $this->offset + $size, 1));
        }
        $count = min(65535, $this->count);
        self::put($this->output, "PK\x05\x06" . pack('vvvvVVv', 0, 0, $count, $count,
            min($size, 0xffffffff), min($this->offset, 0xffffffff), 0));
    }
}
