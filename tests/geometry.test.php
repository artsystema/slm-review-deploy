<?php

declare(strict_types=1);

// The session-geometry contract: what an upload must be before it is kept,
// what a link must say, and where the file is stored. No database needed.
// Run with:  php remote-review/tests/geometry.test.php

require dirname(__DIR__) . '/app/Http.php';
require dirname(__DIR__) . '/app/MediaStore.php';
require dirname(__DIR__) . '/app/GeometryRepository.php';

use SlmReview\GeometryRepository;
use SlmReview\HttpError;
use SlmReview\MediaStore;

function expectStatus(int $status, callable $action, string $label): void
{
    try {
        $action();
    } catch (HttpError $error) {
        if ($error->status !== $status) {
            throw new RuntimeException("{$label}: expected HTTP {$status}, got {$error->status} ({$error->getMessage()})");
        }
        return;
    }
    throw new RuntimeException("{$label}: was accepted");
}

/** @param array<string, mixed> $header */
function geometry(array $header, string $body, int $version = 1): string
{
    $json = json_encode($header, JSON_THROW_ON_ERROR);
    $json .= str_repeat(' ', (4 - strlen($json) % 4) % 4);
    return gzencode('SLMG' . pack('VV', $version, strlen($json)) . $json . $body, 9);
}

/** @return array<string, mixed> */
function geometryHeader(array $overrides = []): array
{
    return array_replace_recursive([
        'format' => 'slm-geometry/1',
        'units' => 'mm',
        'bounds' => ['min' => [0, 0, 0], 'max' => [1, 1, 1]],
        'layers' => ['count' => 2, 'z_offset' => 20],
        'parts' => [[
            'name' => 'part',
            'vertex_count' => 3,
            'triangle_count' => 1,
            'positions_offset' => 0,
            'indices_offset' => 8,
            'quantization' => ['origin' => [0, 0, 0], 'step' => [1e-5, 1e-5, 1e-5]],
        ]],
    ], $overrides);
}

// 3 vertices (18 bytes, padded to 20) would overlap the indices at 8: the
// checks are bounds, not layout, so the smallest legal body is used here.
$body = str_repeat("\0", 28);

// The encoder's own output, as checked in for the browser test.
$fixture = file_get_contents(__DIR__ . '/fixtures/geometry-sample.slmg.gz');
$parsed = GeometryRepository::inspect($fixture);
if ($parsed['format'] !== 'slm-geometry/1' || count($parsed['parts']) !== 2 || $parsed['layers']['count'] !== 2400) {
    throw new RuntimeException('the encoder fixture was not read as two parts over 2400 layers');
}
GeometryRepository::inspect(geometry(geometryHeader(), $body));

expectStatus(422, fn () => GeometryRepository::inspect('SLMG plain bytes, no gzip'), 'not gzip');
expectStatus(422, fn () => GeometryRepository::inspect(substr($fixture, 0, -12)), 'truncated gzip');
expectStatus(422, fn () => GeometryRepository::inspect(gzencode('GLTF' . str_repeat("\0", 40))), 'wrong magic');
expectStatus(422, fn () => GeometryRepository::inspect(geometry(geometryHeader(), $body, 2)), 'unknown version');
expectStatus(422, fn () => GeometryRepository::inspect(geometry(geometryHeader(['format' => 'other/1']), $body)), 'wrong format');
expectStatus(422, fn () => GeometryRepository::inspect(geometry(geometryHeader(['units' => 'inch']), $body)), 'wrong units');
expectStatus(422, fn () => GeometryRepository::inspect(geometry(geometryHeader(['bounds' => ['min' => [0, 0, 'x']]]), $body)), 'bad bounds');
expectStatus(422, fn () => GeometryRepository::inspect(geometry(geometryHeader(['parts' => [['vertex_count' => 0]]]), $body)), 'empty part');
expectStatus(422, fn () => GeometryRepository::inspect(geometry(geometryHeader(['parts' => [['indices_offset' => 6]]]), $body)), 'unaligned offset');
expectStatus(422, fn () => GeometryRepository::inspect(geometry(geometryHeader(['parts' => [['triangle_count' => 3]]]), $body)), 'indices past the end');
expectStatus(422, fn () => GeometryRepository::inspect(geometry(geometryHeader(['parts' => [['vertex_count' => 9]]]), $body)), 'positions past the end');
expectStatus(422, fn () => GeometryRepository::inspect(geometry(geometryHeader(['layers' => ['count' => 3]]), $body)), 'layer heights past the end');
expectStatus(422, fn () => GeometryRepository::inspect(geometry(geometryHeader(['parts' => [['quantization' => ['step' => [1, 'x', 1]]]]]), $body)), 'non-numeric step');
// 65 MiB of zeros, deflated in chunks so the test itself stays small.
$deflate = deflate_init(ZLIB_ENCODING_GZIP, ['level' => 1]);
$bomb = deflate_add($deflate, 'SLMG', ZLIB_NO_FLUSH);
$zeros = str_repeat("\0", 1024 * 1024);
for ($chunk = 0; $chunk < 65; $chunk++) {
    $bomb .= deflate_add($deflate, $zeros, ZLIB_NO_FLUSH);
}
$bomb .= deflate_add($deflate, '', ZLIB_FINISH);
expectStatus(413, fn () => GeometryRepository::inspect($bomb), 'inflation bomb');
expectStatus(413, fn () => GeometryRepository::inspect(str_repeat('x', GeometryRepository::MAX_COMPRESSED_BYTES + 1)), 'oversized upload');

// Links.
$link = [
    'monitor_instance_id' => 'efa4fcd0-3c9c-4a17-a892-a85875b6fd61',
    'session_local_id' => 39,
    'job_name' => '241126',
    'job_id' => '6e60c386-243e-46d2-92fe-a4adc7d03d3d',
    'geometry_sha256' => str_repeat('ab', 32),
    'created_at' => '2026-12-07T09:42:00+00:00',
];
$valid = GeometryRepository::validateLink($link);
if ($valid['session_local_id'] !== 39 || $valid['created_epoch'] !== 1796636520.0) {
    throw new RuntimeException('a valid geometry link was misread: ' . json_encode($valid));
}
GeometryRepository::validateLink([...$link, 'job_name' => str_repeat('Д', 191)]);
foreach ([
    'extra field' => [...$link, 'extra' => 1],
    'missing field' => array_diff_key($link, ['job_id' => true]),
    'monitor' => [...$link, 'monitor_instance_id' => '../other'],
    'session' => [...$link, 'session_local_id' => 0],
    'session type' => [...$link, 'session_local_id' => '39'],
    'hash' => [...$link, 'geometry_sha256' => 'ABC'],
    'empty name' => [...$link, 'job_name' => ''],
    'long name' => [...$link, 'job_name' => str_repeat('Д', 192)],
    'control character' => [...$link, 'job_name' => "2411\n26"],
    'invalid UTF-8' => [...$link, 'job_name' => "\xC3\x28"],
    'long id' => [...$link, 'job_id' => str_repeat('x', 65)],
    'time' => [...$link, 'created_at' => 'yesterday'],
] as $label => $invalid) {
    expectStatus(422, fn () => GeometryRepository::validateLink($invalid), "link {$label}");
}

// Storage: its own folder and suffix, beside but never inside the JPEG objects.
$storage = sys_get_temp_dir() . DIRECTORY_SEPARATOR . 'slm-geometry-test-' . bin2hex(random_bytes(4));
$store = new MediaStore($storage);
$hash = hash('sha256', $fixture);
$stored = $store->storeGeometry($hash, $fixture);
if ($stored->relativePath !== 'geometry/' . substr($hash, 0, 2) . '/' . $hash . '.slmg.gz'
    || $stored->size !== strlen($fixture)
    || file_get_contents($store->absolutePath($stored->relativePath)) !== $fixture) {
    throw new RuntimeException('geometry was not stored under its hash');
}
$again = $store->storeGeometry($hash, $fixture);
if ($again->relativePath !== $stored->relativePath) {
    throw new RuntimeException('storing the same geometry twice moved it');
}
expectStatus(422, fn () => $store->storeGeometry(str_repeat('0', 64), $fixture), 'mismatched hash');
foreach (['geometry/../objects/x.jpg', 'geometry/ab/' . $hash . '.jpg', 'objects/ab/' . $hash . '.slmg.gz'] as $path) {
    try {
        $store->absolutePath($path);
        throw new RuntimeException("path {$path} was accepted");
    } catch (RuntimeException $error) {
        if ($error->getMessage() !== 'invalid private media path') {
            throw $error;
        }
    }
}
if (!$store->deleteObject($stored->relativePath) || is_file($store->absolutePath($stored->relativePath))) {
    throw new RuntimeException('geometry object was not deleted');
}

echo "session geometry contract passed\n";
