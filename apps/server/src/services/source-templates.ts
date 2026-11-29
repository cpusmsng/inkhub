import type { HttpConfig } from './sources.js';

/**
 * HTTP source templates: data only – configuration + transform script, no code
 * per service. The web app offers them as a prefilled form. The transforms are checked by tests
 * against stored sample responses (`fixtures/sources/`), not live.
 */
export interface SourceTemplate {
  id: string;
  name: string;
  description: string;
  /** what needs to be filled in (token, owner/repo…) */
  hint: string;
  http: HttpConfig;
  /** auth needs a secret (token) */
  needsSecret: boolean;
  transform: string;
}

const http = (p: Partial<HttpConfig> & { url: string }): HttpConfig => ({
  method: 'GET',
  query: [],
  headers: [],
  body: '',
  auth: { type: 'none', username: '', name: '' },
  format: 'json',
  intervalS: 15 * 60,
  timeoutS: 15,
  ...p,
});

export const SOURCE_TEMPLATES: SourceTemplate[] = [
  {
    id: 'zenquotes',
    name: 'Quote of the day (ZenQuotes)',
    description: 'One quote a day.',
    hint: 'No sign-up. ZenQuotes limits the number of requests, hence the 6 h interval.',
    needsSecret: false,
    http: http({ url: 'https://zenquotes.io/api/today', intervalS: 6 * 3600 }),
    transform: `function transform(response, ctx) {
  // response: [{ q: "quote", a: "author", h: "<html>" }]
  const q = response.body[0] || {};
  return { quote: q.q, author: q.a };
}`,
  },
  {
    id: 'hackernews',
    name: 'Hacker News – front page',
    description: 'Top stories from the front page (Algolia HN API).',
    hint: 'No sign-up. Change the number of stories with the hitsPerPage parameter.',
    needsSecret: false,
    http: http({ url: 'https://hn.algolia.com/api/v1/search', query: [{ key: 'tags', value: 'front_page' }, { key: 'hitsPerPage', value: '10' }] }),
    transform: `function transform(response, ctx) {
  const items = response.body.hits.map((h) => ({
    title: h.title,
    points: h.points,
    comments: h.num_comments,
    author: h.author,
  }));
  return { count: items.length, first: items[0] || null, stories: items };
}`,
  },
  {
    id: 'github-repo',
    name: 'GitHub repository',
    description: 'Stars, open issues and forks of a repository.',
    hint: 'Change owner/repo in the address. The token (Bearer) is optional – it raises the limit and gives access to a private repo.',
    needsSecret: false,
    http: http({
      url: 'https://api.github.com/repos/cpusmsng/inkhub',
      headers: [{ key: 'Accept', value: 'application/vnd.github+json' }],
      auth: { type: 'bearer', username: '', name: '' },
      intervalS: 30 * 60,
    }),
    transform: `function transform(response, ctx) {
  const r = response.body;
  return {
    name: r.full_name,
    stars: r.stargazers_count,
    issues: r.open_issues_count,
    forks: r.forks_count,
    // difference from the previous fetch
    new_stars: ctx.previous ? r.stargazers_count - ctx.previous.stars : 0,
  };
}`,
  },
  {
    id: 'coingecko',
    name: 'Cryptocurrencies (CoinGecko)',
    description: 'Price in EUR and the 24 h change.',
    hint: 'No sign-up. Change the coins in the ids parameter (e.g. bitcoin,ethereum,cardano).',
    needsSecret: false,
    http: http({
      url: 'https://api.coingecko.com/api/v3/simple/price',
      query: [
        { key: 'ids', value: 'bitcoin,ethereum' },
        { key: 'vs_currencies', value: 'eur' },
        { key: 'include_24hr_change', value: 'true' },
      ],
      intervalS: 10 * 60,
    }),
    transform: `function transform(response, ctx) {
  const out = {};
  for (const [coin, v] of Object.entries(response.body)) {
    out[coin] = { price: Math.round(v.eur), change_24h: Math.round(v.eur_24h_change * 10) / 10 };
  }
  return out;
}`,
  },
  {
    id: 'ecb-rates',
    name: 'ECB exchange rates (XML)',
    description: 'European Central Bank reference rates against EUR.',
    hint: 'No sign-up. The ECB publishes once a day around 16:00 CET.',
    needsSecret: false,
    http: http({ url: 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml', format: 'xml', intervalS: 3 * 3600 }),
    transform: `function transform(response, ctx) {
  const day = response.body['gesmes:Envelope'].Cube.Cube;
  const rates = {};
  for (const c of day.Cube) rates[c['@_currency']] = c['@_rate'];
  return { date: day['@_time'], rates };
}`,
  },
  {
    id: 'todoist',
    name: 'Todoist – tasks for today',
    description: 'Tasks due today or overdue.',
    hint: 'Needs an API token (Todoist → Settings → Integrations → Developer). Not tested live.',
    needsSecret: true,
    http: http({
      url: 'https://api.todoist.com/api/v1/tasks/filter',
      query: [{ key: 'query', value: 'today | overdue' }],
      auth: { type: 'bearer', username: '', name: '' },
    }),
    transform: `function transform(response, ctx) {
  // API v1 returns { results: [...] }, the older REST v2 a plain array
  const list = Array.isArray(response.body) ? response.body : response.body.results || [];
  const tasks = list
    .sort((a, b) => b.priority - a.priority)
    .map((t) => ({ text: t.content, due: t.due ? t.due.date : null, priority: t.priority }));
  return { count: tasks.length, tasks, list: tasks.map((u) => '• ' + u.text).join('\\n') };
}`,
  },
  {
    id: 'reddit',
    name: 'Reddit – top posts',
    description: 'Top posts of a subreddit for the day.',
    hint: 'Change the subreddit in the address. Reddit sometimes blocks requests without login (HTTP 403/429).',
    needsSecret: false,
    http: http({ url: 'https://www.reddit.com/r/europe/top.json', query: [{ key: 't', value: 'day' }, { key: 'limit', value: '10' }], intervalS: 30 * 60 }),
    transform: `function transform(response, ctx) {
  const posts = response.body.data.children.map((c) => ({
    title: c.data.title,
    score: c.data.score,
    comments: c.data.num_comments,
  }));
  return { posts, first: posts[0] || null };
}`,
  },
];
