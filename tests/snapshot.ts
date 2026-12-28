/**
 * Snapshot test for HyperHawk's link checking.
 *
 * Runs extract + check against tests/test-document.md and writes
 * a stable sorted output. CI compares this against expected-output.txt.
 *
 * Tests internal links, same-org self-repo links (which resolve
 * locally without API calls), and external redirect detection via
 * a local HTTP test server.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { extractLinks, filterIgnored } from '../src/extract';
import { checkLinks, refPathCandidates } from '../src/check';
import { parseExclude } from '../src/exclude';
import { Config, CheckResult, LinkInfo } from '../src/types';
import { mergeResultsForLine, reportSummary } from '../src/report';
import { globFiles } from '../src/files';

/**
 * Start a local HTTP server that serves various redirect scenarios.
 * Returns the base URL (e.g. http://127.0.0.1:12345) and a close function.
 */
function startRedirectServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = req.url ?? '/';

      // 301 redirect chain: /redirect-301 -> /redirect-301-step2 -> /final
      if (url === '/redirect-301') {
        res.writeHead(301, { Location: '/redirect-301-step2' });
        res.end();
      } else if (url === '/redirect-301-step2') {
        res.writeHead(301, { Location: '/final' });
        res.end();
      } else if (url === '/final' || url.startsWith('/final?')) {
        res.writeHead(200);
        res.end('OK');

      // 302 redirect
      } else if (url === '/redirect-302') {
        res.writeHead(302, { Location: '/final' });
        res.end();

      // No redirect (direct 200)
      } else if (url === '/no-redirect') {
        res.writeHead(200);
        res.end('OK');

      // Redirect loop: /loop-a -> /loop-b -> /loop-a -> ...
      } else if (url === '/loop-a') {
        res.writeHead(302, { Location: '/loop-b' });
        res.end();
      } else if (url === '/loop-b') {
        res.writeHead(302, { Location: '/loop-a' });
        res.end();

      // Redirect to a URL with a fragment already set
      } else if (url === '/redirect-with-fragment') {
        res.writeHead(301, { Location: '/final#server-fragment' });
        res.end();

      // 403 after redirect (simulates WAF/bot-block at final destination)
      } else if (url === '/redirect-to-403') {
        res.writeHead(301, { Location: '/blocked' });
        res.end();
      } else if (url === '/blocked') {
        res.writeHead(403);
        res.end('Forbidden');

      // 401 (auth-wall, e.g. private Google Sheets)
      } else if (url === '/auth-required') {
        res.writeHead(401);
        res.end('Unauthorized');

      // Cross-domain redirect: redirect from 127.0.0.1 to localhost (different hostname)
      // Simulates auth redirects like particular-tools.azurewebsites.net -> github.com/login
      } else if (url === '/cross-domain-redirect') {
        const addr = server.address() as { port: number };
        res.writeHead(302, { Location: `http://localhost:${addr.port}/final` });
        res.end();

      // Redirect that moves the page AND appends tracking params: the suggestion
      // should point at the new path with the tracking params stripped
      } else if (url.startsWith('/tracked-move')) {
        res.writeHead(301, { Location: '/final?visit_id=639222257369492970-241975759&rd=2&utm_source=redirect' });
        res.end();

      // Redirect that only appends tracking params to the same path: once they
      // are stripped there is nothing left to suggest
      } else if (url === '/tracking-only') {
        res.writeHead(301, { Location: '/tracking-only?visit_id=abc123&rd=1' });
        res.end();
      } else if (url.startsWith('/tracking-only?')) {
        res.writeHead(200);
        res.end('OK');

      // Redirect that keeps a param the author already had, alongside a new
      // tracking param: the author's param must survive
      } else if (url.startsWith('/keeps-author-param')) {
        res.writeHead(301, { Location: '/final?utm_source=author&visit_id=xyz789' });
        res.end();

      // Errors on HEAD but serves the page on GET (support.google.com behaviour)
      } else if (url === '/head-404-get-200') {
        if (req.method === 'HEAD') {
          res.writeHead(404);
          res.end();
        } else {
          res.writeHead(200);
          res.end('OK');
        }

      // Errors on HEAD but redirects on GET: the GET retry must still yield a
      // redirect suggestion rather than a broken-link report
      } else if (url === '/head-404-get-redirect') {
        if (req.method === 'HEAD') {
          res.writeHead(404);
          res.end();
        } else {
          res.writeHead(301, { Location: '/final' });
          res.end();
        }

      // 404 (broken link)
      } else {
        res.writeHead(404);
        res.end('Not Found');
      }
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Unexpected server address'));
        return;
      }
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve({
        baseUrl,
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });

    server.on('error', reject);
  });
}

/**
 * Build synthetic LinkInfo objects for external redirect tests.
 * These reference a virtual file path so they sort predictably in output.
 */
function buildExternalLinks(baseUrl: string, testFile: string): LinkInfo[] {
  const entries: { url: string; text: string; line: number; lineContent: string }[] = [
    { url: `${baseUrl}/redirect-301`, text: '301 chain', line: 1001, lineContent: `[301 chain](${baseUrl}/redirect-301)` },
    { url: `${baseUrl}/redirect-302`, text: '302 redirect', line: 1002, lineContent: `[302 redirect](${baseUrl}/redirect-302)` },
    { url: `${baseUrl}/no-redirect`, text: 'no redirect', line: 1003, lineContent: `[no redirect](${baseUrl}/no-redirect)` },
    { url: `${baseUrl}/loop-a`, text: 'redirect loop', line: 1004, lineContent: `[redirect loop](${baseUrl}/loop-a)` },
    { url: `${baseUrl}/redirect-301#my-anchor`, text: '301 with fragment', line: 1005, lineContent: `[301 with fragment](${baseUrl}/redirect-301#my-anchor)` },
    { url: `${baseUrl}/redirect-with-fragment#my-anchor`, text: 'server fragment wins', line: 1006, lineContent: `[server fragment wins](${baseUrl}/redirect-with-fragment#my-anchor)` },
    { url: `${baseUrl}/redirect-to-403`, text: 'redirect to 403', line: 1007, lineContent: `[redirect to 403](${baseUrl}/redirect-to-403)` },
    { url: `${baseUrl}/auth-required`, text: 'auth required', line: 1008, lineContent: `[auth required](${baseUrl}/auth-required)` },
    { url: `${baseUrl}/cross-domain-redirect`, text: 'cross-domain redirect', line: 1009, lineContent: `[cross-domain redirect](${baseUrl}/cross-domain-redirect)` },
    { url: `${baseUrl}/not-found`, text: 'plain 404', line: 1010, lineContent: `[plain 404](${baseUrl}/not-found)` },
    { url: `${baseUrl}/head-404-get-200`, text: 'head 404 get 200', line: 1012, lineContent: `[head 404 get 200](${baseUrl}/head-404-get-200)` },
    { url: `${baseUrl}/head-404-get-redirect`, text: 'head 404 get redirect', line: 1013, lineContent: `[head 404 get redirect](${baseUrl}/head-404-get-redirect)` },
    { url: `${baseUrl}/tracked-move`, text: 'tracked move', line: 1014, lineContent: `[tracked move](${baseUrl}/tracked-move)` },
    { url: `${baseUrl}/tracking-only`, text: 'tracking only', line: 1015, lineContent: `[tracking only](${baseUrl}/tracking-only)` },
    { url: `${baseUrl}/keeps-author-param?utm_source=author`, text: 'keeps author param', line: 1016, lineContent: `[keeps author param](${baseUrl}/keeps-author-param?utm_source=author)` },
    { url: `${baseUrl}/tracked-move#my-anchor`, text: 'tracked move with fragment', line: 1017, lineContent: `[tracked move with fragment](${baseUrl}/tracked-move#my-anchor)` },
    { url: 'https://github.com/user-attachments/assets/35163316-65df-4f8d-bf85-03650025a7b4', text: 'user attachment', line: 1011, lineContent: '[user attachment](https://github.com/user-attachments/assets/35163316-65df-4f8d-bf85-03650025a7b4)' },
  ];

  return entries.map(e => ({
    url: e.url,
    text: e.text,
    filePath: 'tests/test-document.md',
    line: e.line,
    lineContent: e.lineContent,
    type: 'external' as const,
  }));
}

/**
 * Verify that links inside .github/ISSUE_TEMPLATE/ files do not get
 * local-path or root-relative conversion suggestions, because issue
 * templates are rendered as GitHub issues where relative URLs do not work.
 */
async function runIssueTemplateTest(repoRoot: string, testFile: string): Promise<void> {
  const config: Config = {
    token: '',
    repoRoot,
    owner: 'dvdstelt',
    repo: 'hyperhawk',
    strict: false,
    checkExternal: false,
    checkSameOrg: true,
    checkRelative: true,
    relativeSuggestionDepth: 0,
    ignorePatterns: [],
    timeout: 5000,
    filePatterns: ['.github/ISSUE_TEMPLATE/bug_report.md'],
    concurrency: 1,
    skipCodeBlocks: false,
    reportOnlyChanged: false,
    siteGenerator: 'none',
    siteRoot: repoRoot,
    exclude: {},
  };

  const links = extractLinks(testFile, config);
  const results = await checkLinks(links, config, null as any);

  const stabilize = (s: string): string =>
    s.replaceAll(repoRoot, '<root>').replaceAll(path.dirname(repoRoot), '<parent>');

  const lines = results
    .map(r => {
      const rel = path.relative(repoRoot, r.link.filePath).replace(/\\/g, '/');
      const status = r.ok ? (r.suggestionOnly ? 'suggestion' : 'ok') : 'broken';
      let detail = '';
      if (!r.ok && r.correctedUrl) {
        detail = r.isFuzzyMatch ? ` -> ${r.correctedUrl} (fuzzy)` : ` -> ${r.correctedUrl}`;
      } else if (r.suggestionOnly && r.correctedUrl) {
        detail = ` -> ${stabilize(r.correctedUrl)}`;
      } else if (!r.ok) {
        const err = stabilize(r.error ?? 'unknown');
        detail = ` | ${err}`;
      }
      return `${rel}:${r.link.line} | ${stabilize(r.link.url)} | ${status}${detail}`;
    })
    .sort();

  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * Verify that links inside fenced code blocks are skipped when
 * skipCodeBlocks is enabled, and that links after the code block
 * are still extracted.
 */
async function runCodeBlockTest(repoRoot: string, testFile: string): Promise<void> {
  const config: Config = {
    token: '',
    repoRoot,
    owner: 'dvdstelt',
    repo: 'hyperhawk',
    strict: false,
    checkExternal: false,
    checkSameOrg: false,
    checkRelative: true,
    relativeSuggestionDepth: 0,
    ignorePatterns: [],
    timeout: 5000,
    filePatterns: ['tests/test-document.md'],
    concurrency: 1,
    skipCodeBlocks: true,
    reportOnlyChanged: false,
    siteGenerator: 'none',
    siteRoot: repoRoot,
    exclude: {},
  };

  const allLinks = extractLinks(testFile, config);
  // Only look at links from the code block test section (lines 74+)
  const codeBlockLinks = allLinks.filter(l => l.line >= 74);

  const lines = codeBlockLinks
    .map(l => {
      const rel = path.relative(repoRoot, l.filePath).replace(/\\/g, '/');
      return `codeblock:${rel}:${l.line} | ${l.url}`;
    })
    .sort();

  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * Verify the relative-link controls:
 *  - check-relative: false skips relative links entirely (all reported ok)
 *  - relative-suggestion-depth raises the threshold below which valid
 *    relative links are not given a root-relative conversion suggestion
 *    (depth 1 exempts one-level links like ../AGENTS.md and ../action.yml)
 */
async function runRelativeControlsTest(repoRoot: string, testFile: string): Promise<void> {
  const base: Config = {
    token: '',
    repoRoot,
    owner: 'dvdstelt',
    repo: 'hyperhawk',
    strict: false,
    checkExternal: false,
    checkSameOrg: false,
    checkRelative: true,
    relativeSuggestionDepth: 0,
    ignorePatterns: [],
    timeout: 5000,
    filePatterns: ['tests/test-document.md'],
    concurrency: 1,
    skipCodeBlocks: false,
    reportOnlyChanged: false,
    siteGenerator: 'none',
    siteRoot: repoRoot,
    exclude: {},
  };

  const internalLinks = extractLinks(testFile, base).filter(l => l.type === 'internal');

  const summarize = async (prefix: string, config: Config): Promise<void> => {
    const results = await checkLinks(internalLinks, config, null as any);
    const lines = results
      .map(r => {
        const status = r.ok ? (r.suggestionOnly ? 'suggestion' : 'ok') : 'broken';
        return `${prefix}:${r.link.line} | ${r.link.url} | ${status}`;
      })
      .sort();
    process.stdout.write(lines.join('\n') + '\n');
  };

  // Relative checking disabled: every relative link is skipped (ok).
  await summarize('reloff', { ...base, checkRelative: false });
  // Depth 1: same-folder and one-level links are exempt from suggestions.
  await summarize('reldepth1', { ...base, relativeSuggestionDepth: 1 });
}

/**
 * Verify how same-org /blob/ and /tree/ URLs are split into a ref and a path.
 * Branch names can contain slashes, so each split with a ref of up to five
 * segments is a candidate, shortest ref first. A split with no file path is
 * shown as (root).
 */
function runRefPathCandidatesTest(): void {
  const samples = [
    'main/docs/guide.md',
    '2016/CloudConf2016/soa.pptx',
    'release/1.0',
    'a/b/c/d/e/f/g/file.md',
  ];
  const lines = samples.flatMap(s =>
    refPathCandidates(s.split('/')).map(c => `refpath:${s} | ${c.ref} | ${c.filePath || '(root)'}`)
  );
  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * Run fn with the ::debug:: lines from @actions/core left out of stdout.
 */
async function withoutDebugOutput(fn: () => Promise<void>): Promise<void> {
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = function (chunk: any, ...args: any[]) {
    if (typeof chunk === 'string' && chunk.startsWith('::debug::')) return true;
    return (original as any)(chunk, ...args);
  } as any;
  try {
    await fn();
  } finally {
    process.stdout.write = original;
  }
}

/**
 * Verify same-org /blob/ and /tree/ links against a stub GitHub API, so no
 * network requests are made. Each line ends with the API calls in order,
 * which pins how many calls a link costs as well as its result.
 */
async function runSameOrgApiTest(repoRoot: string): Promise<void> {
  // The paths on each ref of the stub repos; '' is the root directory.
  const refs: Record<string, Record<string, 'file' | 'dir'>> = {
    'main': { '': 'dir', 'docs': 'dir', 'docs/guide.md': 'file', 'docs/new.md': 'file', 'my docs': 'dir', 'my docs/a guide.md': 'file' },
    'release/1.0': { '': 'dir', 'docs': 'dir', 'docs/guide.md': 'file' },
    '2016/CloudConf2016': { '': 'dir', 'soa.pptx': 'file' },
    'v2/rc': { '': 'dir', 'README.md': 'file' },
  };
  const tags = new Set(['v2/rc']);

  // fail maps a call, as it appears in the output, to the HTTP status it fails with.
  // self links to the repo under test, which is checked on disk instead of through the API.
  const cases: { label: string; path: string; fail?: Record<string, number>; self?: boolean }[] = [
    { label: 'plain ref', path: '/blob/main/docs/guide.md' },
    { label: 'slash ref', path: '/blob/2016/CloudConf2016/soa.pptx' },
    { label: 'renamed default branch', path: '/blob/master/docs/guide.md' },
    { label: 'blob on a directory', path: '/blob/release/1.0/docs' },
    { label: 'api error', path: '/blob/main/docs/guide.md', fail: { 'content main|docs/guide.md': 500 } },
    { label: 'missing file on default branch', path: '/blob/main/docs/missing.md' },
    { label: 'slash ref, missing file', path: '/blob/release/1.0/docs/missing.md' },
    { label: 'slash ref, file only on default branch', path: '/blob/release/1.0/docs/new.md' },
    { label: 'slash tag', path: '/blob/v2/rc/README.md' },
    { label: 'error on a guessed split', path: '/blob/master/docs/guide.md', fail: { 'content master/docs|guide.md': 500 } },
    { label: 'ref lookup fails, file on default branch', path: '/blob/master/docs/guide.md', fail: { 'refs heads/master/': 500 } },
    { label: 'ref lookup fails, file missing', path: '/blob/feature/x/docs/guide.md', fail: { 'refs heads/feature/': 500 } },
    { label: 'percent-encoded path', path: '/blob/main/my%20docs/a%20guide.md' },
    { label: 'percent-encoded path, missing file', path: '/blob/main/my%20docs/missing%20guide.md' },
    { label: 'percent-encoded path, blob on a directory', path: '/blob/main/my%20docs' },
    { label: 'branch root', path: '/tree/release/1.0' },
    { label: 'branch root as blob', path: '/blob/release/1.0' },
    { label: 'self-repo slash ref', path: '/blob/release/1.0/README.md', self: true },
    // Self-repo links without a file path have no local path to suggest.
    { label: 'self-repo root', path: '/', self: true },
    { label: 'self-repo branch root', path: '/tree/main', self: true },
    { label: 'self-repo issues', path: '/issues', self: true },
    { label: 'self-repo pull request', path: '/pull/1', self: true },
  ];

  const config: Config = {
    token: '',
    repoRoot,
    owner: 'acme',
    repo: 'hyperhawk',
    strict: false,
    checkExternal: false,
    checkSameOrg: true,
    checkRelative: true,
    relativeSuggestionDepth: 0,
    ignorePatterns: [],
    timeout: 5000,
    filePatterns: [],
    concurrency: 1,
    skipCodeBlocks: false,
    reportOnlyChanged: false,
    siteGenerator: 'none',
    siteRoot: repoRoot,
    exclude: {},
  };

  const httpError = (status: number, message: string): Error => Object.assign(new Error(message), { status });

  const lines: string[] = [];
  for (const [i, c] of cases.entries()) {
    // A repo per case, so no cached result carries over from another case.
    const repoUrl = c.self ? `https://github.com/${config.owner}/${config.repo}` : `https://github.com/acme/repo${i}`;
    const calls: string[] = [];
    const record = (call: string): void => {
      calls.push(call);
      const status = c.fail?.[call];
      if (status) throw httpError(status, `HTTP ${status}`);
    };

    const octokit = {
      rest: {
        repos: {
          get: async () => ({ data: { default_branch: 'main', private: false } }),
          getContent: async ({ ref, path: filePath }: { ref: string; path: string }) => {
            record(`content ${ref}|${filePath || '(root)'}`);
            const tree = refs[ref];
            if (!tree) throw httpError(404, `No commit found for the ref ${ref}`);
            const kind = tree[filePath];
            if (!kind) throw httpError(404, 'Not Found');
            return { data: kind === 'dir' ? [] : { type: 'file' } };
          },
        },
        git: {
          // ref is 'heads/<prefix>' or 'tags/<prefix>'.
          listMatchingRefs: async ({ ref }: { ref: string }) => {
            record(`refs ${ref}`);
            const [kind, ...rest] = ref.split('/');
            const prefix = rest.join('/');
            const names = Object.keys(refs).filter(name => (kind === 'tags') === tags.has(name) && name.startsWith(prefix));
            return { data: names.map(name => ({ ref: `refs/${kind}/${name}` })) };
          },
        },
      },
    };

    const url = repoUrl + c.path;
    const link: LinkInfo = {
      url,
      text: c.label,
      filePath: 'tests/test-document.md',
      line: 1,
      lineContent: `[${c.label}](${url})`,
      type: 'same-org',
    };

    let result: CheckResult | undefined;
    await withoutDebugOutput(async () => {
      [result] = await checkLinks([link], config, octokit as any);
    });
    const r = result!;

    const status = r.ok ? (r.suggestionOnly ? 'suggestion' : 'ok') : 'broken';
    let detail = '';
    if (r.correctedUrl) {
      detail = ` -> ${r.correctedUrl.replace(repoUrl, '')}`;
    } else if (!r.ok) {
      detail = ` | ${r.error ?? 'unknown'}`;
    }
    lines.push(`sameorg:${c.label} | ${c.path} | ${status}${detail} | ${calls.join(', ') || '(no API calls)'}`);
  }

  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * Verify the step summary and the notices of a run outside a pull request.
 * Each kind of suggestion gets its own section and notice, and same-org
 * suggestions show the suggested URL.
 */
async function runSummaryTest(repoRoot: string): Promise<void> {
  const config: Config = {
    token: '',
    repoRoot,
    owner: 'acme',
    repo: 'hyperhawk',
    strict: false,
    checkExternal: false,
    checkSameOrg: true,
    checkRelative: true,
    relativeSuggestionDepth: 0,
    ignorePatterns: [],
    timeout: 5000,
    filePatterns: [],
    concurrency: 1,
    skipCodeBlocks: false,
    reportOnlyChanged: false,
    siteGenerator: 'none',
    siteRoot: repoRoot,
    exclude: {},
  };

  const calls: string[] = [];
  const octokit = {
    rest: {
      repos: {
        get: async () => ({ data: { default_branch: 'main', private: false } }),
        getContent: async ({ ref, path: filePath }: { ref: string; path: string }) => {
          calls.push(`content ${ref}|${filePath}`);
          if (ref !== 'main') throw Object.assign(new Error(`No commit found for the ref ${ref}`), { status: 404 });
          if (filePath === 'docs') return { data: [] };
          if (filePath === 'docs/guide.md') return { data: { type: 'file' } };
          throw Object.assign(new Error('Not Found'), { status: 404 });
        },
      },
      git: {
        listMatchingRefs: async ({ ref }: { ref: string }) => {
          calls.push(`refs ${ref}`);
          return { data: [] };
        },
      },
    },
  };

  // One link for each kind of suggestion outside the redirects.
  const urls = [
    '../README.md',
    'https://github.com/acme/hyperhawk/blob/main/README.md',
    'https://github.com/acme/summary-blob/blob/main/docs',
    'https://github.com/acme/summary-branch/blob/master/docs/guide.md',
  ];
  const links = urls.map((url, i): LinkInfo => ({
    url,
    text: 'link',
    filePath: 'tests/test-document.md',
    line: i + 1,
    lineContent: `[link](${url})`,
    type: url.startsWith('https://') ? 'same-org' : 'internal',
  }));

  let results: CheckResult[] = [];
  await withoutDebugOutput(async () => {
    results = await checkLinks(links, config, octokit as any);
  });

  // reportSummary appends to the file in GITHUB_STEP_SUMMARY.
  const summaryFile = path.join(os.tmpdir(), `hyperhawk-summary-${process.pid}.md`);
  fs.writeFileSync(summaryFile, '');
  const savedSummaryFile = process.env.GITHUB_STEP_SUMMARY;
  process.env.GITHUB_STEP_SUMMARY = summaryFile;

  // Keep the ::notice:: lines from @actions/core, in the order of the run.
  const notices: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = function (chunk: any, ...args: any[]) {
    if (typeof chunk === 'string' && chunk.startsWith('::notice')) {
      notices.push(chunk.trim());
      return true;
    }
    return (original as any)(chunk, ...args);
  } as any;
  try {
    await reportSummary(results);
  } finally {
    process.stdout.write = original;
    if (savedSummaryFile === undefined) {
      delete process.env.GITHUB_STEP_SUMMARY;
    } else {
      process.env.GITHUB_STEP_SUMMARY = savedSummaryFile;
    }
  }
  const summary = fs.readFileSync(summaryFile, 'utf8');
  fs.unlinkSync(summaryFile);

  const lines = [
    ...notices.map(n => `summary:notice | ${n}`),
    ...summary.trimEnd().split('\n').map(l => `summary:file | ${l}`.trimEnd()),
    `summary:calls | ${calls.join(', ')}`,
  ];
  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * Verify the PR comment text for same-org suggestions. Only a link to the
 * repo under test gets a local path; a link to another repo keeps a full URL,
 * so its comment must not say that it points to the current repository.
 */
async function runSameOrgCommentTest(repoRoot: string): Promise<void> {
  const config: Config = {
    token: '',
    repoRoot,
    owner: 'acme',
    repo: 'hyperhawk',
    strict: false,
    checkExternal: false,
    checkSameOrg: true,
    checkRelative: true,
    relativeSuggestionDepth: 0,
    ignorePatterns: [],
    timeout: 5000,
    filePatterns: [],
    concurrency: 1,
    skipCodeBlocks: false,
    reportOnlyChanged: false,
    siteGenerator: 'none',
    siteRoot: repoRoot,
    exclude: {},
  };

  const calls: string[] = [];
  const httpError = (status: number, message: string): Error => Object.assign(new Error(message), { status });
  const octokit = {
    rest: {
      repos: {
        get: async () => ({ data: { default_branch: 'main', private: false } }),
        getContent: async ({ ref, path: filePath }: { ref: string; path: string }) => {
          calls.push(`content ${ref}|${filePath}`);
          if (ref !== 'main') throw httpError(404, `No commit found for the ref ${ref}`);
          if (filePath === 'docs') return { data: [] };
          if (filePath === 'docs/guide.md') return { data: { type: 'file' } };
          throw httpError(404, 'Not Found');
        },
      },
      git: {
        listMatchingRefs: async ({ ref }: { ref: string }) => {
          calls.push(`refs ${ref}`);
          return { data: [] };
        },
      },
    },
  };

  const cases = [
    { label: 'self-repo', url: 'https://github.com/acme/hyperhawk/blob/main/README.md' },
    { label: 'blob on a directory', url: 'https://github.com/acme/comment-tree/blob/main/docs' },
    { label: 'renamed default branch', url: 'https://github.com/acme/comment-branch/blob/master/docs/guide.md' },
  ];

  const lines: string[] = [];
  for (const c of cases) {
    const link: LinkInfo = {
      url: c.url,
      text: c.label,
      filePath: 'tests/test-document.md',
      line: 1,
      lineContent: `[${c.label}](${c.url})`,
      type: 'same-org',
    };

    let result: CheckResult | undefined;
    await withoutDebugOutput(async () => {
      [result] = await checkLinks([link], config, octokit as any);
    });

    // The comment text comes before the suggestion block.
    const { body } = mergeResultsForLine([result!]);
    const text = body.split('\n\n```suggestion')[0];
    for (const line of text.split('\n')) {
      lines.push(`samecomment:${c.label} | ${line}`);
    }
  }
  lines.push(`samecomment:calls | ${calls.join(', ')}`);

  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * Verify that a same-org URL that occurs on two lines gets a suggestion for
 * each line. The second occurrence comes from the result cache, so the last
 * line shows that it costs no API calls.
 */
async function runSameOrgCacheTest(repoRoot: string): Promise<void> {
  const config: Config = {
    token: '',
    repoRoot,
    owner: 'acme',
    repo: 'hyperhawk',
    strict: false,
    checkExternal: false,
    checkSameOrg: true,
    checkRelative: true,
    relativeSuggestionDepth: 0,
    ignorePatterns: [],
    timeout: 5000,
    filePatterns: [],
    concurrency: 1,
    skipCodeBlocks: false,
    reportOnlyChanged: false,
    siteGenerator: 'none',
    siteRoot: repoRoot,
    exclude: {},
  };

  const calls: string[] = [];
  const octokit = {
    rest: {
      repos: {
        get: async () => ({ data: { default_branch: 'main', private: false } }),
        getContent: async ({ ref, path: filePath }: { ref: string; path: string }) => {
          calls.push(`content ${ref}|${filePath}`);
          if (ref !== 'main') throw Object.assign(new Error(`No commit found for the ref ${ref}`), { status: 404 });
          if (filePath === 'docs') return { data: [] };
          throw Object.assign(new Error('Not Found'), { status: 404 });
        },
      },
    },
  };

  // A directory linked with /blob/, so each line gets a /tree/ suggestion.
  const url = 'https://github.com/acme/cache-repo/blob/main/docs';
  const links: LinkInfo[] = [
    { url, text: 'docs', filePath: 'tests/test-document.md', line: 1, lineContent: `See the [docs](${url}).`, type: 'same-org' },
    { url, text: 'the docs', filePath: 'tests/test-document.md', line: 2, lineContent: `Read [the docs](${url}) first.`, type: 'same-org' },
  ];

  let results: CheckResult[] = [];
  await withoutDebugOutput(async () => {
    results = await checkLinks(links, config, octokit as any);
  });

  const lines = results.map(r => {
    const status = r.ok ? (r.suggestionOnly ? 'suggestion' : 'ok') : 'broken';
    return `samecache:${r.link.line} | ${status} | ${r.suggestion ?? '(no suggestion)'}`;
  });
  lines.push(`samecache:calls | ${calls.join(', ')}`);
  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * Verify site-generator: jekyll. Root-relative links in tests/jekyll-site/links.md
 * point to pages Jekyll generates at build time (posts, collections, permalinks,
 * redirect_from, baseurl) and to pages it doesn't generate (drafts, unpublished
 * posts, collections without output, excluded folders).
 */
async function runJekyllTest(repoRoot: string): Promise<void> {
  const siteRoot = path.join(repoRoot, 'tests', 'jekyll-site');
  const config: Config = {
    token: '',
    repoRoot,
    owner: 'dvdstelt',
    repo: 'hyperhawk',
    strict: false,
    checkExternal: false,
    checkSameOrg: false,
    checkRelative: true,
    relativeSuggestionDepth: 0,
    ignorePatterns: [],
    timeout: 5000,
    filePatterns: ['tests/jekyll-site/links.md'],
    concurrency: 1,
    skipCodeBlocks: false,
    reportOnlyChanged: false,
    siteGenerator: 'jekyll',
    siteRoot,
    exclude: {},
  };

  const links = extractLinks(path.join(siteRoot, 'links.md'), config);
  const results = await checkLinks(links, config, null as any);

  const lines = results
    .map(r => `jekyll:${r.link.line} | ${r.link.url} | ${r.ok ? 'ok' : 'broken'}`)
    .sort();

  // Links in a file outside the site root don't point to generated pages.
  const outside = extractLinks(path.join(repoRoot, 'tests', 'jekyll-outside.md'), config);
  for (const r of await checkLinks(outside, config, null as any)) {
    lines.push(`jekyll-outside:${r.link.line} | ${r.link.url} | ${r.ok ? 'ok' : 'broken'}`);
  }

  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * Verify how a Jekyll site with an unusual config is read. Each line ends with
 * the warnings that HyperHawk writes, or (no warnings).
 */
async function runJekyllConfigTest(repoRoot: string): Promise<void> {
  const cases: { label: string; site: string; url: string }[] = [
    { label: 'config in _config.yaml', site: 'tests/jekyll-config-yaml', url: '/yaml/about.html' },
    { label: 'missing site root', site: 'tests/no-such-site', url: '/about.html' },
    { label: 'config that cannot be parsed', site: 'tests/jekyll-config-bad', url: '/about.html' },
  ];

  const lines: string[] = [];
  for (const c of cases) {
    const config: Config = {
      token: '',
      repoRoot,
      owner: 'dvdstelt',
      repo: 'hyperhawk',
      strict: false,
      checkExternal: false,
      checkSameOrg: false,
      checkRelative: true,
      relativeSuggestionDepth: 0,
      ignorePatterns: [],
      timeout: 5000,
      filePatterns: [],
      concurrency: 1,
      skipCodeBlocks: false,
      reportOnlyChanged: false,
      siteGenerator: 'jekyll',
      siteRoot: path.join(repoRoot, c.site),
      exclude: {},
    };
    const link: LinkInfo = {
      url: c.url,
      text: c.label,
      filePath: `${c.site}/about.md`,
      line: 1,
      lineContent: `[${c.label}](${c.url})`,
      type: 'internal',
    };

    // Keep the ::warning:: lines from @actions/core, with the repo path made stable.
    const warnings: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = function (chunk: any, ...args: any[]) {
      if (typeof chunk === 'string' && chunk.startsWith('::warning::')) {
        warnings.push(chunk.trim().replaceAll(repoRoot, '<root>'));
        return true;
      }
      return (original as any)(chunk, ...args);
    } as any;
    let result: CheckResult | undefined;
    try {
      [result] = await checkLinks([link], config, null as any);
    } finally {
      process.stdout.write = original;
    }

    const status = result!.ok ? 'ok' : 'broken';
    lines.push(`jekyllconfig:${c.label} | ${c.url} | ${status} | ${warnings.join(', ') || '(no warnings)'}`);
  }

  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * Verify the files that are scanned outside a pull request. A pattern that
 * starts with ! in the files input excludes files, also when it comes first.
 */
async function runGlobFilesTest(repoRoot: string): Promise<void> {
  const cases = [
    'tests/*.md',
    'tests/*.md,!tests/test-document.md',
    '!tests/test-document.md,tests/*.md',
  ];

  const lines: string[] = [];
  await withoutDebugOutput(async () => {
    for (const filesInput of cases) {
      const files = await globFiles(filesInput.split(','), repoRoot);
      const rel = files.map(f => path.relative(repoRoot, f).replace(/\\/g, '/')).sort();
      lines.push(`files:${filesInput} | ${rel.join(', ')}`);
    }
  });

  process.stdout.write(lines.join('\n') + '\n');
}

/**
 * Verify the exclude input for set-absolute-path. In an excluded file, full
 * URLs to the current repository stay full URLs: a valid link gets no
 * absolute-path suggestion, and a broken one gets a corrected full URL. The same
 * links in a file that is not excluded get absolute-path suggestions.
 */
async function runExcludeTest(repoRoot: string): Promise<void> {
  const draftFile = path.join(repoRoot, 'tests', 'issue-draft.md');
  const base: Config = {
    token: '',
    repoRoot,
    owner: 'dvdstelt',
    repo: 'hyperhawk',
    strict: false,
    checkExternal: false,
    checkSameOrg: true,
    checkRelative: true,
    relativeSuggestionDepth: 0,
    ignorePatterns: [],
    timeout: 5000,
    filePatterns: ['tests/issue-draft.md'],
    concurrency: 1,
    skipCodeBlocks: false,
    reportOnlyChanged: false,
    siteGenerator: 'none',
    siteRoot: repoRoot,
    exclude: {},
  };

  const links = extractLinks(draftFile, base);

  const summarize = async (prefix: string, config: Config): Promise<void> => {
    let results: CheckResult[] = [];
    await withoutDebugOutput(async () => {
      results = await checkLinks(links, config, null as any);
    });
    const lines = results
      .map(r => {
        const status = r.ok ? (r.suggestionOnly ? 'suggestion' : 'ok') : 'broken';
        let detail = '';
        if (r.correctedUrl) {
          detail = ` -> ${r.correctedUrl}`;
        } else if (!r.ok) {
          detail = ` | ${(r.error ?? 'unknown').replaceAll(repoRoot, '<root>')}`;
        }
        return `${prefix}:${r.link.line} | ${r.link.url} | ${status}${detail}`;
      })
      .sort();
    process.stdout.write(lines.join('\n') + '\n');
  };

  await summarize('exclude', { ...base, exclude: { 'set-absolute-path': ['tests/issue-*.md'] } });
  await summarize('noexclude', base);
}

/**
 * Verify how the exclude input is parsed. A problem gives a warning and the
 * affected part is ignored, so the warnings are part of the output.
 */
function runExcludeParseTest(): void {
  const inputs: { label: string; raw: string }[] = [
    { label: 'empty', raw: '' },
    { label: 'list', raw: "set-absolute-path:\n  - issue-drafts/**\n  - '**/drafts/**'" },
    { label: 'single pattern', raw: 'set-absolute-path: issue-drafts/**' },
    { label: 'unknown feature', raw: 'set-absolute-paths:\n  - issue-drafts/**' },
    { label: 'unquoted star', raw: 'set-absolute-path:\n  - **/drafts/**' },
    { label: 'not a map', raw: '- issue-drafts/**' },
    { label: 'not patterns', raw: 'set-absolute-path:\n  - 42' },
  ];
  for (const { label, raw } of inputs) {
    const exclude = parseExclude(raw);
    process.stdout.write(`excludeparse:${label} | ${JSON.stringify(exclude)}\n`);
  }
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(__dirname, '..');
  const testFile = path.join(repoRoot, 'tests', 'test-document.md');
  const issueTemplateFile = path.join(repoRoot, '.github', 'ISSUE_TEMPLATE', 'bug_report.md');

  const { baseUrl, close: closeServer } = await startRedirectServer();

  try {
    await runTests(repoRoot, testFile, baseUrl);
    await runIssueTemplateTest(repoRoot, issueTemplateFile);
    await runCodeBlockTest(repoRoot, testFile);
    await runRelativeControlsTest(repoRoot, testFile);
    runRefPathCandidatesTest();
    await runSameOrgApiTest(repoRoot);
    await runSummaryTest(repoRoot);
    await runSameOrgCommentTest(repoRoot);
    await runSameOrgCacheTest(repoRoot);
    await runJekyllTest(repoRoot);
    await runJekyllConfigTest(repoRoot);
    await runGlobFilesTest(repoRoot);
    await runExcludeTest(repoRoot);
    runExcludeParseTest();
  } finally {
    await closeServer();
  }
}

/**
 * Intercept stdout writes from @actions/core (::debug::, ::warning::, etc.)
 * to replace the dynamic localhost URL with a stable placeholder.
 */
function interceptStdout(baseUrl: string): () => void {
  const original = process.stdout.write.bind(process.stdout);
  // The cross-domain test redirects from 127.0.0.1 to localhost on the same port
  const port = new URL(baseUrl).port;
  const localhostUrl = `http://localhost:${port}`;
  process.stdout.write = function (chunk: any, ...args: any[]) {
    if (typeof chunk === 'string' && chunk.startsWith('::')) {
      chunk = chunk.replaceAll(baseUrl, '<server>').replaceAll(localhostUrl, '<server-alt>');
    }
    return (original as any)(chunk, ...args);
  } as any;
  return () => { process.stdout.write = original; };
}

async function runTests(repoRoot: string, testFile: string, baseUrl: string): Promise<void> {
  const restoreStdout = interceptStdout(baseUrl);

  const config: Config = {
    token: '',
    repoRoot,
    owner: 'dvdstelt',
    repo: 'hyperhawk',
    strict: false,
    checkExternal: true,
    checkSameOrg: true,
    checkRelative: true,
    relativeSuggestionDepth: 0,
    ignorePatterns: [],
    timeout: 5000,
    filePatterns: ['tests/test-document.md'],
    concurrency: 1,
    skipCodeBlocks: false,
    reportOnlyChanged: false,
    siteGenerator: 'none',
    siteRoot: repoRoot,
    exclude: {},
  };

  const links = extractLinks(testFile, config);
  const testable = links.filter(l => l.type === 'internal' || l.type === 'same-org');

  // Add synthetic external links that point to the local test server
  const externalLinks = buildExternalLinks(baseUrl, testFile);
  const allLinks = [...testable, ...externalLinks];

  // checkLinks needs an octokit but self-repo same-org links resolve locally
  // and external checks use fetch directly, so no API calls are made.
  const results = await checkLinks(allLinks, config, null as any);

  // Replace the dynamic localhost base URL with a stable placeholder for snapshot comparison
  const stabilize = (s: string): string =>
    s.replaceAll(baseUrl, '<server>').replaceAll(repoRoot, '<root>').replaceAll(path.dirname(repoRoot), '<parent>');

  const lines = results
    .map(r => {
      const rel = path.relative(repoRoot, r.link.filePath).replace(/\\/g, '/');
      const status = r.ok ? (r.suggestionOnly ? 'suggestion' : 'ok') : 'broken';
      let detail = '';
      if (!r.ok && r.correctedUrl) {
        detail = r.isFuzzyMatch ? ` -> ${r.correctedUrl} (fuzzy)` : ` -> ${r.correctedUrl}`;
      } else if (r.suggestionOnly && r.correctedUrl) {
        detail = ` -> ${stabilize(r.correctedUrl)}`;
      } else if (!r.ok) {
        const err = stabilize(r.error ?? 'unknown');
        detail = ` | ${err}`;
      }
      return `${rel}:${r.link.line} | ${stabilize(r.link.url)} | ${status}${detail}`;
    })
    .sort();

  process.stdout.write(lines.join('\n') + '\n');

  // --- Merge test: group results by line and output merged suggestions ---
  const grouped = new Map<string, CheckResult[]>();
  for (const r of results) {
    const key = `${r.link.filePath}:${r.link.line}`;
    let group = grouped.get(key);
    if (!group) {
      group = [];
      grouped.set(key, group);
    }
    group.push(r);
  }

  const mergeLines: string[] = [];
  for (const [key, group] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (group.length < 2) continue;
    const { body } = mergeResultsForLine(group);
    // Extract just the suggestion block if present
    const suggestionMatch = /```suggestion\n(.*)\n```/s.exec(body);
    const suggestion = suggestionMatch ? suggestionMatch[1] : '(no suggestion)';
    const urls = group.map(r => stabilize(r.link.url)).join(' + ');
    const rel = path.relative(repoRoot, group[0].link.filePath).replace(/\\/g, '/');
    mergeLines.push(`merge:${rel}:${group[0].link.line} | ${urls} | ${stabilize(suggestion)}`);
  }

  if (mergeLines.length > 0) {
    process.stdout.write(mergeLines.join('\n') + '\n');
  }

  // --- Extraction test: verify external URLs from the test document were parsed correctly ---
  // This catches regex bugs (e.g. URLs with balanced parentheses being truncated).
  const extractedExternal = links
    .filter(l => l.type === 'external')
    .map(l => `extract:${l.line} | ${l.url}`)
    .sort();
  if (extractedExternal.length > 0) {
    process.stdout.write(extractedExternal.join('\n') + '\n');
  }

  restoreStdout();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
