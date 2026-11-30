# Minimal static file server for previewing the page locally.
# Usage: powershell -ExecutionPolicy Bypass -File tools\serve.ps1 [-Port 8001]
param([int]$Port = 8001, [string]$Root = (Join-Path $PSScriptRoot '..\youtube-explorer'))

$Root = (Resolve-Path $Root).Path
$types = @{ '.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript'; '.css' = 'text/css'; '.json' = 'application/json';
            '.png' = 'image/png'; '.jpg' = 'image/jpeg'; '.svg' = 'image/svg+xml'; '.ico' = 'image/x-icon' }
$listener = [System.Net.HttpListener]::new()
$listener.Prefixes.Add("http://localhost:$Port/")
$listener.Start()
Write-Host "Serving $Root at http://localhost:$Port/"
try {
  while ($listener.IsListening) {
    $ctx = $listener.GetContext()
    $res = $ctx.Response
    try {
      $rel = [Uri]::UnescapeDataString($ctx.Request.Url.AbsolutePath.TrimStart('/'))
      if (-not $rel) { $rel = 'index.html' }
      $path = [IO.Path]::GetFullPath((Join-Path $Root $rel))
      if ($path.StartsWith($Root) -and (Test-Path $path -PathType Leaf)) {
        $bytes = [IO.File]::ReadAllBytes($path)
        $ext = [IO.Path]::GetExtension($path).ToLower()
        $res.ContentType = if ($types[$ext]) { $types[$ext] } else { 'application/octet-stream' }
        $res.Headers['Cache-Control'] = 'no-store'
        $res.ContentLength64 = $bytes.Length
        if ($ctx.Request.HttpMethod -ne 'HEAD') { $res.OutputStream.Write($bytes, 0, $bytes.Length) }
      } else { $res.StatusCode = 404 }
      Write-Host "$($ctx.Request.HttpMethod) /$rel $($res.StatusCode)"
    } catch { Write-Host "Error: $($_.Exception.Message)" }
    finally { try { $res.Close() } catch {} }
  }
} finally { $listener.Stop() }
