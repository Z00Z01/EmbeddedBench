param(
    [Parameter(Mandatory = $true)][string]$Port,
    [int]$Baud = 115200,
    [Parameter(Mandatory = $true)][string]$SpoolDir
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$serial = New-Object System.IO.Ports.SerialPort($Port, $Baud, [System.IO.Ports.Parity]::None, 8, [System.IO.Ports.StopBits]::One)
$serial.ReadTimeout = 50
$serial.WriteTimeout = 1000
$serial.DtrEnable = $false
$serial.RtsEnable = $false

try {
    $serial.Open()
} catch {
    [Console]::Error.WriteLine("BENCH-ERROR " + $_.Exception.Message)
    exit 1
}

[Console]::Error.WriteLine("BENCH-READY")

$tick = 0
try {
    while ($true) {
        $chunk = $null
        try {
            $chunk = $serial.ReadExisting()
        } catch [System.TimeoutException] {
        } catch {
            break
        }
        if ($chunk -and $chunk.Length -gt 0) {
            [Console]::Out.Write($chunk)
            [Console]::Out.Flush()
        }

        if (Test-Path -LiteralPath $SpoolDir) {
            $files = @(Get-ChildItem -LiteralPath $SpoolDir -Filter '*.b64' -ErrorAction SilentlyContinue | Sort-Object Name)
            foreach ($file in $files) {
                try {
                    $base64 = [System.IO.File]::ReadAllText($file.FullName)
                    if ([string]::IsNullOrWhiteSpace($base64)) {
                        [System.IO.File]::Delete($file.FullName)
                        continue
                    }
                    $bytes = [System.Convert]::FromBase64String($base64)
                    $serial.Write($bytes, 0, $bytes.Length)
                    [System.IO.File]::Delete($file.FullName)
                } catch {
                    Start-Sleep -Milliseconds 20
                }
            }

            # hardware reset pulse; control JSON says which line to assert, how long, and how to release
            $resetFile = Join-Path $SpoolDir '!reset'
            if (Test-Path -LiteralPath $resetFile) {
                try {
                    $raw = [System.IO.File]::ReadAllText($resetFile)
                    [System.IO.File]::Delete($resetFile)
                    $ctl = $raw | ConvertFrom-Json
                    if ($null -ne $ctl.dtr) { $serial.DtrEnable = [bool]$ctl.dtr }
                    if ($null -ne $ctl.rts) { $serial.RtsEnable = [bool]$ctl.rts }
                    $hold = 120
                    if ($null -ne $ctl.holdMs) { $hold = [int]$ctl.holdMs }
                    Start-Sleep -Milliseconds $hold
                    if ($null -ne $ctl.releaseDtr) { $serial.DtrEnable = [bool]$ctl.releaseDtr } else { $serial.DtrEnable = $false }
                    if ($null -ne $ctl.releaseRts) { $serial.RtsEnable = [bool]$ctl.releaseRts } else { $serial.RtsEnable = $false }
                } catch {
                }
            }
        }

        Start-Sleep -Milliseconds 10

        # A yanked USB adapter often leaves ReadExisting returning '' forever;
        # notice the port leaving the OS list and exit so the host marks it dead.
        $tick++
        if ($tick % 25 -eq 0) {
            try { $names = [System.IO.Ports.SerialPort]::GetPortNames() } catch { $names = @() }
            if ($names -notcontains $Port) {
                [Console]::Error.WriteLine("BENCH-ERROR port $Port disappeared")
                exit 3
            }
        }
    }
} finally {
    try { if ($serial.IsOpen) { $serial.Close() } } catch { }
    try { $serial.Dispose() } catch { }
}
