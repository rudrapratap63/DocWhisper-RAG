from fastapi import FastAPI
from app.db.database import Base, engine
from app.api.routes import auth, chat
from app.api.routes import user_routes
from app.api.routes import document_routes
from app.api.routes import webhooks


# ── Pure ASGI CORS Middleware ────────────────────────────────────────────────
#
# We CANNOT use Starlette's CORSMiddleware or @app.middleware("http") here.
# Both use BaseHTTPMiddleware internally, which calls `call_next()`.
# `call_next()` creates a background task + anyio MemoryObjectStream buffer
# between the route handler and uvicorn.  This buffer is the root cause of
# all SSE tokens arriving at the client at once instead of one-by-one.
#
# A pure ASGI middleware wraps the `send` callable directly.  It intercepts
# only the `http.response.start` message (to inject CORS headers) and passes
# every `http.response.body` message straight through to uvicorn — zero
# buffering, zero intermediate tasks.

ALLOWED_ORIGINS = {
    "http://localhost:3000",
    "http://localhost:8000",
    "http://127.0.0.1:3000",
    "http://127.0.0.1:8000",
}

CORS_HEADERS = [
    (b"access-control-allow-credentials", b"true"),
    (b"access-control-allow-methods", b"GET, POST, PUT, DELETE, OPTIONS, PATCH"),
    (b"access-control-allow-headers", b"*"),
]


class CORSMiddleware:
    """
    Pure ASGI middleware that adds CORS headers WITHOUT buffering.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        # Extract the Origin header from the raw ASGI scope
        origin = ""
        for header_name, header_value in scope.get("headers", []):
            if header_name == b"origin":
                origin = header_value.decode()
                break

        is_allowed = origin in ALLOWED_ORIGINS

        # Handle CORS preflight (OPTIONS) immediately — no need to hit the app
        if scope["method"] == "OPTIONS" and is_allowed:
            preflight_headers = [
                (b"access-control-allow-origin", origin.encode()),
                *CORS_HEADERS,
            ]
            await send({
                "type": "http.response.start",
                "status": 204,
                "headers": preflight_headers,
            })
            await send({
                "type": "http.response.body",
                "body": b"",
            })
            return

        # For all other requests: wrap the `send` callable so we can inject
        # CORS headers into `http.response.start` while passing all body
        # chunks straight through untouched.
        async def send_with_cors(message):
            if message["type"] == "http.response.start" and is_allowed:
                headers = list(message.get("headers", []))
                headers.append((b"access-control-allow-origin", origin.encode()))
                headers.extend(CORS_HEADERS)
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_cors)


app = FastAPI()
app.add_middleware(CORSMiddleware)


@app.on_event("startup")
async def init_tables():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

app.include_router(auth.router)
app.include_router(user_routes.router)
app.include_router(document_routes.router)
app.include_router(chat.router)
app.include_router(webhooks.router)


@app.get("/")
def home():
    return {"message": "good"}