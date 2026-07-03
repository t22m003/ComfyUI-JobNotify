"""ComfyUI-JobNotify — global extension that plays a sound and sends a webhook on job completion.

No graph node required (always active once the package is installed). Configure it
from the ComfyUI settings screen. The backend only exposes a proxy route that forwards
the webhook to an external URL without the browser's CORS restrictions.
"""
from __future__ import annotations

from . import job_notify_webhook  # noqa: F401  imported for the route-registration side effect

NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}
WEB_DIRECTORY = "./web"

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
