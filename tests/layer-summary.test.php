<?php

declare(strict_types=1);

require dirname(__DIR__) . '/app/ReviewRepository.php';

use SlmReview\ReviewRepository;

// The session index carries the unrenewed area beside the deficit so the
// defect chart can plot both across a build (migration 009).
$manifest = static fn (array $metrics): string => json_encode([
    'analysis' => ['deficit_area_frac' => 0.0003, 'metrics' => $metrics],
    'argon_snapshot' => ['channels' => [], 'combined' => []],
    'media' => [],
], JSON_THROW_ON_ERROR);

$measured = ReviewRepository::summaryOfManifest($manifest([
    'renewal_before_after_unrenewed_frac' => 0.0021,
    'dark_curve_skeleton_pixels' => 632,
    'dark_curve_span_px' => 421.9,
    'dark_curve_severity_reported' => 3,
    'dark_curve_roi_context_pixels' => 699545,
    'layer_scan_measured_seconds' => 520.717669,
    'layer_scan_planned_seconds' => 515.2568,
]));
if ($measured['renewal_unrenewed_frac'] !== 0.0021 || $measured['deficit_area_frac'] !== 0.0003) {
    throw new RuntimeException('renewal area was not summarised from the manifest metrics');
}
if ($measured['dark_curve_skeleton_pixels'] !== 632.0
    || $measured['dark_curve_span_px'] !== 421.9
    || $measured['dark_curve_severity'] !== 3) {
    throw new RuntimeException('dark curve measurements were not summarised from the manifest metrics');
}

// The analysed plate area is the curve chart's scale (migration 013). Only a
// positive, finite area is one; a missing, zero or junk area stays unknown, so
// the viewer draws no share rather than an infinite or negative one.
if ($measured['dark_curve_roi_context_pixels'] !== 699545.0) {
    throw new RuntimeException('the dark curve plate area was not summarised from the manifest metrics');
}
foreach ([[], ['dark_curve_roi_context_pixels' => 0], ['dark_curve_roi_context_pixels' => -5], ['dark_curve_roi_context_pixels' => 'n/a']] as $metrics) {
    if (ReviewRepository::summaryOfManifest($manifest($metrics))['dark_curve_roi_context_pixels'] !== null) {
        throw new RuntimeException('an unusable plate area became a curve scale');
    }
}

if ($measured['layer_scan_measured_s'] !== 520.717669 || $measured['layer_scan_planned_s'] !== 515.2568) {
    throw new RuntimeException('layer scan times were not summarised from the manifest metrics');
}

// A planned zero is a real plan (nothing to expose on that layer); a missing,
// non-numeric or negative figure is not recorded.
$zero = ReviewRepository::summaryOfManifest($manifest(['layer_scan_planned_seconds' => 0]));
if ($zero['layer_scan_planned_s'] !== 0.0 || $zero['layer_scan_measured_s'] !== null) {
    throw new RuntimeException('a planned zero scan was lost or a missing measurement became a value');
}
foreach ([[], ['layer_scan_measured_seconds' => 'n/a'], ['layer_scan_measured_seconds' => -4]] as $metrics) {
    if (ReviewRepository::summaryOfManifest($manifest($metrics))['layer_scan_measured_s'] !== null) {
        throw new RuntimeException('an unusable scan measurement became a value');
    }
}

// A layer where renewal did not run is unmeasured, not zero.
foreach ([[], ['renewal_before_after_unrenewed_frac' => null], ['renewal_before_after_unrenewed_frac' => 'n/a']] as $metrics) {
    if (ReviewRepository::summaryOfManifest($manifest($metrics))['renewal_unrenewed_frac'] !== null) {
        throw new RuntimeException('a missing renewal measurement became a value');
    }
}
if (ReviewRepository::summaryOfManifest('{not json')['renewal_unrenewed_frac'] !== null) {
    throw new RuntimeException('an unreadable manifest produced a renewal value');
}
if (ReviewRepository::SUMMARY_VERSION < 5) {
    throw new RuntimeException('rows summarised before migration 013 would never gain the curve plate area');
}

echo "layer summary ok\n";
