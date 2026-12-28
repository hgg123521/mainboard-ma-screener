import { fetchIntradayChart } from "../../intraday_service.mjs";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "no-store, max-age=0",
  "Netlify-CDN-Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
};

export default async function getIntraday(request) {
  if (request.method !== "GET") {
    return Response.json(
      { ok: false, error: "仅支持 GET 请求" },
      { status: 405, headers },
    );
  }

  try {
    const url = new URL(request.url);
    const payload = await fetchIntradayChart(
      url.searchParams.get("code"),
      { date: url.searchParams.get("date") },
    );
    return Response.json(payload, { status: 200, headers });
  } catch (error) {
    const status = Number.isInteger(error.statusCode)
      ? error.statusCode
      : 502;
    return Response.json(
      {
        ok: false,
        error: error.message || "日内分时暂时无法获取",
      },
      { status, headers },
    );
  }
}
