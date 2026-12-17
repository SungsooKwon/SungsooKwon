// Reads public GitHub data for the configured user and saves it to profile/data/github.json.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(await fs.readFile(path.join(ROOT, 'profile/config.json'), 'utf8'));
const token = process.env.GITHUB_TOKEN;

if (!token) {
  console.log('fetch: no GITHUB_TOKEN set, skipping. The cards will use sample data.');
  process.exit(0);
}

async function gql(query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: { Authorization: `bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'profile-cards' },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (!res.ok || json.errors) throw new Error(`GitHub API error: ${JSON.stringify(json.errors ?? json)}`);
  return json.data;
}

const USER_QUERY = `query($login: String!) {
  user(login: $login) {
    login
    followers { totalCount }
    pullRequests { totalCount }
    issues { totalCount }
    contributionsCollection {
      totalCommitContributions
      restrictedContributionsCount
      contributionCalendar {
        totalContributions
        weeks { contributionDays { date contributionCount contributionLevel } }
      }
    }
  }
}`;

const REPO_QUERY = `query($login: String!, $after: String) {
  user(login: $login) {
    repositories(first: 100, after: $after, ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        stargazerCount
        languages(first: 20, orderBy: { field: SIZE, direction: DESC }) { edges { size node { name } } }
      }
    }
  }
}`;

const LEVELS = { NONE: 0, FIRST_QUARTILE: 1, SECOND_QUARTILE: 2, THIRD_QUARTILE: 3, FOURTH_QUARTILE: 4 };

const login = cfg.username;
const { user } = await gql(USER_QUERY, { login });
if (!user) throw new Error(`User ${login} not found`);

let stars = 0;
let repoCount = 0;
const langs = new Map();
let after = null;
for (let page = 0; page < 20; page++) {
  const { user: u } = await gql(REPO_QUERY, { login, after });
  const repos = u.repositories;
  repoCount = repos.totalCount;
  for (const repo of repos.nodes) {
    stars += repo.stargazerCount;
    for (const e of repo.languages.edges) langs.set(e.node.name, (langs.get(e.node.name) ?? 0) + e.size);
  }
  if (!repos.pageInfo.hasNextPage) break;
  after = repos.pageInfo.endCursor;
}

const cc = user.contributionsCollection;
const days = cc.contributionCalendar.weeks
  .flatMap((w) => w.contributionDays)
  .map((d) => ({ date: d.date, count: d.contributionCount, level: LEVELS[d.contributionLevel] ?? 0 }))
  .sort((a, b) => a.date.localeCompare(b.date));

const data = {
  login: user.login,
  stats: {
    commits: cc.totalCommitContributions + cc.restrictedContributionsCount,
    prs: user.pullRequests.totalCount,
    issues: user.issues.totalCount,
    stars,
    repos: repoCount,
    followers: user.followers.totalCount,
  },
  languages: [...langs].map(([name, size]) => ({ name, size })).sort((a, b) => b.size - a.size),
  calendar: { total: cc.contributionCalendar.totalContributions, days },
};

await fs.mkdir(path.join(ROOT, 'profile/data'), { recursive: true });
await fs.writeFile(path.join(ROOT, 'profile/data/github.json'), JSON.stringify(data, null, 2) + '\n');
console.log(`fetch: saved data for ${login} (${days.length} days, ${repoCount} repos, ${stars} stars)`);
