<?php

declare(strict_types=1);

require dirname(__DIR__) . '/app/Http.php';
require dirname(__DIR__) . '/app/ChamberLayerRepository.php';

use SlmReview\ChamberLayerRepository;
use SlmReview\HttpError;

$layer = [
    'session_local_id' => 39,
    'log_name' => '241126_1796547832',
    'layer_index' => 1166,
    'complete' => true,
    'row_count' => 42,
    'first_row_at' => '2026-12-06T15:14:40+02:00',
    'last_row_at' => '2026-12-06T15:15:52.5+02:00',
    'channels' => [
        'oxygen_pct' => ['min' => 0.07, 'max' => 0.3, 'mean' => 0.08, 'n' => 42],
        'chamber_pressure_mbar' => null,
        'chamber_temp_c' => ['min' => 39, 'max' => 39.1, 'mean' => 39.05, 'n' => 42],
    ],
];
$valid = [
    'monitor_instance_id' => 'efa4fcd0-3c9c-4a17-a892-a85875b6fd61',
    'layers' => [$layer],
];
[$monitorId, $layers] = ChamberLayerRepository::validate($valid);
if ($monitorId !== $valid['monitor_instance_id'] || count($layers) !== 1
    || $layers[0]['channels']['chamber_pressure_mbar'] !== null
    || abs($layers[0]['last_row_epoch'] - 1796562952.5) > 0.001) {
    throw new RuntimeException('valid chamber summary was not accepted as sent');
}

$withChannel = static fn (array $stats): array => [
    ...$valid,
    'layers' => [[...$layer, 'channels' => ['oxygen_pct' => $stats]]],
];
foreach ([
    'extra body field' => [...$valid, 'extra' => true],
    'bad monitor' => [...$valid, 'monitor_instance_id' => '../other'],
    'empty list' => [...$valid, 'layers' => []],
    'too many' => [...$valid, 'layers' => array_fill(0, 501, $layer)],
    'no session' => [...$valid, 'layers' => [[...$layer, 'session_local_id' => null]]],
    'negative layer' => [...$valid, 'layers' => [[...$layer, 'layer_index' => -1]]],
    'extra layer field' => [...$valid, 'layers' => [[...$layer, 'revision' => 4]]],
    'control char name' => [...$valid, 'layers' => [[...$layer, 'log_name' => "a\nb"]]],
    'naive time' => [...$valid, 'layers' => [[...$layer, 'last_row_at' => '2026-12-06T15:15:52']]],
    'channel key' => [...$valid, 'layers' => [[...$layer, 'channels' => ['O2 %' => null]]]],
    'string stat' => $withChannel(['min' => '0.1', 'max' => 0.3, 'mean' => 0.2, 'n' => 1]),
    'missing count' => $withChannel(['min' => 0.1, 'max' => 0.3, 'mean' => 0.2]),
    'min above max' => $withChannel(['min' => 0.4, 'max' => 0.3, 'mean' => 0.35, 'n' => 2]),
] as $case => $invalid) {
    try {
        ChamberLayerRepository::validate($invalid);
        throw new RuntimeException("invalid chamber summary was accepted: {$case}");
    } catch (HttpError $error) {
        if ($error->status !== 422) {
            throw new RuntimeException("wrong status for invalid chamber summary: {$case}");
        }
    }
}
echo "chamber layer contract passed\n";
