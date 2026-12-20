<?php

declare(strict_types=1);

require dirname(__DIR__) . '/app/bootstrap.php';

use SlmReview\Application;
use SlmReview\Config;
use SlmReview\HttpError;
use SlmReview\Request;

// Refusals must happen before reading a manifest, accessing private files
// or running SQL. Deliberately provide no application services.
$configType = new ReflectionClass(Config::class);
$appType = new ReflectionClass(Application::class);
$secret = str_repeat('x', 40);
$url = '/api/v1/sessions/archive';
$zip = $url . '/' . str_repeat('a', 32) . '.zip';
$header = ['HTTP_X_SLM_ARCHIVE_ACTION' => '1'];
$authorized = $header + ['HTTP_X_SLM_SESSION_DELETE_AUTHORIZATION' => "Bearer $secret"];
$cross = ['HTTP_SEC_FETCH_SITE' => 'cross-site'];

foreach ([
    [$url, [], null, $secret, 403],
    [$url, $header, null, $secret, 401],
    [$url, $authorized, null, null, 503],
    [$url, $authorized + $cross, null, $secret, 403],
    [$url, $header + ['HTTP_X_SLM_SESSION_DELETE_AUTHORIZATION' => 'Bearer wrong'], null, $secret, 403],
    [$url, $authorized, null, $secret, 415], // passed the gate, missing JSON
    [$zip, [], null, $secret, 403],
    [$zip, [], 'wrong', $secret, 403],
    [$zip, [], $secret, null, 403],
    [$zip, $cross, $secret, $secret, 403],
    [$zip . '?token=' . $secret, [], null, $secret, 403],
    [$url . '/../file.zip', [], $secret, $secret, 404],
] as [$path, $headers, $posted, $configured, $status]) {
    $config = $configType->newInstanceWithoutConstructor();
    $configType->getProperty('values')->setValue($config, ['session_delete_token' => $configured]);
    $app = $appType->newInstanceWithoutConstructor();
    $appType->getProperty('config')->setValue($app, $config);
    $_SERVER = $headers + ['REQUEST_METHOD' => 'POST', 'REQUEST_URI' => $path];
    $_POST = ['token' => $posted];
    try {
        $appType->getMethod('dispatch')->invoke($app, Request::fromGlobals());
    } catch (HttpError $error) {
        if ($error->status === $status && !str_contains($error->getMessage(), $secret)) {
            continue;
        }
    }
    throw new RuntimeException("storage access did not fail safely with HTTP $status");
}
echo "session storage access checks passed\n";
