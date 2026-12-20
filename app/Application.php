<?php

declare(strict_types=1);

namespace SlmReview;

use PDOException;

final class Application
{
    private function __construct(
        private Config $config,
        private PublicationRepository $publications,
        private SessionEndRepository $sessionEnds,
        private ChamberLayerRepository $chamberLayers,
        private ReviewRepository $review,
        private LayerReviewRepository $layerReviews,
        private SessionDeletionRepository $sessionDeletion,
        private GeometryRepository $geometry,
        private MediaStore $mediaStore,
        private SessionArchive $archive,
        private SessionExport $export,
    ) {
    }

    public static function run(): never
    {
        $root = dirname(__DIR__);
        $config = Config::load($root);
        $database = $config->database();
        $mediaStore = new MediaStore($config->storageDir());
        $application = new self(
            $config,
            new PublicationRepository($database, $mediaStore),
            new SessionEndRepository($database),
            new ChamberLayerRepository($database),
            new ReviewRepository($database),
            new LayerReviewRepository($database),
            new SessionDeletionRepository($database, $mediaStore),
            new GeometryRepository($database, $mediaStore),
            $mediaStore,
            new SessionArchive($database, $mediaStore),
            new SessionExport($database, $mediaStore),
        );
        try {
            $application->dispatch(Request::fromGlobals());
        } catch (HttpError $exception) {
            Response::json($exception->status, ['error' => $exception->getMessage()]);
        } catch (PDOException $exception) {
            error_log('SLM remote review database error: ' . $exception->getMessage());
            Response::json(503, ['error' => 'database is temporarily unavailable']);
        }
    }

    private function dispatch(Request $request): never
    {
        $method = $request->method();
        $path = $request->path();
        if ($method === 'GET' && $path === '/') {
            Response::html($this->page());
        }
        if ($method === 'GET' && $path === '/review') {
            Response::html(self::reviewPage());
        }
        if ($method === 'GET' && $path === '/api/v1/health') {
            Response::json(200, ['status' => 'ok']);
        }
        if ($method === 'POST' && $path === '/api/v1/chamber/access') {
            if ($request->header('X-SLM-Chamber-Access') !== '1'
                || $request->header('Sec-Fetch-Site') === 'cross-site'
                || $request->authenticatedUser() === null) {
                throw new HttpError(403, 'authenticated same-origin reviewer is required');
            }
            $playerUrl = $this->config->chamberStreamUrl();
            $secret = $this->config->chamberAccessSecret();
            if ($playerUrl === null || $secret === null) {
                throw new HttpError(503, 'chamber access is not configured');
            }
            Response::json(200, ['url' => ChamberAccess::bootstrapUrl($playerUrl, $secret)]);
        }
        if ($method === 'POST' && $path === '/api/v1/ingest/session-ends') {
            $this->requireIngestToken($request);
            $body = $request->jsonBody(1024);
            $this->sessionEnds->record($body['value']);
            Response::json(200, ['status' => 'ended']);
        }
        if ($method === 'POST' && $path === '/api/v1/ingest/chamber-layers') {
            $this->requireIngestToken($request);
            // ~600 bytes a layer; 500 layers is the per-request cap.
            $body = $request->jsonBody(1024 * 1024);
            $stored = $this->chamberLayers->record($body['value']);
            Response::json(200, ['status' => 'stored', 'stored' => $stored]);
        }
        if ($method === 'GET' && $path === '/api/v1/chamber-layers') {
            // The printer's chamber readings for one session, per layer. Read
            // like the layer index: behind the site's own access control.
            $monitorId = self::monitorQuery($request);
            $sessionId = self::positiveQuery($request, 'session_id', true);
            $since = $request->query('since');
            if ($since !== null && (!is_string($since)
                || preg_match('/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/D', $since) !== 1)) {
                throw new HttpError(422, 'since must be a cursor this API returned');
            }
            Response::json(200, $this->chamberLayers->forSession($monitorId, (int) $sessionId, $since));
        }
        if ($method === 'POST' && $path === '/api/v1/ingest/session-geometry') {
            // A session's job geometry, linked by hash. "missing" asks the
            // agent to upload the file and link again.
            $this->requireIngestToken($request);
            $body = $request->jsonBody(4096);
            Response::json(200, ['status' => $this->geometry->link($body['value'])]);
        }
        if ($method === 'PUT' && preg_match('#^/api/v1/ingest/geometry/([0-9a-f]{64})$#D', $path, $matches) === 1) {
            $this->requireIngestToken($request);
            $declaredHash = $request->header('X-Content-SHA256');
            if (!is_string($declaredHash) || !hash_equals($matches[1], $declaredHash)) {
                throw new HttpError(422, 'X-Content-SHA256 does not match URL');
            }
            if (strtolower($request->header('Content-Type') ?? '') !== GeometryRepository::MEDIA_TYPE) {
                throw new HttpError(415, 'Content-Type must be ' . GeometryRepository::MEDIA_TYPE);
            }
            $this->geometry->store($matches[1], $request->body(GeometryRepository::MAX_COMPRESSED_BYTES));
            Response::json(201, ['status' => 'stored']);
        }
        if ($method === 'GET' && $path === '/api/v1/geometry') {
            // The part geometry for one session's 3D preview, or null before
            // the monitor has published any. Behind the site's access control.
            $monitorId = self::monitorQuery($request);
            $sessionId = self::positiveQuery($request, 'session_id', true);
            Response::json(200, [
                'geometry' => $this->geometry->forSession($monitorId, (int) $sessionId, $request->basePath()),
            ]);
        }
        if ($method === 'GET' && preg_match('#^/api/v1/geometry/([0-9a-f]{64})$#D', $path, $matches) === 1) {
            $object = $this->geometry->object($matches[1]);
            if ($object === null) {
                throw new HttpError(404, 'geometry is unavailable');
            }
            $file = $this->mediaStore->absolutePath($object['path']);
            if (!is_file($file)) {
                Response::packedMedia($this->archive->packedBytes('geometry', $matches[1]), GeometryRepository::MEDIA_TYPE);
            }
            // Served as stored, still gzip: the viewer inflates it itself, so
            // no proxy or server compression setting can change what it reads.
            Response::media($file, GeometryRepository::MEDIA_TYPE, $object['size']);
        }
        if ($method === 'POST' && $path === '/api/v1/ingest/publications') {
            $this->requireIngestToken($request);
            $body = $request->jsonBody($this->config->maxManifestBytes());
            $manifest = ManifestValidator::validate($body['value']);
            Response::json(201, $this->publications->announce($manifest, $body['raw']));
        }
        if ($method === 'POST' && preg_match('#^/api/v1/ingest/publications/(sha256%3A[0-9a-f]{64}|sha256:[0-9a-f]{64})/commit$#D', $path, $matches) === 1) {
            $this->requireIngestToken($request);
            Response::json(200, $this->publications->commit(rawurldecode($matches[1])));
        }
        if ($method === 'PUT' && preg_match('#^/api/v1/ingest/publications/(sha256%3A[0-9a-f]{64}|sha256:[0-9a-f]{64})/media/([0-9a-f]{64})$#D', $path, $matches) === 1) {
            $this->requireIngestToken($request);
            $declaredHash = $request->header('X-Content-SHA256');
            if (!is_string($declaredHash) || !hash_equals($matches[2], $declaredHash)) {
                throw new HttpError(422, 'X-Content-SHA256 does not match URL');
            }
            $contentType = $request->header('Content-Type') ?? '';
            if (strtolower($contentType) !== 'image/jpeg') {
                throw new HttpError(415, 'Content-Type must be image/jpeg');
            }
            $this->publications->upload(
                rawurldecode($matches[1]), $matches[2], $request->body($this->config->maxMediaBytes())
            );
            Response::json(201, ['status' => 'stored']);
        }
        if ($method === 'GET' && $path === '/api/v1/sessions') {
            Response::json(200, ['sessions' => $this->review->sessions(self::limit($request, 50, 1, 100))]);
        }
        if ($method === 'POST' && $path === '/api/v1/sessions/archive') {
            if ($request->header('X-SLM-Archive-Action') !== '1'
                || $request->header('Sec-Fetch-Site') === 'cross-site') {
                throw new HttpError(403, 'same-origin session storage action is required');
            }
            $this->requireSessionDeleteToken($request);
            $body = $request->jsonBody(2048)['value'];
            $action = $body['action'] ?? null;
            unset($body['action']);
            if ($action === 'start') {
                Response::json(200, $this->archive->start($body));
            }
            if (!in_array($action, ['resume', 'restore', 'cancel'], true)
                || array_keys($body) !== ['id'] || !is_string($body['id'])) {
                throw new HttpError(422, 'invalid session storage action');
            }
            Response::json(200, $this->archive->step($body['id'], $action));
        }
        if ($method === 'POST' && preg_match('#^/api/v1/sessions/archive/([0-9a-f]{32})\.zip$#D', $path, $matches)) {
            // A native form submission streams to the browser's download
            // manager. No admin token in the URL or multi-GB JavaScript Blob.
            if ($request->header('Sec-Fetch-Site') === 'cross-site'
                || !is_string($_POST['token'] ?? null) || !$this->config->sessionDeleteToken()
                || !hash_equals($this->config->sessionDeleteToken(), $_POST['token'])) {
                throw new HttpError(403, 'session export authorization is required');
            }
            $id = $matches[1];
            header('Content-Type: application/zip');
            header('Content-Disposition: attachment; filename="slm-session-' . $id . '.zip"');
            header('Cache-Control: private, no-store');
            header('X-Content-Type-Options: nosniff');
            try {
                $this->export->write($id, fopen('php://output', 'wb'));
            } catch (\Throwable $error) {
                error_log("SLM session export {$id} failed: " . $error->getMessage());
                if (!headers_sent()) {
                    header_remove('Content-Disposition');
                    Response::json(503, ['error' => 'session export unavailable']);
                }
                // A failed stream must never get a valid ZIP footer.
            }
            exit;
        }
        if ($method === 'DELETE' && $path === '/api/v1/sessions') {
            if ($request->header('X-SLM-Session-Delete-Action') !== '1'
                || $request->header('Sec-Fetch-Site') === 'cross-site') {
                throw new HttpError(403, 'same-origin session deletion is required');
            }
            $this->requireSessionDeleteToken($request);
            $body = $request->jsonBody(2048);
            Response::json(200, $this->sessionDeletion->delete($body['value']));
        }
        if ($method === 'GET' && $path === '/api/v1/reviews') {
            $this->requireReviewToken($request);
            $monitorId = self::monitorQuery($request);
            $unassigned = $request->query('unassigned') === 'true';
            $sessionId = $unassigned ? null : self::positiveQuery($request, 'session_id', true);
            Response::json(200, ['reviews' => $this->layerReviews->currentForSession(
                $monitorId, $sessionId, $unassigned
            )]);
        }
        if ($method === 'GET' && preg_match('#^/api/v1/reviews/([1-9][0-9]*)$#D', $path, $matches) === 1) {
            $this->requireReviewToken($request);
            Response::json(200, ['reviews' => $this->layerReviews->history((int) $matches[1])]);
        }
        if ($method === 'POST' && $path === '/api/v1/reviews') {
            // A custom header prevents cross-site forms from writing through
            // ambient Directory Privacy Basic Auth. No CORS grant is sent.
            if ($request->header('X-SLM-Review-Action') !== '1'
                || $request->header('Sec-Fetch-Site') === 'cross-site') {
                throw new HttpError(403, 'same-origin review action is required');
            }
            $this->requireReviewToken($request);
            $body = $request->jsonBody(2048);
            Response::json(201, ['review' => $this->layerReviews->record(
                $body['value'], $request->reviewer()
            )]);
        }
        if ($method === 'GET' && $path === '/api/v1/layers/index') {
            // The whole build's timeline, without the per-layer detail. See
            // ReviewRepository::sessionIndex().
            $monitorId = self::monitorQuery($request);
            $unassigned = $request->query('unassigned') === 'true';
            $sessionId = $unassigned ? null : self::positiveQuery($request, 'session_id', true);
            $index = $this->review->sessionIndex(
                $monitorId,
                $sessionId,
                $unassigned,
                self::limit($request, 20000, 1, 50000),
                $request->basePath(),
            );
            Response::json(200, [
                'layers' => $index['layers'],
                // A build longer than the cap is reported rather than silently
                // shortened: a timeline missing its end is worse than a warning.
                'truncated' => $index['truncated'],
                'latest_id' => $this->review->latestPublicationId($monitorId, $sessionId, $unassigned),
                'session' => $this->review->sessionState($monitorId, $sessionId, $unassigned),
                // What the build is meant to be, so the viewer can say how
                // much of it has arrived. Null until a monitor that reads
                // the job descriptor has published into this session.
                // Served here because the viewer already refetches this
                // endpoint as layers land, which is when progress changes.
                'build' => $this->review->buildFacts($monitorId, $sessionId, $unassigned),
            ]);
        }
        if ($method === 'GET' && $path === '/api/v1/layers') {
            $monitorId = self::monitorQuery($request);
            $unassigned = $request->query('unassigned') === 'true';
            $sessionId = $unassigned ? null : self::positiveQuery($request, 'session_id', true);
            $limit = self::limit($request, 120, 1, 250);
            $ids = self::idsQuery($request);
            if ($ids !== null) {
                // Detail for layers the viewer has already located in the
                // session index, so it fetches the screenful it shows rather
                // than the build.
                Response::json(200, [
                    'layers' => $this->review->layersByIds(
                        $monitorId, $sessionId, $unassigned, $ids, $request->basePath()
                    ),
                ]);
            }
            $sinceId = self::sinceQuery($request);
            if ($sinceId !== null) {
                // Poll for what arrived, so a viewer following a live build never
                // reloads. Ordering by arrival is deliberate; see layersSince().
                $layers = $this->review->layersSince(
                    $monitorId, $sessionId, $unassigned, $sinceId, $limit, $request->basePath()
                );
                Response::json(200, [
                    'layers' => $layers,
                    'latest_id' => $layers === []
                        ? $sinceId
                        : $layers[count($layers) - 1]['id'],
                    'more' => count($layers) === $limit,
                    // Repeated on the poll so a session that was already open
                    // when its first job-bearing layer landed picks the total
                    // up, and so a build followed into a restarted run adopts
                    // that run's descriptor. One indexed row; see buildFacts().
                    'build' => $this->review->buildFacts($monitorId, $sessionId, $unassigned),
                    'session' => $this->review->sessionState($monitorId, $sessionId, $unassigned),
                ]);
            }
            $layers = $this->review->layers(
                $monitorId,
                $sessionId,
                $unassigned,
                self::beforeCursor($request),
                $limit,
                $request->basePath(),
            );
            Response::json(200, [
                'layers' => array_reverse($layers),
                // Exhausted only when the window came back short; a full window
                // may still be followed by nothing, and one empty fetch settles it.
                'next_before' => count($layers) < $limit ? null : self::cursorOf($layers[count($layers) - 1]),
                'latest_id' => $this->review->latestPublicationId($monitorId, $sessionId, $unassigned),
            ]);
        }
        if ($method === 'GET' && preg_match('#^/api/v1/media/([0-9a-f]{64})$#D', $path, $matches) === 1) {
            $media = $this->review->media($matches[1]);
            if ($media === null) {
                throw new HttpError(404, 'media is unavailable');
            }
            $path = $this->mediaStore->absolutePath($media['path']);
            if (!is_file($path)) {
                Response::packedMedia($this->archive->packedBytes('media', $matches[1]), $media['media_type']);
            }
            Response::media($path, $media['media_type'], $media['size']);
        }
        throw new HttpError(404, 'route was not found');
    }

    private function requireIngestToken(Request $request): void
    {
        // cPanel Directory Privacy owns HTTP Basic authentication. The agent
        // moves its ingest bearer to this header when Basic Auth is enabled.
        $authorization = $request->header('X-SLM-Ingest-Authorization') ?? $request->header('Authorization');
        if (!is_string($authorization) || !str_starts_with($authorization, 'Bearer ')) {
            throw new HttpError(401, 'ingest authorization is required');
        }
        $token = substr($authorization, 7);
        if (!hash_equals($this->config->ingestToken(), $token)) {
            throw new HttpError(403, 'ingest authorization is invalid');
        }
    }

    private function requireReviewToken(Request $request): void
    {
        $configured = $this->config->reviewToken();
        $authorization = $request->header('X-SLM-Review-Authorization');
        if (!is_string($authorization) || !str_starts_with($authorization, 'Bearer ')) {
            throw new HttpError(401, 'review authorization is required');
        }
        if (!hash_equals($configured, substr($authorization, 7))) {
            throw new HttpError(403, 'review authorization is invalid');
        }
    }

    private function requireSessionDeleteToken(Request $request): void
    {
        $configured = $this->config->sessionDeleteToken();
        if ($configured === null) {
            throw new HttpError(503, 'session storage token is not configured');
        }
        $authorization = $request->header('X-SLM-Session-Delete-Authorization');
        if (!is_string($authorization) || !str_starts_with($authorization, 'Bearer ')) {
            throw new HttpError(401, 'session storage authorization is required');
        }
        if (!hash_equals($configured, substr($authorization, 7))) {
            throw new HttpError(403, 'session storage authorization is invalid');
        }
    }

    /**
     * `ids=1,2,3`, or null when the caller did not ask for named layers.
     *
     * Bounded because it becomes an IN list: a viewer needs the layers around
     * its selection, not an arbitrary slice of the build.
     *
     * @return list<int>|null
     */
    private static function idsQuery(Request $request): ?array
    {
        $value = $request->query('ids');
        if ($value === null) {
            return null;
        }
        if ($value === '') {
            throw new HttpError(422, 'ids must not be empty');
        }
        $ids = [];
        foreach (explode(',', $value) as $item) {
            if (!ctype_digit($item) || (int) $item < 1) {
                throw new HttpError(422, 'ids must be positive integers');
            }
            $ids[] = (int) $item;
        }
        $ids = array_values(array_unique($ids));
        if (count($ids) > 120) {
            throw new HttpError(422, 'ids may name at most 120 layers');
        }
        return $ids;
    }

    private static function monitorQuery(Request $request): string
    {
        $monitorId = $request->query('monitor_instance_id');
        if (!is_string($monitorId) || preg_match('/^[0-9a-f-]{36}$/Di', $monitorId) !== 1) {
            throw new HttpError(422, 'monitor_instance_id is required');
        }
        return $monitorId;
    }

    private static function limit(Request $request, int $default, int $minimum, int $maximum): int
    {
        $value = $request->query('limit');
        if ($value === null) {
            return $default;
        }
        if (!ctype_digit($value) || (int) $value < $minimum || (int) $value > $maximum) {
            throw new HttpError(422, "limit must be between {$minimum} and {$maximum}");
        }
        return (int) $value;
    }

    private static function positiveQuery(Request $request, string $name, bool $required): ?int
    {
        $value = $request->query($name);
        if ($value === null && !$required) {
            return null;
        }
        if ($value === null || !ctype_digit($value) || (int) $value <= 0) {
            throw new HttpError(422, "{$name} must be a positive integer");
        }
        return (int) $value;
    }

    /**
     * The polling watermark, which is zero for a viewer that has seen nothing.
     * Rejecting zero would make the very first publication in the database
     * unreachable by the poll, since it asks for ids strictly greater.
     */
    private static function sinceQuery(Request $request): ?int
    {
        $value = $request->query('since_id');
        if ($value === null) {
            return null;
        }
        if (!ctype_digit($value)) {
            throw new HttpError(422, 'since_id must be a non-negative integer');
        }
        return (int) $value;
    }

    /**
     * The "load earlier" cursor. Build order is (run, layer, id), so paging back
     * through it needs all three: layer_index alone repeats across runs, and id
     * alone is arrival order, which is the ordering this cursor exists to avoid.
     *
     * @return array{run: int, layer: int, id: int}|null
     */
    private static function beforeCursor(Request $request): ?array
    {
        $run = $request->query('before_run_local_id');
        $layer = $request->query('before_layer_index');
        $id = $request->query('before_id');
        if ($run === null && $layer === null && $id === null) {
            return null;
        }
        // layer_index is zero-based, so it is validated separately from the ids.
        if ($run === null || $layer === null || $id === null
            || !ctype_digit($run) || !ctype_digit($layer) || !ctype_digit($id)
            || (int) $run <= 0 || (int) $id <= 0
        ) {
            throw new HttpError(422, 'before_run_local_id, before_layer_index and before_id must be sent together');
        }
        return ['run' => (int) $run, 'layer' => (int) $layer, 'id' => (int) $id];
    }

    /**
     * @param array<string, mixed> $layer
     * @return array{run: int, layer: int, id: int}
     */
    private static function cursorOf(array $layer): array
    {
        return [
            'run' => (int) $layer['run_local_id'],
            'layer' => (int) $layer['index'],
            'id' => (int) $layer['id'],
        ];
    }

    private function page(): string
    {
        $html = <<<'HTML'
<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="dark light">
  <title>SLM Remote Review</title>
  <link rel="stylesheet" href="{{asset:review.css}}">
</head>
<body>
  <div class="app">
    <header class="topbar">
      <div class="brand"><span class="brand-mark">SLM</span><div><strong data-i18n="brand.title">Remote review</strong><small data-i18n="brand.subtitle">Layer evidence</small></div></div>
      <label class="session-picker"><span data-i18n="session.label">Session</span><select id="session-select" aria-label="Review session" data-i18n-aria="session.aria"><option value="" data-i18n="session.loading">Loading sessions...</option></select></label>
      <div class="display-controls">
        <label class="language-picker"><span class="sr-only" data-i18n="language.label">Language</span><select id="language-select" aria-label="Language" data-i18n-aria="language.label"><option value="en">EN</option><option value="uk">УКР</option></select></label>
        <button id="theme-toggle" class="icon-toggle" type="button" aria-label="Use light theme" data-i18n-aria="theme.light"><span aria-hidden="true">&#9788;</span></button>
      </div>
      <button id="follow-toggle" class="follow-toggle" type="button" aria-pressed="true" title="Jump to each new layer as it arrives" data-i18n-title="follow.title">
        <span class="follow-dot"></span><span class="follow-text">Live</span>
      </button>
    </header>
    <main class="review-shell">
      <section class="selected-grid" aria-label="Live chamber and selected layer" data-i18n-aria="selected.aria">
        <article id="model-card" class="panel model-card">
          <h2 id="model-title" class="sr-only" data-i18n="model.title">3D preview</h2>
          <div id="model-stage" class="model-stage" data-state="absent" role="group" aria-labelledby="model-title" aria-describedby="model-caption">
            <div id="model-heading" class="model-heading"><span id="model-label">not available</span></div>
            <p id="model-empty" class="model-empty">The parts from the printer’s job file will appear here, cut at the selected layer and shaded by each layer’s result. Their geometry is not published to this site yet.</p>
            <div id="model-controls" class="stage-controls model-controls" role="group" aria-label="View controls" data-i18n-aria="view.controls" hidden>
              <button type="button" id="model-supports" aria-pressed="false" data-i18n="model.support" hidden>Support</button>
              <button type="button" id="model-pan" aria-pressed="false" aria-label="Pan: a drag moves the view" title="Pan: a drag moves the view" data-i18n-aria="model.pan" data-i18n-title="model.pan"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path fill="currentColor" d="M8 .8 5.4 3.4h1.9v3.9H3.4V5.4L.8 8l2.6 2.6V8.7h3.9v3.9H5.4L8 15.2l2.6-2.6H8.7V8.7h3.9v1.9L15.2 8l-2.6-2.6v1.9H8.7V3.4h1.9z"/></svg></button>
              <span class="stage-controls-divider" aria-hidden="true"></span>
              <button type="button" id="model-zoom-out" aria-label="Zoom out" data-i18n-aria="model.zoom_out" data-i18n-title="model.zoom_out">&minus;</button>
              <button type="button" id="model-reset" aria-label="Reset view" data-i18n-aria="model.reset" data-i18n-title="model.reset">
                <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3v4h4M2 7a6 6 0 1 1 1.5 5"/></svg>
              </button>
              <button type="button" id="model-zoom-in" aria-label="Zoom in" data-i18n-aria="model.zoom_in" data-i18n-title="model.zoom_in">+</button>
              <span class="stage-controls-divider" aria-hidden="true"></span>
              <button type="button" id="model-help" aria-controls="model-hint" aria-expanded="false" aria-label="3D controls help" data-i18n-aria="model.help" data-i18n-title="model.help">
                <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5"/><path d="M6 6a2 2 0 1 1 3 1.73C8.3 8.1 8 8.5 8 9.3M8 11.6v.1"/></svg>
              </button>
            </div>
            <p id="model-hint" class="model-hint" hidden></p>
          </div>
          <div id="model-legend" class="model-legend" hidden></div>
          <p id="model-caption" class="sr-only" hidden></p>
        </article>
        <div id="chamber-lightbox-backdrop" class="chamber-lightbox-backdrop" hidden></div>
        <article class="panel viewer-card">
          <div id="evidence-selector" class="evidence-selector" role="tablist" aria-label="Layer evidence views" data-i18n-aria="evidence.aria"></div>
          <div id="stage" class="stage">
            <div id="stage-viewport" class="stage-viewport">
              <img id="stage-image" class="stage-image" alt="" draggable="false">
            </div>
            <div id="stage-grid" class="stage-grid" role="list" hidden></div>
            <p id="stage-empty" class="stage-empty" data-i18n="evidence.none_frame">No frame selected.</p>
            <div class="stage-controls" role="group" aria-label="View controls" data-i18n-aria="view.controls">
              <button id="grid-toggle" class="grid-toggle" type="button" aria-pressed="false" aria-label="Show every view at once" data-i18n-aria="view.grid">
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg>
              </button>
              <button id="fill-toggle" class="fill-toggle" type="button" aria-pressed="false" aria-label="Fill the panel" data-i18n-aria="view.fill">
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><rect x="1.5" y="3.5" width="13" height="9" rx="1.5"/><path d="M5 6.5h6M5 9.5h6"/></svg>
              </button>
              <span class="stage-controls-divider" aria-hidden="true"></span>
              <button id="zoom-out" type="button" aria-label="Zoom out" data-i18n-aria="view.zoom_out">&minus;</button>
              <button id="zoom-reset" type="button" aria-label="Reset zoom" data-i18n-aria="view.zoom_reset">1&times;</button>
              <button id="zoom-in" type="button" aria-label="Zoom in" data-i18n-aria="view.zoom_in">+</button>
            </div>
          </div>
          <!-- The whole build, not the layers this service happens to hold. The
               scrubber below spans what has arrived; this spans what the job
               says will exist, so the gap between the two IS the upload lag and
               is meant to be visible. Hidden until a monitor publishes a job
               total. -->
          <div id="build-rail" class="build-rail" hidden>
            <span id="build-rail-name" class="build-rail-name"></span>
            <div id="build-rail-track" class="build-rail-track" role="slider" tabindex="0"
                 aria-label="Build progress" data-i18n-aria="build.aria"
                 aria-valuemin="1" aria-valuemax="1" aria-valuenow="1" aria-valuetext="">
              <div id="build-rail-received" class="build-rail-received"></div>
              <div id="build-rail-mark" class="build-rail-mark"></div>
              <div id="build-rail-bubble" class="scrub-bubble build-rail-bubble" aria-hidden="true" hidden></div>
            </div>
            <span id="build-rail-count" class="build-rail-count">
              <span id="build-rail-count-value"></span>
              <span id="build-rail-eta" class="build-rail-eta" hidden></span>
            </span>
          </div>
          <div class="timeline">
            <div id="scrubber" class="scrubber" role="slider" tabindex="0" aria-label="Layer timeline" data-i18n-aria="timeline.aria"
                 aria-valuemin="0" aria-valuemax="0" aria-valuenow="0" aria-valuetext="No layers">
              <canvas id="scrub-canvas" class="scrub-canvas" aria-hidden="true"></canvas>
              <div id="scrub-playhead" class="scrub-playhead" aria-hidden="true"></div>
              <div id="scrub-bubble" class="scrub-bubble" aria-hidden="true" hidden></div>
            </div>
            <div id="navigator" class="navigator" role="group" aria-label="Timeline zoom" data-i18n-aria="timeline.zoom">
              <canvas id="navigator-canvas" class="navigator-canvas" aria-hidden="true"></canvas>
              <div id="navigator-window" class="navigator-window" aria-hidden="true">
                <span class="navigator-grip navigator-grip-start"></span>
                <span class="navigator-grip navigator-grip-end"></span>
              </div>
            </div>
            <div class="timeline-foot">
              <div class="transport" role="group" aria-label="Timeline transport" data-i18n-aria="timeline.transport">
                <button id="finding-back" class="transport-button is-finding" type="button" aria-label="Previous flagged layer" data-i18n-aria="timeline.previous_finding">
                  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <path d="M9.8 3.4 5.2 8l4.6 4.6V3.4z"/>
                    <circle cx="12.1" cy="8" r="1.5"/>
                  </svg>
                </button>
                <button id="step-back" class="transport-button" type="button" aria-label="Previous layer" data-i18n-aria="timeline.previous">
                  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <path d="M11 3.6 5.6 8 11 12.4zM5 3.5h1.6v9H5z"/>
                  </svg>
                </button>
                <button id="play-back" class="transport-button" type="button" aria-pressed="false" aria-label="Play backwards through the build" data-i18n-aria="timeline.play_back">
                  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <path class="icon-play" d="M10.5 3.6 4 8l6.5 4.4z"/>
                    <path class="icon-pause" d="M5 3.5h2.2v9H5zm3.8 0H11v9H8.8z"/>
                  </svg>
                </button>
                <button id="play-toggle" class="transport-button" type="button" aria-pressed="false" aria-label="Play through the build" data-i18n-aria="timeline.play">
                  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <path class="icon-play" d="M5.5 3.6 12 8l-6.5 4.4z"/>
                    <path class="icon-pause" d="M5 3.5h2.2v9H5zm3.8 0H11v9H8.8z"/>
                  </svg>
                </button>
                <button id="step-forward" class="transport-button" type="button" aria-label="Next layer" data-i18n-aria="timeline.next">
                  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <path d="M5 3.6 10.4 8 5 12.4zM9.4 3.5H11v9H9.4z"/>
                  </svg>
                </button>
                <button id="finding-forward" class="transport-button is-finding" type="button" aria-label="Next flagged layer" data-i18n-aria="timeline.next_finding">
                  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                    <path d="M6.2 3.4 10.8 8l-4.6 4.6V3.4z"/>
                    <circle cx="3.9" cy="8" r="1.5"/>
                  </svg>
                </button>
              </div>
              <button id="play-speed" class="transport-button speed-button" type="button" data-speed="1" aria-label="Playback speed 1×">1×</button>
            </div>
            <div id="filmstrip" class="filmstrip" role="listbox" aria-label="Layer filmstrip" data-i18n-aria="timeline.filmstrip"></div>
          </div>
        </article>
        <section id="notice" class="notice" aria-live="polite" data-i18n="notice.loading">Loading committed sessions...</section>
        <aside class="panel evidence-card">
          <aside id="chamber-live" class="chamber-live" aria-label="Live chamber" data-i18n-aria="chamber.title">
            <div class="chamber-live-heading">
              <div class="chamber-live-title"><h2 data-i18n="chamber.title">Live chamber</h2><span id="chamber-meta" class="chamber-meta"></span></div>
              <span id="chamber-badge" class="chamber-badge" data-state="connecting"><span class="chamber-badge-dot" aria-hidden="true"></span><span id="chamber-badge-label" data-i18n="chamber.badge.connecting">Connecting</span></span>
              <button id="chamber-lightbox-close" class="chamber-lightbox-close" type="button" aria-label="Close enlarged video" data-i18n-aria="chamber.close" hidden>&times;</button>
            </div>
            <div id="chamber-media" class="chamber-media is-loading">
              <iframe id="chamber-live-player" title="Live chamber camera" data-i18n-aria="chamber.player" data-stream-url="{{stream_url}}" allow="autoplay; fullscreen" referrerpolicy="no-referrer" hidden></iframe>
              <span class="chamber-media-placeholder" aria-hidden="true"></span>
              <p id="chamber-live-status" class="chamber-media-message" role="status" data-i18n="chamber.connecting">Opening the video relay…</p>
              <div class="chamber-media-controls">
                <button id="chamber-lightbox-open" class="chamber-lightbox-open" type="button" aria-label="Enlarge video" data-i18n-aria="chamber.enlarge" title="Enlarge video" data-i18n-title="chamber.enlarge"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
              </div>
            </div>
          </aside>
          <div class="evidence-main">
            <div class="selected-heading"><div><p class="eyebrow selected-kicker"><span data-i18n="selected.eyebrow">SELECTED LAYER</span><span id="layer-position" class="layer-position"></span><span id="layer-view-note" class="layer-view-note"></span></p><h1 id="layer-title" data-i18n="selected.none">No layer</h1></div><span id="layer-severity" class="severity-badge severity-unknown" data-i18n="unknown">unknown</span></div>
            <p id="analysis-reason" class="analysis-reason" data-i18n="selected.prompt">Select a committed layer to inspect its result.</p>
            <div id="layer-stats" class="layer-stats"></div>
            <details id="metadata-details" class="metadata-details"><summary data-i18n="meta.summary">Technical details</summary><dl id="layer-facts"></dl></details>
            <details id="decision-details" class="metadata-details decision-details" hidden>
              <summary id="decision-summary" aria-disabled="true" tabindex="-1"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M12 6.5 13.3 10.7 17.5 12 13.3 13.3 12 17.5 10.7 13.3 6.5 12 10.7 10.7Z"/><circle cx="18" cy="6" r="1"/></svg><span data-i18n="review.title">CV assessment review</span><span id="decision-badge" class="decision-badge" data-i18n="review.unavailable">Unavailable</span></summary>
              <div class="decision-content">
                <p class="decision-explainer" data-i18n="review.explainer">Agree or disagree with the recorded CV assessment. This does not change alerts or printer state.</p>
                <form id="decision-unlock" class="decision-unlock"><label for="decision-token" data-i18n="review.token">Private review token</label><div><input id="decision-token" type="password" autocomplete="off" aria-label="Private review token" data-i18n-aria="review.token" required><button type="submit" data-i18n="review.unlock">Unlock</button></div></form>
                <button id="decision-lock" class="decision-lock" type="button" data-i18n="review.lock" hidden>Lock decisions</button>
                <p id="decision-status" class="decision-status" role="status" aria-live="polite"></p>
                <div id="decision-controls" hidden>
                  <label class="decision-note"><span data-i18n="review.note">Optional observation</span><textarea id="decision-note" maxlength="1000" rows="2"></textarea></label>
                  <div class="decision-buttons"><button id="decision-approve" type="button" data-i18n="review.approve">Approve CV</button><button id="decision-reject" type="button" data-i18n="review.reject">Reject CV</button></div>
                  <details id="decision-history" class="decision-history" hidden><summary data-i18n="review.history">Decision history</summary><ol id="decision-history-list"></ol></details>
                </div>
              </div>
            </details>
          </div>
        </aside>
      </section>
      <article id="chamber-log-card" class="panel chart-card chamber-log-card" hidden><div class="chart-heading"><div><p class="eyebrow" data-i18n="chamber_log.eyebrow">PRINTER PROCESS LOG</p><h2 data-i18n="chamber_log.title">Chamber atmosphere</h2></div><strong id="chamber-log-label">--</strong></div><div id="chamber-log-legend" class="chart-legend"></div><canvas id="chamber-log-chart" height="320" aria-label="Chamber atmosphere chart" data-i18n-aria="chamber_log.aria"></canvas><p class="chart-note"><span id="chamber-log-age" class="chamber-log-age" data-state="fresh"></span> <span data-i18n="chamber_log.note">From the printer’s own job log, summarised per printer layer: the line is the layer’s mean, the shaded band its lowest to highest reading, so a short spike inside a layer still shows. Supply-side readings (inlet pressure and flow, filter) are left out. A missing reading is a gap, never zero.</span></p></article>
      <section id="metrics-grid" class="metrics-grid" data-layout="quality-only">
        <article class="panel chart-card quality-chart-card"><div class="chart-heading"><div><p class="eyebrow" data-i18n="quality.eyebrow">MEASURED PER LAYER</p><h2 data-i18n="quality.title">Defect area</h2></div><strong id="defect-label">--</strong></div><div id="defect-legend" class="chart-legend"></div><canvas id="defect-chart" height="168" aria-label="Defect area chart" data-i18n-aria="quality.aria"></canvas><p id="defect-note" class="chart-note"></p></article>
        <article id="argon-chart-card" class="panel chart-card argon-chart-card" hidden><div class="chart-heading"><div><p class="eyebrow" data-i18n="argon_chart.eyebrow">CAPTURED WITH LAYER</p><h2 data-i18n="argon_chart.title">Argon channels</h2></div><strong id="argon-label">--</strong></div><div id="argon-legend" class="chart-legend argon-legend"></div><canvas id="argon-chart" height="168" aria-label="Argon snapshot chart" data-i18n-aria="argon_chart.aria"></canvas><p id="argon-runway" class="argon-runway" data-state="muted">Argon left: --</p><p class="chart-note" data-i18n="argon_chart.note">Values are never interpolated. On a build longer than this chart is wide, each pixel column shows the highest and lowest reading in it, and becomes a gap only where the whole column was unreadable.</p></article>
        <article id="scan-chart-card" class="panel chart-card scan-chart-card" hidden><div class="chart-heading"><div><p class="eyebrow" data-i18n="scan_chart.eyebrow">PRINTER TIMING</p><h2 data-i18n="scan_chart.title">Time per layer</h2></div><strong id="scan-label">--</strong></div><div id="scan-legend" class="chart-legend"></div><canvas id="scan-chart" height="168" aria-label="Time per layer chart" data-i18n-aria="scan_chart.aria"></canvas><p class="chart-note" data-i18n="scan_chart.note">Measured scan: previous layer’s after-recoat photo to this layer’s after-exposure photo, live watch only. Plan: the job file. Cycle: between consecutive layers’ captures. Layers planned at 0 s (nothing to expose) are skipped; other gaps are not recorded, never zero. The axis is capped at the 98th percentile.</p></article>
      </section>
      <section class="session-maintenance" aria-label="Session storage" data-i18n-aria="delete.aria">
        <p id="storage-summary" role="status"></p>
        <button id="archive-session-open" class="storage-button" type="button" hidden></button>
        <button id="archive-session-download" class="storage-button" type="button" data-i18n="archive.download" hidden>Download ZIP</button>
        <button id="archive-session-undo" class="storage-button" type="button" hidden></button>
        <button id="delete-session-open" class="danger-button" type="button" data-i18n="delete.open" hidden>Delete session</button>
      </section>
      <dialog id="archive-dialog" class="delete-session-dialog" aria-labelledby="archive-title">
        <form id="archive-form" method="post" target="_blank" rel="noopener">
          <h2 id="archive-title"></h2>
          <strong id="archive-session-name"></strong>
          <p id="archive-explanation"></p>
          <label id="archive-token-label"><span data-i18n="archive.token">Private session token</span><input id="archive-token" name="token" type="password" autocomplete="off" required></label>
          <progress id="archive-progress" aria-labelledby="archive-status" hidden></progress>
          <p id="archive-status" role="status" aria-live="polite"></p>
          <div class="delete-session-actions">
            <button type="button" id="archive-close" class="storage-button"></button>
            <button type="submit" id="archive-submit" class="storage-button"></button>
          </div>
        </form>
      </dialog>
      <dialog id="delete-session-dialog" class="delete-session-dialog">
        <form id="delete-session-form">
          <h2 data-i18n="delete.title">Delete remote session</h2>
          <p id="delete-session-description"></p>
          <label><span data-i18n="delete.confirm_label">Retype the exact session name</span><input id="delete-session-confirmation" type="text" autocomplete="off" required></label>
          <label><span data-i18n="delete.token_label">Private deletion token</span><input id="delete-session-token" type="password" autocomplete="off" required></label>
          <p id="delete-session-status" class="delete-session-status" role="status" aria-live="polite"></p>
          <div class="delete-session-actions"><button id="delete-session-cancel" type="button" data-i18n="delete.cancel">Cancel</button><button id="delete-session-confirm" class="danger-button" type="submit" data-i18n="delete.confirm">Delete remote session</button></div>
        </form>
      </dialog>
    </main>
  </div>
  <script src="{{asset:review.js}}" type="module"></script>
</body>
</html>
HTML;

        return strtr($html, [
            '{{asset:review.css}}' => self::asset('review.css'),
            '{{asset:review.js}}' => self::asset('review.js'),
            '{{stream_url}}' => htmlspecialchars($this->config->chamberStreamUrl() ?? '', ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8'),
        ]);
    }

    private static function reviewPage(): string
    {
        $html = <<<'HTML'
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Layer decisions · SLM review</title>
  <link rel="stylesheet" href="{{asset:review-queue.css}}">
</head>
<body>
  <header class="queue-header">
    <div><a class="back-link" href="./">← Remote review</a><h1>Layer decisions</h1><p>Compare published evidence with the recorded CV assessment.</p></div>
    <div class="session-controls"><label>Session <select id="session-select" aria-label="Session"><option value="">Unlock to load</option></select></label><button id="refresh-button" type="button">Refresh</button><button id="lock-button" type="button" hidden>Lock</button></div>
  </header>
  <main class="queue-layout">
    <aside id="queue-panel" class="queue-panel" hidden>
      <div class="queue-controls">
        <label>Show <select id="filter-select"><option value="pending">Awaiting review</option><option value="flagged">CV flagged</option><option value="all">All layers</option><option value="approved">Approved</option><option value="rejected">Rejected</option></select></label>
        <label>Layer <input id="layer-search" type="number" min="0" step="1" inputmode="numeric" placeholder="Any"></label>
      </div>
      <p id="queue-count" class="queue-count" aria-live="polite"></p>
      <div id="layer-list" class="layer-list" role="list" aria-label="Published layers"></div>
      <button id="show-more" class="show-more" type="button" hidden>Show more layers</button>
    </aside>
    <section class="decision-panel" aria-label="Selected layer decision">
      <form id="unlock-form" class="unlock-form">
        <h2>Unlock layer decisions</h2>
        <p>Enter the private review token. It stays in this browser tab's memory and is never added to a link.</p>
        <div><label>Review token <input id="review-token" type="password" autocomplete="off" required></label><button type="submit">Unlock</button></div>
      </form>
      <div id="notice" class="notice" role="status" aria-live="polite">Loading latest session…</div>
      <div class="decision-heading"><div><p class="eyebrow">PUBLISHED EVIDENCE</p><h2 id="layer-title">Select a layer</h2><p id="layer-time" class="muted"></p></div><span id="cv-severity" class="severity">—</span></div>
      <p id="cv-reason" class="cv-reason">Choose a layer from the list.</p>
      <p id="cv-meta" class="muted"></p>
      <div id="image-grid" class="image-grid" aria-label="Before, after, and analysis images"></div>
      <div id="review-form" class="review-form" hidden>
        <p class="review-context">Decision about the <strong>CV assessment</strong> of this layer. It does not change the monitor verdict or printer state.</p>
        <p id="current-review" class="current-review">Awaiting review</p>
        <label class="note-label">Optional observation <textarea id="review-note" maxlength="1000" rows="2" placeholder="What do you see? Where is it?"></textarea></label>
        <div class="decision-actions"><button id="approve-button" class="approve" type="button">Approve CV</button><button id="reject-button" class="reject" type="button">Reject CV</button></div>
        <label class="advance-label"><input id="advance-toggle" type="checkbox" checked> Open next unreviewed layer after saving</label>
        <p id="save-status" class="save-status" role="status" aria-live="polite"></p>
      </div>
      <details id="history-details" hidden><summary>Decision history</summary><ol id="review-history"></ol></details>
      <a id="viewer-link" class="viewer-link" href="./" hidden>Open this layer in full viewer ↗</a>
    </section>
  </main>
  <script src="{{asset:review-queue.js}}" type="module"></script>
</body>
</html>
HTML;
        return strtr($html, [
            '{{asset:review-queue.css}}' => self::asset('review-queue.css'),
            '{{asset:review-queue.js}}' => self::asset('review-queue.js'),
        ]);
    }

    /**
     * A static asset URL that changes when the asset does.
     *
     * The deploy overwrites assets in place, so without this the URL a browser
     * asks for after a deploy is byte-identical to the one it already holds.
     * Nothing sets Cache-Control on them, which leaves the browser free to
     * reuse its copy without revalidating -- so a fixed viewer goes on looking
     * unfixed until someone thinks to hard-reload, and the deploy that fixed it
     * looks like it failed. The mtime changes on every deploy and on nothing
     * else, so it is the version.
     *
     * Resolved from the running script, never from __DIR__: the deploy puts the
     * entry script and assets together in the web root while the application
     * itself lives outside it. If the file cannot be found the URL is emitted
     * bare, which is exactly what it was before.
     */
    private static function asset(string $file): string
    {
        $url = 'assets/' . $file;
        $script = $_SERVER['SCRIPT_FILENAME'] ?? '';
        if (!is_string($script) || $script === '') {
            return $url;
        }
        $path = dirname($script) . '/assets/' . $file;
        $stamp = is_file($path) ? filemtime($path) : false;
        return $stamp === false ? $url : $url . '?v=' . $stamp;
    }
}
