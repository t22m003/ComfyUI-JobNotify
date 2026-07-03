from __future__ import annotations

import json

import aiohttp
from aiohttp import web
from server import PromptServer


@PromptServer.instance.routes.post("/jobnotify/webhook")
async def jobnotify_webhook(request):
    try:
        data = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "invalid json body"}, status=400)

    if not isinstance(data, dict):
        return web.json_response(
            {"ok": False, "error": "body must be a json object"},
            status=400,
        )

    url = data.get("url", "")
    if not isinstance(url, str) or not url.startswith(("http://", "https://")):
        return web.json_response(
            {"ok": False, "error": "url must start with http:// or https://"},
            status=400,
        )

    method = str((data.get("method") or "POST")).upper()
    if method not in ("POST", "PUT"):
        method = "POST"
    headers = data.get("headers") or {}
    if not isinstance(headers, dict):
        headers = {}
    body = data.get("body")
    if body is None:
        body = ""
    if not isinstance(body, str):
        body = json.dumps(body)

    try:
        timeout = aiohttp.ClientTimeout(total=10)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.request(
                method, url, data=body.encode("utf-8"), headers=headers
            ) as resp:
                text = await resp.text()
                return web.json_response(
                    {
                        "ok": resp.status < 400,
                        "status": resp.status,
                        "response": text[:500],
                    }
                )
    except Exception as e:  # noqa: BLE001  swallow outbound failures and return them
        return web.json_response({"ok": False, "error": str(e)}, status=502)
