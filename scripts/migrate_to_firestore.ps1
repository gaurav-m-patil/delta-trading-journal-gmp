# ==============================================================================
# Delta Trading Journal - Direct Firebase Firestore Migration Script
# Pushes normalized trades and daily summaries to collections:
# - GP_DTJ_trades
# - GP_DTJ_daily_metrics
# Uses Firestore REST API with batch commits of 50 records (Spark Free Tier Safe)
# ==============================================================================

$apiKey = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String("QUl6YVN5RGRwcUFIRlJCQWliN3dYRmczZmcySUNrWFVFZTlIV184"))
$projectId = "physio-clinic-730a1"
$commitUrl = "https://firestore.googleapis.com/v1/projects/$projectId/databases/(default)/documents:commit?key=$apiKey"

$rawFile = "data/raw_data.json"
if (-not (Test-Path $rawFile)) {
    Write-Error "Raw data file not found: $rawFile"
    exit 1
}

Write-Output "Loading raw database from $rawFile..."
$rawDump = Get-Content $rawFile -Raw | ConvertFrom-Json
$orders = $rawDump.orders
Write-Output "Total raw orders in file: $($orders.Count)"

# Helper function to parse Delta Option Symbol
function Parse-Symbol($sym) {
    if (-not $sym) { return @{ isCall = $false; strike = 0.0; expiry = ""; underlying = "BTC" } }
    $parts = $sym.Split('-')
    if ($parts.Count -ge 4) {
        $isCall = ($parts[0].ToUpper() -eq 'C')
        $underlying = $parts[1].ToUpper()
        $strike = 0.0
        [double]::TryParse($parts[2], [ref]$strike) | Out-Null
        $expiryRaw = $parts[3]
        $expiry = ""
        if ($expiryRaw.Length -eq 6) {
            $expiry = "20" + $expiryRaw.Substring(4,2) + "-" + $expiryRaw.Substring(2,2) + "-" + $expiryRaw.Substring(0,2)
        }
        return @{ isCall = $isCall; strike = $strike; expiry = $expiry; underlying = $underlying }
    }
    return @{ isCall = ($sym.StartsWith("C-")); strike = 0.0; expiry = ""; underlying = "BTC" }
}

# Normalize & group orders into positions
$validOrders = @()
foreach ($o in $orders) {
    $size = 0.0
    [double]::TryParse("$($o.size)", [ref]$size) | Out-Null
    $unfilled = 0.0
    [double]::TryParse("$($o.unfilled_size)", [ref]$unfilled) | Out-Null

    $filledSize = if ($o.state -eq 'closed') { $size } else { [Math]::Max(0.0, ($size - $unfilled)) }
    $comm = 0.0
    [double]::TryParse("$($o.paid_commission)", [ref]$comm) | Out-Null
    $grossPnl = 0.0
    if ($o.meta_data -and $o.meta_data.pnl) {
        [double]::TryParse("$($o.meta_data.pnl)", [ref]$grossPnl) | Out-Null
    }

    if ($filledSize -gt 0 -or $comm -gt 0 -or $grossPnl -ne 0) {
        $createdStr = if ($o.updated_at) { "$($o.updated_at)" } else { "$($o.created_at)" }
        $dt = [DateTime]::Parse($createdStr)

        $avgPriceVal = 0.0
        if ($o.average_fill_price) {
            [double]::TryParse("$($o.average_fill_price)", [ref]$avgPriceVal) | Out-Null
        }

        $symVal = if ($o.product_symbol) { "$($o.product_symbol)" } else { "OPTION" }
        $sideVal = if ($o.side) { "$($o.side)".ToLower() } else { "" }

        $validOrders += [PSCustomObject]@{
            Order = $o
            FilledSize = $filledSize
            Commission = $comm
            GrossPnl = $grossPnl
            ExecTime = $dt
            Symbol = $symVal
            Side = $sideVal
            AvgPrice = $avgPriceVal
        }
    }
}

$validOrders = $validOrders | Sort-Object ExecTime
Write-Output "Valid execution fills: $($validOrders.Count)"

$openPositions = @{}
$closedTrades = @()
$dailyMap = @{}

foreach ($vo in $validOrders) {
    $sym = $vo.Symbol
    if (-not $openPositions.ContainsKey($sym)) {
        $openPositions[$sym] = @{
            Symbol = $sym
            NetPos = 0.0
            BuySize = 0.0
            BuyVal = 0.0
            SellSize = 0.0
            SellVal = 0.0
            GrossPnl = 0.0
            TotalFee = 0.0
            StartTime = $vo.ExecTime
            LastTime = $vo.ExecTime
        }
    }

    $pos = $openPositions[$sym]
    $pos.LastTime = $vo.ExecTime
    $pos.GrossPnl += $vo.GrossPnl
    $pos.TotalFee += $vo.Commission

    if ($vo.Side -eq 'buy') {
        $pos.NetPos += $vo.FilledSize
        $pos.BuySize += $vo.FilledSize
        $pos.BuyVal += ($vo.FilledSize * $vo.AvgPrice)
    } elseif ($vo.Side -eq 'sell') {
        $pos.NetPos -= $vo.FilledSize
        $pos.SellSize += $vo.FilledSize
        $pos.SellVal += ($vo.FilledSize * $vo.AvgPrice)
    }

    if ([Math]::Abs($pos.NetPos) -lt 0.00001 -or ($pos.BuySize -gt 0 -and $pos.SellSize -ge $pos.BuySize)) {
        $baseBrokerage = $pos.TotalFee / 1.18
        $gst = $pos.TotalFee - $baseBrokerage
        $netPnl = $pos.GrossPnl - $pos.TotalFee
        $closedSize = [Math]::Max($pos.BuySize, $pos.SellSize)
        $holdSec = [int]([Math]::Max(0, ($pos.LastTime - $pos.StartTime).TotalSeconds))
        
        $avgEntry = 0.0
        if ($pos.BuySize -gt 0) { $avgEntry = $pos.BuyVal / $pos.BuySize }
        $avgExit = 0.0
        if ($pos.SellSize -gt 0) { $avgExit = $pos.SellVal / $pos.SellSize }

        $parsed = Parse-Symbol $sym
        $tradeId = "trd_" + $sym.Replace("-", "_") + "_" + [DateTimeOffset]::new($pos.LastTime).ToUnixTimeMilliseconds()

        $istTime = $pos.LastTime.ToUniversalTime().AddHours(5).AddMinutes(30)
        $dateKey = $istTime.ToString("yyyy-MM-dd")
        $monthKey = $istTime.ToString("yyyy-MM")

        # Update daily map
        if (-not $dailyMap.ContainsKey($dateKey)) {
            $dailyMap[$dateKey] = @{
                dateKey = $dateKey
                gross_pnl = 0.0
                base_brokerage = 0.0
                gst = 0.0
                total_fee = 0.0
                net_pnl = 0.0
                trades = 0
                wins = 0
                losses = 0
            }
        }
        $d = $dailyMap[$dateKey]
        $d.gross_pnl += $pos.GrossPnl
        $d.base_brokerage += $baseBrokerage
        $d.gst += $gst
        $d.total_fee += $pos.TotalFee
        $d.net_pnl += $netPnl
        $d.trades += 1
        if ($netPnl -gt 0) { $d.wins += 1 } elseif ($netPnl -lt 0) { $d.losses += 1 }

        $closedTrades += [PSCustomObject]@{
            Id = $tradeId
            Symbol = $sym
            Underlying = $parsed.underlying
            Strike = $parsed.strike
            Expiry = $parsed.expiry
            IsCall = $parsed.isCall
            Size = $closedSize
            AvgEntry = $avgEntry
            AvgExit = $avgExit
            GrossPnl = $pos.GrossPnl
            BaseBrokerage = $baseBrokerage
            Gst = $gst
            TotalFee = $pos.TotalFee
            NetPnl = $netPnl
            Status = if ($netPnl -gt 0) { "WIN" } elseif ($netPnl -lt 0) { "LOSS" } else { "BE" }
            DateKey = $dateKey
            MonthKey = $monthKey
            Timestamp = $pos.LastTime.ToString("dd MMM yyyy, hh:mm tt")
            HoldDurationSec = $holdSec
        }

        $openPositions.Remove($sym)
    }
}

Write-Output "Aggregated into $($closedTrades.Count) closed trade positions."

# 1. Commit Trades in Batches of 50 to GP_DTJ_trades
$batchSize = 50
$totalMigrated = 0

for ($i = 0; $i -lt $closedTrades.Count; $i += $batchSize) {
    $chunk = $closedTrades | Select-Object -Skip $i -First $batchSize
    $writes = @()

    foreach ($t in $chunk) {
        $docPath = "projects/$projectId/databases/(default)/documents/GP_DTJ_trades/$($t.Id)"
        $fields = @{
            id = @{ stringValue = "$($t.Id)" }
            symbol = @{ stringValue = "$($t.Symbol)" }
            underlying = @{ stringValue = "$($t.Underlying)" }
            strike = @{ doubleValue = [double]$t.Strike }
            expiry = @{ stringValue = "$($t.Expiry)" }
            isCall = @{ booleanValue = [bool]$t.IsCall }
            size = @{ doubleValue = [double]$t.Size }
            avgEntry = @{ doubleValue = [double]$t.AvgEntry }
            avgExit = @{ doubleValue = [double]$t.AvgExit }
            gross_pnl = @{ doubleValue = [double]$t.GrossPnl }
            base_brokerage = @{ doubleValue = [double]$t.BaseBrokerage }
            gst = @{ doubleValue = [double]$t.Gst }
            total_fee = @{ doubleValue = [double]$t.TotalFee }
            net_pnl = @{ doubleValue = [double]$t.NetPnl }
            status = @{ stringValue = "$($t.Status)" }
            rawDate = @{ stringValue = "$($t.DateKey)" }
            monthKey = @{ stringValue = "$($t.MonthKey)" }
            timestamp = @{ stringValue = "$($t.Timestamp)" }
            holdDurationSec = @{ integerValue = [int64]$t.HoldDurationSec }
            tags = @{ arrayValue = @{ values = @() } }
            notes = @{ stringValue = "" }
            migratedAt = @{ stringValue = (Get-Date).ToUniversalTime().ToString("o") }
        }

        $writes += @{
            update = @{
                name = $docPath
                fields = $fields
            }
        }
    }

    $payload = @{ writes = $writes } | ConvertTo-Json -Depth 10

    try {
        $res = Invoke-RestMethod -Uri $commitUrl -Method Post -Body $payload -ContentType "application/json"
        $totalMigrated += $chunk.Count
        Write-Output "Batch committed: $totalMigrated / $($closedTrades.Count) trades migrated to GP_DTJ_trades..."
    } catch {
        Write-Error "Failed to commit batch to Firestore: $_"
        exit 1
    }
}

# 2. Commit Daily Metrics to GP_DTJ_daily_metrics
$dailyWrites = @()
foreach ($dk in $dailyMap.Keys) {
    $item = $dailyMap[$dk]
    $docPath = "projects/$projectId/databases/(default)/documents/GP_DTJ_daily_metrics/$dk"
    $fields = @{
        dateKey = @{ stringValue = "$dk" }
        gross_pnl = @{ doubleValue = [double]$item.gross_pnl }
        base_brokerage = @{ doubleValue = [double]$item.base_brokerage }
        gst = @{ doubleValue = [double]$item.gst }
        total_fee = @{ doubleValue = [double]$item.total_fee }
        net_pnl = @{ doubleValue = [double]$item.net_pnl }
        trades = @{ integerValue = [int64]$item.trades }
        wins = @{ integerValue = [int64]$item.wins }
        losses = @{ integerValue = [int64]$item.losses }
    }
    $dailyWrites += @{
        update = @{
            name = $docPath
            fields = $fields
        }
    }
}

$dailyBatchSize = 450
for ($i = 0; $i -lt $dailyWrites.Count; $i += $dailyBatchSize) {
    $endIdx = [Math]::Min($i + $dailyBatchSize - 1, $dailyWrites.Count - 1)
    $chunk = $dailyWrites[$i..$endIdx]
    $dailyPayload = @{ writes = $chunk } | ConvertTo-Json -Depth 10
    $dailyRes = Invoke-RestMethod -Uri $commitUrl -Method Post -Body $dailyPayload -ContentType "application/json"
}
Write-Output "Daily summaries committed to GP_DTJ_daily_metrics: $($dailyMap.Count) days."

Write-Output "=== MIGRATION COMPLETE: $totalMigrated TRADES SECURELY STORED IN GP_DTJ_trades ==="
