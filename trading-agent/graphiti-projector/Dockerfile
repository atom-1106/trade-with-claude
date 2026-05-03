# Atlas v2 Graphiti projector sidecar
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
