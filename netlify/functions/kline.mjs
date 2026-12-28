import { fetchKlineChart } from "../../kline_service.mjs";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "no-store, max-age=0",
  "Netlify-CDN-Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
};

export default async function getKline(request) {
  if (request.method !== "GET") {
    return Response.json(
      { ok: false, error: "仅支持 GET 请求" },
      { status: 405, headers },
    );
  }

  try {
    const url = new URL(request.url);
    const payload = await fetchKlineChart(url.searchParams.get("code"), {
      limit: url.searchParams.get("limit"),
    });
    return Response.json(payload, { status: 200, headers });
  } catch (error) {
    const status = Number.isInteger(error.statusCode)
      ? error.statusCode
      : 502;
    return Response.json(
      {
        ok: false,
        error: error.message || "日 K 线暂时无法获取",
      },
      { status, headers },
    );
  }
}
