# Builds the firmware and prepares the files for upload in the web app (Devices → Firmware and OTA).
#
#   powershell -File firmware\tools\build-release.ps1
#
# Output in firmware\release\<version>\:
#   eink-<version>.bin         application for OTA (upload as "firmware.bin (OTA)")
#   eink-merged-<version>.bin  merged image from 0x0 for the web flasher (bootloader 0x0,
#                              partitions 0x8000, boot_app0 0xe000, application 0x10000)
#
# PlatformIO (pioarduino) builds the merged image itself as firmware.factory.bin via
# esptool merge-bin with the flash settings from platformio.ini (qio, 32 MB). If it is missing,
# the script merges it itself with esptool from PlatformIO. Nothing is flashed to the device.
#
#   On Windows set PLATFORMIO_CORE_DIR to a short path (e.g. <PIO_CORE_DIR>) first:
#   paths > 260 characters break the build.
$ErrorActionPreference = 'Stop'
$fw = Split-Path -Parent $PSScriptRoot
$coreDir = if ($env:PLATFORMIO_CORE_DIR) { $env:PLATFORMIO_CORE_DIR } else { Join-Path $HOME '.platformio' }

$verLine = Select-String -Path (Join-Path $fw 'src\app\version.h') -Pattern '#define FW_VERSION "([^"]+)"'
if (-not $verLine) { throw 'FW_VERSION not found in src/app/version.h' }
$version = $verLine.Matches[0].Groups[1].Value
Write-Host "eink firmware $version"

Push-Location $fw
try {
  python -m platformio run -e app
  if ($LASTEXITCODE -ne 0) { throw 'build failed' }
  $build = Join-Path $fw '.pio\build\app'
  $out = Join-Path $fw "release\$version"
  New-Item -ItemType Directory -Force $out | Out-Null
  $app = Join-Path $out "eink-$version.bin"
  $merged = Join-Path $out "eink-merged-$version.bin"
  Copy-Item (Join-Path $build 'firmware.bin') $app -Force

  $factory = Join-Path $build 'firmware.factory.bin'
  if (Test-Path $factory) {
    Copy-Item $factory $merged -Force
  } else {
    $bootApp0 = Get-ChildItem -Path (Join-Path $coreDir 'packages\framework-arduinoespressif32') -Recurse -Filter 'boot_app0.bin' | Select-Object -First 1
    python -m esptool --chip esp32s3 merge-bin -o $merged --flash-mode qio --flash-freq 80m --flash-size 32MB `
      0x0 (Join-Path $build 'bootloader.bin') 0x8000 (Join-Path $build 'partitions.bin') `
      0xe000 $bootApp0.FullName 0x10000 (Join-Path $build 'firmware.bin')
    if ($LASTEXITCODE -ne 0) { throw 'esptool merge-bin failed' }
  }

  # check: version in the binary (the server verifies it the same way) and SHA-256 to compare in the web app
  $bytes = [System.IO.File]::ReadAllBytes($app)
  $text = [System.Text.Encoding]::GetEncoding('iso-8859-1').GetString($bytes)
  if (-not $text.Contains("eink-fw/$version")) { throw "eink-fw/$version missing in $app" }
  foreach ($f in @($app, $merged)) {
    $h = (Get-FileHash -Algorithm SHA256 $f).Hash.ToLower()
    '{0,-28} {1,9} B  {2}' -f (Split-Path -Leaf $f), (Get-Item $f).Length, $h
  }
  Write-Host "Done. Upload in the web app: Devices → Firmware and OTA (first eink-$version.bin, then the merged image)."
} finally {
  Pop-Location
}
