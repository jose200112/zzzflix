#!/usr/bin/env python3
"""Prueba de la API de administración (/admin/*) sin necesidad de la web.

Hace el mismo inicio de sesión que hará la página (código de autorización con
PKCE) y llama a las rutas. No imprime nunca los tokens.

Uso (desde ~/zzzflix, con la sesión de AWS activa):
    python3 infra/scripts/admin_probe.py                # solo lectura
    python3 infra/scripts/admin_probe.py --write-test   # además, prueba las escrituras

--write-test crea datos FALSOS (una película inexistente, 999999999, y un autor
de mentira) directamente en la tabla con la CLI de AWS, los modera por la API y
comprueba el resultado. No toca comentarios reales. Al terminar borra todo lo que
creó. Si cierra los comentarios un instante para probar el interruptor, vuelve
a abrirlos siempre (también si algo falla).

Pasos del inicio de sesión:
  1. Se abre el navegador con el inicio de sesión de Cognito. Entra con tu correo
     y contraseña (y la app de MFA).
  2. Cognito te redirige a http://localhost:5173/admin/callback?code=... Esa
     página no existe todavía y el navegador dirá que no puede conectar: es
     normal. Copia la dirección COMPLETA de la barra y pégala aquí.
"""

import base64
import hashlib
import json
import secrets
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
import webbrowser
from datetime import datetime, timezone

REDIRECT = "http://localhost:5173/admin/callback"
REGION = "eu-north-1"
TABLE = "zzzflix-comments"

# Datos falsos de --write-test (el ipId no puede coincidir con un hash real: no es hexadecimal)
FAKE_TITLE = "999999999"
FAKE_IP = "prueba-no-es-un-hash-real-0000000"


def tf_output(name):
    out = subprocess.run(
        ["terraform", "-chdir=infra", "output", "-raw", name],
        capture_output=True, text=True,
    )
    if out.returncode != 0:
        sys.exit(f"No pude leer la salida '{name}' de Terraform:\n{out.stderr.strip()}")
    return out.stdout.strip()


def call(url, token=None, body=None):
    """GET (o POST con JSON si hay body). Devuelve (código HTTP, JSON o texto)."""
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            code, raw = r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        code, raw = e.code, e.read().decode()
    try:
        return code, json.loads(raw)
    except ValueError:
        return code, raw


def login(domain, client_id):
    verifier = secrets.token_urlsafe(64)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
        .rstrip(b"=")
        .decode()
    )
    state = secrets.token_urlsafe(16)
    url = f"{domain}/oauth2/authorize?" + urllib.parse.urlencode({
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": REDIRECT,
        "scope": "openid email",
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": state,
    })
    print("Abriendo el inicio de sesión en el navegador...")
    webbrowser.open(url)
    pasted = input("\nPega aquí la dirección completa a la que te ha redirigido: ").strip()
    query = urllib.parse.parse_qs(urllib.parse.urlparse(pasted).query)
    if query.get("state", [""])[0] != state:
        sys.exit("El 'state' no coincide: aborto.")
    if "code" not in query:
        sys.exit(f"No hay 'code' en esa dirección (error: {query.get('error_description', ['?'])[0]}).")

    body = urllib.parse.urlencode({
        "grant_type": "authorization_code",
        "client_id": client_id,
        "code": query["code"][0],
        "redirect_uri": REDIRECT,
        "code_verifier": verifier,
    }).encode()
    req = urllib.request.Request(
        f"{domain}/oauth2/token", data=body,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.loads(r.read().decode())["id_token"]
    except urllib.error.HTTPError as e:
        sys.exit(f"Cognito rechazó el código ({e.code}): {e.read().decode()}")


_results = []


def check(label, ok):
    print(f"  {'OK ' if ok else 'MAL'}  {label}")
    _results.append(bool(ok))
    return ok


# --- DynamoDB con la CLI de AWS (solo para --write-test) -----------


def aws(*args):
    out = subprocess.run(
        ["aws", "dynamodb", *args, "--table-name", TABLE, "--region", REGION, "--output", "json"],
        capture_output=True, text=True,
    )
    if out.returncode != 0:
        sys.exit(f"Falló la CLI de AWS ({' '.join(args[:1])}): {out.stderr.strip()}")
    return json.loads(out.stdout) if out.stdout.strip() else {}


def db_get(pk, sk):
    out = aws("get-item", "--key", json.dumps({"titleId": {"S": pk}, "sk": {"S": sk}}),
              "--consistent-read")
    return out.get("Item")


def db_put(item):
    aws("put-item", "--item", json.dumps(item))


def db_delete(pk, sk):
    aws("delete-item", "--key", json.dumps({"titleId": {"S": pk}, "sk": {"S": sk}}))


def new_id():
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    return f"{now}#{uuid.uuid4()}"


def fake_comment(status="pending", ip=FAKE_IP):
    sk = new_id()
    db_put({
        "titleId": {"S": FAKE_TITLE}, "sk": {"S": sk},
        "nickname": {"S": "Prueba"}, "text": {"S": "comentario de prueba del script"},
        "rating": {"N": "4"}, "ipId": {"S": ip},
        "createdAt": {"S": sk.split("#")[0]}, "status": {"S": status},
    })
    return sk


def fake_report(sk):
    row = f"{FAKE_TITLE}|{sk}|prueba"
    db_put({"titleId": {"S": "#reports"}, "sk": {"S": row},
            "commentTitle": {"S": FAKE_TITLE}, "commentSk": {"S": sk}})
    return row


def ratings():
    item = db_get("#ratings", FAKE_TITLE)
    if not item:
        return 0, 0
    return int(item["sum"]["N"]), int(item["count"]["N"])


def write_test(api, token):
    url = f"{api}/admin/moderate"
    act = lambda **b: call(url, token, b)  # noqa: E731
    made = []  # (pk, sk) de todo lo que se crea, para limpiar al final
    try:
        print("\n4) Escrituras (con datos falsos)")

        # Aprobar
        a = fake_comment(); made.append((FAKE_TITLE, a))
        code, _ = act(action="approve", titleId=FAKE_TITLE, id=a)
        item = db_get(FAKE_TITLE, a)
        check(f"approve -> {code}, queda 'approved' con moderation=manual",
              code == 200 and item and item["status"]["S"] == "approved"
              and item["moderation"]["S"] == "manual")
        check(f"su nota entra en la media {ratings()} (esperado (4, 1))", ratings() == (4, 1))
        code, _ = act(action="approve", titleId=FAKE_TITLE, id=a)
        check(f"approve otra vez -> {code} (esperado 409)", code == 409 and ratings() == (4, 1))

        # Reportes: se ven y se descartan
        row = fake_report(a); made.append(("#reports", row))
        code, d = call(f"{api}/admin/reports", token)
        listed = [c for c in d.get("comments", []) if c["id"] == a] if code == 200 else []
        check("reports lista el comentario con 1 reporte", len(listed) == 1 and listed[0]["reports"] == 1)
        code, _ = act(action="dismiss", titleId=FAKE_TITLE, id=a)
        check(f"dismiss -> {code}, el reporte desaparece y el comentario se queda",
              code == 200 and not db_get("#reports", row) and db_get(FAKE_TITLE, a))

        # Borrar el publicado (con un reporte nuevo que debe irse con él)
        row = fake_report(a); made.append(("#reports", row))
        code, d = act(action="remove", titleId=FAKE_TITLE, id=a)
        check(f"remove -> {code}, comentario y reporte fuera",
              code == 200 and d.get("reportsDropped") == 1
              and not db_get(FAKE_TITLE, a) and not db_get("#reports", row))
        check(f"su nota sale de la media {ratings()} (esperado (0, 0))", ratings() == (0, 0))

        # Rechazar
        r = fake_comment(); made.append((FAKE_TITLE, r))
        code, _ = act(action="reject", titleId=FAKE_TITLE, id=r)
        check(f"reject -> {code}, el pendiente desaparece y la media no se mueve",
              code == 200 and not db_get(FAKE_TITLE, r) and ratings() == (0, 0))

        # Banear al autor (borra sus dos pendientes)
        b1 = fake_comment(); b2 = fake_comment(); made += [(FAKE_TITLE, b1), (FAKE_TITLE, b2)]
        made.append(("#bans", FAKE_IP))
        code, d = act(action="ban", titleId=FAKE_TITLE, id=b1)
        check(f"ban -> {code}, baneo guardado y {d.get('removedPending')} pendientes borrados (esperado 2)",
              code == 200 and db_get("#bans", FAKE_IP) and d.get("removedPending") == 2
              and not db_get(FAKE_TITLE, b1) and not db_get(FAKE_TITLE, b2))

        # Interruptor: solo si ahora están abiertos, y se reabre siempre
        code, st = call(f"{api}/admin/status", token)
        if code == 200 and st.get("open"):
            try:
                code, _ = act(action="close")
                _, st = call(f"{api}/admin/status", token)
                check(f"close -> {code}, el estado dice cerrado", code == 200 and st.get("closedByFlag") is True)
            finally:
                code, _ = act(action="open")
                _, st = call(f"{api}/admin/status", token)
                check(f"open -> {code}, el estado dice abierto otra vez", code == 200 and st.get("open") is True)
        else:
            print("  (Interruptor: los comentarios ya están cerrados, no lo toco.)")
    finally:
        print("\n5) Limpieza de los datos falsos")
        for pk, sk in made:
            db_delete(pk, sk)
        db_delete("#ratings", FAKE_TITLE)
        print("  Hecho.")


def main():
    do_write = "--write-test" in sys.argv[1:]
    domain = tf_output("admin_login_domain")
    client_id = tf_output("admin_client_id")
    api = tf_output("comments_api_url").rstrip("/")

    print("1) Sin sesión, la API debe rechazar")
    code, _ = call(f"{api}/admin/status")
    check(f"sin token -> {code} (esperado 401)", code == 401)
    code, _ = call(f"{api}/admin/status", token="esto.no.es.un.jwt")
    check(f"token falso -> {code} (esperado 401)", code == 401)
    code, _ = call(f"{api}/admin/moderate", body={"action": "open"})
    check(f"escribir sin token -> {code} (esperado 401)", code == 401)

    print("\n2) Inicio de sesión")
    token = login(domain, client_id)
    print("  Sesión iniciada (el token no se muestra).")

    print("\n3) Lecturas")
    code, d = call(f"{api}/admin/status", token)
    check(f"status -> {code}", code == 200)
    if code == 200:
        print(f"       abiertos: {d['open']} (por Terraform: {d['enabledInTerraform']}, "
              f"cerrados por interruptor: {d['closedByFlag']})")
    code, d = call(f"{api}/admin/usage", token)
    check(f"usage -> {code}", code == 200)
    if code == 200:
        for name, u in d["usage"].items():
            print(f"       {name}: {u['hits']} / {u['cap']}")
    code, d = call(f"{api}/admin/pending", token)
    check(f"pending -> {code}", code == 200)
    if code == 200:
        print(f"       pendientes: {d['total']}")
    code, d = call(f"{api}/admin/reports", token)
    check(f"reports -> {code}", code == 200)
    if code == 200:
        print(f"       reportados: {d['total']} (reportes huérfanos: {d['orphanReports']})")

    if do_write:
        write_test(api, token)
    else:
        print("\n(Las escrituras no se han probado: usa --write-test.)")

    ok = all(_results)
    print("\nRESULTADO:", "TODO BIEN" if ok else "HAY FALLOS (mira arriba)")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
