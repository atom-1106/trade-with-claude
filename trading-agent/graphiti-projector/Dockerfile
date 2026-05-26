# Atlas v2 Graphiti projector sidecar
#
# Vertex AI auth (when GRAPHITI_LLM_PROVIDER=vertex):
#   docker-compose.yml bind-mounts the host's gcloud ADC dir onto /gcp:ro
#   and sets GOOGLE_APPLICATION_CREDENTIALS=/gcp/application_default_credentials.json.
#   The user must run `gcloud auth application-default login` on the host first.
FROM python:3.12-slim

WORKDIR /app

# System deps — kept minimal. graphiti-core's optional embeddings can be
# heavy; we provide our own embedder via the Gemini provider so we don't
# need torch / sentence-transformers in the slim image.
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY graphiti_projector/ ./graphiti_projector/

ENV PYTHONUNBUFFERED=1
EXPOSE 8765

CMD ["python", "-m", "graphiti_projector.main"]
