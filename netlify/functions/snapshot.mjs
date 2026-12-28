import { getStore } from "@netlify/blobs";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Cache-Control": "no-store",
  "Netlify-CDN-Cache-Control":
    "public, max-age=300, stale-while-revalidate=600",
  "Content-Type": "application/json; charset=utf-8",
};

export default async function getSnapshot() {
  try {
    const store = getStore("stock-screener-data");
    const dataset = await store.get("latest", { type: "json" });
    if (!dataset || !Array.isArray(dataset.rows)) {
      return Response.json(
        { ok: false, error: "云端自动更新尚未完成" },
        { status: 404, headers },
      );
    }
    return Response.json(dataset, { status: 200, headers });
  } catch (error) {
    return Response.json(
      { ok: false, error: error.message || "无法读取云端行情" },
      { status: 500, headers },
    );
  }
}
