#requires -Version 5.1
param(
    [ValidateSet('wifi','mobile','wired','other','unknown')][string]$Network = 'unknown',
    [switch]$LocalOnly
)
$ErrorActionPreference = 'Stop'
$origin = '@ORIGIN@'
$wire = '@WIRE@'
$config = @'
@CONFIG@
'@ -split '\r?\n'
$nodes = @{}
$exits = @{}
foreach ($line in $config) {
    $kind, $address, $label = $line -split ' '
    if ($kind -eq 'pair') { $exits[$address] = $label }
    if ($kind -eq 'node') { $nodes[$address] = $label }
}
$curl = (Get-Command curl.exe -CommandType Application | Select-Object -First 1).Source
$rows = [Collections.Generic.List[string]]::new()
function Add-Row([string]$Line) {
    $rows.Add($Line)
    Write-Host $Line
}
function Get-NodeName($Address) {
    if (!$Address) { return '-' }
    if ($nodes.ContainsKey($Address)) { return $nodes[$Address] }
    return 'other'
}
function Get-Lookup($Name) {
    try {
        $task = [Net.Dns]::GetHostAddressesAsync($Name)
        if (!$task.Wait(4000)) { return '', '-' }
        $v4 = $task.Result | Where-Object AddressFamily -eq InterNetwork | Select-Object -First 1
        $v6 = if ($task.Result | Where-Object AddressFamily -eq InterNetworkV6) { 'yes' } else { 'no' }
        return $v4.IPAddressToString, $v6
    } catch { return '', '-' }
}
function ConvertTo-Hex([byte[]]$Bytes) {
    return [BitConverter]::ToString($Bytes).Replace('-', '').ToLowerInvariant()
}
function Test-DnsAnswer([byte[]]$Bytes, $IP, $Tier) {
    $data = ConvertTo-Hex $Bytes
    $prefix = $wire.Substring(0,4) + '81'
    $question = $wire.Substring(24)
    if ($data -match "^$($prefix)800001000100000000$($question)c00c00010001.{8}0004(.{8})$") {
        if ($Matches[1] -eq (ConvertTo-Hex ([Net.IPAddress]::Parse($IP).GetAddressBytes()))) { return 'ok' }
        return 'wrong-ip'
    }
    if ($data -eq "$($prefix)850001000000000000$question") {
        if ($Tier -in @('pro','pro-ru')) { return 'pro-refused' }
        return 'refused'
    }
    if ($data -eq "$($prefix)820001000000000000$question") { return 'servfail' }
    if ($data -eq "$($prefix)830001000000000000$question") { return 'nxdomain' }
    if ($data -eq "$($prefix)800001000000000000$question") { return 'nodata' }
    return 'invalid'
}
function Read-Bytes($Stream, [int]$Size, $Clock) {
    $buf = [byte[]]::new($Size)
    $pos = 0
    while ($pos -lt $Size) {
        $left = 6000 - $Clock.ElapsedMilliseconds
        if ($left -le 0) { throw [TimeoutException]::new() }
        $Stream.ReadTimeout = $left
        $count = $Stream.Read($buf, $pos, $Size - $pos)
        if (!$count) { throw [IO.EndOfStreamException]::new() }
        $pos += $count
    }
    return ,$buf
}
function Invoke-DnsCheck($Tier, $Name, $IP, $Protocol) {
    $client = $stream = $null
    $stage = 'network'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        if ($Protocol -eq 'udp') {
            $client = [Net.Sockets.UdpClient]::new()
            $client.Connect($IP, 53)
            $client.Client.ReceiveTimeout = 4500
            $null = $client.Send($query, $query.Length)
            $peer = [Net.IPEndPoint]::new([Net.IPAddress]::Any, 0)
            $data = $client.Receive([ref]$peer)
        } else {
            $stage = 'tcp'
            $port = if ($Protocol -eq 'dot') { 853 } else { 53 }
            $client = [Net.Sockets.TcpClient]::new()
            if (!$client.ConnectAsync($IP, $port).Wait(4000)) { return 'timeout' }
            $stream = $client.GetStream()
            if ($Protocol -eq 'dot') {
                $stage = 'tls'
                $stream = [Net.Security.SslStream]::new($stream, $false)
                if (!$stream.AuthenticateAsClientAsync($Name).Wait(4000)) { return 'timeout' }
            }
            $stream.WriteTimeout = 3000
            $stream.Write($frame, 0, $frame.Length)
            $stage = 'invalid'
            $length = Read-Bytes $stream 2 $clock
            $size = 256 * $length[0] + $length[1]
            if ($size -lt 12 -or $size -gt 4096) { return 'invalid' }
            $data = Read-Bytes $stream $size $clock
        }
        return Test-DnsAnswer $data $IP $Tier
    } catch {
        $err = $_.Exception.GetBaseException()
        if ($err -is [TimeoutException] -or $err.SocketErrorCode -in @('TimedOut','WouldBlock')) { return 'timeout' }
        return $stage
    } finally {
        if ($stream) { $stream.Dispose() }
        if ($client) { $client.Dispose() }
    }
}
function Invoke-HttpCheck($Test, $Name, $IP) {
    $path = '/'
    $options = @()
    if ($Test -eq 'free.doh') {
        $v6 = '-'
        $path = '/dns-query'
        $options = @('--resolve', "$($Name):443:$IP", '-H', 'Content-Type: application/dns-message',
                     '-H', 'Accept: application/dns-message', '--data-binary', "@$queryFile")
    } else {
        $addr, $v6 = Get-Lookup $Name
        if ($Test -eq 'beacon' -or $Test -like 'pool.*') { $path = '/ping' }
    }
    $fmt = '%{http_code}|%{time_namelookup}|%{time_connect}|%{time_appconnect}|%{time_starttransfer}|%{remote_ip}|%{content_type}'
    $meta = & $curl -q -4 --noproxy '*' -s --max-time 7 --max-filesize 4194304 -o $bodyFile -w $fmt @options "https://$Name$path"
    $rc = $LASTEXITCODE
    if (!$meta) { $meta = '000|0|0|0|0||' }
    $code, $dns, $tcp, $tls, $first, $remote, $mime = $meta -split '\|'
    $node = Get-NodeName $remote
    $result = switch ($rc) {
        6 { 'dns' }
        7 { 'tcp' }
        28 { 'timeout' }
        35 { 'tls' }
        { $_ -in 51,60,77 } { 'cert' }
        0 {
            if ($code -notlike '2??' -and ($code -notlike '3??' -or $Test -notlike 'site.*')) { 'http' }
            elseif ($Test -eq 'free.doh') {
                if (($mime -split ';')[0] -eq 'application/dns-message') {
                    Test-DnsAnswer ([IO.File]::ReadAllBytes($bodyFile)) $IP 'free'
                } else { 'invalid' }
            } elseif ($Test -like 'site.*') { 'ok' }
            else {
                try {
                    $data = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($bodyFile))
                    if ($false -eq $data.pereval) { 'direct' }
                    elseif ($true -ne $data.pereval -or $data.mode -ne 'proxy' -or $data.tier -cnotin @('free','pro','dedicated')) { 'invalid' }
                    elseif ($Test -like 'pool.*' -and $exits.ContainsKey($remote)) {
                        if ($data.tier -eq 'pro' -and $data.nodeIp -eq $exits[$remote]) { 'pro' } else { 'mismatch' }
                    }
                    elseif ($Test -like 'pool.*' -and $data.nodeIp -ne $remote) { 'mismatch' }
                    else { $data.tier }
                } catch { 'invalid' }
            }
        }
        default { 'network' }
    }
    Add-Row "$Test|$result|$node|$code|$dns|$tcp|$tls|$first|$v6"
    return $result
}

if (!$LocalOnly) { Write-Host "Отчёт будет отправлен на $origin для определения ASN и выдачи ID. Только локально: -LocalOnly" }
Write-Host 'Проверка | результат | узел | HTTP | DNS | TCP | TLS | первый байт (секунды) | IPv6'
Add-Row ('v2|windows|' + $Network.ToLowerInvariant())
$query = [byte[]]$(for ($i=0; $i -lt $wire.Length; $i+=2) { [Convert]::ToByte($wire.Substring($i,2),16) })
$frame = [byte[]](@(0,$query.Length) + $query)
$tmp = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString())
$null = [IO.Directory]::CreateDirectory($tmp)
$queryFile = Join-Path $tmp 'query'
$bodyFile = Join-Path $tmp 'body'
$report = Join-Path $tmp 'report'
try {
    [IO.File]::WriteAllBytes($queryFile, $query)
    $dedicated = $false
    foreach ($line in $config) {
        $kind, $key, $name, $ip = $line -split ' '
        if ($kind -eq 'dns') {
            $addr, $ipv6 = Get-Lookup $name
            $node = Get-NodeName $addr
            $result = if (!$addr) { 'dns' } elseif ($addr -eq $ip) { 'ok' } else { 'wrong-ip' }
            Add-Row "$key.bootstrap|$result|$node|000|0|0|0|0|$ipv6"
            foreach ($proto in 'udp','tcp','dot') {
                $result = Invoke-DnsCheck $key $name $ip $proto
                Add-Row "$key.$proto|$result|-|000|0|0|0|0|-"
            }
            if ($key -eq 'free') { $null = Invoke-HttpCheck 'free.doh' $name $ip }
        } elseif ($kind -eq 'https') {
            if ($dedicated -and $key -like 'pool.*') { continue }
            $result = Invoke-HttpCheck $key $name
            if ($key -eq 'beacon' -and $result -eq 'dedicated') { $dedicated = $true }
        }
    }
    [IO.File]::WriteAllLines($report, $rows, [Text.Encoding]::ASCII)
    $file = 'pereval-' + [Guid]::NewGuid().ToString('N').Substring(0,10) + '.txt'
    try {
        Copy-Item -LiteralPath $report -Destination (Join-Path $PWD $file) -ErrorAction Stop
        Write-Host "Локальный отчёт: $file"
    } catch { Write-Host 'Не удалось создать файл. Скопируйте строки выше.' }
    if ($LocalOnly) { return }
    $status = & $curl -q --noproxy '*' -s --max-time 10 --max-filesize 2048 -o $bodyFile -w '%{http_code}' -H "Origin: $origin" -H 'Content-Type: text/plain' --data-binary "@$report" "$origin/api/check/report"
    if ($LASTEXITCODE -eq 0 -and $status -eq '201') {
        $receipt = [IO.File]::ReadAllLines($bodyFile)
        if ($receipt[0] -cmatch '^PV-[A-F0-9]{16}$') {
            if ($receipt[1]) { Write-Host $receipt[1] }
            else { Write-Host 'Провайдер и ASN не определены' }
            Write-Host "ID проверки для поддержки: $($receipt[0])"
            return
        }
    }
    Write-Host 'Отправка не подтверждена. Передайте локальный отчёт поддержке.'
    exit 1
} finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force
}
