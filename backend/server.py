"""
Custom uvicorn launcher that sets TCP_NODELAY on every accepted connection.

WHY THIS IS NEEDED:
  uvicorn does NOT set TCP_NODELAY by default.  Without it, Nagle's algorithm
  coalesces small writes (our tiny SSE events, ~50 bytes each) and holds them
  until the client ACKs the previous segment.  On Windows the delayed-ACK
  timer is 200ms, which means ~200ms worth of tokens get buffered in the
  kernel and sent in one big chunk — defeating real-time streaming.

  TCP_NODELAY disables Nagle's algorithm.  Each transport.write() gets sent
  as its own TCP segment immediately, regardless of unacknowledged data.
"""

import socket
import uvicorn
from uvicorn.protocols.http.h11_impl import H11Protocol

# ── Monkey-patch H11Protocol to set TCP_NODELAY ──────────────────────────────
_original_connection_made = H11Protocol.connection_made


def _patched_connection_made(self, transport):
    _original_connection_made(self, transport)
    sock = transport.get_extra_info("socket")
    if sock is not None:
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)


H11Protocol.connection_made = _patched_connection_made


if __name__ == "__main__":
    uvicorn.run(
        "app.main:app",
        host="0.0.0.0",
        port=8000,
        reload=True,
    )
