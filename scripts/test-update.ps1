# Prawdziwa aktualizacja na Windowsie: instaluje bieżącą wersję, wystawia lokalnie nowszą
# i sprawdza, czy launcher sam się na nią zmieni. Uruchamiane w GitHub Actions.
$ErrorActionPreference = 'Stop'
$new = '99.0.0'

npm run dist
if ($LASTEXITCODE) { throw 'Budowanie obecnej wersji nie powiodło się' }
Move-Item dist dist-old
npm run dist -- "-c.extraMetadata.version=$new"
if ($LASTEXITCODE) { throw 'Budowanie nowej wersji nie powiodło się' }

$setup = (Get-ChildItem dist-old/*.exe)[0].FullName
Start-Process $setup -ArgumentList '/S' -Wait
$app = (Get-ChildItem "$env:LOCALAPPDATA/Programs" -Recurse -Filter 'DayClient Launcher.exe')[0]
Write-Host "Zainstalowano: $($app.VersionInfo.ProductVersion)"
if (-not (Test-Path "$($app.DirectoryName)/resources/banners/dayclient-banners.jar")) { throw 'Brak moda z banerami w instalacji' }
Set-Content "$($app.DirectoryName)/resources/app-update.yml" "provider: generic`nurl: http://127.0.0.1:8123`nupdaterCacheDirName: dayclient-launcher-updater"

$server = Start-Process python -ArgumentList '-m', 'http.server', '8123', '--bind', '127.0.0.1', '--directory', 'dist' -PassThru -RedirectStandardError server.log
try {
  $response = $null
  for ($i = 0; -not $response -and $i -lt 30; $i++) {
    try { $response = Invoke-WebRequest http://127.0.0.1:8123/latest.yml } catch { Start-Sleep 1 }
  }
  if ($response.StatusCode -ne 200) { throw 'Testowy serwer aktualizacji nie działa' }
  Start-Process $app.FullName
  $deadline = (Get-Date).AddMinutes(4)
  do {
    Start-Sleep 3
    $version = (Get-Item $app.FullName -ErrorAction SilentlyContinue).VersionInfo.ProductVersion
    $running = Get-Process 'DayClient Launcher' -ErrorAction SilentlyContinue
    $updated = $version -like "$new*" -and $running
  } until ($updated -or (Get-Date) -gt $deadline)
  Write-Host "Po aktualizacji: $version, launcher działa: $([bool]$running)"
  # Zrzut ekranu, żeby zobaczyć launcher na prawdziwym Windowsie.
  Start-Sleep 5
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $area = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $shot = New-Object System.Drawing.Bitmap $area.Width, $area.Height
  [System.Drawing.Graphics]::FromImage($shot).CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
  $shot.Save("$PWD/screenshot.png")
  if (-not $updated) { throw 'Launcher nie zaktualizował się sam' }
} finally {
  Write-Host '--- Dziennik aktualizacji'
  Get-Content "$env:APPDATA/.dayclient/launcher-logs/update.log" -ErrorAction SilentlyContinue
  Write-Host '--- Serwer'
  Get-Content server.log -ErrorAction SilentlyContinue
  Write-Host '--- Procesy i pliki'
  Get-Process | Where-Object Name -Match 'DayClient|Setup|old-uninstaller' | Format-Table Id, Name, Path, StartTime | Out-String -Width 200 | Write-Host
  Get-ChildItem "$($app.DirectoryName)/*.exe", "$env:LOCALAPPDATA/dayclient-launcher-updater" -Recurse -Depth 1 -ErrorAction SilentlyContinue | Format-Table LastWriteTime, Length, FullName | Out-String -Width 200 | Write-Host
  Get-Process 'DayClient Launcher' -ErrorAction SilentlyContinue | Stop-Process -Force
  Stop-Process $server -ErrorAction SilentlyContinue
}
