<?php

declare(strict_types=1);

namespace SlmReview;

use DateTimeImmutable;
use PDO;

/**
 * Part geometry for the reviewer's 3D build preview.
 *
 * The monitor reads the job's part meshes from the printer, simplifies them
 * into one `slm-geometry/1` file (gzip) and the sync agent delivers it: first
 * a link for the session, and when the site does not have that file yet, the
 * file itself, then the link again. Files are content-addressed and shared
 * between sessions of the same job. Every upload is inflated once, in chunks,
 * to prove it is complete and well formed before it is kept: the browser
 * reads it straight into GPU buffers, so every offset it names must lie
 * inside the file.
 */
final class GeometryRepository
{
    public const MEDIA_TYPE = 'application/vnd.slm-geometry+gzip';
    public const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
    private const MAX_INFLATED_BYTES = 64 * 1024 * 1024;
    private const MAX_HEADER_BYTES = 256 * 1024;
    private const MAX_PARTS = 64;
    private const FORMAT = 'slm-geometry/1';
    private const UUID = '/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/D';
    private const STAMP = '/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/D';
    private const LINK_FIELDS = [
        'created_at', 'geometry_sha256', 'job_id', 'job_name', 'monitor_instance_id', 'session_local_id',
    ];

    public function __construct(private PDO $database, private MediaStore $mediaStore)
    {
    }

    /** Keep an uploaded geometry file; storing the same bytes twice is a no-op. */
    public function store(string $sha256, string $contents): void
    {
        $header = self::inspect($contents);
        $stored = $this->mediaStore->storeGeometry($sha256, $contents);
        $statement = $this->database->prepare(
            'INSERT IGNORE INTO geometry_objects (sha256, storage_path, size_bytes, header_json)
             VALUES (:sha256, :path, :size, :header)'
        );
        $statement->execute([
            'sha256' => $sha256,
            'path' => $stored->relativePath,
            'size' => $stored->size,
            'header' => json_encode($header, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION),
        ]);
    }

    /**
     * Point a session at its job's geometry: "linked", or "missing" when the
     * file has not been uploaded yet. Newer-wins on the monitor's own time.
     *
     * @param mixed $body
     */
    public function link(mixed $body): string
    {
        $link = self::validateLink($body);
        $this->database->beginTransaction();
        try {
            $result = $this->linkStored($link);
            $this->database->commit();
            return $result;
        } catch (\Throwable $error) {
            $this->database->rollBack();
            throw $error;
        }
    }

    private function linkStored(array $link): string
    {
        // Serialize with pack cleanup. A new session must acquire its own
        // loose copy if the only remaining copy lives in another session.
        $exists = $this->database->prepare('SELECT storage_path FROM geometry_objects WHERE sha256 = :sha256 FOR UPDATE');
        $exists->execute(['sha256' => $link['geometry_sha256']]);
        $path = $exists->fetchColumn();
        if (!$path) {
            return 'missing';
        }
        if (!is_file($this->mediaStore->absolutePath($path))) {
            $own = $this->database->prepare(
                "SELECT 1 FROM session_packs s JOIN session_pack_items i ON i.pack_id=s.id
                 WHERE s.monitor_instance_id=? AND s.session_local_id=? AND i.object_key=?
                   AND s.state IN ('cleaning','ready','restoring')"
            );
            $own->execute([$link['monitor_instance_id'], $link['session_local_id'], 'g' . $link['geometry_sha256']]);
            if (!$own->fetchColumn()) {
                return 'missing';
            }
        }
        $newer = 'VALUES(created_epoch) >= created_epoch';
        $statement = $this->database->prepare(
            "INSERT INTO session_geometry (
                monitor_instance_id, session_local_id, geometry_sha256, job_name, job_id,
                created_at, created_epoch
             ) VALUES (
                :monitor_id, :session_id, :sha256, :job_name, :job_id, :created_at, :created_epoch
             )
             ON DUPLICATE KEY UPDATE
                geometry_sha256 = IF({$newer}, VALUES(geometry_sha256), geometry_sha256),
                job_name = IF({$newer}, VALUES(job_name), job_name),
                job_id = IF({$newer}, VALUES(job_id), job_id),
                created_at = IF({$newer}, VALUES(created_at), created_at),
                received_at = IF({$newer}, CURRENT_TIMESTAMP(6), received_at),
                created_epoch = IF({$newer}, VALUES(created_epoch), created_epoch)"
        );
        $statement->execute([
            'monitor_id' => $link['monitor_instance_id'],
            'session_id' => $link['session_local_id'],
            'sha256' => $link['geometry_sha256'],
            'job_name' => $link['job_name'],
            'job_id' => $link['job_id'],
            'created_at' => $link['created_at'],
            'created_epoch' => $link['created_epoch'],
        ]);
        return 'linked';
    }

    /**
     * The geometry a session's viewer should load, or null before any.
     *
     * @return array<string, mixed>|null
     */
    public function forSession(string $monitorId, int $sessionId, string $basePath): ?array
    {
        $statement = $this->database->prepare(
            'SELECT sg.geometry_sha256, sg.job_name, sg.job_id, sg.created_at, sg.received_at,
                    go.size_bytes, go.header_json
             FROM session_geometry sg
             INNER JOIN geometry_objects go ON go.sha256 = sg.geometry_sha256
             WHERE sg.monitor_instance_id = :monitor_id AND sg.session_local_id = :session_id'
        );
        $statement->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);
        $row = $statement->fetch(PDO::FETCH_ASSOC);
        if ($row === false) {
            return null;
        }
        $header = json_decode((string) $row['header_json'], true);
        $header = is_array($header) ? $header : [];
        $parts = is_array($header['parts'] ?? null) ? $header['parts'] : [];
        return [
            'sha256' => $row['geometry_sha256'],
            'url' => $basePath . '/api/v1/geometry/' . $row['geometry_sha256'],
            'media_type' => self::MEDIA_TYPE,
            'size_bytes' => (int) $row['size_bytes'],
            'job_name' => $row['job_name'],
            'job_id' => $row['job_id'],
            'created_at' => $row['created_at'],
            'received_at' => $row['received_at'],
            'parts' => count($parts),
            'triangles' => array_sum(array_map(
                static fn (mixed $part): int => is_array($part) ? (int) ($part['triangle_count'] ?? 0) : 0,
                $parts,
            )),
            'layers' => $header['layers']['count'] ?? null,
            'simplification' => $header['simplification'] ?? null,
            'builder' => $header['builder'] ?? null,
        ];
    }

    /** @return array{path: string, size: int}|null */
    public function object(string $sha256): ?array
    {
        $statement = $this->database->prepare(
            'SELECT storage_path, size_bytes FROM geometry_objects WHERE sha256 = :sha256'
        );
        $statement->execute(['sha256' => $sha256]);
        $row = $statement->fetch(PDO::FETCH_ASSOC);
        if ($row === false) {
            return null;
        }
        return ['path' => (string) $row['storage_path'], 'size' => (int) $row['size_bytes']];
    }

    /**
     * Prove an upload is complete, well-formed slm-geometry/1; return its header.
     *
     * @return array<string, mixed>
     */
    public static function inspect(string $contents): array
    {
        if (strlen($contents) > self::MAX_COMPRESSED_BYTES) {
            throw new HttpError(413, 'geometry exceeds the size limit');
        }
        if (strlen($contents) < 18 || !str_starts_with($contents, "\x1f\x8b")) {
            throw new HttpError(422, 'geometry is not gzip');
        }
        $context = inflate_init(ZLIB_ENCODING_GZIP);
        if ($context === false) {
            throw new \RuntimeException('zlib inflate is unavailable');
        }
        $head = '';
        $total = 0;
        $finished = false;
        for ($offset = 0; $offset < strlen($contents); $offset += 4096) {
            $piece = @inflate_add($context, substr($contents, $offset, 4096), ZLIB_SYNC_FLUSH);
            if ($piece === false) {
                throw new HttpError(422, 'geometry gzip stream is corrupt');
            }
            $total += strlen($piece);
            if ($total > self::MAX_INFLATED_BYTES) {
                throw new HttpError(413, 'geometry inflates beyond the size limit');
            }
            if (strlen($head) < 12 + self::MAX_HEADER_BYTES) {
                $head .= substr($piece, 0, 12 + self::MAX_HEADER_BYTES - strlen($head));
            }
            if (inflate_get_status($context) === ZLIB_STREAM_END) {
                $finished = true;
                break;
            }
        }
        if (!$finished) {
            throw new HttpError(422, 'geometry gzip stream is truncated');
        }
        if (strlen($head) < 12 || substr($head, 0, 4) !== 'SLMG') {
            throw new HttpError(422, 'geometry is not slm-geometry data');
        }
        $fields = unpack('Vversion/Vlength', substr($head, 4, 8));
        if (!is_array($fields) || $fields['version'] !== 1) {
            throw new HttpError(422, 'geometry version is not supported');
        }
        $length = (int) $fields['length'];
        if ($length <= 0 || $length > self::MAX_HEADER_BYTES || $length % 4 !== 0 || strlen($head) < 12 + $length) {
            throw new HttpError(422, 'geometry header is truncated or too large');
        }
        try {
            $header = json_decode(substr($head, 12, $length), true, 32, JSON_THROW_ON_ERROR);
        } catch (\JsonException) {
            throw new HttpError(422, 'geometry header is not JSON');
        }
        if (!is_array($header) || array_is_list($header)) {
            throw new HttpError(422, 'geometry header must be an object');
        }
        self::validateHeader($header, $total - 12 - $length);
        return $header;
    }

    /** @param array<string, mixed> $header */
    private static function validateHeader(array $header, int $bodyBytes): void
    {
        if (($header['format'] ?? null) !== self::FORMAT || ($header['units'] ?? null) !== 'mm') {
            throw new HttpError(422, 'geometry header has the wrong format');
        }
        $bounds = $header['bounds'] ?? null;
        if (!is_array($bounds) || !self::isVector($bounds['min'] ?? null) || !self::isVector($bounds['max'] ?? null)) {
            throw new HttpError(422, 'geometry bounds are invalid');
        }
        $parts = $header['parts'] ?? null;
        if (!is_array($parts) || !array_is_list($parts) || $parts === [] || count($parts) > self::MAX_PARTS) {
            throw new HttpError(422, 'geometry parts are invalid');
        }
        foreach ($parts as $part) {
            if (!is_array($part)
                || !is_string($part['name'] ?? null) || strlen($part['name']) > 512
                || !self::isCount($part['vertex_count'] ?? null) || $part['vertex_count'] === 0
                || !self::isCount($part['triangle_count'] ?? null) || $part['triangle_count'] === 0
                || !self::isOffset($part['positions_offset'] ?? null)
                || !self::isOffset($part['indices_offset'] ?? null)
                || !is_array($part['quantization'] ?? null)
                || !self::isVector($part['quantization']['origin'] ?? null)
                || !self::isVector($part['quantization']['step'] ?? null)) {
                throw new HttpError(422, 'geometry part is invalid');
            }
            if ($part['positions_offset'] + $part['vertex_count'] * 6 > $bodyBytes
                || $part['indices_offset'] + $part['triangle_count'] * 12 > $bodyBytes) {
                throw new HttpError(422, 'geometry part lies outside the file');
            }
        }
        $layers = $header['layers'] ?? null;
        if (!is_array($layers) || !self::isCount($layers['count'] ?? null) || !self::isOffset($layers['z_offset'] ?? null)
            || $layers['z_offset'] + $layers['count'] * 4 > $bodyBytes) {
            throw new HttpError(422, 'geometry layer heights are invalid');
        }
    }

    /**
     * @param mixed $body
     * @return array{monitor_instance_id: string, session_local_id: int, geometry_sha256: string,
     *     job_name: string, job_id: string, created_at: string, created_epoch: float}
     */
    public static function validateLink(mixed $body): array
    {
        $keys = is_array($body) && !array_is_list($body) ? array_keys($body) : [];
        sort($keys);
        if ($keys !== self::LINK_FIELDS) {
            throw new HttpError(422, 'session geometry body has invalid fields');
        }
        $monitorId = $body['monitor_instance_id'];
        $sessionId = $body['session_local_id'];
        $sha256 = $body['geometry_sha256'];
        $jobName = $body['job_name'];
        $jobId = $body['job_id'];
        $createdAt = $body['created_at'];
        // Characters, as the column counts them; false for invalid UTF-8.
        $nameLength = is_string($jobName) ? preg_match_all('/./us', $jobName) : false;
        if (!is_string($monitorId) || preg_match(self::UUID, $monitorId) !== 1
            || !is_int($sessionId) || $sessionId <= 0
            || !is_string($sha256) || preg_match('/^[0-9a-f]{64}$/D', $sha256) !== 1
            || !is_string($jobName) || $nameLength === false || $nameLength === 0 || $nameLength > 191
            || !is_string($jobId) || strlen($jobId) > 64 || preg_match('//u', $jobId) !== 1
            || preg_match('/[\x00-\x1f\x7f]/', $jobName . $jobId) === 1
            || !is_string($createdAt) || strlen($createdAt) > 64 || preg_match(self::STAMP, $createdAt) !== 1) {
            throw new HttpError(422, 'session geometry identity is invalid');
        }
        try {
            $parsed = new DateTimeImmutable($createdAt);
        } catch (\Exception) {
            throw new HttpError(422, 'session geometry created_at is invalid');
        }
        return [
            'monitor_instance_id' => $monitorId,
            'session_local_id' => $sessionId,
            'geometry_sha256' => $sha256,
            'job_name' => $jobName,
            'job_id' => $jobId,
            'created_at' => $createdAt,
            'created_epoch' => (float) $parsed->format('U.u'),
        ];
    }

    private static function isVector(mixed $value): bool
    {
        if (!is_array($value) || !array_is_list($value) || count($value) !== 3) {
            return false;
        }
        foreach ($value as $number) {
            if ((!is_int($number) && !is_float($number)) || !is_finite((float) $number)) {
                return false;
            }
        }
        return true;
    }

    private static function isCount(mixed $value): bool
    {
        return is_int($value) && $value >= 0 && $value <= 0x7fffffff;
    }

    private static function isOffset(mixed $value): bool
    {
        return is_int($value) && $value >= 0 && $value % 4 === 0 && $value <= self::MAX_INFLATED_BYTES;
    }
}
