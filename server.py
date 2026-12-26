"""Serves the radar page and tells browsers never to keep an old copy."""
import http.server
import os


class NoCache(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()


port = int(os.environ.get("PORT", "10000"))
http.server.ThreadingHTTPServer(("0.0.0.0", port), NoCache).serve_forever()
