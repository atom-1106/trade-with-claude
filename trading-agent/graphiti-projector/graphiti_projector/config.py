"""Settings loaded from environment via pydantic-settings.

All env var names match the TS-side `src/config/env.ts` for operational
consistency. The dashboard-driven `.config-overlay.json` mechanism does NOT
hot-reload here (Python sidecar restart required for changes).
"""
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    # Env precedence (later overrides earlier): trading-agent/.env (parent)
    # then graphiti-projector/.env (local override). This lets the projector
    # be started from anywhere without exporting vars in the parent shell.
    model_config = SettingsConfigDict(
        env_file=("../.env", ".env"),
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
    # Sleep between episodes to stay under Vertex per-minute quotas.
    # add_episode fires 6-8 LLM calls; with default 5s gap we cap at ~12 ep/min,
    # well below gemini-2.5-flash sandbox project RPM. Set 0 to disable.
    GRAPHITI_EPISODE_SLEEP_MS: int = 5000

    GRAPHITI_PROJECT_REVALIDATIONS: bool = False

    FALKORDB_URL: str = "redis://localhost:6379"
    FALKORDB_GRAPH: str = "atlas_lineage"

    LLM_GRAPHITI_DAILY_USD_CAP: float = 5.0
    GRAPHITI_LLM_MODEL: str = "gemini-2.5-flash"
    GRAPHITI_EMBEDDING_MODEL: str = "text-embedding-004"
    GRAPHITI_RERANKER_MODEL: str = "gemini-2.5-flash-lite"
    # Provider switch: "gemini_api" (uses GOOGLE_API_KEY) or "vertex"
    # (uses ADC + GOOGLE_CLOUD_PROJECT/LOCATION). Both go through the same
    # GeminiClient / GeminiEmbedder / GeminiRerankerClient — google-genai
    # SDK routes to Vertex when GOOGLE_GENAI_USE_VERTEXAI=true.
    GRAPHITI_LLM_PROVIDER: str = "gemini_api"
    GOOGLE_API_KEY: str | None = None
    # Vertex AI configuration (only consulted when provider="vertex").
    GOOGLE_CLOUD_PROJECT: str | None = None
    GOOGLE_CLOUD_LOCATION: str = "us-central1"
    # Path inside the container to the ADC JSON. Bind-mount the host's
    # ~/.config/gcloud (or %APPDATA%/gcloud on Windows) onto /gcp:ro and
    # set this to /gcp/application_default_credentials.json.
    GOOGLE_APPLICATION_CREDENTIALS: str | None = None
    # Legacy aliases retained for back-compat with existing .env files.
    VERTEX_PROJECT_ID: str | None = None
    VERTEX_LOCATION: str = "us-central1"

    HTTP_HOST: str = "0.0.0.0"
    HTTP_PORT: int = 8765

    LOG_LEVEL: str = Field(default="info")


def get_settings() -> Settings:
    return Settings()
