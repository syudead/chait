# 登録の間だけ、PC の Bluetooth の名前を変える。pair.ps1 が管理者として起動する。
# Muse アプリは MuseGadget で始まる名前の端末だけを一覧に出すが、Windows の API では名前を指定できないため。
# https://github.com/meta/muse-gadget-sdk/issues/387
# pair.ps1（-ParentId）が終わったら、途中で止められた場合も含めて元に戻す。
param([string]$Name, [int]$ParentId, [string]$Ready)
$ErrorActionPreference = 'Stop'

function Restart-Radio {
    # 切れなくても、入れ直すところまでは必ず進める
    Disable-PnpDevice -InstanceId $radio.InstanceId -Confirm:$false -ErrorAction Continue
    Start-Sleep 2
    Enable-PnpDevice -InstanceId $radio.InstanceId -Confirm:$false
    Start-Sleep 4
}

try {
    $radio = @(Get-PnpDevice -Class Bluetooth -Status OK | Where-Object { $_.InstanceId -match '^(USB|PCI)\\' })
    if ($radio.Count -ne 1) { throw "Bluetooth のアダプターを1つに決められません($($radio.Count)個)" }
    $radio = $radio[0]
    $key = "HKLM:\SYSTEM\CurrentControlSet\Enum\$($radio.InstanceId)\Device Parameters"
    $before = (Get-Item $key).GetValue('Local Name')
    try {
        New-ItemProperty $key 'Local Name' -PropertyType Binary -Value ([Text.Encoding]::ASCII.GetBytes("$Name`0")) -Force | Out-Null
        Restart-Radio
        Set-Content $Ready 'ok'
        Wait-Process -Id $ParentId -ErrorAction SilentlyContinue
    } finally {
        if ($null -ne $before) { New-ItemProperty $key 'Local Name' -PropertyType Binary -Value $before -Force | Out-Null }
        else { Remove-ItemProperty $key 'Local Name' -ErrorAction SilentlyContinue }
        Restart-Radio
    }
} catch {
    Set-Content $Ready "$_" -Encoding UTF8
}
