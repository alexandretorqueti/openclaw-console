#!/usr/bin/env python3
"""console-shot: helper de print da tela do ServerIA para o OpenClaw Console.

O botão "print da tela" do chat chama o BFF, que consulta este serviço via
HTTP em 127.0.0.1. A captura usa o portal XDG (org.freedesktop.portal.
Screenshot, interactive=false) — o único mecanismo que o GNOME em Wayland
permite de fora da sessão gráfica sem diálogo (o screenshot-desktop/X11 só
veria o Xwayland rootless: tela vazia).

Rodar como serviço de usuário do systemd (openclaw-console-shot.service).
Variáveis:
  CONSOLE_SHOT_TOKEN  obrigatória — token Bearer aceito
  CONSOLE_SHOT_PORT   opcional (default 6285, escuta só em 127.0.0.1)
"""
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    import gi
    gi.require_version("GLib", "2.0")
    gi.require_version("Gio", "2.0")
    from gi.repository import GLib, Gio
except ImportError as e:  # pragma: no cover
    print(f"python3-gi indisponível: {e}", file=sys.stderr)
    sys.exit(1)

TOKEN = os.environ.get("CONSOLE_SHOT_TOKEN", "")
PORT = int(os.environ.get("CONSOLE_SHOT_PORT", "6285"))
TIMEOUT_MS = 20_000
capture_lock = threading.Lock()


def portal_screenshot() -> bytes:
    """Pedem captura via portal XDG e devolvem os bytes do PNG."""
    if os.environ.get("XDG_RUNTIME_DIR") is None:
        os.environ["XDG_RUNTIME_DIR"] = f"/run/user/{os.getuid()}"
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)

    state = {"response": None}
    loop = GLib.MainLoop()

    def on_response(conn, sender, path, iface, signal, params, user_data):
        state["response"] = params
        loop.quit()

    sub_id = bus.signal_subscribe(
        "org.freedesktop.portal.Desktop",
        "org.freedesktop.portal.Request",
        "Response",
        None, None,
        Gio.DBusSignalFlags.NONE,
        on_response, None,
    )

    request_path = bus.call_sync(
        "org.freedesktop.portal.Desktop",
        "/org/freedesktop/portal/desktop",
        "org.freedesktop.portal.Screenshot",
        "Screenshot",
        GLib.Variant("(sa{sv})", ("", {"interactive": GLib.Variant("b", False)})),
        None, Gio.DBusCallFlags.NONE, TIMEOUT_MS, None,
    ).unpack()[0]

    GLib.timeout_add(TIMEOUT_MS, loop.quit)
    loop.run()
    bus.signal_unsubscribe(sub_id)

    response = state["response"]
    if response is None:
        raise RuntimeError("timeout aguardando resposta do portal de screenshot")
    code, options = response
    if code != 0:
        raise RuntimeError(f"portal recusou a captura (code {code})")
    uri = options.get("uri")
    uri = uri.unpack() if hasattr(uri, "unpack") else str(uri or "")
    if not uri.startswith("file://"):
        raise RuntimeError(f"portal devolveu URI inesperada: {uri!r}")
    path = uri[len("file://"):]
    with open(path, "rb") as fh:
        data = fh.read()
    # O portal sobrescreve sempre o mesmo arquivo; removemos para não sujar.
    try:
        os.unlink(path)
    except OSError:
        pass
    if len(data) < 1024:
        raise RuntimeError("a captura veio vazia (portal devolveu arquivo minúsculo)")
    return data


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, body: bytes, ctype: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        if self.path == "/healthz":
            self._send(200, b'{"ok":true}', "application/json")
            return
        if self.path != "/shot":
            self._send(404, b"not found", "text/plain")
            return
        if not TOKEN or self.headers.get("Authorization") != f"Bearer {TOKEN}":
            self._send(401, b"unauthorized", "text/plain")
            return
        try:
            with capture_lock:
                png = portal_screenshot()
        except Exception as e:  # noqa: BLE001
            self._send(502, str(e).encode("utf-8"), "text/plain")
            return
        self._send(200, png, "image/png")

    def log_message(self, fmt, *args) -> None:  # silencioso por padrão
        if os.environ.get("CONSOLE_SHOT_VERBOSE"):
            super().log_message(fmt, *args)


def main() -> None:
    if not TOKEN:
        print("defina CONSOLE_SHOT_" + "TOKEN no ambiente", file=sys.stderr)
        sys.exit(1)
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"console-shot ouvindo em http://127.0.0.1:{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
