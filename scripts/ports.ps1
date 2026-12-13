$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# Port -> USB identity, built from the device enumeration registry (fast, no WMI).
# The instance key is the closest thing Windows has to "this exact adapter":
#   - adapters with a burned-in serial use it as the key (stable across replug/ports)
#   - adapters without one use a port-path key like `6&2a3d4b5&0&0000`
#     (stable only while the cable stays in the same USB socket).
$identity = @{}
$usbRoot = 'HKLM:\SYSTEM\CurrentControlSet\Enum\USB'
foreach ($dev in (Get-ChildItem -LiteralPath $usbRoot -ErrorAction SilentlyContinue)) {
    if ($dev.PSChildName -notmatch '^VID_([0-9A-Fa-f]{4})&PID_([0-9A-Fa-f]{4})') { continue }
    $vid = $matches[1].ToUpper()
    $pidValue = $matches[2].ToUpper()
    foreach ($inst in (Get-ChildItem -LiteralPath $dev.PSPath -ErrorAction SilentlyContinue)) {
        $params = Join-Path $inst.PSPath 'Device Parameters'
        $port = (Get-ItemProperty -LiteralPath $params -Name PortName -ErrorAction SilentlyContinue).PortName
        if (-not $port -or $identity.ContainsKey($port)) { continue }

        $instance = [string]$inst.PSChildName
        $desc = [string](Get-ItemProperty -LiteralPath $inst.PSPath -Name DeviceDesc -ErrorAction SilentlyContinue).DeviceDesc
        if ($desc -like '*;*') { $desc = ($desc -split ';')[-1] }
        $loc = [string](Get-ItemProperty -LiteralPath $params -Name LocationInformation -ErrorAction SilentlyContinue).LocationInformation

        # A serial-number instance key has no '&'; path keys always contain one.
        $serial = if ($instance -and $instance -notmatch '&') { $instance } else { '' }
        $identity[$port] = [pscustomobject]@{
            vid = $vid; pid = $pidValue; serial = $serial
            location = if ($loc) { $loc } elseif ($instance -match '&') { $instance } else { '' }
            device = $desc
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
        device       = if ($id -and $id.device) { $id.device } else { $name }
        manufacturer = ''
        vid          = if ($id) { $id.vid } else { '' }
        pid          = if ($id) { $id.pid } else { '' }
        serial       = if ($id) { $id.serial } else { '' }
        location     = if ($id) { $id.location } else { '' }
    }
}

if ($rows.Count -eq 0) {
    '[]'
} else {
    ConvertTo-Json -InputObject @($rows) -Compress -Depth 3
}
