import { type NextRequest } from "next/server";
import {
  clientAddress,
  createRateLimiter,
  tooManyRequests,
} from "@/lib/rate-limit";

// Serves the one query the live table polls. The browser only chooses the row
// count; the GraphQL itself is fixed here, so this route cannot be used as a
// general proxy to the indexer.

export const dynamic = "force-dynamic";

const INDEXER_URL =
  process.env.INDEXER_URL || "http://localhost:8080/v1/graphql";

const MAX_LIMIT = 100;

const RECENT_LIQUIDATIONS = `
  query RecentLiquidations($limit: Int!) {
    GeneralizedLiquidation(limit: $limit, order_by: { timestamp: desc }) {
      id
      chainId
      timestamp
      protocol
      borrower { borrower }
      liquidator { liquidator }
      txHash
      collateralAsset
      debtAsset
      repaidAssets
      repaidAssetsUSD
      seizedAssets
      seizedAssetsUSD
    }
  }
`;

// The table polls every 5 seconds; responses are also CDN-cached for 5 seconds.
const rateLimit = createRateLimiter(30, 0.5);

function badRequest() {
  return Response.json({ error: "Bad request" }, { status: 400 });
}

export async function GET(req: NextRequest) {
  const decision = rateLimit(clientAddress(req));
  if (!decision.ok) return tooManyRequests(decision.retryAfterSeconds);

  const params = req.nextUrl.searchParams;
  if ([...params.keys()].some((key) => key !== "limit")) return badRequest();
  const limit = Number(params.get("limit") ?? 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    return badRequest();
  }

  try {
    const upstream = await fetch(INDEXER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: RECENT_LIQUIDATIONS, variables: { limit } }),
      cache: "no-store",
    });
    if (!upstream.ok) throw new Error(`indexer ${upstream.status}`);
    const json = await upstream.json();
    const rows = json?.data?.GeneralizedLiquidation;
    if (!Array.isArray(rows)) throw new Error("unexpected indexer response");

    return Response.json(
      { data: { GeneralizedLiquidation: rows } },
      {
        headers: {
          "Cache-Control": "public, max-age=0, s-maxage=5, stale-while-revalidate=25",
        },
      }
    );
  } catch (error) {
    console.error("liquidations route failed:", error);
    return Response.json({ error: "Upstream request failed" }, { status: 502 });
  }
}
