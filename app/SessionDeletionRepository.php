<?php

declare(strict_types=1);

namespace SlmReview;

use PDO;

final class SessionDeletionRepository
{
    public function __construct(private PDO $database, private MediaStore $mediaStore)
    {
    }

    /**
     * Delete one ended, named session and media no remaining publication uses.
     *
     * @param mixed $body
     * @return array<string, int|string>
     */
    public function delete(mixed $body): array
    {
        $expectedPack = $body['expected_archive_id'] ?? null;
        if (is_array($body)) {
            unset($body['expected_archive_id']);
        }
        [$monitorId, $sessionId, $expectedName, $expectedCount] = self::validate($body);
        $orphanPaths = [];
        $geometryPaths = [];
        $publicationCount = 0;
        $this->database->beginTransaction();
        try {
            $rows = $this->database->prepare(
                'SELECT id, session_name, status FROM publications
                 WHERE monitor_instance_id = :monitor_id AND session_local_id = :session_id
                 ORDER BY id ASC FOR UPDATE'
            );
            $rows->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);
            $publications = $rows->fetchAll();
            if ($publications === []) {
                throw new HttpError(404, 'session was not found');
            }
            $publicationCount = count($publications);
            $committedCount = count(array_filter(
                $publications,
                static fn (array $row): bool => $row['status'] === 'committed'
            ));
            $storedName = null;
            foreach ($publications as $publication) {
                if (is_string($publication['session_name']) && $publication['session_name'] !== '') {
                    $storedName = $publication['session_name'];
                }
            }
            if ($storedName === null || !hash_equals($storedName, $expectedName)) {
                throw new HttpError(409, 'session name confirmation does not match');
            }
            if ($committedCount !== $expectedCount) {
                throw new HttpError(409, 'session layer count changed; reload before deleting');
            }
            $ended = $this->database->prepare(
                'SELECT ended_at FROM session_ends
                 WHERE monitor_instance_id = :monitor_id AND session_local_id = :session_id FOR UPDATE'
            );
            $ended->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);
            if ($ended->fetchColumn() === false) {
                throw new HttpError(409, 'an active or unterminated session cannot be deleted');
            }

            $pack = $this->database->prepare(
                'SELECT id, state, bytes_written FROM session_packs WHERE monitor_instance_id=? AND session_local_id=? FOR UPDATE'
            );
            $pack->execute([$monitorId, $sessionId]);
            $archive = $pack->fetch();
            if (($archive['id'] ?? null) !== $expectedPack || ($archive && $archive['state'] !== 'ready')) {
                throw new HttpError(409, 'session storage changed or is busy; refresh before deleting');
            }
            if ($archive) {
                $this->database->prepare('DELETE FROM session_packs WHERE id=?')->execute([$archive['id']]);
            }

            $media = $this->database->prepare(
                'SELECT DISTINCT pm.media_sha256
                 FROM publication_media pm
                 INNER JOIN publications p ON p.id = pm.publication_id
                 WHERE p.monitor_instance_id = :monitor_id AND p.session_local_id = :session_id'
            );
            $media->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);
            $candidateHashes = array_values(array_filter($media->fetchAll(PDO::FETCH_COLUMN), 'is_string'));

            $reviews = $this->database->prepare(
                'DELETE lr FROM layer_reviews lr
                 INNER JOIN publications p ON p.id = lr.publication_id
                 WHERE p.monitor_instance_id = :monitor_id AND p.session_local_id = :session_id'
            );
            $reviews->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);
            $links = $this->database->prepare(
                'DELETE pm FROM publication_media pm
                 INNER JOIN publications p ON p.id = pm.publication_id
                 WHERE p.monitor_instance_id = :monitor_id AND p.session_local_id = :session_id'
            );
            $links->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);
            $deletePublications = $this->database->prepare(
                'DELETE FROM publications WHERE monitor_instance_id = :monitor_id AND session_local_id = :session_id'
            );
            $deletePublications->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);
            $deleteEnd = $this->database->prepare(
                'DELETE FROM session_ends WHERE monitor_instance_id = :monitor_id AND session_local_id = :session_id'
            );
            $deleteEnd->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);
            $deleteChamber = $this->database->prepare(
                'DELETE FROM chamber_layers WHERE monitor_instance_id = :monitor_id AND session_local_id = :session_id'
            );
            $deleteChamber->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);

            // The session's 3D preview link, and its geometry file once no
            // other session of the same job still points at it.
            $geometry = $this->database->prepare(
                'SELECT geometry_sha256 FROM session_geometry
                 WHERE monitor_instance_id = :monitor_id AND session_local_id = :session_id FOR UPDATE'
            );
            $geometry->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);
            $geometryHash = $geometry->fetchColumn();
            $deleteGeometryLink = $this->database->prepare(
                'DELETE FROM session_geometry WHERE monitor_instance_id = :monitor_id AND session_local_id = :session_id'
            );
            $deleteGeometryLink->execute(['monitor_id' => $monitorId, 'session_id' => $sessionId]);
            if (is_string($geometryHash)) {
                $orphanGeometry = $this->database->prepare(
                    'SELECT storage_path, size_bytes FROM geometry_objects go
                     WHERE go.sha256 = :sha256
                       AND NOT EXISTS (SELECT 1 FROM session_geometry sg WHERE sg.geometry_sha256 = go.sha256)'
                );
                $orphanGeometry->execute(['sha256' => $geometryHash]);
                $orphan = $orphanGeometry->fetch();
                if (is_array($orphan)) {
                    $geometryPaths[$orphan['storage_path']] = (int) $orphan['size_bytes'];
                    $this->database->prepare('DELETE FROM geometry_objects WHERE sha256 = :sha256')
                        ->execute(['sha256' => $geometryHash]);
                }
            }

            foreach (array_chunk($candidateHashes, 400) as $chunk) {
                $placeholders = [];
                $parameters = [];
                foreach ($chunk as $position => $hash) {
                    $key = "hash{$position}";
                    $placeholders[] = ":{$key}";
                    $parameters[$key] = $hash;
                }
                $sql = 'SELECT mo.sha256, mo.storage_path, mo.size_bytes FROM media_objects mo
                        WHERE mo.sha256 IN (' . implode(',', $placeholders) . ')
                          AND NOT EXISTS (
                              SELECT 1 FROM publication_media pm WHERE pm.media_sha256 = mo.sha256
                          )';
                $orphans = $this->database->prepare($sql);
                $orphans->execute($parameters);
                foreach ($orphans->fetchAll() as $orphan) {
                    $orphanPaths[$orphan['storage_path']] = (int) $orphan['size_bytes'];
                }
                if ($orphanPaths !== []) {
                    $deleteObjects = $this->database->prepare(
                        'DELETE FROM media_objects WHERE sha256 IN (' . implode(',', $placeholders) . ')
                          AND NOT EXISTS (
                              SELECT 1 FROM publication_media pm WHERE pm.media_sha256 = media_objects.sha256
                          )'
                    );
                    $deleteObjects->execute($parameters);
                }
            }
            $this->database->commit();
        } catch (\Throwable $exception) {
            if ($this->database->inTransaction()) {
                $this->database->rollBack();
            }
            throw $exception;
        }

        $filesDeleted = 0;
        $fileErrors = 0;
        $bytesReleased = 0;
        if ($archive) {
            $path = $this->mediaStore->packPath($archive['id']);
            if (is_file($path) && @unlink($path)) {
                $filesDeleted++;
                $bytesReleased += (int) $archive['bytes_written'];
            } else {
                $fileErrors++;
                error_log('SLM remote review could not remove pack ' . $archive['id']);
            }
        }
        foreach ($orphanPaths + $geometryPaths as $path => $size) {
            try {
                // Packed objects retain their original storage path in MySQL.
                if (!is_file($this->mediaStore->absolutePath($path))) {
                    continue;
                }
                if ($this->mediaStore->deleteObject($path)) {
                    $filesDeleted++;
                    $bytesReleased += $size;
                    continue;
                }
            } catch (\Throwable $exception) {
                error_log('SLM remote review rejected orphan media path: ' . $exception->getMessage());
            }
            $fileErrors++;
            error_log('SLM remote review could not remove orphan media ' . $path);
        }
        return [
            'status' => 'deleted',
            'session_name' => $expectedName,
            'publications_deleted' => $publicationCount,
            'media_objects_deleted' => count($orphanPaths),
            'geometry_objects_deleted' => count($geometryPaths),
            'media_bytes_released' => $bytesReleased,
            'media_files_deleted' => $filesDeleted,
            'media_file_errors' => $fileErrors,
        ];
    }

    /** @param mixed $body @return array{string, int, string, int} */
    public static function validate(mixed $body): array
    {
        $keys = ['expected_layer_count', 'expected_session_name', 'monitor_instance_id', 'session_local_id'];
        $actualKeys = is_array($body) && !array_is_list($body) ? array_keys($body) : [];
        sort($actualKeys);
        if (!is_array($body) || array_is_list($body) || $actualKeys !== $keys) {
            throw new HttpError(422, 'session confirmation has invalid fields');
        }
        $monitorId = $body['monitor_instance_id'];
        $sessionId = $body['session_local_id'];
        $name = $body['expected_session_name'];
        $count = $body['expected_layer_count'];
        if (!is_string($monitorId)
            || preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/D', $monitorId) !== 1
            || !is_int($sessionId) || $sessionId <= 0
            || !is_string($name) || $name === '' || strlen($name) > 255
            || !is_int($count) || $count <= 0) {
            throw new HttpError(422, 'session identity or confirmation is invalid');
        }
        return [$monitorId, $sessionId, $name, $count];
    }
}
