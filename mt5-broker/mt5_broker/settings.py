"""Runtime settings loaded from environment variables / .env file."""
from __future__ import annotations

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """MT5 broker sidecar configuration.

    Read from environment variables. Use a `.env` next to this package or set
    them in the launching shell. None of these contain secrets at rest beyond
    what the operator already keeps in their MT5 terminal config.
    """

    mt5_login: int | None = None
    mt5_password: str | None = None
    mt5_server: str | None = None
    # Optional explicit terminal path. Different brokers ship terminal64.exe
    # at different locations; if unset, the MetaTrader5 lib uses the last
    # terminal that registered itself.
    mt5_path: str | None = None

    # HTTP service
    host: str = "127.0.0.1"
    port: int = 8770

    # Reconnect policy. mt5.initialize() can block ~60s when terminal/IPC
    # isn't reachable, and the C extension does NOT release the GIL during
    # that wait — so ALL HTTP traffic is frozen for the duration. We therefore
    # space attempts widely so /health stays responsive between cycles.
    reconnect_initial_delay_s: float = 60.0
    reconnect_max_delay_s: float = 300.0
    # Initial pause before the first init attempt, gives the lifespan/uvicorn
    # event loop a moment to bind the socket and become routable.
    reconnect_startup_delay_s: float = 5.0
    # Auto-start the background reconnector at boot. Set False on dev hosts
    # where the MT5 terminal isn't installed so the server stays responsive
    # (mt5.initialize() blocks the GIL for ~60s per attempt). Auto-enabled
    # whenever any MT5_* credential is configured.
    mt5_autoconnect: bool = False

    # Order request defaults
    default_deviation_points: int = 20

    model_config = SettingsConfigDict(
        env_file=".env",
        env_prefix="",
        case_sensitive=False,
        extra="ignore",
    )


settings = Settings()
