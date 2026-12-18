# JXL Encrypted Image Set Viewer - zero-dependency local server (Windows PowerShell).
# Serves ./dist on http://localhost:4173 and shuts itself down a few seconds
# after the app tab says goodbye (GET /__shutdown). Any real page load cancels
# a pending shutdown, so reloading the tab does not kill the server.
$port = 4173
$root = Join-Path $PSScriptRoot 'dist'

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$port/")
$listener.Prefixes.Add("http://127.0.0.1:$port/")
try {
  $listener.Start()
} catch {
  Write-Error "Could not start server on port $port (already in use?). Close the other instance and try again."
  exit 1
}

$mime = @{
  '.html' = 'text/html; charset=utf-8'
  '.js'   = 'text/javascript; charset=utf-8'
  '.css'  = 'text/css; charset=utf-8'
  '.wasm' = 'application/wasm'
  '.json' = 'application/json'
  '.png'  = 'image/png'
  '.svg'  = 'image/svg+xml'
  '.ico'  = 'image/x-icon'
  '.woff2' = 'font/woff2'
}

$shutdownAt = $null   # DateTime after which the server exits, if no page loads
$lastDocLoad = [DateTime]::MinValue  # last time a document (/, *.html) was served

while ($true) {
  # GetContext() would block forever, so wait in slices and check the
  # shutdown deadline in between (the beacon itself is the last request).
  $task = $listener.GetContextAsync()
  while (-not $task.Wait(500)) {
    if ($shutdownAt -and (Get-Date) -ge $shutdownAt) {
      $listener.Stop()
      exit 0
    }
  }
  if ($shutdownAt -and (Get-Date) -ge $shutdownAt) {
    $listener.Stop()
    exit 0
  }
  $ctx = $task.Result
  $req = $ctx.Request
  $res = $ctx.Response
  $path = $req.Url.AbsolutePath

  if ($path -eq '/__shutdown') {
    # tab closed: exit in 3s. Ignore beacons that arrive within 2s of a
    # document load — those are reload artifacts (unload fires on reload too
    # and can race ahead of the new page's request).
    if ((Get-Date) - $lastDocLoad -gt [TimeSpan]::FromSeconds(2)) {
      $shutdownAt = (Get-Date).AddSeconds(3)
    }
    $res.StatusCode = 200
    $res.Close()
    continue
  }

  # a real page load cancels a pending shutdown (but not favicon/asset hits)
  if ($path -eq '/' -or $path.EndsWith('.html')) {
    $shutdownAt = $null
    $lastDocLoad = Get-Date
  }

  $file = if ($path -eq '/' -or $path -eq '') { Join-Path $root 'index.html' } else { Join-Path $root ($path.TrimStart('/')) }
  # prevent path traversal outside dist
  $full = [System.IO.Path]::GetFullPath($file)
  $rootFull = [System.IO.Path]::GetFullPath($root)
  if (-not $full.StartsWith($rootFull) -or -not (Test-Path $full -PathType Leaf)) {
    $res.StatusCode = 404
    $res.Close()
    continue
  }
  $ext = [System.IO.Path]::GetExtension($full).ToLowerInvariant()
  $res.ContentType = if ($mime.ContainsKey($ext)) { $mime[$ext] } else { 'application/octet-stream' }
  $bytes = [System.IO.File]::ReadAllBytes($full)
  $res.ContentLength64 = $bytes.Length
  $res.OutputStream.Write($bytes, 0, $bytes.Length)
  $res.Close()
}
