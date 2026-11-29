import { useCallback, useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import {
  ADMIN_ENABLED,
  ApiError,
  AuthError,
  finishLogin,
  getPending,
  getReports,
  getStatus,
  getUsage,
  hasSession,
  logout,
  moderateComment,
  setCommentsOpen,
  startLogin,
} from '../api/admin'
import type {
  AdminComment,
  CommentAction,
  CommentList,
  ModerateResult,
  Status,
  Usage,
} from '../api/admin'
import './Admin.css'

// Página de administración. Solo en español: la usa una persona. Se carga con
// lazy (su código no viaja con la web pública) y se pide a los buscadores que
// no la indexen; la protección real es Cognito + MFA en el servidor.

type Tab = 'pending' | 'reports' | 'status'

const TABS: { id: Tab; label: string }[] = [
  { id: 'pending', label: 'Pendientes' },
  { id: 'reports', label: 'Reportados' },
  { id: 'status', label: 'Estado' },
]

function describe(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.message) {
      case 'changed':
        return 'Otro cambio se adelantó: he recargado la lista.'
      case 'not_found':
        return 'Ya no existe (¿lo borraste en otro sitio?).'
      case 'no_ip_id':
        return 'Ese comentario no tiene IP guardada, no se puede banear.'
      case 'network':
        return 'No hay conexión con la API.'
      default:
        return `La API respondió ${err.status} (${err.message}).`
    }
  }
  return 'Error inesperado.'
}

function summary(action: CommentAction, r: ModerateResult): string {
  switch (action) {
    case 'approve':
      return 'Comentario publicado.'
    case 'reject':
      return 'Comentario rechazado y borrado.'
    case 'remove':
      return `Comentario borrado (reportes eliminados: ${r.reportsDropped ?? 0}).`
    case 'dismiss':
      return `Reportes descartados: ${r.reportsDropped ?? 0}. El comentario se queda.`
    case 'ban':
      return `Autor baneado. Pendientes borrados: ${r.removedPending ?? 0}. Publicados que se quedan: ${r.approvedLeft ?? 0}.`
  }
}

type ActionButton = {
  label: string
  action: CommentAction
  confirm?: string
  danger?: boolean
}

const BAN: ActionButton = {
  label: 'Banear autor',
  action: 'ban',
  confirm: '¿Banear al autor? Se borran sus comentarios pendientes.',
  danger: true,
}

const BUTTONS: Record<'pending' | 'reports', ActionButton[]> = {
  pending: [
    { label: 'Aprobar', action: 'approve' },
    { label: 'Rechazar', action: 'reject', confirm: '¿Rechazar y borrar?' },
    BAN,
  ],
  reports: [
    { label: 'Descartar reportes', action: 'dismiss' },
    {
      label: 'Borrar',
      action: 'remove',
      confirm: '¿Borrar este comentario publicado?',
      danger: true,
    },
    BAN,
  ],
}

function Queue({
  kind,
  onAuthLost,
}: {
  kind: 'pending' | 'reports'
  onAuthLost: () => void
}) {
  const [version, setVersion] = useState(0)
  const [list, setList] = useState<CommentList | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const load = kind === 'pending' ? getPending : getReports
    load()
      .then((data) => {
        if (cancelled) return
        setList(data)
        setLoadError(null)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        if (err instanceof AuthError) onAuthLost()
        else setLoadError(describe(err))
      })
    return () => {
      cancelled = true
    }
  }, [kind, version, onAuthLost])

  async function run(c: AdminComment, button: ActionButton) {
    if (button.confirm && !window.confirm(button.confirm)) return
    setBusy(c.id)
    setNote(null)
    try {
      const result = await moderateComment(button.action, c)
      setNote({ text: summary(button.action, result), error: false })
    } catch (err) {
      if (err instanceof AuthError) {
        onAuthLost()
        return
      }
      setNote({ text: describe(err), error: true })
    } finally {
      setBusy(null)
    }
    setVersion((v) => v + 1)
  }

  return (
    <section>
      {note && (
        <p className={`admin-note${note.error ? ' error' : ''}`} role="status">
          {note.text}
        </p>
      )}
      {loadError && <p className="admin-note error">{loadError}</p>}
      {!list && !loadError && <p>Cargando…</p>}
      {list && (
        <>
          <p>
            {list.total === 0
              ? kind === 'pending'
                ? 'No hay comentarios pendientes.'
                : 'No hay comentarios reportados.'
              : `${list.total} ${kind === 'pending' ? 'pendientes' : 'reportados'}`}
            {list.total > list.comments.length &&
              ` (se muestran ${list.comments.length})`}
            {list.orphanReports
              ? ` · reportes huérfanos: ${list.orphanReports}`
              : ''}
          </p>
          {list.comments.map((c) => (
            <article className="admin-card" key={`${c.titleId}|${c.id}`}>
              <header>
                <strong>{c.nickname}</strong>
                {c.rating !== undefined && <span>{c.rating}/5</span>}
                <span>{new Date(c.createdAt).toLocaleString('es-ES')}</span>
                <Link to={`/titulo/${c.titleId}`}>Título {c.titleId}</Link>
                {c.reports !== undefined && <span>reportes: {c.reports}</span>}
              </header>
              <p>{c.text}</p>
              <div className="admin-actions">
                {BUTTONS[kind].map((b) => (
                  <button
                    key={b.action}
                    type="button"
                    className={b.danger ? 'danger' : undefined}
                    disabled={busy !== null}
                    onClick={() => void run(c, b)}
                  >
                    {b.label}
                  </button>
                ))}
              </div>
            </article>
          ))}
        </>
      )}
      <button type="button" onClick={() => setVersion((v) => v + 1)}>
        Recargar
      </button>
    </section>
  )
}

const USAGE_LABELS: Record<string, string> = {
  comments: 'Comentarios',
  guardrails: 'Moderación IA',
  reports: 'Reportes',
}

function StatusPanel({ onAuthLost }: { onAuthLost: () => void }) {
  const [version, setVersion] = useState(0)
  const [data, setData] = useState<{ status: Status; usage: Usage } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    Promise.all([getStatus(), getUsage()])
      .then(([status, usage]) => {
        if (cancelled) return
        setData({ status, usage })
        setError(null)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        if (err instanceof AuthError) onAuthLost()
        else setError(describe(err))
      })
    return () => {
      cancelled = true
    }
  }, [version, onAuthLost])

  async function toggle(open: boolean) {
    if (!open && !window.confirm('¿Cerrar los comentarios y los reportes?')) return
    setBusy(true)
    try {
      await setCommentsOpen(open)
      setError(null)
    } catch (err) {
      if (err instanceof AuthError) {
        onAuthLost()
        return
      }
      setError(describe(err))
    } finally {
      setBusy(false)
    }
    setVersion((v) => v + 1)
  }

  if (!data) return error ? <p className="admin-note error">{error}</p> : <p>Cargando…</p>
  const { status, usage } = data

  return (
    <section>
      {error && <p className="admin-note error">{error}</p>}
      <p>
        <strong>{status.open ? 'Abiertos' : 'Cerrados'}</strong>
        {status.closedByFlag &&
          ` — interruptor activado (${status.reason ?? '?'}) desde ${new Date(status.since ?? '').toLocaleString('es-ES')}`}
      </p>
      {!status.enabledInTerraform && (
        <p className="admin-note error">
          Los comentarios están desactivados en Terraform: abrirlos desde aquí no
          basta, hay que cambiar la variable y aplicar.
        </p>
      )}
      <div className="admin-actions">
        {status.closedByFlag ? (
          <button type="button" disabled={busy} onClick={() => void toggle(true)}>
            Abrir
          </button>
        ) : (
          <button
            type="button"
            className="danger"
            disabled={busy}
            onClick={() => void toggle(false)}
          >
            Cerrar
          </button>
        )}
        <button type="button" onClick={() => setVersion((v) => v + 1)}>
          Recargar
        </button>
      </div>
      <h2>Cupo de hoy (UTC, {usage.day})</h2>
      <div className="admin-usage">
        {Object.entries(usage.usage).map(([name, u]) => (
          <div key={name} style={{ display: 'contents' }}>
            <span>{USAGE_LABELS[name] ?? name}</span>
            <progress value={u.hits} max={u.cap} />
            <span>
              {u.hits} / {u.cap}
            </span>
          </div>
        ))}
      </div>
    </section>
  )
}

function Admin() {
  const location = useLocation()
  const navigate = useNavigate()
  const [signedIn, setSignedIn] = useState(hasSession)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>('pending')
  const isCallback = location.pathname === '/admin/callback'

  // Que no la indexen los buscadores
  useEffect(() => {
    const previousTitle = document.title
    document.title = 'Administración'
    const meta = document.createElement('meta')
    meta.name = 'robots'
    meta.content = 'noindex, nofollow'
    document.head.appendChild(meta)
    return () => {
      document.title = previousTitle
      meta.remove()
    }
  }, [])

  // Vuelta de Cognito: se cambia el código por el token y se limpia la dirección
  useEffect(() => {
    if (!isCallback) return
    let cancelled = false
    finishLogin(location.search)
      .then(() => {
        if (cancelled) return
        setError(null)
        setSignedIn(true)
        navigate('/admin', { replace: true })
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : 'Error de inicio de sesión.')
        navigate('/admin', { replace: true })
      })
    return () => {
      cancelled = true
    }
  }, [isCallback, location.search, navigate])

  const onAuthLost = useCallback(() => {
    setSignedIn(false)
    setError('La sesión ha caducado o esta cuenta no tiene permiso. Vuelve a entrar.')
  }, [])

  async function login() {
    try {
      await startLogin()
    } catch {
      setError('El navegador no deja guardar el estado del inicio de sesión.')
    }
  }

  if (!ADMIN_ENABLED) {
    return (
      <div className="admin">
        <h1>Administración</h1>
        <p>No está configurada en este despliegue.</p>
      </div>
    )
  }

  if (isCallback) {
    return (
      <div className="admin">
        <p>Entrando…</p>
      </div>
    )
  }

  if (!signedIn) {
    return (
      <div className="admin">
        <h1>Administración</h1>
        {error && <p className="admin-note error">{error}</p>}
        <button type="button" onClick={() => void login()}>
          Entrar
        </button>
      </div>
    )
  }

  return (
    <div className="admin">
      <h1>Administración</h1>
      <div className="admin-bar">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            aria-pressed={tab === t.id}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
        <span className="spacer" />
        <button type="button" onClick={logout}>
          Salir
        </button>
      </div>
      {tab === 'status' ? (
        <StatusPanel onAuthLost={onAuthLost} />
      ) : (
        <Queue key={tab} kind={tab} onAuthLost={onAuthLost} />
      )}
    </div>
  )
}

export default Admin
