# Prueba la Lambda purchase-logger SIN Kafka: la invoca con un evento de compra de prueba (igual al que
# le envia el consumer de logs) y luego lee el registro en la tabla DynamoDB.
# Requisito: haber desplegado con GitHub Actions (deploy-lambdas.yml), que crea la tabla y la Lambda.
# Uso: .\scripts\06-test-logs.ps1

. "$PSScriptRoot\00-config.ps1"

$EVENT_ID = "cli-" + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$now = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
$payload = @{
    event = @{
        type = "compra.creada"; eventId = $EVENT_ID; occurredAt = $now
        body = @{ orderId = "prueba-$EVENT_ID"; buyer = "prueba-cli@tcgstore.cl"; buyerId = "cli"; total = 12.5
                  items = @(@{ cardId = "x"; name = "Carta de prueba"; quantity = 1; unitPrice = 12.5 }) }
    }
    kafka = @{ topic = "compras"; partition = 0; offset = "0" }
} | ConvertTo-Json -Compress -Depth 6

$TMP = [IO.Path]::GetTempPath()
$F_IN  = Join-Path $TMP "logger-in.json"
$F_OUT = Join-Path $TMP "logger-out.json"
Write-JsonFile $F_IN $payload

Write-Host "Invocando $FN_LOGGER con el evento $EVENT_ID..." -ForegroundColor Cyan
aws lambda invoke --function-name $FN_LOGGER --cli-binary-format raw-in-base64-out `
    --payload "file://$F_IN" $F_OUT --query "[StatusCode,FunctionError]" --output text
Write-Host "Respuesta de la Lambda:" (Get-Content $F_OUT -Raw)
Remove-Item $F_IN, $F_OUT -ErrorAction SilentlyContinue

Write-Host "`nRegistro en DynamoDB ($TABLE_LOGS):" -ForegroundColor Cyan
$F_KEY = Join-Path $TMP "logger-key.json"
Write-JsonFile $F_KEY (@{ eventId = @{ S = $EVENT_ID } } | ConvertTo-Json -Compress)
aws dynamodb get-item --table-name $TABLE_LOGS --key "file://$F_KEY" `
    --query "Item.[eventId.S, type.S, orderId.S, buyer.S, total.N, loggedAt.S]" --output table
Remove-Item $F_KEY -ErrorAction SilentlyContinue

Write-Host "`nTotal de registros en la tabla:" (aws dynamodb scan --table-name $TABLE_LOGS --select COUNT --query Count --output text)
