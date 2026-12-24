/**
 * SUNBIZ NAME SEARCH PROXY
 * Firecrawl-powered Sunbiz search endpoint.
 *
 * Endpoint:
 * GET /api/sunbiz/check?name=Sunrise+Holdings+LLC
 *
 * Health:
 * GET /health
 */

require("dotenv").config();

const express = require("express");
const axios = require("axios");
const rateLimit = require("express-rate-limit");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

app.set("trust proxy", 1);

const FIRECRAWL_API_KEY = process.env.FIRECRAWL_API_KEY;

// ─────────────────────────────────────────────────────────────
// CORS
// ─────────────────────────────────────────────────────────────

app.use(
  cors({
    // damianknowles.com is the only production origin that serves the
    // frontend and calls this proxy (confirmed live: Index.tsx / LLCFilingIntake.tsx
    // hardcode this proxy's URL, called from that origin). www.damianknowles.com
    // and the lovable.app project domain both 302-redirect to the apex before
    // any page loads, so no browser request ever originates from them — they're
    // intentionally left off this list. localhost:8080 matches this frontend's
    // actual Vite dev port (vite.config.ts) so local development keeps working;
    // the previous list's :5173/:3000 entries matched no configuration in this
    // project and are dropped as dead entries.
    origin: ["https://damianknowles.com", "http://localhost:8080"],
  })
);

app.use(express.json());

// ─────────────────────────────────────────────────────────────
// RATE LIMITER
// ─────────────────────────────────────────────────────────────

const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: {
    error: "Too many requests. Please wait a moment and try again.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// ─────────────────────────────────────────────────────────────
// HEALTH CHECK
// ─────────────────────────────────────────────────────────────

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "sunbiz-proxy",
    engine: "firecrawl",
    timestamp: new Date().toISOString(),
  });
});

// ─────────────────────────────────────────────────────────────
// SUNBIZ SEARCH
// ─────────────────────────────────────────────────────────────

app.get("/api/sunbiz/check", limiter, async (req, res) => {
  const raw = (req.query.name || "").trim();

  if (!raw || raw.length < 2) {
    return res.status(400).json({
      error: "Name must be at least 2 characters.",
    });
  }

  if (raw.length > 200) {
    return res.status(400).json({
      error: "Name is too long.",
    });
  }

  const encoded = encodeURIComponent(raw.toUpperCase());

  const sunbizUrl =
  `https://search.sunbiz.org/Inquiry/CorporationSearch/SearchResults/EntityName/${encodeURIComponent(raw)}/Page1?searchNameOrder=${encoded}`;

  try {
    console.log(`[Sunbiz] Searching: ${raw}`);
    console.log(`[Sunbiz] URL: ${sunbizUrl}`);

    const firecrawlResponse = await axios.post(
      "https://api.firecrawl.dev/v2/scrape",
      {
        url: sunbizUrl,
        formats: ["markdown"],
        waitFor: 2000,
        // v2 reuses pages up to 2 days old by default; name checks need current records.
        maxAge: 0,
      },
      {
        headers: {
          Authorization: `Bearer ${FIRECRAWL_API_KEY}`,
          "Content-Type": "application/json",
        },
        timeout: 30000,
      }
    );

    const markdown =
      firecrawlResponse.data?.data?.markdown ||
      firecrawlResponse.data?.markdown ||
      "";

    if (!markdown) {
      console.error("[Sunbiz] No markdown returned");
      return res.status(503).json({
        error: "Unable to retrieve Sunbiz data at this time.",
      });
    }

    const lines = markdown.split("\n");
    const entities = [];

    for (const line of lines) {
      if (!line.startsWith("|")) continue;

      const cols = line
        .split("|")
        .map((c) => c.trim())
        .filter((c) => c.length > 0);

      if (cols.length < 3) continue;

      const corporate_name = cols[0]
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .trim();

      const document_number = cols[1].trim();
      const status = cols[2].trim();

      if (
        corporate_name &&
        corporate_name !== "Corporate Name" &&
        !/^:?-+:?$/.test(corporate_name) &&
        corporate_name.length > 1
      ) {
        entities.push({
          corporate_name,
          document_number,
          status,
        });
      }
    }

    // Sunbiz answers a search with no matches by redirecting to its search form
    // with noResults=True. Any other page without results is a failed lookup and
    // must not be reported as zero matches, which callers read as "available".
    const finalUrl = firecrawlResponse.data?.data?.metadata?.url || "";
    if (entities.length === 0 && !/[?&]noResults=True\b/i.test(finalUrl)) {
      console.error(`[Sunbiz] No results table for "${raw}" at ${finalUrl}`);
      return res.status(503).json({
        error: "Unable to retrieve Sunbiz data at this time.",
      });
    }

    console.log(
      `[Sunbiz] Parsed ${entities.length} entities for "${raw}"`
    );

    return res.json({
      search_term: raw,
      total_results: entities.length,
      entities,
      interpretation_key: {
        ACTIVE: "Entity is currently active in Florida records.",
        INACT: "Entity is inactive and no longer in active status.",
        "INACT/UA": "Entity is inactive due to administrative action.",
        "CROSS RF": "Cross-reference filing record.",
        DISSOLVED: "Entity has been formally dissolved.",
        REVOKED: "Entity registration has been revoked.",
        RPEND: "Entity has a pending status with the state.",
        "RPEND/UA": "Entity has a pending administrative status.",
      },
      sunbizUrl,
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error(
      "[Sunbiz] Firecrawl error:",
      err.response?.status,
      err.message
    );

    return res.status(500).json({
      error: "Unable to reach Sunbiz at this time.",
      details: err.message,
    });
  }
});

// ─────────────────────────────────────────────────────────────
// START SERVER
// ─────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`Sunbiz proxy running on port ${PORT}`);
});
