import { Controller, Get, Headers, Param, Res } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import type { Response } from 'express';
import { KNOWN_PROBLEMS, type ProblemDoc } from './problem-registry.js';

@AllowAnonymous()
@ApiTags('Problems')
@Controller('problems')
export class ProblemsController {
  @Get()
  @ApiOperation({ summary: 'List all documented API problem types' })
  @ApiOkResponse({
    description:
      'Problem directory returned as JSON or HTML depending on the Accept header.',
    content: {
      'application/json': {
        schema: { $ref: getSchemaPath('ProblemDirectoryResponseDto') },
      },
      'text/html': {
        schema: { type: 'string' },
      },
    },
  })
  getAllProblems(
    @Headers('accept') accept: string | undefined,
    @Res() res: Response,
  ) {
    const list = Object.values(KNOWN_PROBLEMS);

    if (accept?.includes('application/json')) {
      return res.json({
        total: list.length,
        problems: list,
      });
    }

    const html = renderProblemIndexHtml(list);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  }

  @Get(':slug')
  @ApiOperation({ summary: 'Get documentation for a specific problem type' })
  @ApiOkResponse({
    description:
      'Problem type details returned as JSON or HTML depending on the Accept header.',
    content: {
      'application/json': {
        schema: { $ref: getSchemaPath('ProblemDocDto') },
      },
      'text/html': {
        schema: { type: 'string' },
      },
    },
  })
  getProblemBySlug(
    @Param('slug') slug: string,
    @Headers('accept') accept: string | undefined,
    @Res() res: Response,
  ) {
    const problem: ProblemDoc = KNOWN_PROBLEMS[slug] ?? {
      slug,
      title: formatSlugToTitle(slug),
      status: 400,
      description: `Documentation for the problem type "${slug}".`,
      possibleCauses: [
        'An operation failed matching this error code.',
        'Invalid parameters or unauthorized state.',
      ],
      howToFix: [
        'Review the detail message and fields provided in the error payload.',
      ],
      exampleResponse: {
        type: `/api/v1/problems/${slug}`,
        title: formatSlugToTitle(slug),
        status: 400,
        detail: 'Sample error description',
        code: slug.toUpperCase().replace(/-/g, '_'),
        requestId: 'sample-uuid-tracing-id',
      },
    };

    if (accept?.includes('application/json')) {
      return res.json(problem);
    }

    const html = renderProblemDetailHtml(problem);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  }
}

function formatSlugToTitle(slug: string): string {
  return slug
    .split('-')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function renderProblemDetailHtml(problem: ProblemDoc): string {
  const causes = problem.possibleCauses
    .map((c) => `<li>${escapeHtml(c)}</li>`)
    .join('');
  const fixes = problem.howToFix
    .map((f) => `<li>${escapeHtml(f)}</li>`)
    .join('');
  const jsonExample = escapeHtml(
    JSON.stringify(problem.exampleResponse, null, 2),
  );

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(problem.title)} - API Problem Details</title>
  <style>
    :root {
      --bg: #0f172a;
      --card-bg: #1e293b;
      --text: #f8fafc;
      --text-muted: #94a3b8;
      --accent: #38bdf8;
      --border: #334155;
      --badge-bg: #ef4444;
      --code-bg: #090d16;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f8fafc;
        --card-bg: #ffffff;
        --text: #0f172a;
        --text-muted: #64748b;
        --accent: #0284c7;
        --border: #e2e8f0;
        --badge-bg: #dc2626;
        --code-bg: #f1f5f9;
      }
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.6;
      margin: 0;
      padding: 40px 20px;
    }
    .container { max-width: 800px; margin: 0 auto; }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 32px;
    }
    .header { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; }
    .badge {
      background: var(--badge-bg);
      color: #fff;
      font-size: 13px;
      font-weight: 700;
      padding: 4px 10px;
      border-radius: 6px;
    }
    h1 { margin: 0; font-size: 26px; }
    .uri {
      color: var(--text-muted);
      font-family: ui-monospace, monospace;
      font-size: 14px;
      margin-bottom: 24px;
      display: block;
    }
    h2 {
      font-size: 18px;
      margin-top: 28px;
      margin-bottom: 12px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 6px;
      color: var(--accent);
    }
    ul { margin: 0; padding-left: 20px; }
    li { margin-bottom: 8px; }
    pre {
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 16px;
      overflow-x: auto;
      font-family: ui-monospace, monospace;
      font-size: 13px;
    }
    .footer {
      margin-top: 32px;
      text-align: center;
      font-size: 13px;
      color: var(--text-muted);
    }
    .footer a { color: var(--accent); text-decoration: none; }
    .footer a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <div class="header">
        <span class="badge">HTTP ${problem.status}</span>
        <h1>${escapeHtml(problem.title)}</h1>
      </div>
      <span class="uri">type: /api/v1/problems/${escapeHtml(problem.slug)}</span>

      <h2>Description</h2>
      <p>${escapeHtml(problem.description)}</p>

      <h2>Possible Causes</h2>
      <ul>${causes}</ul>

      <h2>How to Resolve</h2>
      <ul>${fixes}</ul>

      <h2>RFC 9457 Example Payload</h2>
      <pre><code>${jsonExample}</code></pre>
    </div>

    <div class="footer">
      RFC 9457 Problem Details &bull; <a href="/api/v1/problems">View all problem types</a>
    </div>
  </div>
</body>
</html>`;
}

function renderProblemIndexHtml(problems: ProblemDoc[]): string {
  const items = problems
    .map(
      (p) => `
    <li style="margin-bottom: 16px;">
      <a href="/api/v1/problems/${escapeHtml(p.slug)}" style="color: var(--accent); font-weight: 600; text-decoration: none; font-size: 18px;">
        ${escapeHtml(p.title)} <span style="font-size: 13px; opacity: 0.8;">(HTTP ${p.status})</span>
      </a>
      <p style="margin: 4px 0 0 0; color: var(--text-muted); font-size: 14px;">${escapeHtml(p.description)}</p>
    </li>`,
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>API Problem Directory - RFC 9457</title>
  <style>
    :root {
      --bg: #0f172a;
      --card-bg: #1e293b;
      --text: #f8fafc;
      --text-muted: #94a3b8;
      --accent: #38bdf8;
      --border: #334155;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f8fafc;
        --card-bg: #ffffff;
        --text: #0f172a;
        --text-muted: #64748b;
        --accent: #0284c7;
        --border: #e2e8f0;
      }
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.6;
      margin: 0;
      padding: 40px 20px;
    }
    .container { max-width: 800px; margin: 0 auto; }
    .card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 12px; padding: 32px; }
    ul { list-style: none; padding: 0; margin: 24px 0 0 0; }
  </style>
</head>
<body>
  <div class="container">
    <div class="card">
      <h1 style="margin: 0 0 8px 0;">API Problem Directory</h1>
      <p style="margin: 0; color: var(--text-muted);">
        Standardized error specifications following <a href="https://datatracker.ietf.org/doc/html/rfc9457" target="_blank" style="color: var(--accent);">RFC 9457 Problem Details</a>.
      </p>
      <ul>${items}</ul>
    </div>
  </div>
</body>
</html>`;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
