$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$names = @('adb', 'hdc', 'openocd', 'esptool.py', 'esptool', 'arduino-cli', 'arm-none-eabi-gcc',
    'idf.py', 'st-info', 'st-flash', 'rkdeveloptool', 'dfu-util', 'xtensa-esp32-elf-gcc',
    'pio', 'cmake', 'ninja', 'python', 'node')
$rows = @()
foreach ($n in $names) {
    $cmd = Get-Command $n -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) {
        $rows += [pscustomobject]@{ name = $n; path = $cmd.Source }
    }
}

if ($rows.Count -eq 0) {
    '[]'
} else {
    ConvertTo-Json -InputObject @($rows) -Compress -Depth 3
}
