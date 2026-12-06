interface VercelAnalyticsResponse {
  data?: unknown
}

function jsonResponse(
  body: object,
  status: number,
  cacheControl = "no-store",
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Cache-Control": cacheControl,
      "Content-Type": "application/json; charset=utf-8",
    },
  })
}

function visitorTotal(response: unknown): number | null {
  if (!response || typeof response !== "object" || !("data" in response)) return null
  const data = (response as VercelAnalyticsResponse).data
  if (!data || typeof data !== "object" || !("visitors" in data)) return null

  const total = (data as { visitors?: unknown }).visitors
  return typeof total === "number" && Number.isSafeInteger(total) && total >= 0
    ? total
    : null
}

export async function GET(): Promise<Response> {
  const token = process.env.VERCEL_ACCESS_TOKEN?.trim()
  const projectId = (
    process.env.VERCEL_ANALYTICS_PROJECT_ID ??
    process.env.VERCEL_PROJECT_ID
  )?.trim()

  if (!token || !projectId) {
    return jsonResponse({ error: "not_configured" }, 503)
  }

  const url = new URL("https://api.vercel.com/v1/query/web-analytics/visits/count")
  url.searchParams.set("projectId", projectId)
  const teamId = process.env.VERCEL_TEAM_ID?.trim()
  if (teamId) url.searchParams.set("teamId", teamId)

  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    })
    if (!response.ok) {
      console.error(`Vercel Analytics returned HTTP ${response.status}.`)
      return jsonResponse({ error: "analytics_unavailable" }, 503)
    }

    const total = visitorTotal(await response.json())
    if (total === null) {
      console.error("Vercel Analytics returned an invalid visitor total.")
      return jsonResponse({ error: "analytics_unavailable" }, 503)
    }

    return jsonResponse(
      { uniqueVisitors: total },
      200,
      "public, s-maxage=300, stale-while-revalidate=3600",
    )
  } catch (error) {
    console.error(
      "Could not read Vercel Analytics:",
      error instanceof Error ? error.message : "unknown error",
    )
    return jsonResponse({ error: "analytics_unavailable" }, 503)
  }
}
