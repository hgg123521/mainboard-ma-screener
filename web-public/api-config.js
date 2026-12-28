const GITHUB_PAGES_API_BASE = "https://mainboard-ma-screener.netlify.app";

function resolveApiBase() {
  const configured =
    typeof window.__SCREENER_API_BASE__ === "string"
      ? window.__SCREENER_API_BASE__.trim()
      : "";
  if (configured) {
    return configured.replace(/\/+$/, "");
  }
  if (
    typeof window.location?.hostname === "string" &&
    window.location.hostname.endsWith(".github.io")
  ) {
    return GITHUB_PAGES_API_BASE;
  }
  return "";
}

const API_BASE = resolveApiBase();

export function apiUrl(path) {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${API_BASE}${normalizedPath}`;
}

export function isCrossOriginApiDeployment() {
  return API_BASE.length > 0;
}
