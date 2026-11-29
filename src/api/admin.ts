// Cliente de la API de administración (/admin/*).
//
// Inicio de sesión: código de autorización con PKCE contra el login alojado de
// Cognito (sin secreto de cliente). El ID token vive solo en memoria de esta
// pestaña: no se guarda en localStorage ni en cookies. Al recargar hay que volver
// a entrar, pero Cognito mantiene su propia sesión y no vuelve a pedir contraseña
// ni MFA mientras dure. La seguridad real está en el servidor: API Gateway valida
// el token y la Lambda comprueba que el correo es el del administrador.

const API_URL = import.meta.env.VITE_COMMENTS_API_URL as string | undefined
const LOGIN_DOMAIN = import.meta.env.VITE_ADMIN_LOGIN_DOMAIN as
  | string
  | undefined
const CLIENT_ID = import.meta.env.VITE_ADMIN_CLIENT_ID as string | undefined

// Sin alguna de las tres variables la página de admin se desactiva sola
export const ADMIN_ENABLED = Boolean(API_URL && LOGIN_DOMAIN && CLIENT_ID)

// Solo vive mientras dura la redirección a Cognito y la vuelta
const PKCE_KEY = 'zzzflix:admin:pkce'

let idToken: string | null = null
let idTokenExpiresAt = 0

const redirectUri = () => `${window.location.origin}/admin/callback`

function base64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function randomString(bytes: number): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return base64Url(buf)
}

// Solo para saber cuándo caduca (el servidor es quien valida el token de verdad)
function expiryOf(token: string): number {
  try {
    const payload = token.split('.')[1] ?? ''
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'))
    return Number((JSON.parse(json) as { exp?: number }).exp) * 1000 || 0
  } catch {
    return 0
  }
}

// 30 s de margen para no mandar un token que caduca por el camino
export function hasSession(): boolean {
  return idToken !== null && Date.now() < idTokenExpiresAt - 30_000
}

function clearSession() {
  idToken = null
  idTokenExpiresAt = 0
}

// --- Inicio y fin de sesión ---------------------------------------

export async function startLogin(): Promise<void> {
  if (!ADMIN_ENABLED) return
  const verifier = randomString(64)
  const state = randomString(16)
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier),
  )
  try {
    sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state }))
  } catch {
    throw new Error('storage')
  }
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID ?? '',
    redirect_uri: redirectUri(),
    scope: 'openid email',
    code_challenge: base64Url(new Uint8Array(digest)),
    code_challenge_method: 'S256',
    state,
  })
  window.location.assign(`${LOGIN_DOMAIN}/oauth2/authorize?${params}`)
}

// React en desarrollo ejecuta los efectos dos veces: el código de Cognito solo
// vale una vez, así que el intercambio se comparte por query string.
let exchange: { search: string; promise: Promise<void> } | null = null

export function finishLogin(search: string): Promise<void> {
  if (exchange?.search !== search) {
    exchange = { search, promise: exchangeCode(search) }
  }
  return exchange.promise
}

function readSavedPkce(): { verifier: string; state: string } | null {
  try {
    const raw = sessionStorage.getItem(PKCE_KEY)
    sessionStorage.removeItem(PKCE_KEY)
    const saved = JSON.parse(raw ?? 'null') as {
      verifier?: unknown
      state?: unknown
    } | null
    if (typeof saved?.verifier === 'string' && typeof saved.state === 'string') {
      return { verifier: saved.verifier, state: saved.state }
    }
  } catch {
    // sin almacenamiento: no se puede completar el inicio de sesión
  }
  return null
}

async function exchangeCode(search: string): Promise<void> {
  const query = new URLSearchParams(search)
  const cognitoError = query.get('error_description') ?? query.get('error')
  if (cognitoError) throw new Error(cognitoError)

  const code = query.get('code')
  const saved = readSavedPkce()
  if (!code || !saved || saved.state !== query.get('state')) {
    throw new Error('El inicio de sesión no es válido o ya se usó. Vuelve a entrar.')
  }

  const res = await fetch(`${LOGIN_DOMAIN}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID ?? '',
      code,
      redirect_uri: redirectUri(),
      code_verifier: saved.verifier,
    }),
  })
  if (!res.ok) throw new Error('Cognito rechazó el código. Vuelve a entrar.')
  const data = (await res.json()) as { id_token?: string }
  if (!data.id_token) throw new Error('Cognito no devolvió el token.')
  idToken = data.id_token
  idTokenExpiresAt = expiryOf(data.id_token)
}

// Olvida el token y cierra también la sesión de Cognito (si no, "Entrar"
// volvería a abrir sesión sin pedir nada)
export function logout() {
  clearSession()
  const params = new URLSearchParams({
    client_id: CLIENT_ID ?? '',
    logout_uri: `${window.location.origin}/admin`,
  })
  window.location.assign(`${LOGIN_DOMAIN}/logout?${params}`)
}

// --- Llamadas a la API --------------------------------------------

// Sesión caducada o cuenta que no es la del administrador
export class AuthError extends Error {}

export class ApiError extends Error {
  status: number
  constructor(status: number, code: string) {
    super(code)
    this.status = status
  }
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  if (!hasSession()) {
    clearSession()
    throw new AuthError('expired')
  }
  let res: Response
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${idToken}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError(0, 'network')
  }
  if (res.status === 401 || res.status === 403) {
    clearSession()
    throw new AuthError(String(res.status))
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'unknown')
  return data as T
}

export type AdminComment = {
  titleId: string
  id: string
  nickname: string
  text: string
  rating?: number
  createdAt: string
  status: string
  moderation: string | null
  reports?: number // solo en la lista de reportados
}

export type CommentList = {
  total: number
  orphanReports?: number
  comments: AdminComment[]
}

export type Status = {
  open: boolean
  closedByFlag: boolean
  reason: string | null
  since: string | null
  enabledInTerraform: boolean
}

export type Usage = {
  day: string
  usage: Record<string, { hits: number; cap: number }>
}

export type ModerateResult = {
  ok: true
  removedPending?: number
  approvedLeft?: number
  reportsDropped?: number
}

export type CommentAction = 'approve' | 'reject' | 'remove' | 'dismiss' | 'ban'

export const getPending = () => request<CommentList>('/admin/pending')
export const getReports = () => request<CommentList>('/admin/reports')
export const getStatus = () => request<Status>('/admin/status')
export const getUsage = () => request<Usage>('/admin/usage')

export const moderateComment = (
  action: CommentAction,
  comment: Pick<AdminComment, 'titleId' | 'id'>,
) =>
  request<ModerateResult>('/admin/moderate', {
    action,
    titleId: comment.titleId,
    id: comment.id,
  })

export const setCommentsOpen = (open: boolean) =>
  request<ModerateResult>('/admin/moderate', {
    action: open ? 'open' : 'close',
  })
