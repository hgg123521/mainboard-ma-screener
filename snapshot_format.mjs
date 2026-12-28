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
  if (value === null || value === undefined || value === "") {
    return null;
  }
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

  const hasColumnRows =
    Array.isArray(dataset.columns) &&
    dataset.rows.length > 0 &&
    Array.isArray(dataset.rows[0]);
  const columnIndexes = hasColumnRows
    ? Object.fromEntries(
        dataset.columns.map((column, index) => [column, index]),
      )
    : null;
  const valueAt = (row, column) =>
    hasColumnRows ? row[columnIndexes[column]] : row?.[column];

  const rows = dataset.rows.map((row) => {
    const close = finiteNumber(valueAt(row, "close"));
    const ma30 = finiteNumber(valueAt(row, "ma30"));
    const ma60 = finiteNumber(valueAt(row, "ma60"));
    const ma250 = finiteNumber(valueAt(row, "ma250"));
    const hasMetrics =
      close !== null &&
      ma30 !== null &&
      ma60 !== null &&
      ma250 !== null;
    const savedGapToPrice = finiteNumber(
      valueAt(row, "gapToPrice"),
    );
    const gapToPrice =
      savedGapToPrice !== null
        ? savedGapToPrice
        : hasMetrics && close > 0
          ? (ma30 - ma60) / close
          : null;
    const savedBaseOk = finiteNumber(valueAt(row, "baseOk"));
    // 用未舍入的值完成严格比较，避免 y 临近边界时因展示精度改变结果。
    const baseOk =
      savedBaseOk === 0 || savedBaseOk === 1
        ? savedBaseOk === 1
        : hasMetrics &&
          close > ma30 &&
          close > ma60 &&
          close > ma250 &&
          ma30 > ma60;
    const savedAngleMask = finiteNumber(valueAt(row, "angleMask"));
    const normalizedAngleMask = Number.isInteger(savedAngleMask)
      ? savedAngleMask
      : angleMask({
          ma30Slope5Pct: valueAt(row, "ma30Slope5Pct"),
          ma60Slope5Pct: valueAt(row, "ma60Slope5Pct"),
          ma30Slope20Pct: valueAt(row, "ma30Slope20Pct"),
          ma60Slope20Pct: valueAt(row, "ma60Slope20Pct"),
        });

    return [
      String(valueAt(row, "code") ?? ""),
      String(valueAt(row, "name") ?? ""),
      roundedNumber(close, 4),
      roundedNumber(ma30, 4),
      roundedNumber(ma60, 4),
      roundedNumber(ma250, 4),
      gapToPrice,
      baseOk ? 1 : 0,
      normalizedAngleMask,
      roundedNumber(valueAt(row, "ma30Slope20Pct"), 4),
      roundedNumber(valueAt(row, "ma60Slope20Pct"), 4),
      roundedNumber(valueAt(row, "dailyChangePct"), 4),
    ];
  });

  const errorCount = Number.isFinite(Number(dataset.errorCount))
    ? Number(dataset.errorCount)
    : dataset.rows.filter(
        (row) => valueAt(row, "status") === "error",
      ).length;

  return {
    schemaVersion: 3,
    generatedAt: dataset.generatedAt ?? null,
    refreshedAt: dataset.refreshedAt ?? dataset.generatedAt ?? null,
    marketDate: dataset.marketDate ?? null,
    baseMarketDate: dataset.baseMarketDate ?? dataset.marketDate ?? null,
    quoteDate: dataset.quoteDate ?? dataset.marketDate ?? null,
    quoteTime: dataset.quoteTime ?? null,
    realtime: dataset.realtime === true,
    ...(dataset.baselineStale === true
      ? { baselineStale: true }
      : {}),
    ...(dataset.requiredMarketDate
      ? { requiredMarketDate: dataset.requiredMarketDate }
      : {}),
    mode: dataset.mode ?? "core",
    total: rows.length,
    errorCount,
    columns: COMPACT_SNAPSHOT_COLUMNS,
    rows,
  };
}
