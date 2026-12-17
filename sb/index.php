<?php
// Прокси API Вятки на самом сайте: vyatkapoker.ru/sb/<путь> → бэкенд Supabase.
//
// Зачем: на мобильном интернете ТСПУ урывками режет TLS-соединения с адресом
// API-сервера (например, Safari iOS шлёт ClientHello в два пакета, второй не
// доходит), а соединение с самим сайтом у браузера уже открыто — страница
// грузится по нему. Запросы к /sb идут по тому же соединению и до хостинга
// доходят; дальше хостинг reg.ru сам ходит на бэкенд.
//
// Ограничения: websocket (realtime) через PHP не работает — приложение берёт
// его с прямого хоста. Пускаем только пути Supabase, upstream зашит: это не
// открытый прокси.

const UPSTREAMS = ['https://api.vyatkapoker.ru'];
const ALLOWED_PREFIXES = ['/rest/v1/', '/auth/v1/', '/storage/v1/', '/functions/v1/'];
const PASS_REQ = ['apikey', 'authorization', 'content-type', 'prefer', 'range', 'range-unit',
  'accept', 'accept-profile', 'content-profile', 'x-client-info', 'if-none-match',
  'if-modified-since', 'x-supabase-api-version', 'x-vp-token', 'origin',
  'access-control-request-method', 'access-control-request-headers'];
const PASS_RESP = ['content-type', 'content-range', 'content-profile', 'preference-applied',
  'location', 'cache-control', 'etag', 'last-modified', 'expires', 'content-disposition',
  'access-control-allow-origin', 'access-control-allow-methods',
  'access-control-allow-headers', 'access-control-expose-headers',
  'access-control-max-age', 'access-control-allow-credentials', 'vary'];

$uri = $_SERVER['REQUEST_URI'] ?? '/';
$pos = strpos($uri, '/sb/');
$path = $pos === false ? '' : substr($uri, $pos + 3);
$allowed = false;
foreach (ALLOWED_PREFIXES as $p) { if (strpos($path, $p) === 0) { $allowed = true; break; } }
if (!$allowed) { http_response_code(404); header('Content-Type: text/plain'); echo 'not found'; exit; }

// Хостинг сам PHP-ответы не сжимает: списки турниров и состояние комнаты без этого в разы тяжелее.
// Бинарные картинки из Storage повторно не сжимаем.
if (strpos($path, '/storage/v1/') !== 0 && !ini_get('zlib.output_compression')) ob_start('ob_gzhandler');

$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
$body = in_array($method, ['GET', 'HEAD'], true) ? null : file_get_contents('php://input');

$incomingHeaders = function_exists('getallheaders') ? getallheaders() : [];
if (!$incomingHeaders) {
  foreach ($_SERVER as $k => $v) {
    if (strpos($k, 'HTTP_') === 0) $incomingHeaders[str_replace('_', '-', substr($k, 5))] = $v;
  }
  if (!empty($_SERVER['CONTENT_TYPE'])) $incomingHeaders['Content-Type'] = $_SERVER['CONTENT_TYPE'];
}

$reqHeaders = [];
$hasAuth = false;
foreach ($incomingHeaders as $name => $value) {
  if (!in_array(strtolower($name), PASS_REQ, true)) continue;
  if (strtolower($name) === 'authorization') { if ($value === '') continue; $hasAuth = true; }
  $reqHeaders[] = $name . ': ' . $value;
}
// Authorization хостинг кладёт в окружение (см. .htaccess), а не в getallheaders()
if (!$hasAuth) {
  $auth = $_SERVER['HTTP_AUTHORIZATION'] ?? ($_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '');
  if ($auth !== '') $reqHeaders[] = 'Authorization: ' . $auth;
}
$clientIp = $_SERVER['HTTP_X_REAL_IP'] ?? ($_SERVER['REMOTE_ADDR'] ?? '');
if ($clientIp !== '') $reqHeaders[] = 'X-Forwarded-For: ' . $clientIp;
$reqHeaders[] = 'Expect:';   // без 100-continue: лишний круг на каждый POST

$isWrite = !in_array($method, ['GET', 'HEAD', 'OPTIONS'], true);
foreach (UPSTREAMS as $i => $base) {
  $respHeaders = [];
  $ch = curl_init($base . $path);
  curl_setopt_array($ch, [
    CURLOPT_CUSTOMREQUEST  => $method,
    CURLOPT_HTTPHEADER     => $reqHeaders,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_ENCODING       => '',       // upstream сжимает, curl распаковывает, сайт сожмёт заново
    CURLOPT_CONNECTTIMEOUT => 4,
    CURLOPT_TIMEOUT        => 30,
    CURLOPT_HEADERFUNCTION => function ($ch, $line) use (&$respHeaders) {
      $parts = explode(':', $line, 2);
      if (count($parts) === 2) $respHeaders[] = [strtolower(trim($parts[0])), trim($parts[1])];
      return strlen($line);
    },
  ]);
  if ($method === 'HEAD') curl_setopt($ch, CURLOPT_NOBODY, true);
  if ($body !== null) curl_setopt($ch, CURLOPT_POSTFIELDS, $body);
  $out = curl_exec($ch);
  $status = curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
  $errno = curl_errno($ch);
  $sent = curl_getinfo($ch, CURLINFO_PRETRANSFER_TIME) > 0;
  curl_close($ch);

  if ($errno === 0 && $status > 0) {
    http_response_code($status);
    foreach ($respHeaders as [$name, $value]) {
      if (in_array($name, PASS_RESP, true)) header($name . ': ' . $value, false);
    }
    header('X-Vyatka-Upstream: ' . $i);
    if ($out !== false && $method !== 'HEAD') echo $out;
    exit;
  }
  // Запись, ушедшая на upstream и оборвавшаяся, могла уже примениться — не повторяем.
  if ($isWrite && $sent) break;
}

http_response_code(502);
header('Content-Type: application/json');
echo '{"message":"upstream_unreachable"}';
