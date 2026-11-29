import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { TABLE, TITLE_RE, db, json, parseBody } from "../shared/common.mjs";

// Lambda de la página de administración (rutas /admin/*). API Gateway ya ha
// validado el token de Cognito (autorizador JWT) antes de llegar aquí, pero esta
// función lo comprueba otra vez: solo atiende al administrador. No usa
// isClosed(): con los comentarios cerrados hay que poder entrar a reabrirlos.
//
// Lecturas: GET /admin/{pending,reports,status,usage}.
// Escrituras: POST /admin/moderate {action, titleId, id}. Cada acción repite lo
// que hace infra/scripts/moderate.py, con las mismas condiciones y transacciones.

// Configuración que viene de Terraform
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL ?? "").trim().toLowerCase();
const CAPS = {
  comments: Number(process.env.DAILY_CAP ?? 50),
  guardrails: Number(process.env.GUARDRAIL_CAP ?? 50),
  reports: Number(process.env.REPORT_DAILY_CAP ?? 30),
};
const TERRAFORM_ENABLED = process.env.COMMENTS_ENABLED === "true";

// Máximo de filas que devuelve una lista: acota el tamaño de la respuesta
const MAX_ROWS = 200;
const NO_STORE = { "cache-control": "no-store" };

// Id público de un comentario (su clave de orden): fecha ISO + "#" + UUID
const COMMENT_ID_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z#[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const SWITCH_KEY = { titleId: "#flags", sk: "comments" };

const reply = (status, body) => json(status, body, NO_STORE);

// Un rechazo que se devuelve tal cual (400, 404, 409...). Todo lo demás es un 500.
class Refusal extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

// Defensa en profundidad: aunque el autorizador deje pasar un token válido, solo
// vale el ID token de la cuenta del administrador, con el correo verificado.
function isAdmin(event) {
  const claims = event.requestContext?.authorizer?.jwt?.claims ?? {};
  return (
    ADMIN_EMAIL !== "" &&
    String(claims.token_use) === "id" &&
    String(claims.email_verified) === "true" &&
    String(claims.email ?? "").toLowerCase() === ADMIN_EMAIL
  );
}

// Solo estos campos salen de la API: nunca el hash de la IP del autor.
const view = ({ titleId, sk, nickname, text, rating, createdAt, status, moderation }) => ({
  titleId,
  id: sk,
  nickname,
  text,
  rating,
  createdAt,
  status,
  moderation: moderation ?? null,
});

// Lee todas las páginas de un Scan (la tabla es pequeña y no hay índice por estado)
async function scanAll(params) {
  const items = [];
  let key;
  do {
    const out = await db.send(
      new ScanCommand({ TableName: TABLE, ...params, ExclusiveStartKey: key })
    );
    items.push(...(out.Items ?? []));
    key = out.LastEvaluatedKey;
  } while (key);
  return items;
}

// --- Lecturas -----------------------------------------------------

// GET /admin/pending -> comentarios sin decidir, del más antiguo al más reciente
async function listPending() {
  const items = await scanAll({
    FilterExpression: "#s = :p",
    ExpressionAttributeNames: { "#s": "status" },
    ExpressionAttributeValues: { ":p": "pending" },
  });
  items.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return reply(200, {
    total: items.length,
    comments: items.slice(0, MAX_ROWS).map(view),
  });
}

// Todas las filas de la partición #reports (una por persona y comentario)
async function reportRows() {
  const rows = [];
  let key;
  do {
    const out = await db.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: "titleId = :t",
        ExpressionAttributeValues: { ":t": "#reports" },
        ExclusiveStartKey: key,
      })
    );
    rows.push(...(out.Items ?? []));
    key = out.LastEvaluatedKey;
  } while (key);
  return rows;
}

// GET /admin/reports -> comentarios publicados que alguien ha reportado, del más
// reportado al menos. Los reportes de comentarios que ya no existen se ignoran.
async function listReports() {
  const groups = new Map();
  for (const r of await reportRows()) {
    const k = `${r.commentTitle}\u0000${r.commentSk}`;
    (groups.get(k) ?? groups.set(k, { title: r.commentTitle, sk: r.commentSk, n: 0 }).get(k)).n++;
  }

  const comments = [];
  let orphans = 0;
  for (const g of groups.values()) {
    const out = await db.send(
      new GetCommand({ TableName: TABLE, Key: { titleId: g.title, sk: g.sk } })
    );
    if (out.Item?.status !== "approved") {
      orphans += g.n;
      continue;
    }
    comments.push({ ...view(out.Item), reports: g.n });
  }

  comments.sort(
    (a, b) => b.reports - a.reports || String(a.createdAt).localeCompare(String(b.createdAt))
  );
  return reply(200, {
    total: comments.length,
    orphanReports: orphans,
    comments: comments.slice(0, MAX_ROWS),
  });
}

// GET /admin/status -> ¿están cerrados los comentarios y los reportes?
async function getStatus() {
  const flag = await db.send(new GetCommand({ TableName: TABLE, Key: SWITCH_KEY }));
  const closed = flag.Item?.disabled === true;
  return reply(200, {
    open: TERRAFORM_ENABLED && !closed,
    closedByFlag: closed,
    reason: closed ? String(flag.Item.reason ?? "") : null,
    since: closed ? String(flag.Item.at ?? "") : null,
    // Si es false, reabrir desde aquí no basta: hay que cambiarlo en Terraform
    enabledInTerraform: TERRAFORM_ENABLED,
  });
}

// GET /admin/usage -> cupo diario gastado hoy (día UTC) frente a su tope
async function getUsage() {
  const day = new Date().toISOString().slice(0, 10);
  const prefixes = { comments: "global", guardrails: "guardrail", reports: "rglobal" };
  const usage = {};
  for (const [name, prefix] of Object.entries(prefixes)) {
    const out = await db.send(
      new GetCommand({ TableName: TABLE, Key: { titleId: "#limits", sk: `${prefix}#${day}` } })
    );
    usage[name] = { hits: Number(out.Item?.hits ?? 0), cap: CAPS[name] };
  }
  return reply(200, { day, usage });
}

// --- Escrituras ---------------------------------------------------

async function loadComment(titleId, id) {
  const out = await db.send(
    new GetCommand({ TableName: TABLE, Key: { titleId, sk: id } })
  );
  if (!out.Item) throw new Refusal(404, "not_found");
  return out.Item;
}

// Suma (n = 1) o resta (n = -1) la nota del comentario a la media de la película
const ratingUpdate = (titleId, rating, n) => ({
  Update: {
    TableName: TABLE,
    Key: { titleId: "#ratings", sk: titleId },
    UpdateExpression: "ADD #sum :r, #count :n",
    ExpressionAttributeNames: { "#sum": "sum", "#count": "count" },
    ExpressionAttributeValues: { ":r": rating * n, ":n": n },
  },
});

// Borra las filas de reporte de un comentario. Devuelve cuántas había.
async function dropReports(titleId, id) {
  let dropped = 0;
  let key;
  do {
    const out = await db.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: "titleId = :t AND begins_with(sk, :p)",
        ExpressionAttributeValues: { ":t": "#reports", ":p": `${titleId}|${id}|` },
        ExclusiveStartKey: key,
      })
    );
    for (const row of out.Items ?? []) {
      await db.send(
        new DeleteCommand({ TableName: TABLE, Key: { titleId: "#reports", sk: row.sk } })
      );
      dropped++;
    }
    key = out.LastEvaluatedKey;
  } while (key);
  return dropped;
}

// Aprobar un pendiente: se publica y su nota entra en la media, todo o nada
async function approve(titleId, id) {
  const item = await loadComment(titleId, id);
  if (item.status !== "pending") throw new Refusal(409, "changed");
  const ops = [
    {
      Update: {
        TableName: TABLE,
        Key: { titleId, sk: id },
        UpdateExpression: "SET #s = :a, #m = :m",
        ConditionExpression: "#s = :p",
        ExpressionAttributeNames: { "#s": "status", "#m": "moderation" },
        ExpressionAttributeValues: { ":a": "approved", ":p": "pending", ":m": "manual" },
      },
    },
  ];
  if (item.rating !== undefined) ops.push(ratingUpdate(titleId, item.rating, 1));
  await db.send(new TransactWriteCommand({ TransactItems: ops }));
  return {};
}

// Rechazar un pendiente: se borra (su nota nunca entró en la media)
async function reject(titleId, id) {
  await loadComment(titleId, id);
  await db.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: { titleId, sk: id },
      ConditionExpression: "#s = :st",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":st": "pending" },
    })
  );
  return {};
}

// Borrar un comentario publicado: sale su nota de la media y sus reportes
async function remove(titleId, id) {
  const item = await loadComment(titleId, id);
  if (item.status !== "approved") throw new Refusal(409, "changed");
  const ops = [
    {
      Delete: {
        TableName: TABLE,
        Key: { titleId, sk: id },
        ConditionExpression: "#s = :st",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":st": "approved" },
      },
    },
  ];
  if (item.rating !== undefined) ops.push(ratingUpdate(titleId, item.rating, -1));
  await db.send(new TransactWriteCommand({ TransactItems: ops }));
  return { reportsDropped: await dropReports(titleId, id) };
}

// Descartar los reportes de un comentario (el comentario se queda)
async function dismiss(titleId, id) {
  const dropped = await dropReports(titleId, id);
  if (dropped === 0) throw new Refusal(404, "not_found");
  return { reportsDropped: dropped };
}

// Banear al autor: se guarda el hash de su IP y se borran sus pendientes.
// Sus comentarios ya publicados no se tocan: se cuentan para decidir a mano.
async function ban(titleId, id) {
  const item = await loadComment(titleId, id);
  if (!item.ipId) throw new Refusal(422, "no_ip_id");
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: { titleId: "#bans", sk: item.ipId, bannedAt: new Date().toISOString() },
    })
  );

  const mine = await scanAll({
    FilterExpression: "ipId = :i AND (#s = :p OR #s = :a)",
    ExpressionAttributeNames: { "#s": "status" },
    ExpressionAttributeValues: { ":i": item.ipId, ":p": "pending", ":a": "approved" },
  });
  let removedPending = 0;
  for (const c of mine.filter((c) => c.status === "pending")) {
    try {
      await db.send(
        new DeleteCommand({
          TableName: TABLE,
          Key: { titleId: c.titleId, sk: c.sk },
          ConditionExpression: "#s = :st",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":st": "pending" },
        })
      );
      removedPending++;
    } catch (err) {
      if (err.name !== "ConditionalCheckFailedException") throw err;
    }
  }
  return {
    removedPending,
    approvedLeft: mine.filter((c) => c.status === "approved").length,
  };
}

// Interruptor de emergencia (el mismo que usa la alarma y moderate.py)
async function closeWrites() {
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...SWITCH_KEY, disabled: true, reason: "manual", at: new Date().toISOString() },
    })
  );
  return {};
}

async function openWrites() {
  await db.send(new DeleteCommand({ TableName: TABLE, Key: SWITCH_KEY }));
  return {};
}

const COMMENT_ACTIONS = { approve, reject, remove, dismiss, ban };
const SWITCH_ACTIONS = { close: closeWrites, open: openWrites };

// POST /admin/moderate {action, titleId?, id?}
async function moderate(event) {
  const body = parseBody(event);
  if (body.response) return body.response;
  const action = String(body.data.action ?? "");

  let result;
  let titleId = "-";
  if (Object.hasOwn(SWITCH_ACTIONS, action)) {
    result = await SWITCH_ACTIONS[action]();
  } else if (Object.hasOwn(COMMENT_ACTIONS, action)) {
    titleId = String(body.data.titleId ?? "");
    const id = String(body.data.id ?? "");
    if (!TITLE_RE.test(titleId)) throw new Refusal(400, "invalid_title");
    if (!COMMENT_ID_RE.test(id)) throw new Refusal(400, "invalid_id");
    result = await COMMENT_ACTIONS[action](titleId, id);
  } else {
    throw new Refusal(400, "invalid_action");
  }

  // Registro de auditoría: qué se hizo y sobre qué película, nunca el texto
  console.log("admin_action", action, titleId);
  return reply(200, { ok: true, ...result });
}

const ROUTES = {
  "GET /admin/pending": listPending,
  "GET /admin/reports": listReports,
  "GET /admin/status": getStatus,
  "GET /admin/usage": getUsage,
  "POST /admin/moderate": moderate,
};

export const handler = async (event) => {
  try {
    if (!isAdmin(event)) return reply(403, { error: "forbidden" });
    const route = ROUTES[event.routeKey];
    if (!route) return reply(404, { error: "not_found" });
    return await route(event);
  } catch (err) {
    if (err instanceof Refusal) return reply(err.status, { error: err.code });
    // Otro cambio se adelantó (la condición de la escritura ya no se cumple)
    if (
      err.name === "TransactionCanceledException" ||
      err.name === "ConditionalCheckFailedException"
    ) {
      return reply(409, { error: "changed" });
    }
    console.error("admin error", err.name);
    return reply(500, { error: "internal" });
  }
};
