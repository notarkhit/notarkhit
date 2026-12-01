#!/usr/bin/env node
/**
 * Self-hosted profile README stats generator.
 * Fetches commit/contribution, language, and repo stats via the GitHub
 * GraphQL API and renders an SVG card.
 *
 * Required env:
 *   GH_TOKEN   - token with read access (repo, read:user) — GITHUB_TOKEN works for public data
 *   GH_LOGIN   - your GitHub username (defaults to repo owner in Actions)
 */

import fs from "node:fs/promises";

const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
const LOGIN = process.env.GH_LOGIN || process.env.GITHUB_REPOSITORY_OWNER;

if (!TOKEN || !LOGIN) {
  console.error("Missing GH_TOKEN or GH_LOGIN/GITHUB_REPOSITORY_OWNER");
  process.exit(1);
}

const GQL_ENDPOINT = "https://api.github.com/graphql";

async function gql(query, variables = {}) {
  const res = await fetch(GQL_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors) {
    console.error(JSON.stringify(json.errors, null, 2));
    throw new Error("GraphQL request failed");
  }
  return json.data;
}

/* ---------------------------------------------------------------------- */
/* Data fetching                                                          */
/* ---------------------------------------------------------------------- */

async function fetchProfile() {
  const query = `
    query($login: String!) {
      user(login: $login) {
        name
        login
        createdAt
        followers { totalCount }
        following { totalCount }
        contributionsCollection {
          totalCommitContributions
          totalPullRequestContributions
          totalIssueContributions
          totalRepositoryContributions
          totalPullRequestReviewContributions
          contributionCalendar {
            totalContributions
            weeks {
              contributionDays {
                date
                contributionCount
                color
              }
            }
          }
        }
        repositories(first: 100, ownerAffiliations: OWNER, isFork: false, privacy: PUBLIC) {
          totalCount
          nodes {
            name
            stargazerCount
            forkCount
            primaryLanguage { name color }
            languages(first: 10, orderBy: {field: SIZE, direction: DESC}) {
              edges {
                size
                node { name color }
              }
            }
          }
        }
      }
    }
  `;
  const data = await gql(query, { login: LOGIN });
  return data.user;
}

async function fetchYearlyContributions(login, createdAt) {
  const startYear = new Date(createdAt).getUTCFullYear();
  const endYear = new Date().getUTCFullYear();
  const years = [];
  for (let y = startYear; y <= endYear; y++) {
    years.push(y);
  }

  const fields = years
    .map(
      (y) => `
      y${y}: contributionsCollection(from: "${y}-01-01T00:00:00Z", to: "${y}-12-31T23:59:59Z") {
        contributionCalendar { totalContributions }
      }`
    )
    .join("\n");

  const query = `
    query($login: String!) {
      user(login: $login) {
        ${fields}
      }
    }
  `;

  const data = await gql(query, { login });
  return years.map((y) => ({
    year: y,
    count: data.user[`y${y}`]?.contributionCalendar?.totalContributions ?? 0,
  }));
}

/* ---------------------------------------------------------------------- */
/* Derived stats                                                          */
/* ---------------------------------------------------------------------- */

function computeStreaks(weeks) {
  const days = weeks.flatMap((w) => w.contributionDays);
  let longest = 0;
  let current = 0;
  let running = 0;
  const today = new Date().toISOString().slice(0, 10);

  for (const day of days) {
    if (day.contributionCount > 0) {
      running += 1;
      longest = Math.max(longest, running);
    } else {
      running = 0;
    }
  }

  for (let i = days.length - 1; i >= 0; i--) {
    const day = days[i];
    if (day.date > today) continue;
    if (day.contributionCount > 0) {
      current += 1;
    } else if (day.date === today) {
      continue;
    } else {
      break;
    }
  }

  return { longest, current };
}

function computeLanguages(repos) {
  const totals = new Map();
  for (const repo of repos) {
    for (const edge of repo.languages.edges) {
      const name = edge.node.name;
      const prev = totals.get(name) || { size: 0, color: edge.node.color };
      prev.size += edge.size;
      totals.set(name, prev);
    }
  }
  const sum = [...totals.values()].reduce((a, b) => a + b.size, 0) || 1;
  return [...totals.entries()]
    .map(([name, { size, color }]) => ({
      name,
      color: color || "#8b949e",
      pct: (size / sum) * 100,
    }))
    .sort((a, b) => b.pct - a.pct)
    .slice(0, 6);
}

function computeRepoStats(repos) {
  const stars = repos.reduce((a, r) => a + r.stargazerCount, 0);
  const forks = repos.reduce((a, r) => a + r.forkCount, 0);
  const top = [...repos].sort((a, b) => b.stargazerCount - a.stargazerCount).slice(0, 5);
  return { stars, forks, top, count: repos.length };
}

function accountAgeYears(createdAt) {
  const ms = Date.now() - new Date(createdAt).getTime();
  return Math.floor(ms / (365.25 * 24 * 60 * 60 * 1000));
}

/* ---------------------------------------------------------------------- */
/* SVG rendering — transparent background, dual-mode static palette       */
/* ---------------------------------------------------------------------- */

const THEME = {
  canvasSubtle: "rgba(139, 148, 158, 0.18)", // subtle track on light & dark
  border: "rgba(139, 148, 158, 0.35)",       // subtle divider on light & dark
  fg: "#737b84",                             // fg.default (legible on light & dark)
  fgMuted: "#7d8590",                        // fg.muted
  fgSubtle: "#6e7681",                       // fg.subtle
  blue: "#2f81f7",                           // accent.fg
  green: "#2ea043",                          // success.fg
  yellow: "#bf8700",                         // attention.fg
  orange: "#db6d28",                         // severe.fg
  red: "#f85149",                            // danger.fg
  purple: "#a371f7",                         // done.fg
  pink: "#db61a2",                           // sponsors.fg
};

// Contribution-square scale using neutral/green opacity so contrast scales on both light & dark
const HEATMAP_SCALE = [
  "rgba(139, 148, 158, 0.18)",
  "rgba(46, 160, 67, 0.30)",
  "rgba(46, 160, 67, 0.52)",
  "rgba(46, 160, 67, 0.76)",
  "#2ea043",
];

function escapeXml(s) {
  return String(s).replace(/[<>&"']/g, (c) => ({
    "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;",
  }[c]));
}

function heatmapLevel(count) {
  if (count <= 0) return 0;
  if (count <= 2) return 1;
  if (count <= 5) return 2;
  if (count <= 9) return 3;
  return 4;
}

function renderHeatmap(weeks, x, y) {
  const cell = 10;
  const gap = 3;
  const recentWeeks = weeks.slice(-52);

  const squares = recentWeeks
    .map((week, wi) => {
      return week.contributionDays
        .map((day, di) => {
          const level = heatmapLevel(day.contributionCount);
          const cx = x + wi * (cell + gap);
          const cy = y + di * (cell + gap);
          return `<rect x="${cx}" y="${cy}" width="${cell}" height="${cell}" rx="2" fill="${HEATMAP_SCALE[level]}"><title>${day.date}: ${day.contributionCount}</title></rect>`;
        })
        .join("");
    })
    .join("");

  const legendX = x + recentWeeks.length * (cell + gap) - 90;
  const legendY = y + 7 * (cell + gap) + 14;
  const legend = HEATMAP_SCALE
    .map((c, i) => `<rect x="${legendX + i * 14}" y="${legendY - 9}" width="10" height="10" rx="2" fill="${c}"/>`)
    .join("");

  return `
    <text x="${x}" y="${y - 10}" fill="${THEME.fgMuted}" font-size="13" font-weight="600" font-family="'Segoe UI', sans-serif" letter-spacing="1">CONTRIBUTION ACTIVITY (52 WEEKS)</text>
    ${squares}
    <text x="${legendX - 30}" y="${legendY}" fill="${THEME.fgSubtle}" font-size="10" font-family="'Segoe UI', sans-serif">less</text>
    ${legend}
    <text x="${legendX + HEATMAP_SCALE.length * 14 + 4}" y="${legendY}" fill="${THEME.fgSubtle}" font-size="10" font-family="'Segoe UI', sans-serif">more</text>
  `;
}

function niceUpperBound(max) {
  if (max <= 0) return 10;
  const pow = Math.pow(10, Math.floor(Math.log10(max)));
  const step = pow / 2;
  return Math.ceil(max / step) * step;
}

function renderYearlyContributions(yearly, x, y, width) {
  if (!yearly || yearly.length === 0) return "";

  const padLeft = 44;
  const padRight = 24;
  const plotX = x + padLeft;
  const plotW = width - padLeft - padRight;
  const plotH = 110;

  const rawMax = Math.max(...yearly.map((d) => d.count), 0);
  const yMax = niceUpperBound(rawMax);

  const gridLines = [0, 0.5, 1]
    .map((t) => {
      const gy = y + plotH - t * plotH;
      const label = Math.round(t * yMax);
      const dash = t === 0 ? "" : ' stroke-dasharray="3 3"';
      return `
        <line x1="${plotX}" y1="${gy.toFixed(1)}" x2="${plotX + plotW}" y2="${gy.toFixed(1)}" stroke="${THEME.border}" stroke-width="1"${dash}/>
        <text x="${plotX - 8}" y="${(gy + 3).toFixed(1)}" fill="${THEME.fgSubtle}" font-size="10" text-anchor="end" font-family="'Segoe UI', sans-serif">${label}</text>
      `;
    })
    .join("");

  const points = yearly.map((d, i) => {
    const px = yearly.length === 1
      ? plotX + plotW / 2
      : plotX + (i / (yearly.length - 1)) * plotW;
    const py = y + plotH - (d.count / yMax) * plotH;
    return { ...d, px, py };
  });

  const linePoints = points.map((p) => `${p.px.toFixed(1)},${p.py.toFixed(1)}`).join(" ");
  const areaPoints = points.length > 1
    ? `${points[0].px.toFixed(1)},${(y + plotH).toFixed(1)} ${linePoints} ${points[points.length - 1].px.toFixed(1)},${(y + plotH).toFixed(1)}`
    : "";

  const markers = points
    .map(
      (p) => `
        <circle cx="${p.px.toFixed(1)}" cy="${p.py.toFixed(1)}" r="4" fill="${THEME.green}"><title>${p.year}: ${p.count} contributions</title></circle>
        <text x="${p.px.toFixed(1)}" y="${(p.py - 10).toFixed(1)}" fill="${THEME.fg}" font-size="11" font-weight="600" text-anchor="middle" font-family="'Segoe UI', sans-serif">${p.count}</text>
        <text x="${p.px.toFixed(1)}" y="${y + plotH + 18}" fill="${THEME.fgMuted}" font-size="11" text-anchor="middle" font-family="'Segoe UI', sans-serif">${p.year}</text>
      `
    )
    .join("");

  const titleRange = yearly.length === 1
    ? `${yearly[0].year}`
    : `${yearly[0].year}–${yearly[yearly.length - 1].year}`;

  return `
    <text x="${x}" y="${y - 24}" fill="${THEME.fgMuted}" font-size="13" font-weight="600" font-family="'Segoe UI', sans-serif" letter-spacing="1">YEARLY CONTRIBUTIONS (${titleRange})</text>
    ${gridLines}
    ${areaPoints ? `<polygon points="${areaPoints}" fill="url(#contribAreaGrad)"/>` : ""}
    ${points.length > 1 ? `<polyline points="${linePoints}" fill="none" stroke="${THEME.green}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>` : ""}
    ${markers}
  `;
}

function renderRepoChart(repos, x, y, width) {
  if (repos.length === 0) return "";
  const maxStars = Math.max(...repos.map((r) => r.stargazerCount), 1);
  const rowH = 26;
  const barMaxW = width - 220;

  const rows = repos
    .map((r, i) => {
      const ry = y + i * rowH;
      const barW = Math.max((r.stargazerCount / maxStars) * barMaxW, 2);
      const lang = r.primaryLanguage?.color || THEME.fgMuted;
      return `
        <text x="${x}" y="${ry + 14}" fill="${THEME.fg}" font-size="13" font-family="'Segoe UI', sans-serif">${escapeXml(r.name)}</text>
        <rect x="${x + 170}" y="${ry + 3}" width="${barW.toFixed(1)}" height="12" rx="3" fill="${lang}"/>
        <text x="${x + 170 + barMaxW + 10}" y="${ry + 13}" fill="${THEME.fgMuted}" font-size="12" font-family="'Segoe UI', sans-serif">★ ${r.stargazerCount}</text>
      `;
    })
    .join("");

  return `
    <text x="${x}" y="${y - 14}" fill="${THEME.fgMuted}" font-size="13" font-weight="600" font-family="'Segoe UI', sans-serif" letter-spacing="1">TOP REPOSITORIES</text>
    ${rows}
  `;
}

function renderCard({ profile, streaks, languages, repoStats, weeks, yearly }) {
  const W = 900;
  const yearlyY = 825;
  const repoY = 1005;
  const repoBottom = repoStats.top.length > 0 ? repoY + repoStats.top.length * 26 : yearlyY + 140;
  const H = Math.max(900, repoBottom + 36);
  const accent = [THEME.purple, THEME.blue, THEME.green, THEME.yellow, THEME.orange, THEME.pink];
  const cc = profile.contributionsCollection;

  const statItems = [
    { label: "Total Stars", value: repoStats.stars },
    { label: "Public Repos", value: repoStats.count },
    { label: "Followers", value: profile.followers.totalCount },
    { label: "Contributions (yr)", value: cc.contributionCalendar.totalContributions },
    { label: "Current Streak", value: `${streaks.current}d` },
    { label: "Longest Streak", value: `${streaks.longest}d` },
    { label: "Pull Requests", value: cc.totalPullRequestContributions },
    { label: "Issues Opened", value: cc.totalIssueContributions },
    { label: "Code Reviews", value: cc.totalPullRequestReviewContributions },
    { label: "Account Age", value: `${accountAgeYears(profile.createdAt)}y` },
  ];

  const statBlocks = statItems
    .map((item, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      const x = 40 + col * 270;
      const y = 130 + row * 90;
      return `
        <g transform="translate(${x}, ${y})">
          <text x="0" y="0" fill="${THEME.fgMuted}" font-size="13" font-family="'Segoe UI', sans-serif">${escapeXml(item.label)}</text>
          <text x="0" y="30" fill="${accent[i % accent.length]}" font-size="26" font-weight="700" font-family="'Segoe UI', sans-serif">${escapeXml(item.value)}</text>
        </g>`;
    })
    .join("");

  const langY = 500;
  const barX = 40;
  const barW = 820;
  let cursor = 0;
  const langBars = languages
    .map((l) => {
      const w = (l.pct / 100) * barW;
      const rect = `<rect x="${barX + cursor}" y="${langY}" width="${w.toFixed(2)}" height="14" fill="${l.color}" rx="2"/>`;
      cursor += w;
      return rect;
    })
    .join("");

  const langLegend = languages
    .map((l, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      const x = 40 + col * 270;
      const y = 540 + row * 26;
      return `
        <g transform="translate(${x}, ${y})">
          <rect x="0" y="-10" width="10" height="10" rx="2" fill="${l.color}"/>
          <text x="16" y="-1" fill="${THEME.fg}" font-size="13" font-family="'Segoe UI', sans-serif">${escapeXml(l.name)} ${l.pct.toFixed(1)}%</text>
        </g>`;
    })
    .join("");

  const heatmap = renderHeatmap(weeks, 40, 660);
  const yearlyChart = renderYearlyContributions(yearly, 40, yearlyY, barW);
  const repoChart = renderRepoChart(repoStats.top, 40, repoY, barW);

  const generated = new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC";

  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <clipPath id="rounded"><rect x="0" y="0" width="${W}" height="${H}" rx="18"/></clipPath>
    <linearGradient id="headerGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="${THEME.purple}"/>
      <stop offset="100%" stop-color="${THEME.blue}"/>
    </linearGradient>
    <linearGradient id="contribAreaGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${THEME.green}" stop-opacity="0.28"/>
      <stop offset="100%" stop-color="${THEME.green}" stop-opacity="0.02"/>
    </linearGradient>
  </defs>
  <g clip-path="url(#rounded)">
    <rect width="${W}" height="6" fill="url(#headerGrad)"/>
    <text x="40" y="55" fill="${THEME.fg}" font-size="26" font-weight="700" font-family="'Segoe UI', sans-serif">${escapeXml(profile.name || profile.login)}</text>
    <text x="40" y="80" fill="${THEME.fgSubtle}" font-size="14" font-family="'Segoe UI', sans-serif">@${escapeXml(profile.login)} · on GitHub since ${new Date(profile.createdAt).getFullYear()}</text>
    <line x1="40" y1="100" x2="${W - 40}" y2="100" stroke="${THEME.border}" stroke-width="1"/>

    ${statBlocks}

    <text x="40" y="470" fill="${THEME.fgMuted}" font-size="13" font-weight="600" font-family="'Segoe UI', sans-serif" letter-spacing="1">TOP LANGUAGES</text>
    <rect x="${barX}" y="${langY}" width="${barW}" height="14" rx="7" fill="${THEME.canvasSubtle}"/>
    ${langBars}
    ${langLegend}

    ${heatmap}
    ${yearlyChart}
    ${repoChart}

    <text x="${W - 18}" y="${H - 12}" fill="${THEME.fgSubtle}" font-size="11" text-anchor="end" font-family="'Segoe UI', sans-serif">generated ${generated}</text>
  </g>
</svg>`;
}

/* ---------------------------------------------------------------------- */
/* Main                                                                    */
/* ---------------------------------------------------------------------- */

async function main() {
  const profile = await fetchProfile();
  const repos = profile.repositories.nodes;
  const weeks = profile.contributionsCollection.contributionCalendar.weeks;

  const streaks = computeStreaks(weeks);
  const languages = computeLanguages(repos);
  const repoStats = computeRepoStats(repos);
  const yearly = await fetchYearlyContributions(LOGIN, profile.createdAt);

  const svg = renderCard({ profile, streaks, languages, repoStats, weeks, yearly });

  await fs.mkdir("assets", { recursive: true });
  await fs.writeFile("assets/stats.svg", svg, "utf8");

  console.log("Wrote assets/stats.svg");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
