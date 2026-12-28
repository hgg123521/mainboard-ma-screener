import { getStore } from "@netlify/blobs";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "no-store",
  "Netlify-CDN-Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
};

export default async function getMobileBaseline() {
  try {
    const store = getStore("stock-screener-data");
    const baseline = await store.get("live-baseline", { type: "json" });
    if (!baseline || !Array.isArray(baseline.rows)) {
      return Response.json(
        { ok: false, error: "实时行情基线尚未生成" },
        { status: 404, headers },
      );
    }
    return Response.json(baseline, { status: 200, headers });
  } catch (error) {
    return Response.json(
      { ok: false, error: error.message || "无法读取实时行情基线" },
      { status: 500, headers },
    );
  }
}
