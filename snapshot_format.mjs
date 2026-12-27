export const COMPACT_SNAPSHOT_COLUMNS = Object.freeze([
  "code",
  "name",
  "close",
  "ma30",
  "ma60",
  "ma250",
  "gapToPrice",
  "baseOk",
  "angleMask",
  "ma30Slope20Pct",
  "ma60Slope20Pct",
  "dailyChangePct",
]);

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function roundedNumber(value, digits) {
  const number = finiteNumber(value);
  return number === null ? null : Number(number.toFixed(digits));
}

function angleMask(row) {
  let mask = 0;
  if (finiteNumber(row.ma30Slope5Pct) > 0) mask |= 1;
  if (finiteNumber(row.ma60Slope5Pct) > 0) mask |= 2;
  if (finiteNumber(row.ma30Slope20Pct) > 0) mask |= 4;
  if (finiteNumber(row.ma60Slope20Pct) > 0) mask |= 8;
  return mask;
}

export function compactSnapshot(dataset) {
  if (!dataset || !Array.isArray(dataset.rows)) {
    throw new Error("行情快照格式无效");
  }

  const rows = dataset.rows.map((row) => {
    const close = finiteNumber(row.close);
    const ma30 = finiteNumber(row.ma30);
    const ma60 = finiteNumber(row.ma60);
    const ma250 = finiteNumber(row.ma250);
    const hasMetrics =
      close !== null &&
      ma30 !== null &&
      ma60 !== null &&
      ma250 !== null;
    const gapToPrice =
      hasMetrics && close > 0 ? (ma30 - ma60) / close : null;
    // 用未舍入的值完成严格比较，避免 y 临近边界时因展示精度改变结果。
    const baseOk =
      hasMetrics &&
      close > ma30 &&
      close > ma60 &&
      close > ma250 &&
      ma30 > ma60;

    return [
      String(row.code ?? ""),
      String(row.name ?? ""),
      roundedNumber(close, 4),
      roundedNumber(ma30, 4),
      roundedNumber(ma60, 4),
      roundedNumber(ma250, 4),
      gapToPrice,
      baseOk ? 1 : 0,
      angleMask(row),
      roundedNumber(row.ma30Slope20Pct, 4),
      roundedNumber(row.ma60Slope20Pct, 4),
      roundedNumber(row.dailyChangePct, 4),
    ];
  });

  const errorCount = Number.isFinite(Number(dataset.errorCount))
    ? Number(dataset.errorCount)
    : dataset.rows.filter((row) => row.status === "error").length;

  return {
    schemaVersion: 3,
    generatedAt: dataset.generatedAt ?? null,
    marketDate: dataset.marketDate ?? null,
    mode: dataset.mode ?? "core",
    total: rows.length,
    errorCount,
    columns: COMPACT_SNAPSHOT_COLUMNS,
    rows,
  };
}
