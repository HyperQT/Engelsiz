# Paketi gercekten kurar, dener ve siler. Bilgisayarin DNS ayarina dokunur:
# GitHub'in bos Windows'unda calismasi icin yazildi, kendi bilgisayarinda calistirma.
#   powershell -File test\kurulum.ps1 -Zip dagitim\Engelsiz-<surum>.zip
param([Parameter(Mandatory)][string]$Zip)
$ErrorActionPreference = "Stop"
if ($env:CI -ne "true") { throw "Yalniz CI'da calisir." }

$installed = Join-Path $env:ProgramFiles "Engelsiz"
$shortcut = Join-Path ([Environment]::GetFolderPath("CommonPrograms")) "Engelsiz.lnk"
$uninstallKey = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Engelsiz"
$failed = 0

function Test-That([string]$what, [bool]$ok) {
  if ($ok) { Write-Output "  TAMAM  $what" } else { Write-Output "  HATA   $what"; $script:failed++ }
}
function Get-Dns {
  $route = Get-NetRoute -DestinationPrefix "0.0.0.0/0" | Sort-Object RouteMetric | Select-Object -First 1
  (Get-DnsClientServerAddress -InterfaceIndex $route.InterfaceIndex -AddressFamily IPv4).ServerAddresses -join ","
}
function Wait-Until([scriptblock]$condition, [int]$seconds = 40) {
  for ($i = 0; $i -lt $seconds * 2; $i++) { if (& $condition) { return $true }; Start-Sleep -Milliseconds 500 }
  return $false
}
function Invoke-Engelsiz([string]$exe, [string]$arguments) {
  # Kabuk olmadan: indirilmis dosya icin cikan "acilsin mi?" penceresine burada basacak kimse yok.
  $info = New-Object Diagnostics.ProcessStartInfo $exe, $arguments
  $info.UseShellExecute = $false
  $run = [Diagnostics.Process]::Start($info)
  if ($run.WaitForExit(90000)) { return $run.ExitCode }
  Write-Host "  90 saniyede bitmedi: $arguments"
  Get-Process | Where-Object { $_.MainWindowTitle -or $_.Name -match "ngelsiz|^sc$|netsh|consent" } |
    Format-Table Id, Name, MainWindowTitle -AutoSize | Out-String | Write-Host
  foreach ($folder in $installed, (Split-Path $exe)) {
    Get-Content -LiteralPath "$folder\engelsiz-hizmet.txt" -Tail 30 -Encoding UTF8 -ErrorAction SilentlyContinue | Write-Host
  }
  $run.Kill()
  return -99
}
function Expand-Package([string]$name) {
  # Bosluklu ve Turkce harfli bir klasor: indirilenler gibi.
  $folder = Join-Path $env:RUNNER_TEMP ("$name " + [char]0x0130 + "ndirilen " + [char]0x015F)
  Expand-Archive $Zip $folder
  return Join-Path $folder "Engelsiz"
}
function Test-Working([string]$when) {
  Test-That "$when`: hizmet calisiyor" ((Get-Service Engelsiz -ErrorAction SilentlyContinue).Status -eq "Running")
  $ready = Wait-Until { (Get-Dns).StartsWith("127.0.0.1") } 30
  Test-That "$when`: DNS Engelsiz'de" $ready
  if (-not $ready) { throw "$when`: Engelsiz DNS'i devralmadi" }
  $answer = (Resolve-DnsName discord.com -Type A -Server 127.0.0.1 -DnsOnly).IPAddress -join ","
  Test-That "$when`: discord.com Engelsiz'e yonleniyor ($answer)" ($answer -eq "127.0.0.1")
  foreach ($site in "https://discord.com/api/v10/gateway", "https://www.wattpad.com/", "https://github.com/") {
    $code = & "$env:WINDIR\System32\curl.exe" -s -o NUL -m 20 -w "%{http_code}" $site
    Test-That "$when`: $site cevap verdi ($code)" ($code -ne "000")
  }
}

function Show-Log {
  Get-Content "$installed\engelsiz-hizmet.txt" -Tail 40 -Encoding UTF8 -ErrorAction SilentlyContinue | ForEach-Object { "  kayit: $_" }
}
trap { Write-Output "  HATA   $_"; Show-Log; exit 1 }

Write-Output "0) Engelsiz'in kapilarini tutanlar"
Get-NetTCPConnection -State Listen -LocalPort 53, 80, 443 -ErrorAction SilentlyContinue | ForEach-Object { "  TCP $($_.LocalAddress):$($_.LocalPort) $((Get-Process -Id $_.OwningProcess).Name)" }
Get-NetUDPEndpoint -LocalPort 53 -ErrorAction SilentlyContinue | ForEach-Object { "  UDP $($_.LocalAddress):53 $((Get-Process -Id $_.OwningProcess).Name)" }

$before = Get-Dns
Write-Output "Onceki DNS: $before"

Write-Output "1) Indirilen klasorden kur"
$app = Expand-Package "bir"
Set-Content -LiteralPath "$app\Engelsiz.exe" -Stream Zone.Identifier -Value "[ZoneTransfer]`r`nZoneId=3"
Set-Content -LiteralPath "$app\yabanci.txt" -Value "kopyalanmamali"
Test-That "kur cikis kodu 0" ((Invoke-Engelsiz "$app\Engelsiz.exe" "--kur") -eq 0)
Test-Working "kurulunca"
$path = (Get-CimInstance Win32_Service -Filter "Name='Engelsiz'").PathName
Test-That "hizmet Program Files'tan calisiyor" ($path -eq "`"$installed\Engelsiz.exe`" --hizmet")
$node = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like "*engelsiz.js*"
Test-That "motor paketteki node ile calisiyor" ($node.ExecutablePath -eq "$installed\node\node.exe")
Test-That "yabanci dosya kopyalanmadi" (-not (Test-Path "$installed\yabanci.txt"))
Test-That "Baslat menusu" (Test-Path $shortcut)
Test-That "uygulamalar listesi" ((Get-ItemProperty $uninstallKey).DisplayName -eq "Engelsiz")

Write-Output "2) Siradan kullanici dosyalari degistirememeli"
$write = [Security.AccessControl.FileSystemRights]"Write, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership"
$ordinary = "S-1-5-32-545", "S-1-5-11", "S-1-1-0", "S-1-5-4"
$open = @(Get-Item $installed) + @(Get-ChildItem $installed -Recurse) | Where-Object {
  (Get-Acl -LiteralPath $_.FullName).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object {
    $_.AccessControlType -eq "Allow" -and $ordinary -contains $_.IdentityReference.Value -and ($_.FileSystemRights -band $write) -ne 0
  }
}
Test-That "yazilabilir dosya yok ($(@($open).Count))" (@($open).Count -eq 0)

Write-Output "3) Indirilen klasor silinse de calisir"
Remove-Item -LiteralPath (Split-Path $app) -Recurse -Force
Restart-Service Engelsiz
Test-Working "yeniden baslayinca"

Write-Output "4) Durdur ve baslat"
Test-That "durdur" ((Invoke-Engelsiz "$installed\Engelsiz.exe" "--durdur") -eq 0)
Test-That "durunca DNS eski halinde" (Wait-Until { (Get-Dns) -eq $before })
Test-That "baslat" ((Invoke-Engelsiz "$installed\Engelsiz.exe" "--baslat") -eq 0)
Test-Working "baslatinca"

Write-Output "5) Ustune kur (guncelleme)"
$app = Expand-Package "iki"
Test-That "ustune kur" ((Invoke-Engelsiz "$app\Engelsiz.exe" "--kur") -eq 0)
Test-Working "guncelleyince"

Write-Output "6) Baska klasorden calisan eski kurulumu devral"
Test-That "kaldir" ((Invoke-Engelsiz "$installed\Engelsiz.exe" "--kaldir") -eq 0)
Test-That "kaldirinca DNS eski halinde" (Wait-Until { (Get-Dns) -eq $before })
$old = "C:\EskiEngelsiz"
Copy-Item $app $old -Recurse
New-Service -Name Engelsiz -BinaryPathName "`"$old\Engelsiz.exe`" --hizmet" -StartupType Automatic | Out-Null
Start-Service Engelsiz
Test-Working "eski yerinde"
Test-That "devral" ((Invoke-Engelsiz "$app\Engelsiz.exe" "--kur") -eq 0)
Test-Working "devralinca"
$path = (Get-CimInstance Win32_Service -Filter "Name='Engelsiz'").PathName
Test-That "artik Program Files'ta" ($path -like "*$installed*")

Write-Output "7) Tamamen sil"
Test-That "sil" ((Invoke-Engelsiz "$installed\Engelsiz.exe" "--sil --sessiz") -eq 0)
Test-That "klasor silindi" (Wait-Until { -not (Test-Path $installed) })
Test-That "hizmet yok" ($null -eq (Get-Service Engelsiz -ErrorAction SilentlyContinue))
Test-That "Baslat menusunde yok" (-not (Test-Path $shortcut))
Test-That "uygulamalar listesinde yok" (-not (Test-Path $uninstallKey))
Test-That "DNS eski halinde" (Wait-Until { (Get-Dns) -eq $before })
$code = & "$env:WINDIR\System32\curl.exe" -s -o NUL -m 20 -w "%{http_code}" https://github.com/
Test-That "internet calisiyor ($code)" ($code -eq "200")

if ($failed -gt 0) { Write-Output "$failed hata"; exit 1 }
Write-Output "Hepsi tamam."
