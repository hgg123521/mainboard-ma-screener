function finitePositive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function finiteNonNegative(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function rounded(value, digits = 4) {
  const number = Number(value);
  return Number.isFinite(number) ? Number(number.toFixed(digits)) : null;
}

/**
 * 腾讯分钟 K 每行格式：
 * [YYYYMMDDHHmm, 开, 收, 高, 低, 成交量(手), {}, 换手率]
 */
export function normalizeIntradayBars(rows) {
  if (!Array.isArray(rows)) {
    return [];
  }

  return rows
    .map((row) => {
      const timestamp = String(row?.[0] ?? "");
      const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(
        timestamp,
      );
      if (!match) {
        return null;
      }
      const [, year, month, day, hour, minute] = match;
      const open = finitePositive(row?.[1]);
      const close = finitePositive(row?.[2]);
      const high = finitePositive(row?.[3]);
      const low = finitePositive(row?.[4]);
      const volume = finiteNonNegative(row?.[5]);
      if (
        open === null ||
        close === null ||
        high === null ||
        low === null ||
        volume === null
      ) {
        return null;
      }
      return {
        date: `${year}-${month}-${day}`,
        time: `${hour}:${minute}`,
        open: rounded(open),
        close: rounded(close),
        high: rounded(high),
        low: rounded(low),
        volume: rounded(volume, 2),
      };
    })
    .filter(Boolean)
    .sort((left, right) =>
      `${left.date} ${left.time}`.localeCompare(
        `${right.date} ${right.time}`,
      ),
    );
}

export function selectIntradayDate(rows, date) {
  const normalizedDate = String(date ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
    return [];
  }
  return normalizeIntradayBars(rows).filter(
    (bar) => bar.date === normalizedDate,
  );
}

export function listIntradayDates(rows) {
  return [
    ...new Set(normalizeIntradayBars(rows).map((bar) => bar.date)),
  ].sort();
}

export function selectPreviousIntradayClose(rows, date) {
  const normalizedDate = String(date ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
    return null;
  }
  const bars = normalizeIntradayBars(rows);
  for (let index = bars.length - 1; index >= 0; index -= 1) {
    if (bars[index].date < normalizedDate) {
      return bars[index].close;
    }
  }
  return null;
}
