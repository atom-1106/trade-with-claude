"""Process entry point. Run via `python -m mt5_broker.main` or uvicorn directly."""
from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from typing import AsyncIterator

import uvicorn
from fastapi import FastAPI

from . import mt5_session
from .api import create_app
from .settings import settings

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
log = logging.getLogger("mt5_broker")


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Start the background reconnector. Never block server startup on MT5
    initialize — that call can take ~60s when no terminal is installed."""
    if not mt5_session.is_available():
        log.warning(
            "MetaTrader5 package not importable. Install it on a Windows host "
            "with the MT5 terminal."
        )
    else:
        # Auto-enable the reconnector when any MT5 creds/paths are configured,
        # or when the operator opts in explicitly.
        autoconnect = (
            settings.mt5_autoconnect
            or settings.mt5_login is not None
            or bool(settings.mt5_path)
        )
        if autoconnect:
            mt5_session.start_reconnector()
            log.info("MT5 reconnector started (autoconnect=True)")
        else:
            log.info(
                "MT5 reconnector NOT started — set MT5_AUTOCONNECT=true (or "
                "MT5_LOGIN / MT5_PATH) to enable. Server will respond to "
                "/health and /docs but operational routes return MT5_NOT_CONNECTED."
            )
    yield
    mt5_session.shutdown()


app = create_app(lifespan=lifespan)


def main() -> None:
    uvicorn.run(
        "mt5_broker.main:app",
        host=settings.host,
        port=settings.port,
        log_level="info",
        reload=False,
    )


if __name__ == "__main__":
    main()
