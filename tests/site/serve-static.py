import shlex
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


CADDYFILE = Path("deploy/Caddyfile.design-helpra-app")
# Public source snapshots omit the deployment Caddyfile.
HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy": (
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data:; font-src 'self' data:; connect-src 'none'; object-src 'none'; "
        "base-uri 'none'; form-action 'none'; frame-src 'self'; frame-ancestors 'self'"
    ),
}

def validate_deployment_headers(config):
    site = ("design.helpra.app",)
    header_scope = [site, ("header",)]
    scopes = []
    deployed = {}
    found_header_scope = False

    for number, line in enumerate(config.splitlines(), start=1):
        tokens = shlex.split(line, comments=True)
        if not tokens:
            continue
        directive = tokens[0].strip("`")
        if directive == "import" or any("{$" in token for token in tokens):
            raise RuntimeError(f"Unsupported Caddy expansion on line {number}")

        if tokens == ["}"] and scopes:
            scopes.pop()
        elif scopes == header_scope:
            if len(tokens) != 2 or directive not in HEADERS or directive in deployed:
                raise RuntimeError(f"Unexpected deployment header on line {number}")
            deployed[directive] = tokens[1]
        elif directive == "header":
            if tokens == ["header", "{"] and scopes == [site] and not found_header_scope:
                scopes.append(("header",))
                found_header_scope = True
            # Outside the mirrored block, only literal Cache-Control assignments are modeled.
            elif not is_cache_control_assignment(tokens[1:]):
                raise RuntimeError(f"Unsupported Caddy header directive on line {number}")
        elif tokens[-1] == "{":
            scopes.append(tuple(tokens[:-1]))
        elif tokens == ["}"]:
            raise RuntimeError(f"Unexpected Caddy block end on line {number}")

    if scopes or deployed != HEADERS:
        raise RuntimeError("Site test headers differ from the deployment headers")


def is_cache_control_assignment(args):
    if len(args) == 3 and args[0].startswith(("@", "/")):
        args = args[1:]
    return len(args) == 2 and args[0].lower() == "cache-control" and args[1] != "{"


class SiteHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        for name, value in HEADERS.items():
            self.send_header(name, value)
        super().end_headers()


if __name__ == "__main__":
    if CADDYFILE.is_file():
        validate_deployment_headers(CADDYFILE.read_text(encoding="utf-8"))
    handler = partial(SiteHandler, directory="dist/site")
    with ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), handler) as server:
        server.serve_forever()
