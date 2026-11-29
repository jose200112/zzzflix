#!/usr/bin/env python3
"""Prueba de la API de administración (/admin/*) sin necesidad de la web.

Hace el mismo inicio de sesión que hará la página (código de autorización con
PKCE) y llama a las rutas de solo lectura. No imprime nunca los tokens.

Uso (desde ~/zzzflix, con la sesión de AWS activa para leer las salidas de Terraform):
    python3 infra/scripts/admin_probe.py

Pasos:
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
import webbrowser

REDIRECT = "http://localhost:5173/admin/callback"


def tf_output(name):
    out = subprocess.run(
        ["terraform", "-chdir=infra", "output", "-raw", name],
        capture_output=True, text=True,
    )
    if out.returncode != 0:
        sys.exit(f"No pude leer la salida '{name}' de Terraform:\n{out.stderr.strip()}")
    return out.stdout.strip()


def call(url, token=None):
    """GET con o sin token. Devuelve (código HTTP, cuerpo JSON o texto)."""
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    req = urllib.request.Request(url, headers=headers)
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


def check(label, ok):
    print(f"  {'OK ' if ok else 'MAL'}  {label}")
    return ok


def main():
    domain = tf_output("admin_login_domain")
    client_id = tf_output("admin_client_id")
    api = tf_output("comments_api_url").rstrip("/")

    print("1) Sin sesión, la API debe rechazar")
    ok = True
    code, _ = call(f"{api}/admin/status")
    ok &= check(f"sin token -> {code} (esperado 401)", code == 401)
    code, _ = call(f"{api}/admin/status", token="esto.no.es.un.jwt")
    ok &= check(f"token falso -> {code} (esperado 401)", code == 401)

    print("\n2) Inicio de sesión")
    token = login(domain, client_id)
    print("  Sesión iniciada (el token no se muestra).")

    print("\n3) Rutas de administración")
    code, d = call(f"{api}/admin/status", token)
    ok &= check(f"status -> {code}", code == 200)
    if code == 200:
        print(f"       abiertos: {d['open']} (por Terraform: {d['enabledInTerraform']}, "
              f"cerrados por interruptor: {d['closedByFlag']})")
    code, d = call(f"{api}/admin/usage", token)
    ok &= check(f"usage -> {code}", code == 200)
    if code == 200:
        for name, u in d["usage"].items():
            print(f"       {name}: {u['hits']} / {u['cap']}")
    code, d = call(f"{api}/admin/pending", token)
    ok &= check(f"pending -> {code}", code == 200)
    if code == 200:
        print(f"       pendientes: {d['total']}")
    code, d = call(f"{api}/admin/reports", token)
    ok &= check(f"reports -> {code}", code == 200)
    if code == 200:
        print(f"       reportados: {d['total']} (reportes huérfanos: {d['orphanReports']})")

    print("\nRESULTADO:", "TODO BIEN" if ok else "HAY FALLOS (mira arriba)")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
