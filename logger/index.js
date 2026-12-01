// Lambda 5 - purchase-logger (Evaluación 3)
// La invoca el consumer de logs (Node.js en la EC2, grupo de Kafka "logs") con cada evento del tópico
// "compras": compra.creada, compra.pago-procesado y compra.stock-procesado.
// Responsabilidad: guardar cada evento como registro (log) en DynamoDB, tabla "tcgstore-event-logs".
//
// No usa dependencias externas: el runtime nodejs22.x ya trae el AWS SDK v3.
// Credenciales: las del rol de la Lambda (LabRole). Nada de claves en el código.
const { DynamoDBClient, PutItemCommand } = require("@aws-sdk/client-dynamodb");

const TABLE_NAME = process.env.TABLE_NAME || "tcgstore-event-logs";
// Los registros se borran solos a los N días (TTL de DynamoDB sobre el atributo expiresAt).
const RETENTION_DAYS = Number(process.env.RETENTION_DAYS || 30);

// El cliente se crea fuera del handler: se reutiliza entre invocaciones (Lambda "caliente").
const dynamo = new DynamoDBClient({});

const S = (v) => ({ S: String(v) });
const N = (v) => ({ N: String(v) });

function toItem(event, kafka) {
  const body = event.body ?? {};
  const now = new Date();
  const item = {
    eventId: S(event.eventId), // clave de partición: un evento = un registro
    type: S(event.type ?? "desconocido"),
    occurredAt: S(event.occurredAt ?? now.toISOString()),
    loggedAt: S(now.toISOString()),
    expiresAt: N(Math.floor(now.getTime() / 1000) + RETENTION_DAYS * 86400),
    payload: S(JSON.stringify(event)), // el evento completo, tal como pasó por Kafka
  };
  // Atributos útiles para buscar en la consola de DynamoDB (solo si vienen en el evento)
  if (body.orderId) item.orderId = S(body.orderId);
  if (body.buyer) item.buyer = S(body.buyer);
  if (body.status) item.status = S(body.status);
  if (body.paymentStatus) item.paymentStatus = S(body.paymentStatus);
  if (body.stockStatus) item.stockStatus = S(body.stockStatus);
  if (typeof body.total === "number") item.total = N(body.total);
  if (Array.isArray(body.items)) item.itemsCount = N(body.items.length);
  if (kafka) {
    item.kafkaTopic = S(kafka.topic);
    item.kafkaPartition = N(kafka.partition);
    item.kafkaOffset = S(kafka.offset);
  }
  return item;
}

exports.handler = async (input) => {
  const event = input?.event;
  if (!event || !event.eventId) {
    // Entrada inválida: se responde sin lanzar error para que el consumer no la reintente para siempre.
    console.warn("Entrada sin event.eventId, se ignora");
    return { saved: false, reason: "sin eventId" };
  }

  try {
    await dynamo.send(
      new PutItemCommand({
        TableName: TABLE_NAME,
        Item: toItem(event, input.kafka),
        // Idempotente: si Kafka entrega el mismo evento dos veces, no se duplica ni se sobrescribe.
        ConditionExpression: "attribute_not_exists(eventId)",
      }),
    );
    console.log(`Log guardado: ${event.type} | compra ${event.body?.orderId ?? "-"} | evento ${event.eventId}`);
    return { saved: true, eventId: event.eventId };
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      console.log(`Log duplicado (ya existía): ${event.eventId}`);
      return { saved: false, reason: "duplicado", eventId: event.eventId };
    }
    // Cualquier otro error se propaga: el consumer recibe FunctionError y Kafka reentrega el mensaje.
    console.error("Error guardando en DynamoDB:", err.name, err.message);
    throw err;
  }
};
