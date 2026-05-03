"""Settings loaded from environment via pydantic-settings.

All env var names match the TS-side `src/config/env.ts` for operational
consistency. The dashboard-driven `.config-overlay.json` mechanism does NOT
hot-reload here (Python sidecar restart required for changes).
"""
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=True,
    )

    REDIS_URL: str = "redis://localhost:6379"
    GRAPHITI_STREAM_KEY: str = "stream:setup_lineage"
    GRAPHITI_CONSUMER_GROUP: str = "graphiti-projector"
    GRAPHITI_CONSUMER_NAME: str = "projector-1"
    GRAPHITI_BLOCK_MS: int = 5000
    GRAPHITI_BATCH_SIZE: int = 32

    GRAPHITI_PROJECT_REVALIDATIONS: bool = False

    FALKORDB_URL: str = "redis://localhost:6379"
    FALKORDB_GRAPH: str = "atlas_lineage"

    LLM_GRAPHITI_DAILY_USD_CAP: float = 5.0
    GRAPHITI_LLM_MODEL: str = "gemini-2.5-flash"
    GOOGLE_API_KEY: str | None = None
    # Reserved: Vertex AI fallback. Not implemented in projector v0.1.
    VERTEX_PROJECT_ID: str | None = None
    VERTEX_LOCATION: str = "us-east5"

    HTTP_HOST: str = "0.0.0.0"
    HTTP_PORT: int = 8765

    LOG_LEVEL: str = Field(default="info")


def get_settings() -> Settings:
    return Settings()
