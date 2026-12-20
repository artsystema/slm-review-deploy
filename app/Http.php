<?php

declare(strict_types=1);

namespace SlmReview;

use JsonException;

final class HttpError extends \RuntimeException
{
    public function __construct(public readonly int $status, string $message)
    {
        parent::__construct($message);
    }
}

final class Request
{
    /** @param array<string, string> $server */
    private function __construct(private array $server)
    {
    }

    public static function fromGlobals(): self
    {
        /** @var array<string, string> $server */
        $server = $_SERVER;
        return new self($server);
    }

    public function method(): string
    {
        return strtoupper($this->server['REQUEST_METHOD'] ?? 'GET');
    }

    public function path(): string
    {
        $path = parse_url($this->server['REQUEST_URI'] ?? '/', PHP_URL_PATH);
        if (!is_string($path)) {
            throw new HttpError(400, 'request path is invalid');
        }
        $base = $this->basePath();
        if ($base !== '' && str_starts_with($path, $base . '/')) {
            $path = substr($path, strlen($base));
        }
        return '/' . ltrim($path, '/');
    }

    public function basePath(): string
    {
        $script = $this->server['SCRIPT_NAME'] ?? '/index.php';
        return rtrim(str_replace('/index.php', '', $script), '/');
    }

    public function query(string $name): ?string
    {
        $value = $_GET[$name] ?? null;
        return is_string($value) ? $value : null;
    }

    public function header(string $name): ?string
    {
        $normalized = strtoupper(str_replace('-', '_', $name));
        // PHP exposes these CGI headers without the usual HTTP_ prefix.
        $key = match ($normalized) {
            'CONTENT_TYPE', 'CONTENT_LENGTH' => $normalized,
            default => 'HTTP_' . $normalized,
        };
        $value = $this->server[$key] ?? null;
        return is_string($value) ? $value : null;
    }

    public function reviewer(): string
    {
        // Directory Privacy may expose the authenticated user through either
        // CGI variable. A missing variable is recorded honestly, without
        // claiming to identify a particular person.
        foreach (['REMOTE_USER', 'PHP_AUTH_USER'] as $key) {
            $value = $this->server[$key] ?? null;
            if (is_string($value) && preg_match('/^[\w.@-]{1,100}$/D', $value) === 1) {
                return $value;
            }
        }
        return 'review-token-holder';
    }

    public function authenticatedUser(): ?string
    {
        // Apache sets REMOTE_USER after Directory Privacy validates Basic Auth.
        // PHP_AUTH_USER alone can reflect an unverified client header.
        $value = $this->server['REMOTE_USER'] ?? null;
        return is_string($value) && preg_match('/^[\w.@-]{1,100}$/D', $value) === 1 ? $value : null;
    }

    public function jsonBody(int $maximumBytes): array
    {
        $contentType = $this->header('Content-Type') ?? '';
        if (!str_starts_with(strtolower($contentType), 'application/json')) {
            throw new HttpError(415, 'Content-Type must be application/json');
        }
        $body = $this->body($maximumBytes);
        try {
            $decoded = json_decode($body, true, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException $exception) {
            throw new HttpError(400, 'request body is not valid JSON');
        }
        if (!is_array($decoded) || array_is_list($decoded)) {
            throw new HttpError(400, 'request JSON must be an object');
        }
        return ['value' => $decoded, 'raw' => $body];
    }

    public function body(int $maximumBytes): string
    {
        $length = $this->server['CONTENT_LENGTH'] ?? null;
        if (is_string($length) && ctype_digit($length) && (int) $length > $maximumBytes) {
            throw new HttpError(413, 'request body exceeds size limit');
        }
        $body = file_get_contents('php://input');
        if (!is_string($body) || strlen($body) > $maximumBytes) {
            throw new HttpError(413, 'request body exceeds size limit');
        }
        return $body;
    }
}

final class Response
{
    /** @param array<string, mixed> $value */
    public static function json(int $status, array $value): never
    {
        http_response_code($status);
        header('Content-Type: application/json; charset=utf-8');
        header('Cache-Control: no-store');
        header('X-Content-Type-Options: nosniff');
        self::send(json_encode($value, JSON_THROW_ON_ERROR));
    }

    public static function html(string $html): never
    {
        http_response_code(200);
        header('Content-Type: text/html; charset=utf-8');
        header('Cache-Control: no-store');
        header('X-Content-Type-Options: nosniff');
        self::send($html);
    }

    /**
     * Write a text body, compressed when the client asked for it.
     *
     * A layer window is mostly repeated field names and identical metric keys,
     * and measured against this monitor's own published manifests it compresses
     * about ten to one. That matters here rather than in general: the reviewer
     * is read over a plant uplink or a phone, and the host is shared cPanel
     * where nothing guarantees the server has been configured to compress
     * application/json for us.
     *
     * gzip is used rather than a longer-lived scheme because it is the only
     * encoding PHP is certain to have. Compression is skipped for a body small
     * enough that the round trip dominates anyway, and skipped entirely if the
     * extension is missing so the response is still correct.
     */
    private static function send(string $body): never
    {
        $encodings = strtolower((string) ($_SERVER['HTTP_ACCEPT_ENCODING'] ?? ''));
        // Any value other than off/0 turns PHP's own output compression on, a
        // byte-size buffer included; compressing here as well would gzip the
        // body twice and the browser would see nothing it could read.
        $zlib = strtolower(trim((string) ini_get('zlib.output_compression')));
        $serverCompresses = $zlib !== '' && $zlib !== '0' && $zlib !== 'off';
        if (
            strlen($body) >= 1024
            && str_contains($encodings, 'gzip')
            && function_exists('gzencode')
            && !headers_sent()
            && !$serverCompresses
            && !in_array('Content-Encoding', array_map(
                static fn (string $header): string => strstr($header, ':', true) ?: '',
                headers_list(),
            ), true)
        ) {
            $compressed = gzencode($body, 6);
            if ($compressed !== false) {
                header('Content-Encoding: gzip');
                header('Vary: Accept-Encoding');
                $body = $compressed;
            }
        }
        header('Content-Length: ' . (string) strlen($body));
        echo $body;
        exit;
    }

    public static function packedMedia(?string $bytes, string $mediaType): never
    {
        if ($bytes === null) {
            throw new HttpError(404, 'media object is unavailable');
        }
        self::mediaHeaders($mediaType, strlen($bytes));
        echo $bytes;
        exit;
    }

    private static function mediaHeaders(string $mediaType, int $size): void
    {
        http_response_code(200);
        header('Content-Type: ' . $mediaType);
        header('Content-Length: ' . (string) $size);
        header('Cache-Control: private, max-age=31536000, immutable');
        header('X-Content-Type-Options: nosniff');
    }

    public static function media(string $path, string $mediaType, int $size): never
    {
        self::mediaHeaders($mediaType, $size);
        readfile($path);
        exit;
    }
}
