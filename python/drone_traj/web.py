"""Hardening shared by the planner service and the BFF.

Both services bind to loopback, accept only loopback Host headers (against DNS
rebinding), bound JSON bodies to 64 KiB, and answer errors as `{"error": ...}`.
"""

import ipaddress
from collections.abc import Awaitable, Callable, MutableMapping
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

MAX_BODY = 64 * 1024
JSON = "application/json"
_MESSAGES = {
    404: "Endpoint does not exist.",
    405: "Method is unavailable for this endpoint.",
}

Scope = MutableMapping[str, Any]
Message = MutableMapping[str, Any]
Receive = Callable[[], Awaitable[Message]]
Send = Callable[[Message], Awaitable[None]]


class ApiError(Exception):
    """An error answered with its status and operator-safe message."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def error_response(status: int, message: str) -> JSONResponse:
    """The common error body."""
    return JSONResponse({"error": message}, status_code=status)


def loopback_host(host: str) -> bool:
    """Whether a Host header names this machine: localhost or a loopback IP, with optional port."""
    host = host.lower()
    if host.startswith("["):
        name, bracket, rest = host[1:].partition("]")
        if not bracket or (rest and not rest.startswith(":")):
            return False
        separator, port = rest[:1], rest[1:]
    elif host.count(":") > 1:
        name, separator, port = host, "", ""
    else:
        name, separator, port = host.partition(":")
    if separator and not (port.isdigit() and int(port) <= 65535):
        return False
    if name == "localhost":
        return True
    try:
        return ipaddress.ip_address(name).is_loopback
    except ValueError:
        return False


class LoopbackMiddleware:
    """Rejects non-loopback Host headers and adds nosniff and, by default, no-store.

    A response that sets its own cache policy, such as the versioned renderer
    files, keeps it: a second `cache-control` header would combine with it and
    the stricter no-store would win.
    """

    def __init__(self, app: Callable[[Scope, Receive, Send], Awaitable[None]]) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        hosts = [value for key, value in scope["headers"] if key == b"host"]
        if len(hosts) != 1 or not loopback_host(hosts[0].decode("latin-1")):
            await error_response(400, "A loopback Host is required.")(scope, receive, send)
            return

        async def secured(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = message.setdefault("headers", [])
                if not any(key.lower() == b"cache-control" for key, _ in headers):
                    headers.append((b"cache-control", b"no-store"))
                headers.append((b"x-content-type-options", b"nosniff"))
            await send(message)

        await self.app(scope, receive, secured)


async def json_body(request: Request) -> bytes:
    """Reads a bounded `application/json` body without parsing it."""
    media = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if media != JSON:
        raise ApiError(415, "Send a JSON body with Content-Type application/json.")
    length = request.headers.get("content-length")
    if length is None:
        raise ApiError(411, "Send an explicit Content-Length.")
    if not length.isdigit() or int(length) > MAX_BODY:
        raise ApiError(413, "Request body exceeds 64 KiB.")
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_BODY:
            raise ApiError(413, "Request body exceeds 64 KiB.")
    return bytes(body)


def create(title: str, **options: Any) -> FastAPI:
    """A FastAPI app with the shared middleware and error format."""
    app = FastAPI(title=title, **options)
    app.add_middleware(LoopbackMiddleware)

    @app.exception_handler(ApiError)
    async def api_error(_: Request, error: ApiError) -> JSONResponse:
        return error_response(error.status, error.message)

    @app.exception_handler(HTTPException)
    async def http_error(_: Request, error: HTTPException) -> JSONResponse:
        response = error_response(error.status_code, _MESSAGES.get(error.status_code, error.detail))
        if error.headers:
            response.headers.update(error.headers)
        return response

    @app.exception_handler(RequestValidationError)
    async def validation_error(_: Request, __: RequestValidationError) -> JSONResponse:
        return error_response(400, "Invalid request.")

    return app
