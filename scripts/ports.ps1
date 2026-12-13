$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# Port -> USB identity, built from the device enumeration registry (fast, no WMI).
$identity = @{}
$usbRoot = 'HKLM:\SYSTEM\CurrentControlSet\Enum\USB'
foreach ($dev in (Get-ChildItem -LiteralPath $usbRoot -ErrorAction SilentlyContinue)) {
    if ($dev.PSChildName -notmatch '^VID_([0-9A-Fa-f]{4})&PID_([0-9A-Fa-f]{4})') { continue }
    $vid = $matches[1].ToUpper()
    $pidValue = $matches[2].ToUpper()
    foreach ($inst in (Get-ChildItem -LiteralPath $dev.PSPath -ErrorAction SilentlyContinue)) {
        $params = Join-Path $inst.PSPath 'Device Parameters'
        $port = (Get-ItemProperty -LiteralPath $params -Name PortName -ErrorAction SilentlyContinue).PortName
        if ($port -and -not $identity.ContainsKey($port)) {
            $identity[$port] = [pscustomobject]@{ vid = $vid; pid = $pidValue }
        }
    }
}

$rows = @()
$ports = @()
$comm = Get-ItemProperty -LiteralPath 'HKLM:\HARDWARE\DEVICEMAP\SERIALCOMM' -ErrorAction SilentlyContinue
if ($comm) {
    $ports = @($comm.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' } | ForEach-Object { [string]$_.Value })
}
if ($ports.Count -eq 0) {
    $ports = @([System.IO.Ports.SerialPort]::GetPortNames())
}

foreach ($name in ($ports | Sort-Object -Unique)) {
    if (-not $name) { continue }
    $id = $identity[$name]
    $rows += [pscustomobject]@{
        port         = $name
        device       = $name
        manufacturer = ''
        vid          = if ($id) { $id.vid } else { '' }
        pid          = if ($id) { $id.pid } else { '' }
    }
}

if ($rows.Count -eq 0) {
    '[]'
} else {
    ConvertTo-Json -InputObject @($rows) -Compress -Depth 3
}
