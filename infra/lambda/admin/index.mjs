import { GetCommand, QueryCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { TABLE, db, json } from "../shared/common.mjs";

// Lambda de la página de administración (rutas /admin/*). API Gateway ya ha
// validado el token de Cognito (autorizador JWT) antes de llegar aquí, pero esta
// función lo comprueba otra vez: solo atiende al administrador. No usa
// isClosed(): con los comentarios cerrados hay que poder entrar a reabrirlos.
// En esta versión solo LEE; las acciones que escriben llegan en otra.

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

const reply = (status, body) => json(status, body, NO_STORE);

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

// GET /admin/pending -> comentarios sin decidir, del más antiguo al más reciente
async function listPending() {
  const items = [];
  let key;
  do {
    const out = await db.send(
      new ScanCommand({
        TableName: TABLE,
        FilterExpression: "#s = :p",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":p": "pending" },
        ExclusiveStartKey: key,
      })
    );
    items.push(...(out.Items ?? []));
    key = out.LastEvaluatedKey;
  } while (key);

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
// reportado al menos. Los reportes de comentarios que ya no existen se ignoran
// (en esta versión no se borran; lo hace moderate.py).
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
  const flag = await db.send(
    new GetCommand({ TableName: TABLE, Key: { titleId: "#flags", sk: "comments" } })
  );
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

const ROUTES = {
  "GET /admin/pending": listPending,
  "GET /admin/reports": listReports,
  "GET /admin/status": getStatus,
  "GET /admin/usage": getUsage,
};

export const handler = async (event) => {
  try {
    if (!isAdmin(event)) return reply(403, { error: "forbidden" });
    const route = ROUTES[event.routeKey];
    if (!route) return reply(404, { error: "not_found" });
    return await route();
  } catch (err) {
    console.error("admin error", err.name);
    return reply(500, { error: "internal" });
  }
};
