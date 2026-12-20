<?php

declare(strict_types=1);

// Run with PDO SQLite and ext-zip. The fixture strips MySQL's row-lock
// suffix, so these tests exercise real file I/O and SQL, not lock contention.
require dirname(__DIR__) . '/app/bootstrap.php';

use SlmReview\HttpError;
use SlmReview\MediaStore;
use SlmReview\SessionArchive;
use SlmReview\SessionDeletionRepository;
use SlmReview\SessionExport;
use SlmReview\SessionZipStream;
use SlmReview\ReviewRepository;

if (!in_array('sqlite', PDO::getAvailableDrivers(), true) || !class_exists(ZipArchive::class)) {
    echo "SKIP session archive requires pdo_sqlite and zip\n";
    exit(0);
}

function check(bool $ok, string $message): void
{
    if (!$ok) {
        throw new RuntimeException($message);
    }
}

function refuses(int $status, callable $action): void
{
    try {
        $action();
    } catch (HttpError $error) {
        check($status === $error->status, "expected {$status}, got {$error->status}: {$error->getMessage()}");
        return;
    }
    throw new RuntimeException("expected HTTP {$status}");
}

$db = new class('sqlite::memory:') extends PDO {
    public function prepare(string $query, array $options = []): PDOStatement|false
    {
        // SQLite has no multi-table DELETE.
        $query = preg_replace('/^DELETE (?:lr|pm) FROM (layer_reviews|publication_media) .+? WHERE (.+)$/s',
            'DELETE FROM $1 WHERE publication_id IN (SELECT p.id FROM publications p WHERE $2)', $query);
        return parent::prepare(str_replace(' FOR UPDATE', '', $query), $options);
    }
};
$db->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE, PDO::FETCH_ASSOC);
$db->sqliteCreateFunction('CONCAT', fn (...$args) => implode('', $args));
$db->exec('PRAGMA foreign_keys=ON;
    CREATE TABLE publications (id INTEGER PRIMARY KEY, monitor_instance_id TEXT, session_local_id INTEGER,
        session_name TEXT, status TEXT, manifest_json TEXT, manifest_sha256 TEXT, layer_index INTEGER,
        session_state TEXT, analysis_status TEXT, captured_at TEXT);
    CREATE TABLE media_objects (sha256 TEXT PRIMARY KEY, storage_path TEXT, size_bytes INTEGER, media_type TEXT);
    CREATE TABLE publication_media (publication_id INTEGER, media_sha256 TEXT, role TEXT);
    CREATE TABLE session_ends (monitor_instance_id TEXT, session_local_id INTEGER, ended_at TEXT);
    CREATE TABLE layer_reviews (id INTEGER PRIMARY KEY, publication_id INTEGER, note TEXT, decision TEXT,
        reviewer TEXT, expected_review_id INTEGER, created_at TEXT);
    CREATE TABLE chamber_layers (monitor_instance_id TEXT, session_local_id INTEGER, layer_index INTEGER, channels_json TEXT);
    CREATE TABLE session_geometry (monitor_instance_id TEXT, session_local_id INTEGER, geometry_sha256 TEXT);
    CREATE TABLE geometry_objects (sha256 TEXT PRIMARY KEY, storage_path TEXT, size_bytes INTEGER)');
$migration = file_get_contents(dirname(__DIR__) . '/migrations/015_session_packs.sql');
$db->exec(preg_replace(['/ ENGINE=InnoDB[^;]+/', '/ (?:CHARACTER SET|COLLATE) \w+/', '/\bUNSIGNED\b/', '/^ +KEY .*?,\R/m'],
    '', $migration));

$root = sys_get_temp_dir() . '/slm-archive-' . bin2hex(random_bytes(8));
$store = new MediaStore($root);
$archive = new SessionArchive($db, $store);
$deletion = new SessionDeletionRepository($db, $store);
refuses(422, fn () => $archive->step('../outside', 'resume'));
$monitor = 'efa4fcd0-3c9c-4a17-a892-a85875b6fd61';
$body = ['expected_layer_count' => 2, 'expected_session_name' => 'Fixture', 'monitor_instance_id' => $monitor, 'session_local_id' => 4];
$jpeg = "\xFF\xD8\xFF" . str_repeat('x', 1000);
$shared = $jpeg . 'shared';
$geometry = gzencode('fixture');
$hash = hash('sha256', $jpeg);
$common = hash('sha256', $shared);
$geo = hash('sha256', $geometry);
$path = $store->absolutePath($store->storeJpeg($hash, $jpeg)->relativePath);
$sharedPath = $store->absolutePath($store->storeJpeg($common, $shared)->relativePath);
$geoPath = $store->absolutePath($store->storeGeometry($geo, $geometry)->relativePath);
foreach ([$hash => $jpeg, $common => $shared] as $sha => $bytes) {
    $db->prepare('INSERT INTO media_objects VALUES (?,?,?,?)')->execute([$sha, $store->storeJpeg($sha, $bytes)->relativePath, strlen($bytes), 'image/jpeg']);
}
$db->prepare('INSERT INTO geometry_objects VALUES (?,?,?)')->execute([$geo, $store->storeGeometry($geo, $geometry)->relativePath, strlen($geometry)]);
$db->prepare('INSERT INTO session_geometry VALUES (?,4,?)')->execute([$monitor, $geo]);
foreach ([1, 2, 3] as $id) {
    $json = '{"id":' . $id . '}';
    $db->prepare("INSERT INTO publications VALUES (?,?,?,'Fixture','committed',?,?,?,'active','completed','2026-10-01')")
        ->execute([$id, $monitor, $id === 3 ? 5 : 4, $json, hash('sha256', $json), $id]);
}
$db->exec("INSERT INTO publication_media VALUES (1,'$hash','before'), (1,'$common','after'), (2,'$hash','before'), (3,'$common','before');
    INSERT INTO layer_reviews (id,publication_id,note) VALUES (1,1,'operator'), (2,3,'other job');
    INSERT INTO chamber_layers VALUES ('$monitor',4,1,'{}')");
refuses(409, fn () => $archive->start($body));
$db->exec("INSERT INTO session_ends VALUES ('$monitor',4,'2026-10-02')");
refuses(409, fn () => $archive->start([...$body, 'expected_session_name' => 'wrong']));
refuses(409, fn () => $archive->start([...$body, 'expected_layer_count' => 3]));
$db->exec("UPDATE publications SET status='staged' WHERE id=2");
refuses(409, fn () => $archive->start([...$body, 'expected_layer_count' => 1]));
$db->exec("UPDATE publications SET status='committed' WHERE id=2");
$job = $archive->start($body);
check($job['total'] === 3, 'duplicate links should pack once');
refuses(409, fn () => $deletion->delete([...$body, 'expected_archive_id' => $job['id']]));
check($archive->start($body)['id'] === $job['id'], 'start is idempotent');
file_put_contents($path, 'damaged');
refuses(409, fn () => $archive->step($job['id'], 'resume'));
check(is_file($sharedPath) && is_file($geoPath), 'no originals removed on failure');
file_put_contents($path, $jpeg);
$archive->step($job['id'], 'cancel');
check(is_file($path), 'cancel during copying preserves sources');
$job = $archive->start($body);
$job = $archive->step($job['id'], 'resume');
check($job['state'] === 'cleaning' && is_file($path), 'commit before cleanup');
$pack = $store->packPath($job['id']);
$original = file_get_contents($pack);
file_put_contents($pack, str_repeat('X', strlen($original)));
refuses(409, fn () => $archive->step($job['id'], 'resume'));
check(is_file($path) && is_file($geoPath), 'corrupt storage cannot justify deleting a source');
file_put_contents($pack, $original);
$job = (new SessionArchive($db, $store))->step($job['id'], 'resume');
check($job['state'] === 'ready' && $job['removed'] === 2, 'cleanup resumes and keeps shared files');
check(!is_file($path) && !is_file($geoPath) && is_file($sharedPath), 'only exclusive files removed');
check($archive->packedBytes('media', $hash) === $jpeg && $archive->packedBytes('geometry', $geo) === $geometry, 'viewer reads packed bytes');
check($archive->step($job['id'], 'resume') === $job, 'finished response can be retried');
refuses(409, fn () => $archive->step($job['id'], 'cancel'));
refuses(409, fn () => $deletion->delete($body));
refuses(409, fn () => $deletion->delete([...$body, 'expected_archive_id' => str_repeat('0', 32)]));
$session = array_values(array_filter((new ReviewRepository($db))->sessions(50), fn ($row) => $row['session_local_id'] === 4))[0];
check($session['archive']['state'] === 'ready' && $session['layer_count'] === 2, 'still listed with layers');
// The terminal marker can arrive ahead of the final queued publications.
// A new export must include their loose media and refuse a damaged manifest.
$late = $jpeg . 'late';
$lateHash = hash('sha256', $late);
$lateObject = $store->storeJpeg($lateHash, $late);
$db->prepare('INSERT INTO media_objects VALUES (?,?,?,?)')->execute([$lateHash, $lateObject->relativePath, $lateObject->size, 'image/jpeg']);
$db->prepare("INSERT INTO publications VALUES (4,?,4,'Fixture','committed',?,?,4,'ended','completed','2026-10-02')")
    ->execute([$monitor, 'bad', hash('sha256', '{"id":4}')]);
$db->prepare("INSERT INTO publication_media VALUES (4,?,'before')")->execute([$lateHash]);
refuses(409, fn () => $deletion->delete([...$body, 'expected_archive_id' => $job['id']]));
$body['expected_layer_count'] = 3;
$broken = fopen('php://temp', 'w+b');
refuses(409, fn () => (new SessionExport($db, $store))->write($job['id'], $broken));
rewind($broken);
check(!str_contains(stream_get_contents($broken), "PK\x05\x06"), 'incomplete ZIP has no footer');
fclose($broken);
$db->prepare('UPDATE publications SET manifest_json=? WHERE id=4')->execute(['{"id":4}']);
$out = fopen($root . '/export.zip', 'wb');
(new SessionExport($db, $store))->write($job['id'], $out);
fclose($out);
$zip = new ZipArchive();
check($zip->open($root . '/export.zip', ZipArchive::CHECKCONS) === true, 'valid downloadable ZIP');
check($zip->getFromName("media/$hash.jpg") === $jpeg && $zip->getFromName("media/$common.jpg") === $shared, 'all session media');
check($zip->getFromName("geometry/$geo.slmg.gz") === $geometry, 'geometry exported');
check($zip->getFromName("media/$lateHash.jpg") === $late && $zip->getFromName('manifests/4.json') === '{"id":4}', 'late layer included');
check($zip->getFromName('manifests/1.json') === '{"id":1}' && $zip->getFromName('manifests/3.json') === false, 'exact isolated manifests');
check(str_contains($zip->getFromName('reviews/1.json'), 'operator') && $zip->getFromName('reviews/2.json') === false, 'review isolation');
check($zip->getFromName('chamber/1.json') !== false && $zip->getFromName('session.json') !== false, 'session facts and chamber');
$zip->close();
$job = $archive->step($job['id'], 'restore');
while ($job['state'] === 'restoring') {
    $job = $archive->step($job['id'], 'resume');
}
check($job['state'] === 'loose' && !is_file($pack), 'restored and retired the pack');
check(file_get_contents($path) === $jpeg && file_get_contents($geoPath) === $geometry, 'exact round trip');

// A crash after a file write but before the SQL checkpoint leaves an
// uncommitted tail. A fresh worker must resume exactly at the last offset.
for ($i = 0; $i < 101; $i++) {
    $bytes = $jpeg . $i;
    $sha = hash('sha256', $bytes);
    $stored = $store->storeJpeg($sha, $bytes);
    $db->prepare('INSERT INTO media_objects VALUES (?,?,?,?)')->execute([$sha, $stored->relativePath, $stored->size, 'image/jpeg']);
    $db->prepare('INSERT INTO publication_media VALUES (1,?,?)')->execute([$sha, "test-$i"]);
}
$job = $archive->start($body);
$job = $archive->step($job['id'], 'resume');
check($job['state'] === 'copying' && $job['done'] === 100, 'bounded batch');
$pack = $store->packPath($job['id']);
file_put_contents($pack, str_repeat('tail', 8192), FILE_APPEND);
$job = (new SessionArchive($db, $store))->step($job['id'], 'resume');
clearstatcache(true, $pack);
check($job['state'] === 'cleaning' && filesize($pack) === $job['bytes'], 'interrupted tail discarded');
$job = $archive->step($job['id'], 'resume');
check($job['state'] === 'cleaning' && $job['done'] === 100, 'cleanup has durable batches too');
$job = $archive->step($job['id'], 'resume');
check($job['state'] === 'ready' && $job['removed'] === 104 && is_file($sharedPath), 'complete batch cleanup');
$deleted = $deletion->delete([...$body, 'expected_archive_id' => $job['id']]);
check($deleted['media_file_errors'] === 0 && !is_file($pack) && is_file($sharedPath), 'delete only the confirmed pack');
check($deleted['media_files_deleted'] === 1 && $deleted['media_bytes_released'] === $job['bytes'], 'count physical storage once');
check(!$db->query('SELECT COUNT(*) FROM session_pack_items')->fetchColumn(), 'no leftover offsets');

// ZIP64 entry counts and a directory large enough to spill to disk.
$out = fopen($root . '/many.zip', 'wb');
$many = new SessionZipStream($out);
refuses(409, fn () => $many->add('../other.json', '{}'));
for ($i = 0; $i < 65536; $i++) {
    $many->add("manifests/$i.json", '{}');
}
$many->finish();
fclose($out);
check($zip->open($root . '/many.zip', ZipArchive::CHECKCONS) === true, 'valid ZIP64');
check($zip->numFiles === 65536 && $zip->getFromName('manifests/65535.json') === '{}', 'ZIP64 final entry');
$zip->close();
foreach (new RecursiveIteratorIterator(new RecursiveDirectoryIterator($root, FilesystemIterator::SKIP_DOTS), RecursiveIteratorIterator::CHILD_FIRST) as $item) {
    $item->isDir() ? rmdir($item->getPathname()) : unlink($item->getPathname());
}
rmdir($root);
echo "session archive lifecycle passed\n";
