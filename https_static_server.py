#!/usr/bin/env python3
import argparse
import http.server
import ssl
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve static files over HTTPS.")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=8443)
    parser.add_argument("--directory", default="public")
    parser.add_argument("--cert", default="certs/localhost.pem")
    parser.add_argument("--key", default="certs/localhost-key.pem")
    args = parser.parse_args()

    directory = Path(args.directory).resolve()
    cert = Path(args.cert).resolve()
    key = Path(args.key).resolve()

    handler = lambda *handler_args, **handler_kwargs: http.server.SimpleHTTPRequestHandler(
        *handler_args,
        directory=str(directory),
        **handler_kwargs,
    )

    server = http.server.ThreadingHTTPServer((args.host, args.port), handler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certfile=cert, keyfile=key)
    server.socket = context.wrap_socket(server.socket, server_side=True)

    print(f"Serving {directory} at https://{args.host}:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
