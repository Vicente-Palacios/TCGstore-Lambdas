# TCG Store — Lambdas (Node.js)

Las 5 funciones AWS Lambda de TCG Store. Como todas usan la misma tecnología (Node.js 22), viven en este único repositorio y se despliegan con **GitHub Actions** ([`deploy-lambdas.yml`](.github/workflows/deploy-lambdas.yml)).

La documentación completa del sistema (contexto, RF, RNF, historias de usuario, flujos y C4 nivel 2) está en el repositorio de la API: **TCGstore-BFF / docs**.

| Carpeta | Función | Disparador | Hace | Evaluación |
|---|---|---|---|---|
| `recorder/` | `report-request-recorder` | SQS `report-requests` | Guarda la solicitud de informe en `report_requests` (Supabase) | 2 |
| `generator/` | `report-generator` | SQS `report-generation` | Top 10 de cartas por precio → aviso en la API del profesor | 2 |
| `stock-alert/` | `report-stock-alert` | SQS `report-stock-alerts` | Cartas con stock ≤ 2 → aviso de reposición | 2 |
| `mailer/` | `report-mailer` | SQS `report-emails` | Correo HTML con las cartas Secretas y sus miniaturas (API de correo del profesor, Resend) | 2 |
| `logger/` | `purchase-logger` | Invocación directa del **consumer de logs** (Kafka, EC2) | Guarda cada evento de compra en **DynamoDB** (`tcgstore-event-logs`) | **3** |

## C3 — Componentes

```mermaid
flowchart TD
    subgraph EV2[Informes · Evaluación 2]
        direction TB
        SNS[[SNS report-events]] -->|filtro por type| Q[[4 colas SQS + DLQ]]
        Q -->|event source mapping<br/>lotes + ReportBatchItemFailures| H1
        subgraph LAMBDA1[Cada Lambda de informes]
            direction TB
            H1[handler<br/>recorre el lote y devuelve<br/>batchItemFailures] --> P1[parse<br/>sobre SNS → type + body]
            P1 --> D1[acceso a datos<br/>Pool pg, consultas SQL]
            P1 --> X1[cliente HTTP<br/>fetch a avisos / correo]
            P1 --> F1[formato<br/>texto del aviso / HTML del correo]
        end
        D1 -->|pg · TLS| SB[(Supabase<br/>cards · report_requests)]
        X1 -->|HTTPS + ApiKey| PROF[API del profesor]
    end

    subgraph EV3[Logs de compras · Evaluación 3]
        direction TB
        CL[consumer-logs<br/>Kafka · EC2] -->|AWS SDK Invoke| H2
        subgraph LAMBDA2[purchase-logger]
            direction TB
            H2[handler<br/>valida eventId] --> M2[toItem<br/>evento → atributos DynamoDB]
            M2 --> W2[PutItem con<br/>attribute_not_exists eventId]
        end
        W2 --> DY[(DynamoDB<br/>tcgstore-event-logs)]
    end
```

| Capa (dentro de cada `index.js`) | Responsabilidad |
|---|---|
| **Handler** | Punto de entrada. En las de informes recorre el lote SQS y reporta solo los mensajes fallidos (`batchItemFailures`); en `purchase-logger` valida la entrada. |
| **Parse / mapeo** | Abre el sobre de SNS (`record.body` → `Message`) o convierte el evento de compra en un ítem de DynamoDB. |
| **Acceso a datos** | `Pool` de `pg` creado fuera del handler (se reutiliza en invocaciones "calientes"); `DynamoDBClient` del SDK incluido en el runtime. |
| **Cliente externo** | `fetch` a la API de avisos / correo con `Authorization: ApiKey`. |

### Idempotencia

| Función | Mecanismo |
|---|---|
| recorder | `INSERT … ON CONFLICT (id) DO NOTHING` con el `requestId` como clave |
| generator / stock-alert / mailer | Solo leen; `report.regenerate` no crea filas nuevas |
| purchase-logger | `ConditionExpression: attribute_not_exists(eventId)`: un evento repetido responde `duplicado` y no se reescribe |

## CI/CD — GitHub Actions

Cada push a `main` que toque una Lambda (o **Actions → Deploy Lambdas → Run workflow**):

1. Empaqueta cada función (`npm ci --omit=dev` + zip con `index.js`, `package.json` y `node_modules`).
2. Se autentica en AWS con las credenciales del Learner Lab guardadas como secrets.
3. Para `purchase-logger`: crea la tabla DynamoDB si no existe (clave `eventId`, pago por uso, TTL en `expiresAt`) y crea la función la primera vez (rol `LabRole`, variable `TABLE_NAME`).
4. Actualiza el **código** de las 5 funciones (`aws lambda update-function-code`). Las variables de entorno con claves (Supabase, API del profesor) **no pasan por GitHub**: se configuraron una vez con `scripts/02-deploy-lambdas.ps1` y el workflow no las toca.

Secrets del repositorio (**Settings → Secrets and variables → Actions**):

| Secret | Valor |
|---|---|
| `AWS_ACCESS_KEY_ID` | Learner Lab → AWS Details → AWS CLI |
| `AWS_SECRET_ACCESS_KEY` | ídem |
| `AWS_SESSION_TOKEN` | ídem |

> **Learner Lab:** estas credenciales caducan al terminar la sesión. Al empezar cada sesión, actualiza los 3 secrets antes de hacer push o de volver a ejecutar el workflow.

## Scripts PowerShell (configuración inicial y pruebas)

| Script | Uso |
|---|---|
| `00-config.ps1` | Nombres de recursos, región, rol (lo cargan los demás) |
| `01-package.ps1` | Genera los 5 zip en `dist/` (no toca AWS) |
| `02-deploy-lambdas.ps1` | Crea / actualiza las 4 Lambdas de informes con sus variables (pide las claves ocultas por consola) |
| `03-messaging.ps1` | Topic SNS, 4 colas + DLQ, suscripciones con filtro y triggers |
| `04-test.ps1` | Publica un `report.requested` en SNS y muestra los logs |
| `05-test-email.ps1` | Prueba la API de correo |
| `06-test-logs.ps1` | Invoca `purchase-logger` con un evento de prueba y lee el registro en DynamoDB |

```powershell
.\scripts\06-test-logs.ps1
```

## Contratos

**Informes** — mensaje publicado por la API en SNS:

```json
{ "type": "report.requested", "body": { "requestId": "uuid", "requester": "admin@correo.cl", "requesterId": "sub", "reportType": "top-products", "params": {}, "requestedAt": "…" } }
```

**Logs de compras** — entrada de `purchase-logger` (la envía el consumer de logs):

```json
{
  "event": { "type": "compra.creada", "eventId": "uuid", "occurredAt": "…", "body": { "orderId": "uuid", "buyer": "cliente@correo.cl", "total": 240.0, "items": [] } },
  "kafka": { "topic": "compras", "partition": 1, "offset": "42" }
}
```

Respuesta: `{"saved": true, "eventId": "…"}`, o `{"saved": false, "reason": "duplicado"}`.

Ítem guardado en DynamoDB: `eventId` (clave), `type`, `orderId`, `buyer`, `status`, `paymentStatus`, `stockStatus`, `total`, `itemsCount`, `kafkaTopic`, `kafkaPartition`, `kafkaOffset`, `occurredAt`, `loggedAt`, `expiresAt` (TTL 30 días) y `payload` (evento completo).

## Variables de entorno

| Variable | Funciones | Uso |
|---|---|---|
| `DATABASE_URL` | recorder, generator, stock-alert, mailer | Supabase (session pooler) |
| `NOTICE_URL`, `NOTICE_API_KEY` | generator, stock-alert, mailer | API de avisos / correo del profesor |
| `EMAIL_URL`, `FEATURED_RARITY`, `APP_URL` | mailer | Correo de cartas Secretas |
| `LOW_STOCK_THRESHOLD` | stock-alert | Umbral (2) |
| `TABLE_NAME`, `RETENTION_DAYS` | purchase-logger | Tabla DynamoDB (`tcgstore-event-logs`) y días de retención (30) |

## Diagnóstico

```powershell
aws logs tail /aws/lambda/purchase-logger --since 10m
aws logs tail /aws/lambda/report-generator --since 10m
aws dynamodb scan --table-name tcgstore-event-logs --max-items 5 --query "Items[].[type.S, orderId.S, status.S]" --output table
```

| Síntoma | Revisar |
|---|---|
| El workflow falla en "Configure AWS credentials" o con `ExpiredToken` | Actualizar los 3 secrets de AWS (nueva sesión del Learner Lab) |


```powershell
Start-Rama "TCGstore-Lambdas" "docs/defensa-eval3"
$texto = @'


## C. Evaluación 3 (compras con Kafka)


| # | Demostración | Requisito que acredita | Evidencia |
|---|---|---|---|
| C1 | Diagrama C2 en el repo de la API (`docs/05-arquitectura-c2.md`) y C3 en el README de cada repo | Documentación C4 | diagramas |
| C2 | Cliente → Carrito → **Confirmar compra** → "Mis compras" pasa de *Procesando* a *Completada* | Flujo de compra y listado en la UI | 📸 Mis compras |
| C3 | Compra sobre US$10.000 → *Rechazada*, pago *rechazado*, inventario *devuelto* | Pago procesado en partes, con compensación | 📸 Mis compras |
| C4 | Kafka UI (túnel SSH) → tópico `compras`: 2 particiones y mensajes `compra.creada`, `compra.stock-procesado`, `compra.pago-procesado` | Kafka y Kafka UI en EC2 | 📸 Overview y Messages |
| C5 | Kafka UI → Consumers: `pagos-cobro`, `pagos-inventario` y `logs`, lag 0, STABLE | 2 consumers de pago y 1 de logs, cada uno con su grupo | 📸 Consumers |
| C6 | DynamoDB → `tcgstore-event-logs` → un registro por evento | Lambda conectada a DynamoDB que guarda logs | 📸 elementos |
| C7 | Supabase: `SELECT … FROM orders` | Compras guardadas en la BD SQL | 📸 resultado |
| C8 | GitHub Actions en verde en TCGstore-Kafka y TCGstore-Lambdas | CI/CD de consumers y Lambdas | 📸 Actions |
| C9 | Pull requests integrados en cada repo | Trabajo en equipo con ramas | 📸 Pull requests |


Antes de presentar: Start Lab → reactivar los triggers SQS en CloudShell → revisar que Supabase no esté pausado.
'@
[IO.File]::AppendAllText((Resolve-Path "docs\DEFENSA.md").Path, $texto, (New-Object Text.UTF8Encoding $false))
Publicar "TCGstore-Lambdas" "docs/defensa-eval3" "docs: checklist de defensa de la Evaluacion 3"
```

| "La Lambda report-… no existe" | Crear las de informes una vez con `02-deploy-lambdas.ps1` |
| No llega nada a una cola | Filtro, `type`, suscripción y política de la cola |
| La cola recibe pero la Lambda no se ejecuta | Trigger SQS habilitado (`aws lambda list-event-source-mappings`) |
| No hay logs en DynamoDB | `docker logs consumer-logs` en la EC2; permisos del rol de la instancia para `lambda:InvokeFunction` |
