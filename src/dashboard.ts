import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import express from "express";
import open from "open";
import {
  configPath,
  type LinkedAccountItem,
  loadConfig,
  normalizePlaidEnvironment,
  saveConfig,
  upsertLinkedItem
} from "./config.js";
import {
  createHostedLinkToken,
  defaultBackendUrl,
  exchangeHostedPublicToken,
  resolveBackendUrl
} from "./backend.js";
import { runCharts } from "./charts.js";
import { generateSigningKeyPair } from "./crypto.js";
import { getAccountGroups, getStatus, getTransactionsForAccount } from "./data.js";

export interface DashboardOptions {
  port: number;
  openBrowser: boolean;
}

export interface DashboardServer {
  url: string;
  server: Server;
  opened: boolean;
  openError?: string;
}

interface DashboardAuthSession {
  backendUrl: string;
  publicKeyPem: string;
  privateKeyPem: string;
  environment: "sandbox" | "development" | "production";
  products: string[];
  countryCodes: string[];
  timeout: ReturnType<typeof setTimeout>;
}

export async function startDashboard(options: DashboardOptions): Promise<DashboardServer> {
  const app = express();
  const authSessions = new Map<string, DashboardAuthSession>();

  app.use(express.json());
  app.use((request, response, next) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("access-control-allow-origin", "*");
    response.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    response.setHeader("access-control-allow-headers", "content-type");

    if (request.method === "OPTIONS") {
      response.status(204).end();
      return;
    }

    next();
  });

  app.get("/", (_request, response) => {
    response.type("html").send(renderDashboardPage());
  });

  app.get("/charts", (_request, response) => {
    response.type("html").send(renderDashboardPage());
  });

  app.get("/charts/:chartId", (_request, response) => {
    response.type("html").send(renderDashboardPage());
  });

  app.get("/connect", async (request, response) => {
    try {
      const { url } = await createDashboardAuthSession({
        port: options.port,
        sessions: authSessions,
        products: stringListQuery(request.query.products),
        countryCodes: stringListQuery(request.query.country_codes ?? request.query.countryCodes),
        environment: stringQuery(request.query.env)
      });
      response.redirect(url);
    } catch (error) {
      response
        .status(500)
        .type("html")
        .send(renderConnectErrorPage(error instanceof Error ? error.message : "Unable to start bank connection."));
    }
  });

  app.post("/exchange", async (request, response) => {
    try {
      const sessionId = stringQuery(request.query.session);
      const session = sessionId ? authSessions.get(sessionId) : undefined;
      const publicToken = request.body?.public_token;

      if (!sessionId || !session) {
        response.status(400).json({ error: "Missing or expired dashboard auth session." });
        return;
      }

      if (!publicToken || typeof publicToken !== "string") {
        response.status(400).json({ error: "Missing public_token" });
        return;
      }

      const exchange = await exchangeHostedPublicToken(
        session.backendUrl,
        {
          publicToken,
          publicKeyPem: session.publicKeyPem,
          environment: session.environment,
          products: session.products,
          countryCodes: session.countryCodes,
          metadata: request.body?.metadata
        },
        session.privateKeyPem
      );
      const item: LinkedAccountItem = {
        mode: "hosted",
        environment: exchange.environment,
        backendUrl: session.backendUrl,
        tokenEnvelope: exchange.tokenEnvelope,
        itemId: exchange.itemId,
        institutionName: exchange.institutionName,
        institutionId: exchange.institutionId,
        products: exchange.products,
        countryCodes: exchange.countryCodes
      };
      const config = upsertLinkedItem(await loadConfig(), item);

      await saveConfig(config);
      clearTimeout(session.timeout);
      authSessions.delete(sessionId);
      response.json({
        ok: true,
        dashboardUrl: `http://localhost:${options.port}/`,
        configPath,
        institutionName: config.institutionName,
        environment: config.environment,
        mode: config.mode
      });
    } catch (error) {
      response.status(500).json({
        error: error instanceof Error ? error.message : "Unknown Plaid exchange error"
      });
    }
  });

  app.get("/api/dashboard", async (_request, response) => {
    try {
      response.json({
        ok: true,
        ...(await dashboardPayload())
      });
    } catch (error) {
      response.status(500).json({
        ok: false,
        error: {
          message: error instanceof Error ? error.message : "Unknown dashboard error"
        },
        status: await getStatus().catch(() => undefined)
      });
    }
  });

  app.get("/api/account-transactions", async (request, response) => {
    try {
      const accountId = stringQuery(request.query.account_id ?? request.query.accountId);

      if (!accountId) {
        response.status(400).json({ ok: false, error: { message: "Missing account_id" } });
        return;
      }

      response.json({
        ok: true,
        ...(await accountTransactionsPayload({
          accountId,
          days: integerQuery(request.query.days, 90),
          count: integerQuery(request.query.count, 500)
        }))
      });
    } catch (error) {
      response.status(500).json({
        ok: false,
        error: {
          message: error instanceof Error ? error.message : "Unknown transactions error"
        }
      });
    }
  });

  const server = await listen(app, options.port);
  const url = `http://localhost:${options.port}`;
  const result: DashboardServer = {
    url,
    server,
    opened: false
  };

  if (options.openBrowser) {
    try {
      await open(url);
      result.opened = true;
    } catch (error) {
      result.openError = error instanceof Error ? error.message : String(error);
    }
  }

  return result;
}

async function createDashboardAuthSession(options: {
  port: number;
  sessions: Map<string, DashboardAuthSession>;
  products?: string[];
  countryCodes?: string[];
  environment?: string;
}) {
  const existingConfig = await loadConfig();
  const keyPair =
    existingConfig.publicKeyPem && existingConfig.privateKeyPem
      ? {
          publicKeyPem: existingConfig.publicKeyPem,
          privateKeyPem: existingConfig.privateKeyPem
        }
      : generateSigningKeyPair();
  const environment = normalizePlaidEnvironment(options.environment ?? existingConfig.environment);
  const products = options.products?.length ? options.products : existingConfig.products;
  const countryCodes = options.countryCodes?.length ? options.countryCodes : existingConfig.countryCodes;
  const backendUrl = resolveBackendUrl(existingConfig.backendUrl ?? defaultBackendUrl);
  const redirectUri = shouldUseHostedRedirectUri(backendUrl)
    ? new URL("/oauth-return", backendUrl).toString()
    : undefined;

  await saveConfig({
    ...existingConfig,
    mode: "hosted",
    environment,
    backendUrl,
    publicKeyPem: keyPair.publicKeyPem,
    privateKeyPem: keyPair.privateKeyPem
  });

  const link = await createHostedLinkToken(backendUrl, {
    publicKeyPem: keyPair.publicKeyPem,
    environment,
    products,
    countryCodes,
    redirectUri
  });
  const sessionId = randomUUID();
  const timeout = setTimeout(() => {
    options.sessions.delete(sessionId);
  }, 10 * 60 * 1000);
  const session: DashboardAuthSession = {
    backendUrl,
    publicKeyPem: keyPair.publicKeyPem,
    privateKeyPem: keyPair.privateKeyPem,
    environment,
    products,
    countryCodes,
    timeout
  };

  options.sessions.set(sessionId, session);

  return {
    url: createHostedLinkUrl(
      backendUrl,
      link.linkToken,
      `http://localhost:${options.port}/exchange?session=${encodeURIComponent(sessionId)}`
    )
  };
}

function createHostedLinkUrl(backendUrl: string, linkToken: string, callbackUrl: string): string {
  const url = new URL("/connect", backendUrl);
  url.searchParams.set("link_token", linkToken);
  url.searchParams.set("callback", callbackUrl);
  return url.toString();
}

function shouldUseHostedRedirectUri(backendUrl: string): boolean {
  const hostname = new URL(backendUrl).hostname;
  return hostname !== "localhost" && hostname !== "127.0.0.1";
}

function stringQuery(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    return stringQuery(value[0]);
  }

  return undefined;
}

function stringListQuery(value: unknown): string[] | undefined {
  const text = stringQuery(value);

  if (!text) {
    return undefined;
  }

  return text
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function integerQuery(value: unknown, fallback: number): number {
  const text = stringQuery(value);

  if (!text || !/^\d+$/.test(text)) {
    return fallback;
  }

  const parsed = Number.parseInt(text, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysBefore(endDate: string, days: number): string {
  const date = new Date(`${endDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
}

async function dashboardPayload() {
  const status = await getStatus();
  const accountGroups = status.linked ? await getAccountGroups() : [];

  return {
    status,
    configPath,
    generatedAt: new Date().toISOString(),
    charts: await runCharts(),
    accountGroups,
    accounts: accountGroups.flatMap((group) => group.accounts)
  };
}

async function accountTransactionsPayload(options: { accountId: string; days: number; count: number }) {
  const endDate = today();
  const startDate = daysBefore(endDate, options.days);
  const result = await getTransactionsForAccount({
    accountId: options.accountId,
    startDate,
    endDate,
    count: options.count
  });

  return {
    accountId: options.accountId,
    startDate,
    endDate,
    transactions: result.transactions,
    totalTransactions: result.transactions.length
  };
}

function listen(app: express.Express, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, () => resolve(server));
    server.on("error", reject);
  });
}

function renderDashboardPage(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Penny-Pincher Dashboard</title>
    ${FONT_LINKS}
    <style>${DASHBOARD_STYLES}</style>
  </head>
  <body>
    <canvas id="ca-bg" aria-hidden="true"></canvas>
    <div class="stage">
      <header class="top-bar">
        <div class="top-bar-inner">
          <a href="/" class="brand-link" style="text-decoration:none;">
            ${BRAND_SVG}
            <span class="brand-display">PENNY-PINCHER</span>
          </a>
          <div class="nav-actions">
            <button type="button" id="refresh" class="btn-secondary" aria-label="Refresh accounts" title="Refresh accounts">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M20 12a8 8 0 1 1-2.34-5.66" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
                <path d="M20 4v6h-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
              <span>Refresh</span>
            </button>
            <a href="/connect" class="btn-primary" id="add-institution" title="Add account">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
              </svg>
              <span>Add Account</span>
            </a>
          </div>
        </div>
      </header>

      <main>
        <section class="dashboard-section dashboard-section-first linked-section overview-section" aria-label="Dashboard overview">
          <div class="overview-stack">
            <a href="/charts" class="chart-summary-link" id="overview-charts-link">
              <span class="chart-summary-label" id="overview-chart-count">0 charts</span>
              <span class="chart-summary-arrow" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  <path d="M5 12h14M13 5l7 7-7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
              </span>
            </a>
          </div>
          <div id="error" class="error-box" hidden></div>
        </section>

        <section class="dashboard-section charts-section" aria-labelledby="charts-heading">
          <div class="section-head">
            <h2 class="section-title" id="charts-heading">Dashboard Charts</h2>
            <a href="/charts" class="btn-secondary btn-compact" id="charts-index-link">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
              </svg>
              <span>All Charts</span>
            </a>
          </div>
          <a href="/charts" class="chart-back-link" id="chart-back-link">&lt; All Charts</a>
          <div id="chart-list" class="chart-list panel" hidden></div>
          <div id="charts" class="charts-grid"></div>
          <div id="charts-empty" class="empty panel" hidden>
            <div>
              <strong>No charts found</strong>
              <span>Create one with the local chart command.</span>
              <code class="mono">penny-pincher chart create net-worth --preset net-worth-over-time</code>
            </div>
          </div>
        </section>

        <section class="dashboard-section accounts-section" aria-label="Accounts">
          <div id="accounts-view">
            <div class="section-head accounts-head">
              <h2 class="section-title" id="accounts-heading">Accounts</h2>
            </div>
            <div id="accounts" class="provider-list" data-testid="accounts-grid"></div>
            <div id="empty" class="empty panel" hidden>
              <div>
                <strong>No linked accounts found</strong>
                <span>Connect a bank account, then refresh this dashboard.</span>
                <code class="mono">penny-pincher auth</code>
              </div>
            </div>
          </div>
          <div id="transactions-view" class="transactions-view" hidden>
            <div class="transaction-toolbar">
              <button type="button" id="back-to-accounts" class="btn-secondary btn-compact">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M19 12H5M12 19l-7-7 7-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
                </svg>
                <span>Accounts</span>
              </button>
              <h3 id="transaction-account-name" class="transaction-title">Transactions</h3>
            </div>
            <div id="transaction-error" class="error-box" hidden></div>
            <div id="transaction-loading" class="transaction-loading panel" hidden>
              <span class="mono-up">Loading transactions</span>
            </div>
            <div id="transaction-table-wrap" class="transaction-table-wrap" hidden>
              <div class="transaction-subhead">
                <span id="transaction-account-meta" class="mono-up label-aux"></span>
              </div>
              <div class="transaction-table-scroll panel">
              <table class="transaction-table">
                <colgroup>
                  <col class="transaction-col-date">
                  <col>
                  <col class="transaction-col-category">
                  <col class="transaction-col-status">
                  <col class="transaction-col-amount">
                </colgroup>
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Description</th>
                    <th>Category</th>
                    <th>Status</th>
                    <th class="is-number">Amount</th>
                  </tr>
                </thead>
                <tbody id="transaction-rows"></tbody>
              </table>
              <div id="transaction-empty" class="transaction-empty" hidden>
                No recent transactions found for this account.
              </div>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer>
        <div class="footer-inner">
          <span class="mono-up">Penny-Pincher · navy &amp; ember</span>
          <span class="mono-up">automata vibe · local dashboard</span>
        </div>
      </footer>
    </div>

    <script>
      const state = {
        loading: false,
        chartId: routeChartId(),
        chartsIndex: routeIsChartsIndex()
      };
      document.body.classList.toggle("is-chart-focus", Boolean(state.chartId));
      document.body.classList.toggle("is-charts-index", state.chartsIndex);

      const els = {
        refresh: document.getElementById("refresh"),
        error: document.getElementById("error"),
        statusPill: document.getElementById("status-pill"),
        statusText: document.getElementById("status-text"),
        overviewChartsLink: document.getElementById("overview-charts-link"),
        overviewChartCount: document.getElementById("overview-chart-count"),
        chartsIndexLink: document.getElementById("charts-index-link"),
        chartList: document.getElementById("chart-list"),
        charts: document.getElementById("charts"),
        chartsEmpty: document.getElementById("charts-empty"),
        accountsView: document.getElementById("accounts-view"),
        accounts: document.getElementById("accounts"),
        empty: document.getElementById("empty"),
        transactionsView: document.getElementById("transactions-view"),
        backToAccounts: document.getElementById("back-to-accounts"),
        transactionAccountName: document.getElementById("transaction-account-name"),
        transactionAccountMeta: document.getElementById("transaction-account-meta"),
        transactionError: document.getElementById("transaction-error"),
        transactionLoading: document.getElementById("transaction-loading"),
        transactionTableWrap: document.getElementById("transaction-table-wrap"),
        transactionRows: document.getElementById("transaction-rows"),
        transactionEmpty: document.getElementById("transaction-empty")
      };

      els.refresh.addEventListener("click", loadDashboard);
      els.backToAccounts.addEventListener("click", showAccountsView);
      configureChartsIndexLink();
      loadDashboard();

      async function loadDashboard() {
        if (state.loading) return;
        state.loading = true;
        els.refresh.disabled = true;
        setStatus("Loading accounts", "loading");
        hideError();

        try {
          const response = await fetch("/api/dashboard", { cache: "no-store" });
          const body = await response.json();

          if (!response.ok || !body.ok) {
            throw new Error(body && body.error && body.error.message ? body.error.message : "Dashboard request failed");
          }

          renderDashboard(body);
          setStatus(body.status && body.status.linked ? "Connected" : "Not linked", body.status && body.status.linked ? "ready" : "error");
        } catch (error) {
          showError(error && error.message ? error.message : String(error));
          setStatus("Unable to load accounts", "error");
        } finally {
          state.loading = false;
          els.refresh.disabled = false;
        }
      }

      function renderDashboard(payload) {
        const groups = (Array.isArray(payload.accountGroups) ? payload.accountGroups : [])
          .slice()
          .sort((a, b) => groupBalanceTotal(b) - groupBalanceTotal(a));
        const charts = Array.isArray(payload.charts) ? payload.charts : [];

        renderDashboardSummary(charts);
        renderCharts(charts);
        renderAccounts(groups);
      }

      function groupBalanceTotal(group) {
        const accounts = group && Array.isArray(group.accounts) ? group.accounts : [];
        return accounts.reduce((sum, account) => {
          const balances = (account && account.balances) || {};
          const value = typeof balances.current === "number"
            ? balances.current
            : typeof balances.available === "number"
              ? balances.available
              : 0;
          return sum + value;
        }, 0);
      }

      function renderDashboardSummary(charts) {
        const chartText = charts.length === 1 ? "1 chart" : charts.length + " charts";

        if (els.overviewChartCount) {
          els.overviewChartCount.textContent = chartText;
        }

        if (els.overviewChartsLink) {
          els.overviewChartsLink.setAttribute("aria-label", "Open " + chartText);
        }
      }

      function renderCharts(charts) {
        if (!state.chartId && !state.chartsIndex) {
          els.charts.replaceChildren();
          els.charts.hidden = true;
          els.chartList.hidden = true;
          els.chartsEmpty.hidden = true;
          return;
        }

        els.charts.hidden = false;
        els.chartList.hidden = true;
        els.chartList.replaceChildren();

        if (state.chartsIndex) {
          els.charts.hidden = true;
          renderChartList(charts);
          return;
        }

        const visibleCharts = state.chartId
          ? charts.filter((chart) => chart && chart.id === state.chartId)
          : charts;
        els.charts.replaceChildren();
        els.chartsEmpty.hidden = visibleCharts.length !== 0;

        if (state.chartId && visibleCharts.length === 0) {
          const strong = els.chartsEmpty.querySelector("strong");
          const span = els.chartsEmpty.querySelector("span");
          const code = els.chartsEmpty.querySelector("code");
          if (strong) strong.textContent = "Chart not found";
          if (span) span.textContent = "No local chart exists with this id.";
          if (code) code.textContent = "penny-pincher chart list";
          return;
        }

        for (const chart of visibleCharts) {
          els.charts.append(renderChartCard(chart || {}));
        }
      }

      function renderChartList(charts) {
        els.chartList.replaceChildren();
        els.chartsEmpty.hidden = charts.length !== 0;

        if (charts.length === 0) {
          return;
        }

        els.chartList.hidden = false;
        for (const chart of charts) {
          els.chartList.append(renderChartListRow(chart || {}));
        }
      }

      function renderChartListRow(chart) {
        const row = document.createElement("a");
        row.className = "chart-list-row";
        row.href = chart.id ? "/charts/" + encodeURIComponent(chart.id) : "/charts";

        const main = document.createElement("span");
        main.className = "chart-list-main";
        const title = document.createElement("span");
        title.className = "chart-list-title";
        title.textContent = chart.title || chart.id || "Chart";
        const description = document.createElement("span");
        description.className = "chart-list-description";
        description.textContent = chart.description || chart.id || "";
        main.append(title, description);

        const meta = document.createElement("span");
        meta.className = "chart-list-meta mono-up";
        meta.textContent = [
          chart.kind || "chart",
          chart.updatedAt ? formatShortDate(chart.updatedAt.slice(0, 10)) : "",
          chart.ok ? "live" : "error"
        ].filter(Boolean).join(" · ");

        const arrow = document.createElement("span");
        arrow.className = "chart-list-arrow";
        arrow.setAttribute("aria-hidden", "true");
        arrow.innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 17L17 7M9 7h8v8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

        row.append(main, meta, arrow);
        return row;
      }

      function renderChartCard(chart) {
        const article = document.createElement("article");
        article.className = "chart-card panel";
        article.id = chart.id ? "chart-" + chart.id : "";
        article.dataset.chartId = chart.id || "";
        article.tabIndex = 0;
        article.setAttribute("role", "button");
        article.setAttribute("aria-pressed", "false");
        article.addEventListener("click", () => openOrToggleChart(article, chart));
        article.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openOrToggleChart(article, chart);
          }
        });

        const head = document.createElement("div");
        head.className = "chart-head";
        const titleWrap = document.createElement("div");
        const title = document.createElement("h3");
        title.className = "chart-title";
        title.textContent = chart.title || chart.id || "Chart";
        const meta = document.createElement("div");
        meta.className = "chart-meta mono-up";
        meta.textContent = [chart.kind, chart.updatedAt ? formatShortDate(chart.updatedAt.slice(0, 10)) : ""]
          .filter(Boolean)
          .join(" · ");
        titleWrap.append(title, meta);

        const status = document.createElement("span");
        status.className = "chart-status mono-up";
        status.dataset.state = chart.ok ? "ready" : "error";
        status.textContent = chart.ok ? "Live" : "Error";
        head.append(titleWrap, status);
        article.append(head);

        if (state.chartId && chart.id === state.chartId) {
          article.classList.add("is-expanded");
          article.setAttribute("aria-pressed", "true");
        }

        if (!chart.ok) {
          const error = document.createElement("div");
          error.className = "chart-error";
          error.textContent = chart.error && chart.error.message ? chart.error.message : "Chart failed.";
          article.append(error);
          return article;
        }

        const result = chart.result || {};
        if (result.kind === "number") {
          article.append(renderNumberChart(result));
        } else if (result.kind === "delta") {
          article.append(renderDeltaChart(result));
        } else {
          article.append(renderTimeSeriesChart(result));
        }

        if (chart.description) {
          const description = document.createElement("p");
          description.className = "chart-description";
          description.textContent = chart.description;
          article.append(description);
        }

        return article;
      }

      function openOrToggleChart(article, chart) {
        if (!state.chartId && chart && chart.id) {
          window.location.href = "/charts/" + encodeURIComponent(chart.id);
          return;
        }

        const expanded = !article.classList.contains("is-expanded");
        article.classList.toggle("is-expanded", expanded);
        article.setAttribute("aria-pressed", expanded ? "true" : "false");
      }

      function routeChartId() {
        const pathMatch = window.location.pathname.match(/^\\/charts\\/([^/?#]+)/);
        if (pathMatch) {
          return decodeURIComponent(pathMatch[1]);
        }

        return new URLSearchParams(window.location.search).get("chart");
      }

      function routeIsChartsIndex() {
        return window.location.pathname.replace(/\\/+$/, "") === "/charts" && !routeChartId();
      }

      function configureChartsIndexLink() {
        if (!els.chartsIndexLink) {
          return;
        }

        if (state.chartsIndex) {
          els.chartsIndexLink.href = "/";
          els.chartsIndexLink.querySelector("span").textContent = "Dashboard";
          return;
        }

        els.chartsIndexLink.href = "/charts";
        els.chartsIndexLink.querySelector("span").textContent = "All Charts";
      }

      function renderNumberChart(result) {
        const wrap = document.createElement("div");
        wrap.className = "chart-number";

        const value = document.createElement("div");
        value.className = "chart-number-value";
        value.textContent = formatChartValue(result.value, result);

        const label = document.createElement("div");
        label.className = "chart-number-label mono-up";
        label.textContent = result.valueLabel || "Value";

        wrap.append(value, label);
        return wrap;
      }

      function renderDeltaChart(result) {
        const wrap = document.createElement("div");
        wrap.className = "chart-delta";

        const value = document.createElement("div");
        value.className = "chart-number-value";
        value.textContent = formatChartValue(result.value, result);

        const change = document.createElement("div");
        change.className = "chart-change";
        const direction = result.direction === "down" ? "down" : result.direction === "up" ? "up" : "flat";
        change.dataset.direction = direction;
        const signedChange = typeof result.change === "number" ? formatSignedChartValue(result.change, result) : "";
        const percent = typeof result.changePercent === "number" ? formatSignedPercent(result.changePercent) : "";
        change.textContent = [signedChange, percent, result.changeLabel || ""].filter(Boolean).join(" · ");

        wrap.append(value, change);
        return wrap;
      }

      function renderTimeSeriesChart(result) {
        const wrap = document.createElement("div");
        wrap.className = "chart-visual";
        const series = Array.isArray(result.series) ? result.series : [];
        const points = series.flatMap((item) => Array.isArray(item.points) ? item.points : []);

        if (points.length === 0) {
          const empty = document.createElement("div");
          empty.className = "chart-empty";
          empty.textContent = result.emptyMessage || "No data";
          wrap.append(empty);
          return wrap;
        }

        const tooltip = document.createElement("div");
        tooltip.className = "chart-tooltip";
        tooltip.hidden = true;

        wrap.append(drawTimeSeriesSvg(series, result, tooltip));
        wrap.append(tooltip);
        wrap.append(renderLegend(series));
        return wrap;
      }

      function drawTimeSeriesSvg(series, result, tooltip) {
        const width = 720;
        const height = 260;
        const padding = { top: 18, right: 18, bottom: 42, left: 72 };
        const chartWidth = width - padding.left - padding.right;
        const chartHeight = height - padding.top - padding.bottom;
        const allPoints = series.flatMap((item) => Array.isArray(item.points) ? item.points : [])
          .filter((point) => typeof point.x === "string" && typeof point.y === "number" && Number.isFinite(point.y));
        const xValues = [...new Set(allPoints.map((point) => point.x))].sort();
        const yValues = allPoints.map((point) => point.y);
        const minY = Math.min(0, ...yValues);
        const maxY = Math.max(0, ...yValues);
        const rangeY = maxY - minY || 1;
        const xFor = (x) => {
          const index = Math.max(0, xValues.indexOf(x));
          return padding.left + (xValues.length <= 1 ? chartWidth / 2 : (index / (xValues.length - 1)) * chartWidth);
        };
        const yFor = (y) => padding.top + chartHeight - ((y - minY) / rangeY) * chartHeight;
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 " + width + " " + height);
        svg.setAttribute("role", "img");
        svg.setAttribute("aria-label", "Time series chart");
        svg.classList.add("chart-svg");
        const hoverTargets = [];

        for (let i = 0; i <= 3; i += 1) {
          const yValue = minY + (rangeY * i) / 3;
          const y = yFor(yValue);
          svg.append(svgLine(padding.left, y, width - padding.right, y, "chart-grid-line"));
          svg.append(svgText(10, y + 4, formatCompactChartValue(yValue, result), "chart-axis-label"));
        }

        if (xValues.length > 0) {
          svg.append(svgText(padding.left, height - 12, formatAxisDate(xValues[0]), "chart-axis-label"));
          svg.append(svgText(width - padding.right, height - 12, formatAxisDate(xValues[xValues.length - 1]), "chart-axis-label chart-axis-label-end"));
        }

        if (result.display === "bar") {
          drawBars(svg, series, xValues, xFor, yFor, minY, result, tooltip, hoverTargets);
        } else {
          for (const [index, item] of series.entries()) {
            const rawPoints = Array.isArray(item.points) ? item.points : [];
            const pathPoints = rawPoints
              .filter((point) => typeof point.x === "string" && typeof point.y === "number")
              .map((point) => [xFor(point.x), yFor(point.y)]);
            if (pathPoints.length === 0) continue;

            const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
            path.setAttribute("d", pathPoints.map((point, pointIndex) => {
              const prefix = pointIndex === 0 ? "M" : "L";
              return prefix + point[0].toFixed(2) + " " + point[1].toFixed(2);
            }).join(" "));
            path.setAttribute("fill", "none");
            path.setAttribute("stroke", item.color || defaultChartColor(index));
            path.setAttribute("stroke-width", "3");
            path.setAttribute("stroke-linecap", "round");
            path.setAttribute("stroke-linejoin", "round");
            path.classList.add("chart-line");
            svg.append(path);
          }

          for (const [index, item] of series.entries()) {
            const rawPoints = Array.isArray(item.points) ? item.points : [];
            const color = item.color || defaultChartColor(index);
            const seriesName = item.name || "Series " + (index + 1);
            for (const point of rawPoints) {
              if (typeof point.x !== "string" || typeof point.y !== "number" || !Number.isFinite(point.y)) continue;
              const cx = xFor(point.x);
              const cy = yFor(point.y);
              const marker = document.createElementNS("http://www.w3.org/2000/svg", "circle");
              marker.setAttribute("cx", cx.toFixed(2));
              marker.setAttribute("cy", cy.toFixed(2));
              marker.setAttribute("r", "2.4");
              marker.setAttribute("fill", color);
              marker.classList.add("chart-point-marker");
              svg.append(marker);

              const hit = document.createElementNS("http://www.w3.org/2000/svg", "circle");
              hit.setAttribute("cx", cx.toFixed(2));
              hit.setAttribute("cy", cy.toFixed(2));
              hit.setAttribute("r", "9");
              hit.setAttribute("fill", "transparent");
              hit.setAttribute("tabindex", "0");
              hit.classList.add("chart-hit-area");
              attachChartTooltip(hit, tooltip, { seriesName, x: point.x, y: point.y, color }, result);
              svg.append(hit);
              hoverTargets.push({
                type: "point",
                x: cx,
                y: cy,
                datum: { seriesName, x: point.x, y: point.y, color }
              });
            }
          }
        }

        attachChartSvgTooltip(svg, tooltip, hoverTargets, result, width, height);
        return svg;
      }

      function drawBars(svg, series, xValues, xFor, yFor, minY, result, tooltip, hoverTargets) {
        const groupWidth = Math.max(8, Math.min(34, 420 / Math.max(1, xValues.length)));
        const barWidth = Math.max(3, groupWidth / Math.max(1, series.length) - 2);
        const baseY = yFor(Math.max(0, minY));

        for (const [seriesIndex, item] of series.entries()) {
          const points = Array.isArray(item.points) ? item.points : [];
          const color = item.color || defaultChartColor(seriesIndex);
          const seriesName = item.name || "Series " + (seriesIndex + 1);
          for (const point of points) {
            if (typeof point.x !== "string" || typeof point.y !== "number" || !Number.isFinite(point.y)) continue;
            const centerX = xFor(point.x);
            const x = centerX - groupWidth / 2 + seriesIndex * (barWidth + 2);
            const y = yFor(Math.max(0, point.y));
            const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
            rect.setAttribute("x", x.toFixed(2));
            rect.setAttribute("y", Math.min(y, baseY).toFixed(2));
            rect.setAttribute("width", barWidth.toFixed(2));
            rect.setAttribute("height", Math.max(1, Math.abs(baseY - y)).toFixed(2));
            rect.setAttribute("rx", "1");
            rect.setAttribute("fill", color);
            rect.classList.add("chart-bar");
            svg.append(rect);

            const hitWidth = Math.max(8, barWidth + 4);
            const hit = document.createElementNS("http://www.w3.org/2000/svg", "rect");
            hit.setAttribute("x", (x - (hitWidth - barWidth) / 2).toFixed(2));
            hit.setAttribute("y", (Math.min(y, baseY) - 4).toFixed(2));
            hit.setAttribute("width", hitWidth.toFixed(2));
            hit.setAttribute("height", Math.max(10, Math.abs(baseY - y) + 8).toFixed(2));
            hit.setAttribute("fill", "transparent");
            hit.setAttribute("tabindex", "0");
            hit.classList.add("chart-hit-area");
            attachChartTooltip(hit, tooltip, { seriesName, x: point.x, y: point.y, color }, result);
            svg.append(hit);
            hoverTargets.push({
              type: "bar",
              x0: x - (hitWidth - barWidth) / 2,
              x1: x - (hitWidth - barWidth) / 2 + hitWidth,
              y0: Math.min(y, baseY) - 4,
              y1: Math.min(y, baseY) - 4 + Math.max(10, Math.abs(baseY - y) + 8),
              datum: { seriesName, x: point.x, y: point.y, color }
            });
          }
        }
      }

      function attachChartSvgTooltip(svg, tooltip, targets, result, width, height) {
        if (!targets.length) {
          return;
        }

        const move = (event) => {
          const target = nearestChartTarget(svg, targets, event, width, height);
          if (!target) {
            tooltip.hidden = true;
            return;
          }

          showChartTooltip(tooltip, target.datum, result, event, svg);
        };

        svg.addEventListener("mousemove", move);
        svg.addEventListener("pointermove", move);
        svg.addEventListener("mouseleave", () => { tooltip.hidden = true; });
        svg.addEventListener("pointerleave", () => { tooltip.hidden = true; });
      }

      function nearestChartTarget(svg, targets, event, width, height) {
        const rect = svg.getBoundingClientRect();
        const x = ((event.clientX - rect.left) / Math.max(1, rect.width)) * width;
        const y = ((event.clientY - rect.top) / Math.max(1, rect.height)) * height;
        let best;
        let bestDistance = Number.POSITIVE_INFINITY;

        for (const target of targets) {
          if (target.type === "bar") {
            if (x >= target.x0 && x <= target.x1 && y >= target.y0 && y <= target.y1) {
              return target;
            }
            continue;
          }

          const distance = Math.hypot(target.x - x, target.y - y);
          if (distance < bestDistance) {
            best = target;
            bestDistance = distance;
          }
        }

        return bestDistance <= 16 ? best : undefined;
      }

      function attachChartTooltip(node, tooltip, datum, result) {
        const title = document.createElementNS("http://www.w3.org/2000/svg", "title");
        title.textContent = datum.seriesName + " · " + formatAxisDate(datum.x) + " · " + formatChartValue(datum.y, result);
        node.append(title);
        node.setAttribute("aria-label", title.textContent);

        node.addEventListener("pointerenter", (event) => showChartTooltip(tooltip, datum, result, event, node));
        node.addEventListener("pointermove", (event) => positionChartTooltip(tooltip, event, node));
        node.addEventListener("pointerleave", () => hideChartTooltip(tooltip, node));
        node.addEventListener("mouseenter", (event) => showChartTooltip(tooltip, datum, result, event, node));
        node.addEventListener("mousemove", (event) => positionChartTooltip(tooltip, event, node));
        node.addEventListener("mouseleave", () => hideChartTooltip(tooltip, node));
        node.addEventListener("focus", (event) => showChartTooltip(tooltip, datum, result, event, node));
        node.addEventListener("blur", () => hideChartTooltip(tooltip, node));
      }

      function showChartTooltip(tooltip, datum, result, event, node) {
        const label = document.createElement("div");
        label.className = "chart-tooltip-label";
        const swatch = document.createElement("span");
        swatch.className = "chart-tooltip-swatch";
        swatch.style.background = datum.color;
        const name = document.createElement("span");
        name.textContent = datum.seriesName;
        label.append(swatch, name);

        const value = document.createElement("div");
        value.className = "chart-tooltip-value";
        value.textContent = formatChartValue(datum.y, result);

        const date = document.createElement("div");
        date.className = "chart-tooltip-date mono-up";
        date.textContent = formatAxisDate(datum.x);

        tooltip.replaceChildren(label, value, date);
        tooltip.hidden = false;
        node.classList.add("is-hovered");
        positionChartTooltip(tooltip, event, node);
      }

      function hideChartTooltip(tooltip, node) {
        tooltip.hidden = true;
        node.classList.remove("is-hovered");
      }

      function positionChartTooltip(tooltip, event, node) {
        const wrap = tooltip.parentElement;
        if (!wrap || tooltip.hidden) {
          return;
        }

        const wrapRect = wrap.getBoundingClientRect();
        const nodeRect = node.getBoundingClientRect();
        const clientX = typeof event.clientX === "number" ? event.clientX : nodeRect.left + nodeRect.width / 2;
        const clientY = typeof event.clientY === "number" ? event.clientY : nodeRect.top + nodeRect.height / 2;
        const tooltipRect = tooltip.getBoundingClientRect();
        const maxX = Math.max(8, wrapRect.width - tooltipRect.width - 8);
        const maxY = Math.max(8, wrapRect.height - tooltipRect.height - 8);
        const nextX = Math.min(Math.max(8, clientX - wrapRect.left + 12), maxX);
        const nextY = Math.min(Math.max(8, clientY - wrapRect.top - tooltipRect.height - 12), maxY);
        tooltip.style.left = nextX + "px";
        tooltip.style.top = nextY + "px";
      }

      function renderLegend(series) {
        const legend = document.createElement("div");
        legend.className = "chart-legend";
        for (const [index, item] of series.entries()) {
          const chip = document.createElement("span");
          chip.className = "chart-legend-item mono-up";
          const swatch = document.createElement("span");
          swatch.className = "chart-swatch";
          swatch.style.background = item.color || defaultChartColor(index);
          const label = document.createElement("span");
          label.textContent = item.name || "Series " + (index + 1);
          chip.append(swatch, label);
          legend.append(chip);
        }
        return legend;
      }

      function svgLine(x1, y1, x2, y2, className) {
        const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
        line.setAttribute("x1", x1);
        line.setAttribute("y1", y1);
        line.setAttribute("x2", x2);
        line.setAttribute("y2", y2);
        line.setAttribute("class", className);
        return line;
      }

      function svgText(x, y, text, className) {
        const node = document.createElementNS("http://www.w3.org/2000/svg", "text");
        node.setAttribute("x", x);
        node.setAttribute("y", y);
        node.setAttribute("class", className);
        node.textContent = text;
        return node;
      }

      function renderAccounts(groups) {
        els.accounts.replaceChildren();
        let count = 0;

        for (const [index, group] of groups.entries()) {
          const item = group.item || {};
          const accounts = Array.isArray(group.accounts) ? group.accounts : [];

          if (accounts.length > 0) {
            count += accounts.length;
            els.accounts.append(renderProviderGroup(group, item, accounts, index));
          }
        }

        els.empty.hidden = count !== 0;
      }

      function renderProviderGroup(group, item, accounts, index) {
        const section = document.createElement("section");
        section.className = "provider-group";
        section.dataset.testid = "provider-group";

        const controlsId = "provider-accounts-" + index;
        const header = document.createElement("button");
        header.type = "button";
        header.className = "provider-toggle";
        header.setAttribute("aria-expanded", "true");
        header.setAttribute("aria-controls", controlsId);

        const nameWrap = document.createElement("span");
        nameWrap.className = "provider-title-wrap";
        const title = document.createElement("span");
        title.className = "provider-title";
        title.textContent = providerName(item);
        const meta = document.createElement("span");
        meta.className = "provider-meta mono-up";
        meta.textContent = providerSummary(item, accounts.length);
        nameWrap.append(title, meta);

        const toggle = document.createElement("span");
        toggle.className = "provider-chevron";
        toggle.setAttribute("aria-hidden", "true");
        toggle.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

        header.append(nameWrap, toggle);

        const accountsWrap = document.createElement("div");
        accountsWrap.className = "account-grid";
        accountsWrap.id = controlsId;

        for (const account of accounts) {
          accountsWrap.append(renderAccount(account || {}, item));
        }

        header.addEventListener("click", () => {
          const expanded = header.getAttribute("aria-expanded") === "true";
          header.setAttribute("aria-expanded", expanded ? "false" : "true");
          accountsWrap.hidden = expanded;
          section.classList.toggle("is-collapsed", expanded);
        });

        section.append(header, accountsWrap);
        return section;
      }

      function renderAccount(account, item) {
        const article = document.createElement("button");
        article.type = "button";
        article.className = "account panel";
        article.dataset.testid = "account-card";
        article.disabled = !account.account_id;
        article.addEventListener("click", () => {
          if (account.account_id) {
            showTransactions(account, item);
          }
        });

        const head = document.createElement("div");
        head.className = "account-head";

        const titleWrap = document.createElement("div");
        const title = document.createElement("h3");
        title.className = "account-name";
        title.textContent = account.name || account.official_name || "Account";

        const meta = document.createElement("div");
        meta.className = "account-meta";
        meta.textContent = [
          account.mask ? "ending " + account.mask : "",
          item.institutionName || item.institutionId || ""
        ].filter(Boolean).join(" · ");

        titleWrap.append(title, meta);

        const type = document.createElement("div");
        type.className = "account-type";
        type.textContent = [account.type, account.subtype].filter(Boolean).join(" / ") || "account";

        head.append(titleWrap, type);

        const balances = document.createElement("div");
        balances.className = "balance-row";
        balances.append(
          renderBalance("Current", account.balances && account.balances.current, account.balances && account.balances.iso_currency_code),
          renderBalance("Available", account.balances && account.balances.available, account.balances && account.balances.iso_currency_code, true)
        );

        article.append(head, balances);
        return article;
      }

      function renderBalance(label, value, currencyCode, muted) {
        const box = document.createElement("div");
        box.className = muted ? "balance balance-muted" : "balance";

        const labelEl = document.createElement("span");
        labelEl.className = "balance-label mono-up";
        labelEl.textContent = label;

        const valueEl = document.createElement("span");
        valueEl.className = "balance-value";
        valueEl.textContent = formatMoney(value, currencyCode);

        box.append(labelEl, valueEl);
        return box;
      }

      async function showTransactions(account, item) {
        const accountId = account.account_id;
        els.accountsView.hidden = true;
        els.transactionsView.hidden = false;
        els.transactionAccountName.textContent = account.name || account.official_name || "Account";
        els.transactionAccountMeta.textContent = [
          providerName(item),
          account.mask ? "ending " + account.mask : "",
          "last 90 days"
        ].filter(Boolean).join(" · ");
        els.transactionError.hidden = true;
        els.transactionError.textContent = "";
        document.body.classList.add("is-account-focus");
        els.transactionTableWrap.hidden = false;
        els.transactionTableWrap.setAttribute("aria-busy", "true");
        els.transactionEmpty.hidden = true;
        els.transactionRows.replaceChildren();
        renderTransactionSkeleton();
        els.transactionLoading.hidden = true;
        els.transactionsView.scrollIntoView({ block: "start" });

        try {
          const response = await fetch("/api/account-transactions?account_id=" + encodeURIComponent(accountId), {
            cache: "no-store"
          });
          const body = await response.json();

          if (!response.ok || !body.ok) {
            throw new Error(body && body.error && body.error.message ? body.error.message : "Transaction request failed");
          }

          renderTransactions(Array.isArray(body.transactions) ? body.transactions : []);
        } catch (error) {
          els.transactionRows.replaceChildren();
          els.transactionTableWrap.hidden = true;
          els.transactionError.textContent = error && error.message ? error.message : String(error);
          els.transactionError.hidden = false;
        } finally {
          els.transactionLoading.hidden = true;
          els.transactionTableWrap.removeAttribute("aria-busy");
        }
      }

      function showAccountsView() {
        document.body.classList.remove("is-account-focus");
        els.transactionsView.hidden = true;
        els.accountsView.hidden = false;
      }

      function renderTransactions(transactions) {
        els.transactionRows.replaceChildren();
        els.transactionEmpty.hidden = transactions.length !== 0;
        els.transactionTableWrap.hidden = false;

        for (const transaction of transactions) {
          const row = document.createElement("tr");
          row.append(
            transactionCell(formatTransactionDate(transaction.date || transaction.authorized_date), "mono transaction-date"),
            transactionCell(transaction.merchant_name || transaction.name || "Transaction", "transaction-desc", true),
            transactionCell(transactionCategory(transaction), "transaction-category", true),
            transactionCell(transaction.pending ? "Pending" : "Posted", "mono-up transaction-status"),
            renderAmountCell(transaction.amount, transaction.iso_currency_code)
          );
          els.transactionRows.append(row);
        }
      }

      function renderTransactionSkeleton() {
        const widths = [
          ["78%", "92%", "72%", "64%", "86%"],
          ["68%", "82%", "58%", "70%", "74%"],
          ["74%", "88%", "66%", "60%", "82%"],
          ["62%", "76%", "70%", "66%", "78%"],
          ["72%", "86%", "62%", "58%", "84%"]
        ];

        for (let rowIndex = 0; rowIndex < 5; rowIndex += 1) {
          const row = document.createElement("tr");
          row.className = "transaction-skeleton-row";

          for (let colIndex = 0; colIndex < 5; colIndex += 1) {
            const cell = document.createElement("td");
            if (colIndex === 4) {
              cell.className = "is-number";
            }

            const bar = document.createElement("span");
            bar.className = "transaction-skeleton-bar";
            bar.style.width = widths[rowIndex][colIndex];
            cell.append(bar);
            row.append(cell);
          }

          els.transactionRows.append(row);
        }
      }

      function transactionCell(text, className, withTitle) {
        const cell = document.createElement("td");
        if (className) {
          cell.className = className;
        }
        const value = text || "-";
        cell.textContent = value;
        if (withTitle && value !== "-") {
          cell.title = value;
        }
        return cell;
      }

      function transactionCategory(transaction) {
        const pfc = transaction.personal_finance_category;
        if (pfc && typeof pfc === "object") {
          return pfc.detailed || pfc.primary || "Uncategorized";
        }

        if (Array.isArray(transaction.category) && transaction.category.length) {
          return transaction.category.join(" / ");
        }

        return "Uncategorized";
      }

      function formatTransactionDate(value) {
        if (typeof value !== "string") {
          return "-";
        }

        const date = new Date(value + "T00:00:00");
        if (Number.isNaN(date.getTime())) {
          return value;
        }

        return new Intl.DateTimeFormat(undefined, {
          month: "short",
          day: "numeric",
          year: "numeric"
        }).format(date);
      }

      function renderAmountCell(value, currencyCode) {
        const cell = document.createElement("td");
        cell.className = "is-number transaction-amount";

        if (typeof value !== "number" || !Number.isFinite(value)) {
          cell.textContent = "-";
          return cell;
        }

        // Plaid: positive = money out (debit), negative = money in (credit).
        const isInflow = value < 0;
        cell.textContent = (isInflow ? "+" : "−") + formatMoney(Math.abs(value), currencyCode);
        cell.classList.add(isInflow ? "is-positive" : "is-negative");
        return cell;
      }

      function providerName(item) {
        return item.institutionName || item.institutionId || "Linked institution";
      }

      function providerSummary(item, count) {
        const accountText = count === 1 ? "1 account" : count + " accounts";
        return accountText;
      }

      function setStatus(text, stateName) {
        if (els.statusText) {
          els.statusText.textContent = text;
        }

        if (els.statusPill) {
          els.statusPill.dataset.state = stateName;
        }
      }

      function showError(message) {
        els.error.textContent = message;
        els.error.hidden = false;
      }

      function hideError() {
        els.error.textContent = "";
        els.error.hidden = true;
      }

      function formatChartValue(value, result) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          return "-";
        }

        if (result && (result.format === "currency" || result.yFormat === "currency")) {
          return formatMoney(value, result.currencyCode);
        }

        return new Intl.NumberFormat(undefined, {
          maximumFractionDigits: Math.abs(value) >= 100 ? 0 : 2
        }).format(value);
      }

      function formatCompactChartValue(value, result) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          return "-";
        }

        if (result && (result.format === "currency" || result.yFormat === "currency")) {
          return new Intl.NumberFormat(undefined, {
            style: "currency",
            currency: result.currencyCode || "USD",
            notation: "compact",
            maximumFractionDigits: 1
          }).format(value);
        }

        return new Intl.NumberFormat(undefined, {
          notation: "compact",
          maximumFractionDigits: 1
        }).format(value);
      }

      function formatSignedChartValue(value, result) {
        const sign = value > 0 ? "+" : value < 0 ? "−" : "";
        return sign + formatChartValue(Math.abs(value), result);
      }

      function formatSignedPercent(value) {
        const sign = value > 0 ? "+" : value < 0 ? "−" : "";
        return sign + new Intl.NumberFormat(undefined, {
          style: "percent",
          maximumFractionDigits: 1
        }).format(Math.abs(value));
      }

      function formatAxisDate(value) {
        if (typeof value !== "string") {
          return "";
        }

        const date = value.length === 7 ? new Date(value + "-01T00:00:00") : new Date(value + "T00:00:00");
        if (Number.isNaN(date.getTime())) {
          return value;
        }

        return new Intl.DateTimeFormat(undefined, {
          month: "short",
          year: value.length === 7 ? "numeric" : undefined,
          day: value.length === 7 ? undefined : "numeric"
        }).format(date);
      }

      function formatShortDate(value) {
        if (typeof value !== "string") {
          return "";
        }

        const date = new Date(value + "T00:00:00");
        if (Number.isNaN(date.getTime())) {
          return value;
        }

        return new Intl.DateTimeFormat(undefined, {
          month: "short",
          day: "numeric"
        }).format(date);
      }

      function defaultChartColor(index) {
        return ["#142a5c", "#e04a14", "#0f7a43", "#7b3f98", "#087e8b", "#c8341b"][index % 6];
      }

      function formatMoney(value, currencyCode) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          return "-";
        }

        try {
          return new Intl.NumberFormat(undefined, {
            style: "currency",
            currency: currencyCode || "USD",
            maximumFractionDigits: 2
          }).format(value);
        } catch {
          return String(value);
        }
      }

    </script>
    <script>${CA_BG_SCRIPT}</script>
  </body>
</html>`;
}

function renderConnectErrorPage(message: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Penny-Pincher Connect</title>
    ${FONT_LINKS}
    <style>${DASHBOARD_STYLES}</style>
  </head>
  <body>
    <canvas id="ca-bg" aria-hidden="true"></canvas>
    <div class="stage">
      <header class="top-bar">
        <div class="top-bar-inner">
          <a href="/" class="brand-link" style="text-decoration:none;">
            ${BRAND_SVG}
            <span class="brand-display">PENNY-PINCHER</span>
          </a>
          <a href="/" class="btn-gh">Dashboard</a>
        </div>
      </header>
      <main>
        <section class="dashboard-section dashboard-section-first">
          <div class="section-head">
            <h1 class="display-lift section-title">Connect Failed</h1>
          </div>
          <div class="error-box">${escapeHtml(message)}</div>
        </section>
      </main>
    </div>
    <script>${CA_BG_SCRIPT}</script>
  </body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    if (char === "&") {
      return "&amp;";
    }

    if (char === "<") {
      return "&lt;";
    }

    if (char === ">") {
      return "&gt;";
    }

    if (char === "\"") {
      return "&quot;";
    }

    return "&#39;";
  });
}

const FONT_LINKS = `
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo+Black&family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;700&display=swap" />
`;

const DASHBOARD_STYLES = `
  :root {
    --paper:     #ffffff;
    --lattice:   #fbf4ec;
    --bloom:     #f0cfab;
    --pulse:     #d08454;
    --spark:     #e04a14;
    --sovereign: #142a5c;
    --deep:      #08163c;
    --glyph:     #0b0f22;
    --stone:     #757e96;
    --gain:      #0f7a43;
    --loss:      #c8341b;
  }

  * { box-sizing: border-box; }

  html, body {
    margin: 0;
    min-height: 100%;
    background: var(--paper);
    color: var(--glyph);
    font-family: "Inter", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
  }

  button { font: inherit; }

  #ca-bg {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    z-index: 0;
    pointer-events: none;
    opacity: 0.30;
  }

  .stage {
    position: relative;
    z-index: 1;
    min-height: 100vh;
    display: flex;
    flex-direction: column;
  }

  .display-lift {
    font-family: "Archivo Black", "Helvetica Neue", Arial, sans-serif;
    font-weight: 900;
    letter-spacing: -0.025em;
    line-height: 0.9;
    color: var(--glyph);
    text-shadow: none;
  }

  .display-lift-hero {
    text-shadow: none;
  }

  .mono { font-family: "JetBrains Mono", ui-monospace, monospace; }

  .mono-up {
    font-family: "JetBrains Mono", ui-monospace, monospace;
    text-transform: uppercase;
    letter-spacing: 0.16em;
    font-weight: 500;
  }

  .label {
    margin: 0;
    font-family: "Inter", sans-serif;
    font-weight: 500;
    font-size: 11px;
    letter-spacing: 0.16em;
    text-transform: uppercase;
  }

  .glyph-cell::before {
    content: "▪";
    color: var(--spark);
    margin-right: 0.5em;
  }

  .panel {
    background: var(--paper);
    border: 1.5px solid var(--glyph);
    border-radius: 2px;
    box-shadow: none;
  }

  .top-bar {
    position: sticky;
    top: 0;
    z-index: 50;
    border-bottom: 1px solid rgba(11, 15, 34, 0.12);
    background: rgba(255, 255, 255, 0.82);
    backdrop-filter: blur(8px);
  }

  .top-bar-inner {
    max-width: 1280px;
    margin: 0 auto;
    padding: 9px clamp(18px, 4vw, 52px);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 24px;
  }

  .brand-link {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    color: var(--glyph);
    opacity: 0.78;
  }

  .brand-link svg {
    width: 20px;
    height: 20px;
    flex: 0 0 auto;
  }

  .brand-display {
    font-family: "Archivo Black", "Helvetica Neue", Arial, sans-serif;
    font-weight: 900;
    letter-spacing: 0.01em;
    text-transform: uppercase;
    line-height: 1;
    color: var(--glyph);
    text-shadow: none;
    font-size: 13px;
    margin-right: 4px;
    white-space: nowrap;
  }

  .nav-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    flex-wrap: wrap;
  }

  .btn-gh {
    background: var(--glyph);
    color: #fff;
    padding: 9px 14px;
    border: 1.5px solid var(--glyph);
    border-radius: 2px;
    font-family: "JetBrains Mono", monospace;
    text-transform: uppercase;
    letter-spacing: 0.14em;
    font-size: 11px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    box-shadow: 0 2px 0 var(--bloom);
    text-decoration: none;
    transition: transform 80ms ease, box-shadow 80ms ease, background 80ms ease;
    cursor: pointer;
  }

  .btn-gh:hover { background: #1a2042; }
  .btn-gh:active { transform: translateY(2px); box-shadow: none; }
  .btn-gh:disabled { opacity: 0.58; cursor: wait; }
  .btn-gh svg {
    width: 15px;
    height: 15px;
    stroke: currentColor;
    display: block;
    flex: 0 0 auto;
  }

  .btn-primary {
    background: var(--glyph);
    color: #fff;
    min-height: 30px;
    padding: 6px 9px;
    border: 1px solid var(--glyph);
    border-radius: 2px;
    font-family: "JetBrains Mono", monospace;
    text-transform: uppercase;
    letter-spacing: 0.12em;
    font-size: 9px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    text-decoration: none;
    transition: background 80ms ease, color 80ms ease;
    cursor: pointer;
  }

  .btn-primary:hover {
    background: #1a2042;
  }

  .btn-primary svg {
    width: 13px;
    height: 13px;
    stroke: currentColor;
    display: block;
    flex: 0 0 auto;
  }

  .btn-secondary {
    background: rgba(255, 255, 255, 0.72);
    color: var(--glyph);
    min-height: 30px;
    padding: 6px 9px;
    border: 1px solid var(--glyph);
    border-radius: 2px;
    font-family: "JetBrains Mono", monospace;
    text-transform: uppercase;
    letter-spacing: 0.12em;
    font-size: 9px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    text-decoration: none;
    transition: background 80ms ease, color 80ms ease;
    cursor: pointer;
  }

  .btn-secondary:hover {
    background: var(--lattice);
  }

  .btn-secondary:disabled {
    opacity: 0.58;
    cursor: wait;
  }

  .btn-secondary svg {
    width: 13px;
    height: 13px;
    stroke: currentColor;
    display: block;
    flex: 0 0 auto;
  }

  .btn-compact {
    padding: 7px 10px;
    font-size: 10px;
  }

  main {
    flex: 1;
    width: 100%;
    max-width: 1100px;
    margin: 0 auto;
    padding: 36px 24px 64px;
  }

  .label-row,
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 24px;
  }

  .label-aux {
    color: var(--stone);
    font-size: 10px;
  }

  .dashboard-title {
    margin: 0;
    font-size: clamp(3.6rem, 12vw, 8rem);
  }

  .section-title {
    margin: 0;
    font-family: "Archivo Black", "Helvetica Neue", Arial, sans-serif;
    font-weight: 900;
    letter-spacing: -0.015em;
    line-height: 1;
    color: var(--glyph);
    font-size: clamp(1.65rem, 3.4vw, 2.55rem);
    text-shadow: none;
  }

  .section-title-row {
    display: flex;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
  }

  .hero-meta {
    margin-top: 28px;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: end;
    gap: 24px;
  }

  .hero-meta p {
    max-width: 720px;
    margin: 0;
    font-size: 16px;
    line-height: 1.6;
    font-weight: 500;
  }

  .hero-meta p span {
    color: var(--stone);
  }

  .hero-meta code,
  .empty code {
    font-size: 13px;
    background: var(--lattice);
    padding: 1px 6px;
    border-radius: 2px;
  }

  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    min-height: 36px;
    padding: 9px 14px;
    border: 1px solid var(--glyph);
    border-radius: 2px;
    background: var(--paper);
    font-family: "JetBrains Mono", monospace;
    font-size: 10.5px;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: var(--glyph);
    white-space: nowrap;
  }

  .status-dot {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 1px;
    background: var(--spark);
    animation: pulse 1.4s ease-in-out infinite;
  }

  .status-pill[data-state="ready"] .status-dot {
    background: var(--sovereign);
    animation: none;
  }

  .status-pill[data-state="error"] .status-dot {
    background: var(--spark);
    animation: none;
  }

  @keyframes pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.3; }
  }

  @media (prefers-reduced-motion: reduce) {
    .status-dot { animation: none; }
  }

  .summary {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 16px;
    margin: 0 0 46px;
  }

  .metric {
    min-height: 128px;
    padding: 18px;
    display: grid;
    align-content: space-between;
    gap: 18px;
  }

  .metric-top {
    display: flex;
    align-items: flex-end;
    justify-content: space-between;
    gap: 12px;
  }

  .metric-top .mono-up {
    color: var(--stone);
    font-size: 10px;
    text-align: right;
  }

  .step-no {
    font-family: "Archivo Black", sans-serif;
    font-size: 36px;
    line-height: 1;
    color: var(--spark);
  }

  .metric-value {
    min-width: 0;
    font-family: "Archivo Black", "Helvetica Neue", Arial, sans-serif;
    font-size: clamp(1.25rem, 2.2vw, 1.8rem);
    line-height: 1;
    color: var(--glyph);
    overflow-wrap: anywhere;
  }

  .metric-label {
    font-size: 14px;
    line-height: 1.5;
    color: var(--glyph);
  }

  .dashboard-section {
    margin-top: 48px;
  }

  .dashboard-section-first {
    margin-top: 0;
  }

  .is-chart-focus #ca-bg,
  .is-chart-focus footer {
    display: none;
  }

  .is-chart-focus .top-bar {
    position: static;
  }

  .is-chart-focus main {
    max-width: none;
    min-height: calc(100vh - 49px);
    padding: clamp(18px, 4vw, 52px);
    display: grid;
    place-items: center;
  }

  .overview-stack {
    display: grid;
  }

  .chart-summary-link {
    min-height: 72px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 18px;
    padding: 4px 0 22px;
    border-bottom: 1px solid rgba(11, 15, 34, 0.18);
    color: var(--glyph);
    text-decoration: none;
  }

  .chart-summary-link:hover .chart-summary-label {
    color: var(--sovereign);
  }

  .chart-summary-link:focus-visible {
    outline: 2px solid var(--spark);
    outline-offset: 5px;
  }

  .chart-summary-label {
    min-width: 0;
    font-family: "Archivo Black", "Helvetica Neue", Arial, sans-serif;
    font-size: clamp(1.55rem, 3.4vw, 2.35rem);
    font-weight: 900;
    line-height: 1;
    overflow-wrap: anywhere;
  }

  .chart-summary-arrow {
    flex: 0 0 auto;
    width: 34px;
    height: 34px;
    border: 1px solid rgba(11, 15, 34, 0.24);
    border-radius: 50%;
    display: inline-grid;
    place-items: center;
    color: var(--stone);
  }

  .chart-summary-arrow svg {
    width: 17px;
    height: 17px;
    display: block;
  }

  .chart-summary-link:hover .chart-summary-arrow {
    color: var(--glyph);
    border-color: var(--glyph);
    background: var(--lattice);
  }

  .charts-section {
    display: none;
  }

  .is-chart-focus .linked-section,
  .is-chart-focus .accounts-section,
  .is-charts-index .linked-section,
  .is-charts-index .accounts-section,
  .is-account-focus .linked-section {
    display: none;
  }

  .is-chart-focus .charts-section,
  .is-charts-index .charts-section {
    display: block;
    margin-top: 0;
  }

  .is-chart-focus .charts-section {
    width: 100%;
  }

  .is-chart-focus .charts-section > .section-head {
    display: none;
  }

  .chart-back-link {
    display: none;
  }

  .is-chart-focus .chart-back-link {
    width: min(1280px, 100%);
    margin: 0 auto 10px;
    display: inline-flex;
    align-items: center;
    color: var(--stone);
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.14em;
    line-height: 1;
    text-decoration: none;
    text-transform: uppercase;
  }

  .is-chart-focus .chart-back-link:hover {
    color: var(--glyph);
  }

  .is-chart-focus .chart-back-link:focus-visible {
    outline: 2px solid var(--spark);
    outline-offset: 5px;
  }

  .is-chart-focus .charts-grid {
    grid-template-columns: 1fr;
    width: min(1280px, 100%);
    margin: 0 auto;
  }

  .is-chart-focus .chart-card {
    min-height: 0;
  }

  .is-chart-focus .chart-svg {
    max-height: 480px;
  }

  .charts-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 18px;
  }

  .chart-list {
    overflow: hidden;
  }

  .chart-list-row {
    min-height: 82px;
    padding: 18px;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 18px;
    color: var(--glyph);
    text-decoration: none;
    border-top: 1px solid rgba(11, 15, 34, 0.1);
  }

  .chart-list-row:first-child {
    border-top: 0;
  }

  .chart-list-row:hover {
    background: rgba(251, 244, 236, 0.72);
  }

  .chart-list-row:focus-visible {
    outline: 2px solid var(--spark);
    outline-offset: -4px;
  }

  .chart-list-main {
    min-width: 0;
    display: grid;
    gap: 7px;
  }

  .chart-list-title {
    min-width: 0;
    font-size: 18px;
    font-weight: 800;
    line-height: 1.2;
    overflow-wrap: anywhere;
  }

  .chart-list-description {
    min-width: 0;
    color: var(--stone);
    font-size: 13px;
    line-height: 1.45;
    overflow-wrap: anywhere;
  }

  .chart-list-meta {
    color: var(--stone);
    font-size: 9.5px;
    white-space: nowrap;
  }

  .chart-list-arrow {
    width: 30px;
    height: 30px;
    border: 1px solid rgba(11, 15, 34, 0.18);
    border-radius: 50%;
    display: inline-grid;
    place-items: center;
    color: var(--stone);
  }

  .chart-list-arrow svg {
    width: 15px;
    height: 15px;
    display: block;
  }

  .chart-list-row:hover .chart-list-arrow {
    color: var(--glyph);
    border-color: var(--glyph);
    background: var(--paper);
  }

  .chart-card {
    min-width: 0;
    min-height: 260px;
    padding: 18px;
    display: grid;
    align-content: start;
    gap: 14px;
    background: rgba(255, 255, 255, 0.96);
    container-type: inline-size;
  }

  .chart-card:focus-visible {
    outline: 2px solid var(--spark);
    outline-offset: 3px;
  }

  .chart-card.is-expanded {
    grid-column: 1 / -1;
  }

  .chart-head {
    min-width: 0;
    display: flex;
    align-items: start;
    justify-content: space-between;
    gap: 14px;
  }

  .chart-title {
    margin: 0;
    color: var(--glyph);
    font-family: "Inter", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif;
    font-size: 18px;
    font-weight: 800;
    line-height: 1.2;
    overflow-wrap: anywhere;
  }

  .chart-meta {
    margin-top: 8px;
    color: var(--stone);
    font-size: 9.5px;
  }

  .chart-status {
    flex: 0 0 auto;
    padding: 5px 7px;
    border: 1px solid rgba(11, 15, 34, 0.22);
    border-radius: 2px;
    color: var(--stone);
    font-size: 9px;
    line-height: 1;
  }

  .chart-status[data-state="ready"] {
    border-color: rgba(15, 122, 67, 0.35);
    color: var(--gain);
    background: rgba(15, 122, 67, 0.06);
  }

  .chart-status[data-state="error"] {
    border-color: rgba(200, 52, 27, 0.35);
    color: var(--loss);
    background: rgba(200, 52, 27, 0.06);
  }

  .chart-visual {
    min-width: 0;
    position: relative;
    display: grid;
    gap: 10px;
  }

  .chart-svg {
    width: 100%;
    height: auto;
    display: block;
    overflow: visible;
  }

  .chart-grid-line {
    stroke: rgba(11, 15, 34, 0.1);
    stroke-width: 1;
  }

  .chart-axis-label {
    fill: var(--stone);
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 11px;
    letter-spacing: 0;
  }

  .chart-axis-label-end {
    text-anchor: end;
  }

  .chart-line {
    filter: drop-shadow(0 1px 0 rgba(11, 15, 34, 0.08));
  }

  .chart-bar {
    opacity: 0.9;
  }

  .chart-point-marker {
    opacity: 0.72;
    stroke: var(--paper);
    stroke-width: 1.5;
  }

  .chart-hit-area {
    cursor: crosshair;
    pointer-events: all;
  }

  .chart-hit-area:focus {
    outline: none;
  }

  .chart-hit-area.is-hovered {
    stroke: var(--glyph);
    stroke-width: 1.5;
    stroke-opacity: 0.28;
  }

  .chart-tooltip {
    position: absolute;
    z-index: 4;
    min-width: 128px;
    max-width: 240px;
    padding: 9px 10px;
    border: 1px solid var(--glyph);
    border-radius: 2px;
    background: rgba(11, 15, 34, 0.95);
    color: #fff;
    box-shadow: 3px 3px 0 rgba(224, 74, 20, 0.22);
    pointer-events: none;
  }

  .chart-tooltip-label {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 7px;
    color: rgba(255, 255, 255, 0.84);
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 9px;
    font-weight: 700;
    letter-spacing: 0.12em;
    line-height: 1.25;
    text-transform: uppercase;
  }

  .chart-tooltip-label span:last-child {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .chart-tooltip-swatch {
    flex: 0 0 auto;
    width: 8px;
    height: 8px;
    border-radius: 1px;
    box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.36);
  }

  .chart-tooltip-value {
    margin-top: 7px;
    color: #fff;
    font-family: "Archivo Black", "Helvetica Neue", Arial, sans-serif;
    font-size: 18px;
    line-height: 1;
  }

  .chart-tooltip-date {
    margin-top: 6px;
    color: var(--bloom);
    font-size: 8.5px;
  }

  .chart-legend {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px 14px;
  }

  .chart-legend-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--stone);
    font-size: 9.5px;
  }

  .chart-swatch {
    width: 9px;
    height: 9px;
    border-radius: 1px;
    box-shadow: 0 0 0 1px rgba(11, 15, 34, 0.16);
  }

  .chart-number,
  .chart-delta {
    min-height: 150px;
    display: grid;
    align-content: center;
    gap: 12px;
  }

  .chart-number-value {
    color: var(--glyph);
    font-family: "Archivo Black", "Helvetica Neue", Arial, sans-serif;
    font-size: 54px;
    line-height: 0.95;
    overflow-wrap: normal;
    white-space: nowrap;
  }

  .chart-number-label {
    color: var(--stone);
    font-size: 10px;
  }

  .chart-change {
    width: fit-content;
    max-width: 100%;
    padding: 8px 10px;
    border: 1px solid rgba(11, 15, 34, 0.16);
    border-radius: 2px;
    color: var(--stone);
    background: rgba(20, 42, 92, 0.045);
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 12px;
    font-weight: 700;
    overflow-wrap: anywhere;
  }

  .chart-change[data-direction="up"] {
    color: var(--gain);
    background: rgba(15, 122, 67, 0.07);
    border-color: rgba(15, 122, 67, 0.25);
  }

  .chart-change[data-direction="down"] {
    color: var(--loss);
    background: rgba(200, 52, 27, 0.07);
    border-color: rgba(200, 52, 27, 0.25);
  }

  .chart-description {
    margin: 0;
    color: var(--stone);
    font-size: 13px;
    line-height: 1.5;
  }

  .chart-error,
  .chart-empty {
    min-height: 160px;
    display: grid;
    place-items: center;
    color: var(--loss);
    background: rgba(200, 52, 27, 0.055);
    border: 1px solid rgba(200, 52, 27, 0.2);
    border-radius: 2px;
    padding: 18px;
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 12px;
    line-height: 1.5;
    overflow-wrap: anywhere;
    text-align: center;
  }

  .chart-empty {
    color: var(--stone);
    background: rgba(20, 42, 92, 0.045);
    border-color: rgba(11, 15, 34, 0.12);
  }

  @container (max-width: 520px) {
    .chart-number-value {
      font-size: 42px;
    }
  }

  @container (max-width: 420px) {
    .chart-number-value {
      font-size: 34px;
    }
  }

  .provider-list {
    display: grid;
    gap: 34px;
  }

  .provider-group {
    display: grid;
    gap: 14px;
  }

  .provider-toggle {
    width: 100%;
    min-height: 48px;
    padding: 0 0 12px;
    border: 0;
    border-bottom: 1px solid rgba(11, 15, 34, 0.12);
    background: transparent;
    color: var(--glyph);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 18px;
    text-align: left;
    cursor: pointer;
  }

  .provider-toggle:hover {
    border-bottom-color: rgba(11, 15, 34, 0.3);
  }

  .provider-toggle:hover .provider-title {
    color: var(--sovereign);
  }

  .provider-title-wrap {
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }

  .provider-title {
    min-width: 0;
    font-family: "Inter", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif;
    font-size: clamp(1.2rem, 2.1vw, 1.55rem);
    font-weight: 800;
    line-height: 1.15;
    overflow-wrap: anywhere;
  }

  .provider-meta {
    color: var(--stone);
    font-size: 10px;
  }

  .provider-chevron {
    flex: 0 0 auto;
    width: 28px;
    height: 28px;
    border: 1px solid rgba(11, 15, 34, 0.18);
    border-radius: 50%;
    display: inline-grid;
    place-items: center;
    color: var(--stone);
    transition: transform 160ms ease, color 120ms ease, border-color 120ms ease, background 120ms ease;
  }

  .provider-chevron svg {
    width: 14px;
    height: 14px;
    display: block;
  }

  .provider-toggle:hover .provider-chevron {
    color: var(--glyph);
    border-color: var(--glyph);
    background: var(--lattice);
  }

  .provider-toggle[aria-expanded="false"] .provider-chevron {
    transform: rotate(-90deg);
  }

  .provider-group.is-collapsed {
    gap: 0;
  }

  .account-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 18px;
  }

  .account {
    padding: 18px;
    display: grid;
    grid-template-rows: auto auto;
    gap: 16px;
    color: var(--glyph);
    text-align: left;
    cursor: pointer;
  }

  .account:hover {
    background: rgba(251, 244, 236, 0.72);
  }

  .account:focus-visible {
    outline: 2px solid var(--spark);
    outline-offset: 3px;
  }

  .account:disabled {
    cursor: default;
  }

  .account-head {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: start;
    gap: 14px;
  }

  .account-name {
    margin: 0;
    font-family: "Inter", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif;
    font-size: clamp(1.02rem, 1.7vw, 1.2rem);
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: 0;
    color: var(--glyph);
    overflow-wrap: anywhere;
    text-shadow: none;
  }

  .account-meta {
    margin-top: 10px;
    color: var(--stone);
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 11px;
    line-height: 1.45;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    overflow-wrap: anywhere;
  }

  .account-type {
    max-width: 220px;
    padding: 5px 9px;
    border: 1px solid rgba(11, 15, 34, 0.22);
    border-radius: 2px;
    background: var(--lattice);
    color: var(--glyph);
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .balance-row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 16px;
    padding: 14px 16px;
    border-radius: 4px;
    background: rgba(20, 42, 92, 0.055);
  }

  .balance {
    min-width: 0;
  }

  .balance-label {
    display: block;
    color: var(--stone);
    font-size: 10px;
    margin-bottom: 6px;
  }

  .balance-muted .balance-label {
    color: rgba(117, 126, 150, 0.8);
  }

  .balance-value {
    display: block;
    color: var(--glyph);
    font-family: "Archivo Black", "Helvetica Neue", Arial, sans-serif;
    font-size: clamp(1.15rem, 2vw, 1.45rem);
    line-height: 1.05;
    overflow-wrap: anywhere;
  }

  .balance-muted .balance-value {
    font-family: "Inter", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif;
    font-weight: 600;
    font-size: clamp(1rem, 1.7vw, 1.2rem);
    color: var(--stone);
  }

  .transactions-view {
    display: grid;
    gap: 18px;
  }

  .transaction-toolbar {
    display: flex;
    align-items: center;
    gap: 16px;
  }

  .transaction-title {
    margin: 0;
    min-width: 0;
    font-family: "Archivo Black", "Helvetica Neue", Arial, sans-serif;
    font-weight: 900;
    letter-spacing: -0.015em;
    font-size: clamp(1.5rem, 3vw, 2.2rem);
    line-height: 1;
    overflow-wrap: anywhere;
  }

  .transaction-subhead {
    display: flex;
    justify-content: flex-end;
    margin-bottom: 10px;
  }

  .transaction-subhead .label-aux {
    color: var(--stone);
    font-size: 10px;
  }

  .transaction-loading {
    min-height: 120px;
    display: grid;
    place-items: center;
    color: var(--stone);
    font-size: 10px;
  }

  .transaction-table-wrap {
    min-width: 0;
  }

  .transaction-table-scroll {
    overflow-x: auto;
  }

  .transaction-table {
    width: 100%;
    min-width: 0;
    table-layout: fixed;
    border-collapse: collapse;
    background: var(--paper);
  }

  .transaction-col-date {
    width: 116px;
  }

  .transaction-col-category {
    width: 188px;
  }

  .transaction-col-status {
    width: 96px;
  }

  .transaction-col-amount {
    width: 124px;
  }

  .transaction-table th,
  .transaction-table td {
    padding: 13px 16px;
    vertical-align: middle;
  }

  .transaction-table thead th {
    position: sticky;
    top: 0;
    z-index: 1;
    background: var(--glyph);
    color: var(--bloom);
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.16em;
    text-align: left;
    text-transform: uppercase;
  }

  .transaction-table tbody td {
    font-size: 14px;
    line-height: 1.45;
    border-top: 1px solid rgba(11, 15, 34, 0.1);
  }

  .transaction-table tbody tr:first-child td {
    border-top: 0;
  }

  .transaction-table tbody tr:nth-child(even) {
    background: rgba(251, 244, 236, 0.45);
  }

  .transaction-table tbody tr:hover {
    background: var(--lattice);
  }

  .transaction-table-wrap[aria-busy="true"] .transaction-table tbody tr:hover {
    background: transparent;
  }

  .transaction-skeleton-row td {
    height: 56px;
  }

  .transaction-skeleton-bar {
    position: relative;
    display: block;
    height: 12px;
    max-width: 100%;
    overflow: hidden;
    border-radius: 2px;
    background: rgba(124, 137, 165, 0.18);
  }

  .transaction-skeleton-bar::after {
    content: "";
    position: absolute;
    inset: 0;
    transform: translateX(-100%);
    background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.65), transparent);
    animation: skeleton-sheen 1.2s ease-in-out infinite;
  }

  .transaction-skeleton-row:nth-child(even) .transaction-skeleton-bar {
    opacity: 0.72;
  }

  @keyframes skeleton-sheen {
    100% {
      transform: translateX(100%);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .transaction-skeleton-bar::after {
      animation: none;
    }
  }

  .transaction-date {
    color: var(--stone);
    font-size: 12px;
    letter-spacing: 0.02em;
    white-space: nowrap;
  }

  .transaction-desc {
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .transaction-category {
    color: var(--stone);
    font-size: 12px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .transaction-status {
    color: var(--stone);
    font-size: 9.5px;
    white-space: nowrap;
  }

  .transaction-table .is-number {
    text-align: right;
    white-space: nowrap;
  }

  .transaction-amount {
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.01em;
  }

  .transaction-amount.is-positive {
    color: var(--gain);
  }

  .transaction-amount.is-negative {
    color: var(--loss);
  }

  .transaction-empty {
    padding: 24px;
    color: var(--stone);
    font-size: 14px;
    text-align: center;
  }

  .empty {
    min-height: 220px;
    display: grid;
    place-items: center;
    padding: 28px;
    text-align: center;
  }

  .empty strong {
    display: block;
    margin-bottom: 10px;
    font-family: "Archivo Black", "Helvetica Neue", Arial, sans-serif;
    font-size: 28px;
    line-height: 0.95;
    text-shadow: none;
  }

  .empty span {
    display: block;
    color: var(--stone);
    font-size: 15px;
    line-height: 1.55;
  }

  .empty code {
    display: inline-block;
    margin-top: 14px;
    color: var(--spark);
  }

  .error-box {
    margin-top: 22px;
    background: var(--glyph);
    border: 1.5px solid var(--glyph);
    border-radius: 2px;
    box-shadow: 4px 4px 0 var(--sovereign);
    padding: 16px 18px;
    color: var(--bloom);
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 12.5px;
    line-height: 1.6;
    overflow-wrap: anywhere;
  }

  footer {
    border-top: 1px solid var(--glyph);
  }

  .footer-inner {
    max-width: 1100px;
    margin: 0 auto;
    padding: 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    color: var(--stone);
    font-size: 10px;
  }

  [hidden] {
    display: none !important;
  }

  @media (max-width: 880px) {
    .summary,
    .account-grid,
    .charts-grid {
      grid-template-columns: 1fr;
    }

    .hero-meta {
      grid-template-columns: 1fr;
      align-items: start;
    }
  }

  @media (max-width: 640px) {
    .top-bar-inner {
      align-items: flex-start;
      flex-direction: column;
    }

    .btn-gh,
    .btn-secondary,
    .btn-primary {
      width: 100%;
      justify-content: center;
    }

    .nav-actions {
      width: 100%;
      display: grid;
      grid-template-columns: 1fr;
    }

    main {
      padding: 30px 18px 50px;
    }

    .label-row,
    .section-head {
      align-items: flex-start;
      flex-direction: column;
      gap: 8px;
    }

    .dashboard-title {
      font-size: clamp(3rem, 18vw, 5rem);
    }

    .metric {
      min-height: 112px;
    }

    .account-head,
    .balance-row,
    .chart-list-row {
      grid-template-columns: 1fr;
    }

    .chart-list-meta {
      white-space: normal;
    }

    .chart-list-arrow {
      display: none;
    }

    .transaction-toolbar {
      grid-template-columns: 1fr;
      align-items: start;
    }

    .transaction-col-date {
      width: 96px;
    }

    .transaction-col-category {
      width: 132px;
    }

    .transaction-col-status {
      width: 82px;
    }

    .transaction-col-amount {
      width: 102px;
    }

    .transaction-table th,
    .transaction-table td {
      padding: 12px 10px;
    }

    .provider-toggle {
      align-items: flex-start;
      padding-bottom: 12px;
    }

    .provider-title-wrap {
      display: grid;
      gap: 6px;
    }

    .account-type {
      max-width: 100%;
      justify-self: start;
    }
  }
`;

const BRAND_SVG = `
  <svg viewBox="0 0 36 36" width="28" height="28" aria-hidden="true">
    <g fill="#F0CFAB">
      <rect x="0" y="0" width="8" height="8" rx="1"/><rect x="9" y="0" width="8" height="8" rx="1"/>
      <rect x="27" y="0" width="8" height="8" rx="1"/><rect x="18" y="9" width="8" height="8" rx="1"/>
      <rect x="0" y="18" width="8" height="8" rx="1"/><rect x="18" y="18" width="8" height="8" rx="1"/>
      <rect x="27" y="18" width="8" height="8" rx="1"/><rect x="9" y="27" width="8" height="8" rx="1"/>
      <rect x="18" y="27" width="8" height="8" rx="1"/>
    </g>
    <g fill="#E04A14">
      <rect x="18" y="0" width="8" height="8" rx="1"/><rect x="9" y="9" width="8" height="8" rx="1"/>
      <rect x="9" y="18" width="8" height="8" rx="1"/><rect x="0" y="27" width="8" height="8" rx="1"/>
      <rect x="27" y="27" width="8" height="8" rx="1"/>
    </g>
  </svg>
`;

const CA_BG_SCRIPT = `
  (function () {
    const canvas = document.getElementById("ca-bg");
    if (!canvas) return;
    const ctx = canvas.getContext("2d", { alpha: true });
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    const CELL_SIZE = 44, CELL_GAP = 4, STEP_MS = 1200;
    const EASE_IN = 0.032, EASE_OUT = 0.020, MAX_ALPHA = 0.72;
    const CELL_RGB = [195, 210, 240];
    let cols = 0, rows = 0;
    let grid = new Uint8Array(0), alpha = new Float32Array(0), target = new Float32Array(0);
    let generation = 0, lastStep = 0;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    function resize() {
      const w = window.innerWidth, h = window.innerHeight;
      canvas.width = Math.floor(w * dpr); canvas.height = Math.floor(h * dpr);
      canvas.style.width = w + "px"; canvas.style.height = h + "px";
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const pitch = CELL_SIZE + CELL_GAP;
      cols = Math.ceil(w / pitch) + 1; rows = Math.ceil(h / pitch) + 1;
      const n = cols * rows;
      grid = new Uint8Array(n); alpha = new Float32Array(n); target = new Float32Array(n);
      for (let i = 0; i < n; i++) if (Math.random() < 0.22) grid[i] = 1;
      for (let i = 0; i < n; i++) target[i] = grid[i] ? MAX_ALPHA : 0;
    }
    function idx(x, y) { return ((y + rows) % rows) * cols + ((x + cols) % cols); }
    function step() {
      const next = new Uint8Array(grid.length);
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          n += grid[idx(x + dx, y + dy)];
        }
        const here = grid[idx(x, y)];
        if (here && (n === 2 || n === 3)) next[idx(x, y)] = 1;
        else if (!here && n === 3) next[idx(x, y)] = 1;
      }
      grid = next; generation++;
      if (generation % 80 === 0) for (let i = 0; i < grid.length; i++) if (Math.random() < 0.05) grid[i] = 1;
      if (generation % 320 === 0) for (let i = 0; i < grid.length; i++) if (Math.random() < 0.24) grid[i] = 1;
      for (let i = 0; i < grid.length; i++) target[i] = grid[i] ? MAX_ALPHA : 0;
    }
    function draw() {
      const w = canvas.width / dpr, h = canvas.height / dpr;
      ctx.clearRect(0, 0, w, h);
      const pitch = CELL_SIZE + CELL_GAP;
      for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
        const a = alpha[y * cols + x];
        if (a <= 0.003) continue;
        ctx.fillStyle = "rgba(" + CELL_RGB[0] + "," + CELL_RGB[1] + "," + CELL_RGB[2] + "," + a + ")";
        ctx.fillRect(x * pitch, y * pitch, CELL_SIZE, CELL_SIZE);
      }
    }
    function frame(now) {
      if (!lastStep) lastStep = now;
      if (now - lastStep >= STEP_MS) { step(); lastStep = now; }
      let dirty = false;
      for (let i = 0; i < alpha.length; i++) {
        const t = target[i], a = alpha[i];
        if (a !== t) {
          const ease = t > a ? EASE_IN : EASE_OUT;
          const nxt = a + (t - a) * ease;
          alpha[i] = Math.abs(nxt - t) < 0.002 ? t : nxt;
          dirty = true;
        }
      }
      if (dirty) draw();
      requestAnimationFrame(frame);
    }
    resize();
    let raf = 0;
    window.addEventListener("resize", () => { if (raf) cancelAnimationFrame(raf); raf = requestAnimationFrame(resize); });
    if (reducedMotion) { for (let i = 0; i < alpha.length; i++) alpha[i] = target[i]; draw(); }
    else { for (let i = 0; i < alpha.length; i++) alpha[i] = 0; requestAnimationFrame(frame); }
  })();
`;
