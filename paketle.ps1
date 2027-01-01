# Baskasina verilecek temiz paketi yapar: dagitim\Engelsiz-<surum>.zip
# Yalniz asagida adi gecen dosyalar girer; kayitlar, DNS ayari, anahtar girmez.
#   powershell -ExecutionPolicy Bypass -File paketle.ps1
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$out = Join-Path $PSScriptRoot "dagitim"
$app = Join-Path $out "Engelsiz"
if (Test-Path $app) { Remove-Item $app -Recurse -Force }
New-Item -ItemType Directory -Force "$app\lib", "$app\node" | Out-Null

$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
& $csc /nologo /target:winexe /platform:x64 /optimize+ /codepage:65001 "/win32icon:arayuz\engelsiz.ico" "/out:$app\Engelsiz.exe" /r:System.Web.Extensions.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.ServiceProcess.dll /r:System.Core.dll "arayuz\*.cs"
if ($LASTEXITCODE -ne 0) { throw "Derleme basarisiz." }

Copy-Item engelsiz.js, package.json $app
Copy-Item LICENSE "$app\LISANS.txt"
foreach ($name in "dns", "kayit-bolucu", "kopru", "proxy", "siteler", "sni", "temiz-dns", "tunel", "yontem") {
  Copy-Item "lib\$name.js" "$app\lib"
}
$node = (Get-Command node.exe).Source
if ((Get-AuthenticodeSignature $node).Status -ne "Valid") { throw "node.exe imzasi gecersiz: $node" }
Copy-Item $node "$app\node\node.exe"
Copy-Item "paket\NODE-LISANS.txt" "$app\node"
# Not Defteri icin: BOM ve CRLF.
$text = [IO.File]::ReadAllText("$PSScriptRoot\paket\OKU-BENI.txt") -replace "`r?`n", "`r`n"
[IO.File]::WriteAllText("$app\OKU-BENI.txt", $text, (New-Object Text.UTF8Encoding $true))

# Dosya saatleri ne zaman calisildigini gostermesin.
$day = [DateTime]::UtcNow.Date.AddHours(12)
Get-ChildItem $app -Recurse | ForEach-Object { $_.LastWriteTimeUtc = $day }
(Get-Item $app).LastWriteTimeUtc = $day

$zip = Join-Path $out "Engelsiz-$version.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
& "$env:WINDIR\System32\tar.exe" -a -c -f $zip -C $out Engelsiz
if ($LASTEXITCODE -ne 0) { throw "Zip yapilamadi." }
Write-Output "Hazir: $zip ($([math]::Round((Get-Item $zip).Length / 1MB, 1)) MB)"
