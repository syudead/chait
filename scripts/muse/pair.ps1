# chait を Muse アプリに端末として登録し、質問が来たらすぐ Muse に知らせられるようにする。最初に1回だけ実行する。
# Windows の Bluetooth を使い、登録の間だけその名前を変える(name.ps1。管理者の許可が要り、Bluetooth の機器が数秒切れる)。
# 登録の内容は chait のサーバーに渡し、この PC には残さない。
param([string]$Url = 'https://chait.syudead.workers.dev')
$ErrorActionPreference = 'Stop'
$MuseName = 'MuseGadget-chait'
$ProgressPreference = 'SilentlyContinue'

# Windows の Bluetooth の API は、標準の Windows PowerShell(5.1)からしか直接使えない
if ($PSVersionTable.PSVersion.Major -gt 5) {
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -Url $Url
    exit $LASTEXITCODE
}
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$env:PYTHONUTF8 = '1'

$token = [Environment]::GetEnvironmentVariable('MUSE_SDK_TOKEN', 'User')
if ($token -cnotmatch '^mgst_[A-Za-z0-9_-]{43}$') {
    throw 'ユーザー環境変数 MUSE_SDK_TOKEN に、https://gadgets.muse.ai/settings/sdk-tokens で発行したトークンを設定してください'
}
$secrets = "$PSScriptRoot\..\..\.prod.vars"
$owner = $null
if (Test-Path $secrets) {
    $found = Select-String -Path $secrets -Pattern '^\s*OWNER_TOKEN\s*=\s*"?([^"\s]+)"?\s*$'
    if ($found) { $owner = $found.Matches[0].Groups[1].Value }
}
if (-not $owner) {
    $typed = Read-Host 'chait の OWNER_TOKEN' -AsSecureString
    $owner = (New-Object Net.NetworkCredential '', $typed).Password
}

$root = "$env:LOCALAPPDATA\chait\muse"
$python = "$root\python\python.exe"
$sdk = '1c26f96031f60c2d2b5919a69bdad00d8e83db5c'
if (-not (Test-Path "$root\ready-$sdk")) {
    Write-Host "必要なものを $root に置いています(初回だけ、数分かかります)"
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [void][IO.Directory]::CreateDirectory($root)

    # 中身を確かめてから、圧縮ファイルの $From の下だけを $To に取り出す
    function Get-Part([string]$From, [string]$To, [string]$Source, [string]$Sha256) {
        $file = "$root\download.tmp"
        Invoke-WebRequest -UseBasicParsing $Source -OutFile $file
        $actual = (Get-FileHash $file -Algorithm SHA256).Hash
        if ($actual -ne $Sha256) { Remove-Item $file; throw "ダウンロードしたものが想定と違います: $Source ($actual)" }
        $zip = [IO.Compression.ZipFile]::OpenRead($file)
        try {
            foreach ($entry in $zip.Entries) {
                if (-not $entry.Name -or -not $entry.FullName.StartsWith($From)) { continue }
                $path = Join-Path $To $entry.FullName.Substring($From.Length)
                [void][IO.Directory]::CreateDirectory((Split-Path $path))
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $path, $true)
            }
        } finally { $zip.Dispose() }
        Remove-Item $file
    }
    Get-Part 'tools/' "$root\python" 'https://api.nuget.org/v3-flatcontainer/python/3.13.17/python.3.13.17.nupkg' `
        'dce409744b088f94c6e37ba41f8100c384c27e029e843237364c602d30d475e5'
    & $python -m pip install -q --no-warn-script-location --disable-pip-version-check --only-binary :all: `
        cryptography==51.0.1 websockets==17.4 certifi==2026.11.20
    if ($LASTEXITCODE) { throw '部品を入れられませんでした' }
    Get-Part "muse-gadget-sdk-$sdk/linux/src/musegadget/" "$root\python\Lib\site-packages\musegadget" `
        "https://github.com/facebookincubator/muse-gadget-sdk/archive/$sdk.zip" `
        '58f0dcfa7be9d213af2b583887746f9e913f1bd2f7e22f59335491508b6cbb34'
    Set-Content "$root\ready-$sdk" ''
}

. "$PSScriptRoot\bridge.ps1"
$problem = [MuseBridge]::Problem()
if ($problem) { throw "登録できません: $problem" }

$ready = "$root\name.txt"
Remove-Item $ready -ErrorAction SilentlyContinue
Write-Host '管理者の許可を求める画面が出たら「はい」を選んでください'
Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -ArgumentList `
    "-NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\name.ps1`" -Name $MuseName -ParentId $PID -Ready `"$ready`""
for ($i = 0; -not (Test-Path $ready) -and $i -lt 60; $i++) { Start-Sleep 1 }
Start-Sleep 1
$state = if (Test-Path $ready) { (Get-Content $ready -Raw -Encoding UTF8).Trim() } else { '時間切れ' }
if ($state -ne 'ok') { throw "Bluetooth の名前を変えられませんでした: $state" }

$info = New-Object Diagnostics.ProcessStartInfo $python, "`"$PSScriptRoot\pair.py`" $Url"
$ok = Invoke-MusePairing $info $token -Done 'result paired' -Prepare { param($to) $to.WriteLine($token); $to.WriteLine($owner) }
if (-not $ok) { throw '登録できませんでした。Muse アプリに端末が残っていたら削除し、もう一度実行してください' }
Write-Host '登録しました。chait で muse に質問すると、Muse の新しいサイドチャットに通知が届きます'
