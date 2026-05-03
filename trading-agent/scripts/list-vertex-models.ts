/**
 * List Vertex AI publisher models visible to your project.
 *
 * Usage (PowerShell):
 *   $env:VERTEX_PROJECT_ID="tradingbot2026-494516"
 *   npx tsx scripts/list-vertex-models.ts                # all publishers, all locations queried
 *   npx tsx scripts/list-vertex-models.ts google         # google only
 *   npx tsx scripts/list-vertex-models.ts anthropic global,us-east5
 *
 * Reads ADC from GOOGLE_APPLICATION_CREDENTIALS or the gcloud
 * application_default_credentials.json. Hits the Vertex
 * publisher-models REST endpoint per (publisher, location) pair and
 * prints a deduped table with model id, displayName, version aliases.
 */
import { getGoogleAuth } from "../src/critic/enricher/vertexAuth.js";

const PROJECT_ID =
  process.env.VERTEX_PROJECT_ID ?? process.env.GOOGLE_CLOUD_PROJECT ?? "";
if (!PROJECT_ID) {
  console.error("ERROR: set VERTEX_PROJECT_ID or GOOGLE_CLOUD_PROJECT");
  process.exit(2);
}

const PUBLISHER = (process.argv[2] ?? "google,anthropic").toLowerCase();
const LOCATIONS = (
  process.argv[3] ?? "global,us-central1,us-east5,europe-west4"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

interface PublisherModel {
  name?: string;
  versionId?: string;
  openSourceCategory?: string;
  launchStage?: string;
  publisherModelTemplate?: string;
  supportedActions?: { rawPredict?: unknown; predict?: unknown };
}

function host(loc: string): string {
  return loc === "global"
    ? "aiplatform.googleapis.com"
    : `${loc}-aiplatform.googleapis.com`;
}

async function listFor(
  publisher: string,
  location: string,
  token: string,
): Promise<PublisherModel[]> {
  const url =
    `https://${host(location)}/v1beta1/publishers/${publisher}/models` +
    `?view=PUBLISHER_MODEL_VIEW_BASIC&pageSize=200`;
  const res = await fetch(url, {
    headers: {
      authorization: `Bearer ${token}`,
      "x-goog-user-project": PROJECT_ID,
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(
      `  [${publisher} @ ${location}] ${res.status}: ${body.slice(0, 160)}`,
    );
    return [];
  }
  const json = (await res.json()) as { publisherModels?: PublisherModel[] };
  return json.publisherModels ?? [];
}

async function main() {
  const auth = await getGoogleAuth();
  const token = await auth.getAccessToken();
  if (!token) throw new Error("could not obtain access token from ADC");

  const publishers = PUBLISHER.split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  type Row = {
    publisher: string;
    modelId: string;
    location: string;
    launchStage: string;
  };
  const rows: Row[] = [];

  for (const pub of publishers) {
    for (const loc of LOCATIONS) {
      const models = await listFor(pub, loc, token);
      for (const m of models) {
        // name = "publishers/google/models/gemini-2.5-pro"
        const id = (m.name ?? "").split("/").pop() ?? "";
        if (!id) continue;
        rows.push({
          publisher: pub,
          modelId: id,
          location: loc,
          launchStage: m.launchStage ?? "",
        });
      }
    }
  }

  // group by (publisher, modelId) -> locations + stage
  const grouped = new Map<
    string,
    { publisher: string; modelId: string; locations: Set<string>; stage: string }
  >();
  for (const r of rows) {
    const key = `${r.publisher}::${r.modelId}`;
    const g = grouped.get(key);
    if (g) {
      g.locations.add(r.location);
      if (!g.stage) g.stage = r.launchStage;
    } else {
      grouped.set(key, {
        publisher: r.publisher,
        modelId: r.modelId,
        locations: new Set([r.location]),
        stage: r.launchStage,
      });
    }
  }

  const out = [...grouped.values()].sort(
    (a, b) =>
      a.publisher.localeCompare(b.publisher) ||
      a.modelId.localeCompare(b.modelId),
  );

  console.log(
    `\nVertex publisher models visible to project ${PROJECT_ID}\n` +
      `Locations queried: ${LOCATIONS.join(", ")}\n`,
  );
  console.log(
    "PUBLISHER  MODEL".padEnd(60) + "STAGE".padEnd(20) + "LOCATIONS",
  );
  console.log("-".repeat(120));
  for (const g of out) {
    console.log(
      `${g.publisher.padEnd(10)} ${g.modelId}`.padEnd(60) +
        (g.stage || "-").padEnd(20) +
        [...g.locations].join(","),
    );
  }
  console.log(`\nTotal unique models: ${out.length}`);
}

main().catch((e) => {
  console.error("FATAL:", e?.message ?? e);
  process.exit(1);
});
