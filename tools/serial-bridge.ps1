param(
    [Parameter(Mandatory = $true)][string]$Port,
    [int]$Baud = 115200,
    [string]$Parity = 'None',
    [int]$DataBits = 8,
    [string]$StopBits = 'One',
    [int]$Timeout = 2000
)
# ---------------------------------------------------------------------------
# tools/serial-bridge.ps1 - line protocol serial bridge for lib/mewtocol.js
#
# Node has no serial API and this project stays dependency free, so the COM
# port lives in a long running PowerShell child process that lib/mewtocol.js
# spawns (transport: 'serial').  Protocol, one JSON object per line:
#
#   startup : {"ready":true,"port":"COM6","baud":115200}
#             or {"id":0,"error":"open failed: ..."} then exit 1
#   request : {"id":1,"tx":"%01#RT01\r"}
#   reply   : {"id":1,"rx":"%01$RT...\r","ms":37}
#             rx is "" when nothing arrived inside -Timeout ms
#             error is set when the port itself failed mid request
#
# The port is opened once, DiscardInBuffer() runs before every request so a
# late reply from a timed out frame cannot desynchronise the next one, and the
# process exits when stdin closes (the Node client ended or died).
# ASCII only on purpose: Windows PowerShell 5.1 mis-decodes non-BOM scripts.
# ---------------------------------------------------------------------------
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

function Send-Json($obj) {
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
}

$sp = New-Object System.IO.Ports.SerialPort
$sp.PortName = $Port
$sp.BaudRate = $Baud
$sp.Parity = [System.IO.Ports.Parity]$Parity
$sp.DataBits = $DataBits
$sp.StopBits = [System.IO.Ports.StopBits]$StopBits
$sp.Encoding = [Text.Encoding]::ASCII
$sp.ReadTimeout = 200
$sp.WriteTimeout = 1000
try {
    $sp.DtrEnable = $true
    $sp.RtsEnable = $true
} catch {
    # some drivers do not implement the handshake lines; not fatal
}

try {
    $sp.Open()
} catch {
    Send-Json @{ id = 0; error = ('open failed: ' + $_.Exception.Message) }
    exit 1
}

Send-Json @{ ready = $true; port = $Port; baud = $Baud; parity = $Parity; dataBits = $DataBits; stopBits = $StopBits }

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line.Length -eq 0) { continue }

    $req = $null
    try {
        $req = ConvertFrom-Json $line
    } catch {
        Send-Json @{ id = 0; error = 'bad request line' }
        continue
    }

    $sw = [Diagnostics.Stopwatch]::StartNew()
    $rx = ''
    $err = $null
    try {
        $sp.DiscardInBuffer()
        $bytes = [Text.Encoding]::ASCII.GetBytes([string]$req.tx)
        $sp.Write($bytes, 0, $bytes.Length)
        while ($sw.ElapsedMilliseconds -lt $Timeout) {
            Start-Sleep -Milliseconds 15
            if ($sp.BytesToRead -gt 0) {
                $rx += $sp.ReadExisting()
                if ($rx.IndexOf("`r") -ge 0) { break }
            }
        }
    } catch {
        $err = $_.Exception.Message
    }

    $out = @{ id = $req.id; rx = $rx; ms = $sw.ElapsedMilliseconds }
    if ($err) { $out.error = $err }
    Send-Json $out
}

try { $sp.Close() } catch { }
