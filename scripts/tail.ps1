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

            # hardware reset pulse: RTS drives EN on most USB-UART bridges (esptool style)
            $resetFile = Join-Path $SpoolDir '!reset'
            if (Test-Path -LiteralPath $resetFile) {
                try {
                    [System.IO.File]::Delete($resetFile)
                    $serial.RtsEnable = $true
                    Start-Sleep -Milliseconds 120
                    $serial.RtsEnable = $false
                } catch {
                }
            }
        }

        Start-Sleep -Milliseconds 10
    }
} finally {
    try { if ($serial.IsOpen) { $serial.Close() } } catch { }
    try { $serial.Dispose() } catch { }
}
