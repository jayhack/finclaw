import { constants } from "node:fs";
import { access, chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { configDir } from "./config.js";
import { readLocalWarehouse, type LocalWarehouse } from "./local-store.js";

type JsonRecord = Record<string, unknown>;

export const chartKinds = ["time-series", "number", "delta"] as const;
export type ChartKind = (typeof chartKinds)[number];

export const chartPresetIds = [
  "net-worth-over-time",
  "weekly-income-spending",
  "net-worth-today",
  "monthly-trade-volume"
] as const;
export type ChartPresetId = (typeof chartPresetIds)[number];

export const chartsDir = join(configDir, "charts");
export const chartRegistryPath = join(chartsDir, "charts.json");

export interface ChartDefinition {
  id: string;
  title: string;
  kind: ChartKind;
  processorPath: string;
  description?: string;
  options?: JsonRecord;
  createdAt: string;
  updatedAt: string;
}

export interface CreateChartOptions {
  id: string;
  kind?: string;
  title?: string;
  description?: string;
  processorPath?: string;
  code?: string;
  preset?: string;
  options?: JsonRecord;
  replace?: boolean;
}

export interface ChartRun {
  id: string;
  title: string;
  kind: ChartKind;
  description?: string;
  processorPath: string;
  updatedAt: string;
  ok: boolean;
  result?: JsonRecord;
  error?: { message: string };
}

interface ChartPreset {
  id: ChartPresetId;
  title: string;
  kind: ChartKind;
  description: string;
  processor: string;
}

type ChartProcessor = (context: {
  cache: LocalWarehouse;
  warehouse: LocalWarehouse;
  chart: ChartDefinition;
  options: JsonRecord;
  helpers: typeof chartHelpers;
}) => unknown | Promise<unknown>;

export async function listCharts(): Promise<ChartDefinition[]> {
  return loadChartDefinitions();
}

export async function createChart(options: CreateChartOptions): Promise<ChartDefinition> {
  const id = normalizeChartId(options.id);
  const preset = options.preset ? chartPreset(options.preset) : undefined;
  const kind = normalizeChartKind(options.kind ?? preset?.kind ?? "time-series");
  const existingCharts = await loadChartDefinitions();
  const existing = existingCharts.find((chart) => chart.id === id);

  if (existing && !options.replace) {
    throw new Error(`Chart "${id}" already exists. Pass --replace to overwrite it.`);
  }

  const processorSource = await chartProcessorSource(options, preset, kind);
  const processorPath = join(chartsDir, `${id}.mjs`);
  const now = new Date().toISOString();
  const definition: ChartDefinition = {
    id,
    title: cleanText(options.title) ?? preset?.title ?? titleFromId(id),
    kind,
    processorPath,
    description: cleanText(options.description) ?? preset?.description,
    options: options.options,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  };

  await ensureChartsDir();
  await writePrivateFile(processorPath, ensureTrailingNewline(processorSource));
  await saveChartDefinitions([
    ...existingCharts.filter((chart) => chart.id !== id),
    definition
  ]);

  return definition;
}

export async function runCharts(options: { id?: string } = {}): Promise<ChartRun[]> {
  const definitions = await loadChartDefinitions();
  const selected = options.id
    ? definitions.filter((definition) => definition.id === options.id)
    : definitions;

  if (options.id && selected.length === 0) {
    throw new Error(`Unknown chart "${options.id}".`);
  }

  let cache: LocalWarehouse;
  try {
    cache = await readLocalWarehouse();
  } catch (error) {
    return selected.map((definition) => ({
      ...publicChartFields(definition),
      ok: false,
      error: { message: error instanceof Error ? error.message : String(error) }
    }));
  }

  const results: ChartRun[] = [];
  for (const definition of selected) {
    results.push(await runChart(definition, cache));
  }

  return results;
}

export function normalizeChartKind(value: string): ChartKind {
  if (chartKinds.includes(value as ChartKind)) {
    return value as ChartKind;
  }

  throw new Error(`Invalid chart kind "${value}". Use ${chartKinds.join(", ")}.`);
}

function publicChartFields(definition: ChartDefinition) {
  return {
    id: definition.id,
    title: definition.title,
    kind: definition.kind,
    description: definition.description,
    processorPath: definition.processorPath,
    updatedAt: definition.updatedAt
  };
}

async function runChart(definition: ChartDefinition, cache: LocalWarehouse): Promise<ChartRun> {
  try {
    const processor = await loadChartProcessor(definition);
    const rawResult = await processor({
      cache,
      warehouse: cache,
      chart: definition,
      options: definition.options ?? {},
      helpers: chartHelpers
    });

    return {
      ...publicChartFields(definition),
      ok: true,
      result: normalizeChartResult(definition, rawResult)
    };
  } catch (error) {
    return {
      ...publicChartFields(definition),
      ok: false,
      error: { message: error instanceof Error ? error.message : String(error) }
    };
  }
}

async function loadChartProcessor(definition: ChartDefinition): Promise<ChartProcessor> {
  const processorPath = resolveChartPath(definition.processorPath);
  await access(processorPath, constants.F_OK);
  const url = `${pathToFileURL(processorPath).href}?t=${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const imported = await import(url) as {
    default?: unknown;
    process?: unknown;
    processor?: unknown;
  };
  const processor = imported.default ?? imported.process ?? imported.processor;

  if (typeof processor !== "function") {
    throw new Error(`Chart "${definition.id}" processor must export a function.`);
  }

  return processor as ChartProcessor;
}

function resolveChartPath(processorPath: string): string {
  return isAbsolute(processorPath) ? processorPath : join(chartsDir, processorPath);
}

function normalizeChartResult(definition: ChartDefinition, rawResult: unknown): JsonRecord {
  if (!isRecord(rawResult)) {
    throw new Error(`Chart "${definition.id}" returned ${typeof rawResult}; expected an object.`);
  }

  if (definition.kind === "time-series") {
    return normalizeTimeSeriesResult(definition, rawResult);
  }

  if (definition.kind === "number") {
    const value = numberValue(rawResult.value);
    if (value === undefined) {
      throw new Error(`Chart "${definition.id}" returned a number chart without numeric value.`);
    }

    return {
      kind: "number",
      value,
      valueLabel: stringValue(rawResult.valueLabel),
      format: stringValue(rawResult.format),
      currencyCode: stringValue(rawResult.currencyCode),
      emptyMessage: stringValue(rawResult.emptyMessage)
    };
  }

  const value = numberValue(rawResult.value);
  if (value === undefined) {
    throw new Error(`Chart "${definition.id}" returned an up/down chart without numeric value.`);
  }

  const change = numberValue(rawResult.change);
  const changePercent = rawResult.changePercent === null ? null : numberValue(rawResult.changePercent);
  return {
    kind: "delta",
    value,
    valueLabel: stringValue(rawResult.valueLabel),
    previousValue: numberValue(rawResult.previousValue),
    change,
    changePercent,
    changeLabel: stringValue(rawResult.changeLabel),
    format: stringValue(rawResult.format),
    currencyCode: stringValue(rawResult.currencyCode),
    direction: stringValue(rawResult.direction) ?? directionFromChange(change),
    emptyMessage: stringValue(rawResult.emptyMessage)
  };
}

function normalizeTimeSeriesResult(definition: ChartDefinition, rawResult: JsonRecord): JsonRecord {
  const rawSeries = Array.isArray(rawResult.series)
    ? rawResult.series
    : [{
        name: rawResult.name ?? definition.title,
        color: rawResult.color,
        points: rawResult.points
      }];
  const series = rawSeries
    .filter(isRecord)
    .map((item, index) => normalizeSeries(item, definition, index))
    .filter((item) => item.points.length > 0);

  return {
    kind: "time-series",
    display: stringValue(rawResult.display) ?? "line",
    yFormat: stringValue(rawResult.yFormat) ?? stringValue(rawResult.format),
    xFormat: stringValue(rawResult.xFormat),
    currencyCode: stringValue(rawResult.currencyCode),
    emptyMessage: stringValue(rawResult.emptyMessage),
    series
  };
}

function normalizeSeries(series: JsonRecord, definition: ChartDefinition, index: number) {
  const rawPoints = Array.isArray(series.points) ? series.points : [];
  const points = rawPoints
    .filter(isRecord)
    .map(normalizePoint)
    .filter((point): point is { x: string; y: number } => Boolean(point))
    .sort((left, right) => left.x.localeCompare(right.x));

  return {
    name: stringValue(series.name) ?? (index === 0 ? definition.title : `Series ${index + 1}`),
    color: stringValue(series.color) ?? defaultSeriesColor(index),
    points
  };
}

function normalizePoint(point: JsonRecord): { x: string; y: number } | undefined {
  const x = stringValue(point.x) ?? stringValue(point.date) ?? stringValue(point.label);
  const y = numberValue(point.y) ?? numberValue(point.value) ?? numberValue(point.amount);

  if (!x || y === undefined) {
    return undefined;
  }

  return { x, y };
}

async function chartProcessorSource(
  options: CreateChartOptions,
  preset: ChartPreset | undefined,
  kind: ChartKind
): Promise<string> {
  if (options.code) {
    return options.code;
  }

  if (options.processorPath) {
    return readFile(resolve(options.processorPath), "utf8");
  }

  if (preset) {
    return preset.processor;
  }

  return blankProcessor(kind);
}

async function loadChartDefinitions(): Promise<ChartDefinition[]> {
  await ensureChartsDir();
  try {
    const raw = JSON.parse(await readFile(chartRegistryPath, "utf8"));
    if (!Array.isArray(raw)) {
      return [];
    }

    return raw
      .map(normalizeChartDefinition)
      .filter((definition): definition is ChartDefinition => Boolean(definition));
  } catch (error) {
    if (isMissingFileError(error)) {
      return [];
    }

    throw error;
  }
}

async function saveChartDefinitions(definitions: ChartDefinition[]): Promise<void> {
  await ensureChartsDir();
  await writePrivateFile(chartRegistryPath, `${JSON.stringify(definitions, null, 2)}\n`);
}

function normalizeChartDefinition(value: unknown): ChartDefinition | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  const id = stringValue(value.id);
  const title = stringValue(value.title);
  const kind = stringValue(value.kind);
  const processorPath = stringValue(value.processorPath);

  if (!id || !title || !kind || !processorPath) {
    return undefined;
  }

  return {
    id: normalizeChartId(id),
    title,
    kind: normalizeChartKind(kind),
    processorPath,
    description: stringValue(value.description),
    options: isRecord(value.options) ? value.options : undefined,
    createdAt: stringValue(value.createdAt) ?? new Date().toISOString(),
    updatedAt: stringValue(value.updatedAt) ?? new Date().toISOString()
  };
}

function chartPreset(value: string): ChartPreset {
  const preset = chartPresets.find((item) => item.id === value);
  if (!preset) {
    throw new Error(`Invalid chart preset "${value}". Use ${chartPresetIds.join(", ")}.`);
  }

  return preset;
}

function normalizeChartId(value: string): string {
  const id = value.trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id)) {
    return id;
  }

  throw new Error("Chart id must be 1-80 chars and use lowercase letters, numbers, dashes, or underscores.");
}

function blankProcessor(kind: ChartKind): string {
  if (kind === "number") {
    return `export default function chart({ cache }) {
  return {
    value: cache.summary.counts.transactions,
    valueLabel: "Cached Transactions",
    format: "number"
  };
}
`;
  }

  if (kind === "delta") {
    return `export default function chart() {
  return {
    value: 0,
    previousValue: 0,
    change: 0,
    changePercent: 0,
    changeLabel: "Change",
    format: "number"
  };
}
`;
  }

  return `export default function chart({ helpers }) {
  const endDate = helpers.today();
  const startDate = helpers.daysBefore(endDate, 30);
  return {
    yFormat: "number",
    series: [
      {
        name: "Example",
        points: helpers.dateRange(startDate, endDate).map((date, index) => ({ x: date, y: index }))
      }
    ]
  };
}
`;
}

function defaultSeriesColor(index: number): string {
  return ["#142a5c", "#e04a14", "#0f7a43", "#7b3f98", "#087e8b", "#c8341b"][index % 6];
}

function directionFromChange(change: number | undefined): string {
  if (change === undefined || change === 0) {
    return "flat";
  }

  return change > 0 ? "up" : "down";
}

async function ensureChartsDir(): Promise<void> {
  await mkdir(chartsDir, { recursive: true, mode: 0o700 });
  await chmod(chartsDir, 0o700).catch(() => undefined);
}

async function writePrivateFile(path: string, contents: string): Promise<void> {
  const tempPath = `${path}.${process.pid}.tmp`;
  await writeFile(tempPath, contents, { mode: 0o600 });
  await rename(tempPath, path);
  await chmod(path, 0o600).catch(() => undefined);
}

function ensureTrailingNewline(value: string): string {
  return value.endsWith("\n") ? value : `${value}\n`;
}

function cleanText(value: string | undefined): string | undefined {
  const cleaned = value?.trim();
  return cleaned ? cleaned : undefined;
}

function titleFromId(id: string): string {
  return id
    .split(/[-_]/)
    .filter(Boolean)
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join(" ");
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function recordDate(record: JsonRecord): string {
  const value = stringValue(record.date)
    ?? stringValue(record.authorized_date)
    ?? stringValue(record.datetime)
    ?? stringValue(record.authorized_datetime)
    ?? "";

  return value.slice(0, 10);
}

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100;
}

function accountNetWorthContribution(account: JsonRecord): number {
  const balances = isRecord(account.balances) ? account.balances : {};
  const current = numberValue(balances.current);

  if (current === undefined) {
    return 0;
  }

  return liabilityAccount(account) ? -current : current;
}

function liabilityAccount(account: JsonRecord): boolean {
  const type = stringValue(account.type)?.toLowerCase();
  return type === "credit" || type === "loan";
}

function preferredCurrencyCode(accounts: JsonRecord[]): string {
  for (const account of accounts) {
    const balances = isRecord(account.balances) ? account.balances : {};
    const code = stringValue(balances.iso_currency_code);
    if (code) {
      return code;
    }
  }

  return "USD";
}

function buildNetWorthPoints(
  accounts: JsonRecord[],
  transactions: JsonRecord[],
  startDate: string,
  endDate: string
): Array<{ date: string; netWorth: number }> {
  const currentNetWorth = accounts.reduce((total, account) => total + accountNetWorthContribution(account), 0);
  const transactionAmounts = new Map<string, number>();

  for (const transaction of transactions) {
    const date = recordDate(transaction);
    const amount = numberValue(transaction.amount);

    if (!date || amount === undefined || date < startDate || date > endDate) {
      continue;
    }

    transactionAmounts.set(date, (transactionAmounts.get(date) ?? 0) + amount);
  }

  const dates = dateRange(startDate, endDate);
  let futureTransactionTotal = 0;
  const descendingPoints: Array<{ date: string; netWorth: number }> = [];

  for (const date of [...dates].reverse()) {
    descendingPoints.push({
      date,
      netWorth: roundCurrency(currentNetWorth + futureTransactionTotal)
    });
    futureTransactionTotal += transactionAmounts.get(date) ?? 0;
  }

  return descendingPoints.reverse();
}

function dateRange(startDate: string, endDate: string): string[] {
  const dates: string[] = [];
  const cursor = localDateFromIsoDate(startDate);
  const end = localDateFromIsoDate(endDate);

  while (cursor <= end) {
    dates.push(formatLocalIsoDate(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }

  return dates;
}

function today(): string {
  return formatLocalIsoDate(new Date());
}

function daysBefore(endDate: string, days: number): string {
  const date = localDateFromIsoDate(endDate);
  date.setDate(date.getDate() - days);
  return formatLocalIsoDate(date);
}

function localDateFromIsoDate(value: string): Date {
  const [year, month, day] = value.split("-").map((part) => Number.parseInt(part, 10));
  return new Date(year, month - 1, day);
}

function formatLocalIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function periodKey(value: string, period: "day" | "week" | "month"): string {
  if (period === "day") {
    return value.slice(0, 10);
  }

  const date = localDateFromIsoDate(value.slice(0, 10));

  if (period === "week") {
    const day = date.getDay();
    const daysSinceMonday = (day + 6) % 7;
    date.setDate(date.getDate() - daysSinceMonday);
    return formatLocalIsoDate(date);
  }

  return `${date.getFullYear()}-${`${date.getMonth() + 1}`.padStart(2, "0")}`;
}

function periodLabel(key: string, period: "day" | "week" | "month"): string {
  const date = period === "month" ? localDateFromIsoDate(`${key}-01`) : localDateFromIsoDate(key);
  const options: Intl.DateTimeFormatOptions = period === "month"
    ? { month: "short", year: "numeric" }
    : { month: "short", day: "numeric" };

  return new Intl.DateTimeFormat(undefined, options).format(date);
}

function createPeriodBuckets(
  startDate: string,
  endDate: string,
  period: "day" | "week" | "month"
): Array<{ key: string; label: string; startDate: string }> {
  const buckets: Array<{ key: string; label: string; startDate: string }> = [];
  const cursor = localDateFromIsoDate(period === "month" ? `${periodKey(startDate, period)}-01` : periodKey(startDate, period));
  const end = localDateFromIsoDate(endDate);

  while (cursor <= end) {
    const key = periodKey(formatLocalIsoDate(cursor), period);
    buckets.push({
      key,
      label: periodLabel(key, period),
      startDate: period === "month" ? `${key}-01` : key
    });

    if (period === "month") {
      cursor.setMonth(cursor.getMonth() + 1);
    } else if (period === "week") {
      cursor.setDate(cursor.getDate() + 7);
    } else {
      cursor.setDate(cursor.getDate() + 1);
    }
  }

  return buckets;
}

const chartHelpers = {
  accountNetWorthContribution,
  createPeriodBuckets,
  currencyCode: preferredCurrencyCode,
  dateRange,
  daysBefore,
  isRecord,
  netWorthSeries: buildNetWorthPoints,
  number: numberValue,
  periodKey,
  periodLabel,
  recordDate,
  roundCurrency,
  string: stringValue,
  today
};

const chartPresets: ChartPreset[] = [
  {
    id: "net-worth-over-time",
    title: "Net Worth Over Time",
    kind: "time-series",
    description: "Reconstructs daily net worth from current cached balances and cached transactions.",
    processor: `export default function chart({ cache, helpers }) {
  const endDate = helpers.today();
  const startDate = helpers.daysBefore(endDate, 365);
  const points = helpers.netWorthSeries(cache.accounts, cache.transactions, startDate, endDate);

  return {
    yFormat: "currency",
    currencyCode: helpers.currencyCode(cache.accounts),
    series: [
      {
        name: "Net worth",
        color: "#142a5c",
        points: points.map((point) => ({ x: point.date, y: point.netWorth }))
      }
    ]
  };
}
`
  },
  {
    id: "weekly-income-spending",
    title: "Weekly Income And Spending",
    kind: "time-series",
    description: "Buckets cached Plaid transactions into weekly income and spending series.",
    processor: `export default function chart({ cache, helpers }) {
  const endDate = helpers.today();
  const startDate = helpers.daysBefore(endDate, 180);
  const buckets = helpers.createPeriodBuckets(startDate, endDate, "week")
    .map((bucket) => ({ ...bucket, income: 0, spending: 0 }));
  const byKey = new Map(buckets.map((bucket) => [bucket.key, bucket]));

  for (const transaction of cache.transactions) {
    const date = helpers.recordDate(transaction);
    const amount = helpers.number(transaction.amount);
    if (!date || amount === undefined || date < startDate || date > endDate) continue;

    const bucket = byKey.get(helpers.periodKey(date, "week"));
    if (!bucket) continue;

    if (amount < 0) {
      bucket.income += Math.abs(amount);
    } else if (amount > 0) {
      bucket.spending += amount;
    }
  }

  return {
    yFormat: "currency",
    currencyCode: helpers.currencyCode(cache.accounts),
    series: [
      {
        name: "Income",
        color: "#0f7a43",
        points: buckets.map((bucket) => ({ x: bucket.key, y: helpers.roundCurrency(bucket.income) }))
      },
      {
        name: "Spending",
        color: "#e04a14",
        points: buckets.map((bucket) => ({ x: bucket.key, y: helpers.roundCurrency(bucket.spending) }))
      }
    ]
  };
}
`
  },
  {
    id: "net-worth-today",
    title: "Net Worth Today",
    kind: "delta",
    description: "Shows current reconstructed net worth with the last 30 day percentage move.",
    processor: `export default function chart({ cache, helpers }) {
  const endDate = helpers.today();
  const startDate = helpers.daysBefore(endDate, 30);
  const points = helpers.netWorthSeries(cache.accounts, cache.transactions, startDate, endDate);
  const current = points.at(-1)?.netWorth ?? 0;
  const previous = points[0]?.netWorth ?? current;
  const change = helpers.roundCurrency(current - previous);

  return {
    value: current,
    previousValue: previous,
    change,
    changePercent: previous === 0 ? null : change / Math.abs(previous),
    changeLabel: "Last 30 days",
    format: "currency",
    currencyCode: helpers.currencyCode(cache.accounts)
  };
}
`
  },
  {
    id: "monthly-trade-volume",
    title: "Monthly Trade Volume",
    kind: "time-series",
    description: "Sums absolute cached investment transaction amount by month.",
    processor: `export default function chart({ cache, helpers }) {
  const datedTrades = cache.investmentTransactions
    .map((transaction) => ({ transaction, date: helpers.recordDate(transaction) }))
    .filter((item) => item.date);
  const endDate = helpers.today();
  const firstDate = datedTrades.map((item) => item.date).sort()[0];
  const startDate = firstDate || helpers.daysBefore(endDate, 365);
  const buckets = helpers.createPeriodBuckets(startDate, endDate, "month")
    .map((bucket) => ({ ...bucket, volume: 0 }));
  const byKey = new Map(buckets.map((bucket) => [bucket.key, bucket]));

  for (const { transaction, date } of datedTrades) {
    const amount = helpers.number(transaction.amount);
    const quantity = helpers.number(transaction.quantity);
    const price = helpers.number(transaction.price);
    const value = amount ?? (quantity !== undefined && price !== undefined ? quantity * price : undefined);
    if (value === undefined) continue;

    const bucket = byKey.get(helpers.periodKey(date, "month"));
    if (bucket) {
      bucket.volume += Math.abs(value);
    }
  }

  return {
    display: "bar",
    yFormat: "currency",
    currencyCode: helpers.currencyCode(cache.accounts),
    series: [
      {
        name: "Trade volume",
        color: "#087e8b",
        points: buckets.map((bucket) => ({ x: bucket.key, y: helpers.roundCurrency(bucket.volume) }))
      }
    ]
  };
}
`
  }
];
